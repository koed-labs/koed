import {
  chmod,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalJson } from "./core/hash.js";
import {
  OracleCampaignTemplateCache,
  MAX_CAMPAIGN_TEMPLATE_ARCHIVE_BYTES,
  oracleCampaignTemplateContentIdentity,
  type OracleCampaignTemplateIdentity
} from "./oracle-campaign-template-cache.js";

const roots: string[] = [];

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "koed-template-cache-test-"));
  roots.push(root);
  const directory = join(root, "cache");
  return {
    directory,
    cache: await OracleCampaignTemplateCache.open({
      cacheDirectory: directory,
      repositoryRoot: process.cwd()
    })
  };
};

const identity: OracleCampaignTemplateIdentity = {
  schema: "test-oracle-campaign-identity-v1",
  imageHash: `sha256:${"a".repeat(64)}`,
  campaignHash: `sha256:${"b".repeat(64)}`,
  sourceStateHash: `sha256:${"c".repeat(64)}`
};
const template = {
  templateId: "koed_eval_campaign_cached",
  sourceStateHash: `sha256:${"e".repeat(64)}`,
  attestation: { schema: "fixture-v1" }
} as const;

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

describe("oracle campaign template cache", () => {
  it("rejects oversized sparse archives before hashing or publishing ready metadata", async () => {
    const { cache } = await fixture();
    await expect(
      cache.publishArchive({
        identity,
        databaseName: template.templateId,
        template,
        exportDatabase: async (filePath) => {
          const file = await open(filePath, "r+");
          try {
            await file.truncate(MAX_CAMPAIGN_TEMPLATE_ARCHIVE_BYTES + 1);
          } finally {
            await file.close();
          }
        }
      })
    ).rejects.toThrow("size limit");
    expect(await cache.lookup(identity)).toBeNull();
  });

  it("cancels archive hashing without publishing a ready entry", async () => {
    const { cache } = await fixture();
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const started = Date.now();
    try {
      await expect(
        cache.publishArchive({
          identity,
          databaseName: template.templateId,
          template,
          signal: controller.signal,
          exportDatabase: async (filePath) => {
            const file = await open(filePath, "r+");
            try {
              await file.truncate(512 * 1024 * 1024);
            } finally {
              await file.close();
            }
            timer = setTimeout(
              () => controller.abort(new Error("hash stopped")),
              10
            );
          }
        })
      ).rejects.toThrow(/aborted|hash stopped/u);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(await cache.lookup(identity)).toBeNull();
    } finally {
      clearTimeout(timer);
    }
  });

  it("does not publish a completed export after job cancellation", async () => {
    const { cache } = await fixture();
    const controller = new AbortController();
    await expect(
      cache.publishArchive({
        identity,
        databaseName: template.templateId,
        template,
        signal: controller.signal,
        exportDatabase: async (filePath) => {
          await writeFile(filePath, "prepared bytes");
          controller.abort(new Error("job cancelled"));
        }
      })
    ).rejects.toThrow("job cancelled");
    expect(await cache.lookup(identity)).toBeNull();
  });

  it("cancels a real waiting lock process without releasing the current holder", async () => {
    const { cache, directory } = await fixture();
    const other = await OracleCampaignTemplateCache.open({
      cacheDirectory: directory,
      repositoryRoot: process.cwd()
    });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const holder = cache.withLock(identity, async () => {
      entered();
      await gate;
    });
    await started;
    const controller = new AbortController();
    let waiterEntered = false;
    const waiting = other.withLock(
      identity,
      async () => {
        waiterEntered = true;
      },
      controller.signal
    );
    // Allow the real flock child to start and block on the holder.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const cancelledAt = Date.now();
    controller.abort(new Error("preparation deadline"));
    try {
      await expect(waiting).rejects.toThrow("preparation deadline");
      expect(Date.now() - cancelledAt).toBeLessThan(1000);
      expect(waiterEntered).toBe(false);
      let nextEntered = false;
      const next = other.withLock(identity, async () => {
        nextEntered = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(nextEntered).toBe(false);
      release();
      await Promise.all([holder, next]);
      expect(nextEntered).toBe(true);
    } finally {
      release();
      await holder;
    }
  });

  it("fences ready publication when the preparation lock becomes unhealthy", async () => {
    const { cache } = await fixture();
    await expect(
      cache.withLock(identity, () =>
        cache.publishArchive({
          identity,
          databaseName: template.templateId,
          template,
          exportDatabase: async (filePath) => {
            await writeFile(filePath, "prepared database bytes");
          },
          beforePublish: () => {
            throw new Error("database lock lost");
          }
        })
      )
    ).rejects.toThrow("database lock lost");
    expect(await cache.lookup(identity)).toBeNull();
  });

  it("restores a checksum-bound portable archive across cache instances and rejects corruption", async () => {
    const { cache, directory } = await fixture();
    const entry = await cache.withLock(identity, () =>
      cache.publishArchive({
        identity,
        databaseName: template.templateId,
        template,
        exportDatabase: async (filePath) => {
          await writeFile(filePath, "prepared database bytes");
        }
      })
    );
    const reopened = await OracleCampaignTemplateCache.open({
      cacheDirectory: directory,
      repositoryRoot: process.cwd()
    });
    expect(await reopened.lookup(identity)).toEqual(entry);
    expect(
      await readFile(await reopened.verifyArchive(identity, entry), "utf8")
    ).toBe("prepared database bytes");
    await writeFile(reopened.archivePath(identity), "damaged database bytes");
    await expect(reopened.verifyArchive(identity, entry)).rejects.toThrow(
      "checksum mismatch"
    );
  });

  it("serializes preparation across independent cache instances and releases locks on failure", async () => {
    const { cache, directory } = await fixture();
    const other = await OracleCampaignTemplateCache.open({
      cacheDirectory: directory,
      repositoryRoot: process.cwd()
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const order: string[] = [];
    const first = cache.withLock(identity, async () => {
      order.push("first");
      entered();
      await gate;
    });
    await started;
    const second = other.withLock(identity, async () => {
      order.push("second");
    });
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
    await expect(
      cache.withLock(identity, async () => {
        throw new Error("interrupted preparation");
      })
    ).rejects.toThrow("interrupted preparation");
    await expect(
      other.withLock(identity, async () => "recovered")
    ).resolves.toBe("recovered");
  });

  it("permits independent content identities to prepare concurrently", async () => {
    const { cache } = await fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const first = cache.withLock(identity, async () => {
      entered();
      await gate;
    });
    await started;
    try {
      await expect(
        cache.withLock(
          { ...identity, campaignHash: "different source" },
          async () => "independent"
        )
      ).resolves.toBe("independent");
    } finally {
      release();
      await first;
    }
  });

  it("does not publish a ready entry when archive export fails", async () => {
    const { cache } = await fixture();
    await expect(
      cache.withLock(identity, () =>
        cache.publishArchive({
          identity,
          databaseName: template.templateId,
          template,
          exportDatabase: async () => {
            throw new Error("database unavailable");
          }
        })
      )
    ).rejects.toThrow("database unavailable");
    expect(await cache.lookup(identity)).toBeNull();
  });

  it("atomically publishes canonical 0600 entries in a private 0700 directory", async () => {
    const { cache, directory } = await fixture();
    const entry = await cache.publish({
      identity,
      databaseName: "koed_eval_campaign_cached",
      template
    });
    const path = cache.entryPath(identity);

    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path, "utf8")).toBe(`${canonicalJson(entry)}\n`);
    await expect(cache.lookup(identity)).resolves.toEqual(entry);
    expect(entry.contentIdentity).toBe(
      oracleCampaignTemplateContentIdentity(identity)
    );
  });

  it("is idempotent for an exact publication and fails closed on collisions", async () => {
    const { cache } = await fixture();
    const first = await cache.publish({
      identity,
      databaseName: "koed_eval_campaign_cached",
      template
    });
    await expect(
      cache.publish({
        identity,
        databaseName: "koed_eval_campaign_cached",
        template
      })
    ).resolves.toEqual(first);
    await expect(
      cache.publish({
        identity,
        databaseName: "koed_eval_campaign_other",
        template
      })
    ).rejects.toThrow("publication collision");
  });

  it("round-trips multi-task metadata and rejects entries above the cache limit", async () => {
    const { cache } = await fixture();
    const largeTemplate = {
      ...template,
      metadata: "x".repeat(2 * 1024 * 1024)
    };
    const entry = await cache.publish({
      identity,
      databaseName: "koed_eval_campaign_cached",
      template: largeTemplate
    });
    await expect(cache.lookup(identity)).resolves.toEqual(entry);

    const oversizedIdentity = {
      ...identity,
      campaignHash: `sha256:${"d".repeat(64)}`
    };
    await expect(
      cache.publish({
        identity: oversizedIdentity,
        databaseName: "koed_eval_campaign_oversized",
        template: { ...template, metadata: "x".repeat(17 * 1024 * 1024) }
      })
    ).rejects.toThrow("exceeds the size limit");
    await expect(cache.lookup(oversizedIdentity)).resolves.toBeNull();
  });

  it("rejects noncanonical or permission-weakened entries", async () => {
    const { cache } = await fixture();
    const entry = await cache.publish({
      identity,
      databaseName: "koed_eval_campaign_cached",
      template
    });
    const path = cache.entryPath(identity);
    await writeFile(path, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
    await expect(cache.lookup(identity)).rejects.toThrow("not canonical JSON");
    await writeFile(path, `${canonicalJson(entry)}\n`, "utf8");
    await chmod(path, 0o644);
    await expect(cache.lookup(identity)).rejects.toThrow("real 0600 file");
  });

  it("requires exact checked eviction", async () => {
    const { cache } = await fixture();
    const entry = await cache.publish({
      identity,
      databaseName: "koed_eval_campaign_cached",
      template
    });
    await expect(
      cache.evict({ ...entry, entryHash: `sha256:${"0".repeat(64)}` })
    ).rejects.toThrow("eviction check failed");
    await cache.evict({
      identity,
      databaseName: entry.databaseName,
      entryHash: entry.entryHash
    });
    await expect(cache.lookup(identity)).resolves.toBeNull();
  });

  it("rejects cache paths inside the repository and paths with symlink components", async () => {
    const inside = join(process.cwd(), ".template-cache-test");
    await expect(
      OracleCampaignTemplateCache.open({
        cacheDirectory: inside,
        repositoryRoot: process.cwd()
      })
    ).rejects.toThrow("outside the repository");
    await rm(inside, { recursive: true, force: true });

    const root = await mkdtemp(
      join(tmpdir(), "koed-template-cache-link-test-")
    );
    roots.push(root);
    const target = join(root, "target");
    await symlink(tmpdir(), target);
    await expect(
      OracleCampaignTemplateCache.open({
        cacheDirectory: join(target, "cache"),
        repositoryRoot: process.cwd()
      })
    ).rejects.toThrow("not a real directory");
  });
});
