import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BenchmarkAuthPool,
  benchmarkAuthDescriptorSchema,
  parseBenchmarkClaudeOAuthToken,
  resolveBenchmarkAuthGrants
} from "./auth-descriptor.js";

const directories: string[] = [];
type FixtureSharedState = { holders: { key: string; jobId: string }[] };
async function fixture() {
  const parent = path.resolve("scratch");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, "benchmark-auth-"));
  directories.push(directory);
  const grants = Object.fromEntries(
    await Promise.all(
      ["a", "b"].map(async (id) => {
        const file = path.join(directory, `auth-${id}.json`);
        await writeFile(
          file,
          JSON.stringify({
            auth_mode: "chatgpt",
            OPENAI_API_KEY: null,
            tokens: { access_token: `private-native-fixture-${id}` }
          }),
          { mode: 0o600 }
        );
        return [
          id,
          {
            harness: "codex",
            custody: "benchmark-owned",
            kind: "codex-chatgpt-file",
            path: file
          }
        ] as const;
      })
    )
  );
  const file = path.join(directory, "descriptor.json");
  await writeFile(
    file,
    JSON.stringify({ schema_version: "koed-benchmark-auth-grants-v1", grants }),
    { mode: 0o600 }
  );
  return { directory, file, grants };
}
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function sharedFixture(cap = 4) {
  const f = await fixture();
  const tokenFile = path.join(f.directory, "claude-token");
  await writeFile(tokenFile, "sk-ant-oat01-shared-fixture", { mode: 0o600 });
  await writeFile(
    f.file,
    JSON.stringify({
      schema_version: "koed-benchmark-auth-grants-v1",
      grants: {
        ...f.grants,
        claude: {
          harness: "claude",
          custody: "benchmark-owned",
          kind: "claude-oauth-token-file",
          path: tokenFile,
          max_concurrent_readers: cap
        }
      }
    })
  );
  const grants = await resolveBenchmarkAuthGrants(f.file, {
    claude: ["claude"]
  });
  return {
    ...f,
    grants,
    tokenFile,
    leaseFile: `${tokenFile}.koed-benchmark-lease`
  };
}

describe("bounded native Claude OAuth readers", () => {
  it("keeps undeclared Claude grants exclusive and refuses to join their legacy lease", async () => {
    const f = await sharedFixture(2);
    const exclusive = { ...f.grants[0]! };
    delete exclusive.maxConcurrentReaders;
    const legacyPool = new BenchmarkAuthPool([exclusive]);
    const sharedPool = new BenchmarkAuthPool(f.grants);
    const legacy = await legacyPool.tryAcquire(
      { claude: 1 },
      { planId: "p", jobId: "legacy" }
    );
    expect(
      await sharedPool.tryAcquire(
        { claude: 1 },
        { planId: "p", jobId: "shared" }
      )
    ).toBeUndefined();
    expect(
      await legacyPool.tryAcquire(
        { claude: 1 },
        { planId: "p", jobId: "other" }
      )
    ).toBeUndefined();
    await legacy!.release();
    const shared = await sharedPool.tryAcquire(
      { claude: 1 },
      { planId: "p", jobId: "shared" }
    );
    expect(
      await legacyPool.tryAcquire(
        { claude: 1 },
        { planId: "p", jobId: "legacy" }
      )
    ).toBeUndefined();
    await shared!.release();
  });

  it("serializes simultaneous acquisition attempts without overcommitting or losing holders", async () => {
    const f = await sharedFixture(2);
    const leases = (
      await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          new BenchmarkAuthPool(f.grants).tryAcquire(
            { claude: 1 },
            { planId: "p", jobId: `race-${index}` }
          )
        )
      )
    ).filter((lease) => lease !== undefined);
    expect(leases.length).toBeGreaterThan(0);
    expect(leases.length).toBeLessThanOrEqual(2);
    const state = JSON.parse(
      await readFile(f.leaseFile, "utf8")
    ) as FixtureSharedState;
    expect(state.holders).toHaveLength(leases.length);
    expect(
      new Set(state.holders.map((holder: { key: string }) => holder.key)).size
    ).toBe(leases.length);
    await Promise.all(leases.map((lease) => lease.release()));
    await expect(lstat(f.leaseFile)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(`${f.leaseFile}.guard`)).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  it("accepts explicit bounded Claude sharing and rejects unbounded or Codex sharing", async () => {
    const f = await sharedFixture();
    expect(f.grants[0]!.maxConcurrentReaders).toBe(4);
    const descriptor = benchmarkAuthDescriptorSchema.parse(
      JSON.parse(await readFile(f.file, "utf8"))
    );
    for (const cap of [1, 0, 5, 2.5]) {
      descriptor.grants.claude!.max_concurrent_readers = cap;
      expect(benchmarkAuthDescriptorSchema.safeParse(descriptor).success).toBe(
        false
      );
    }
    delete descriptor.grants.claude!.max_concurrent_readers;
    descriptor.grants.a!.max_concurrent_readers = 2;
    expect(benchmarkAuthDescriptorSchema.safeParse(descriptor).success).toBe(
      false
    );
    await expect(
      new BenchmarkAuthPool([
        {
          id: "a",
          harness: "codex",
          kind: "codex-chatgpt-file",
          path: f.tokenFile,
          maxConcurrentReaders: 2
        }
      ]).tryAcquire({ codex: 1 }, { planId: "p", jobId: "j" })
    ).rejects.toThrow("Claude");
  });

  it("holds the same public grant across processes up to its cap without modifying the token", async () => {
    const f = await sharedFixture();
    const children: ReturnType<typeof spawn>[] = [];
    const moduleUrl = new URL("./auth-descriptor.ts", import.meta.url).href;
    const source = `import { BenchmarkAuthPool } from ${JSON.stringify(moduleUrl)};
      const pool = new BenchmarkAuthPool(${JSON.stringify(f.grants)});
      const lease = await pool.tryAcquire({claude:1}, {planId:'process-plan',jobId:String(process.pid)});
      process.stdout.write(JSON.stringify({ acquired: Boolean(lease), id: lease?.grants[0]?.id })+'\\n');
      if (lease) { process.stdin.resume(); await new Promise(resolve => process.stdin.once('end',resolve)); await lease.release(); }`;
    const start = async () => {
      const child = spawn(
        process.execPath,
        ["--experimental-transform-types", "--input-type=module", "-e", source],
        { stdio: ["pipe", "pipe", "pipe"] }
      );
      children.push(child);
      let output = "";
      let errors = "";
      child.stderr!.on("data", (chunk) => {
        errors += String(chunk);
      });
      return await new Promise<{ acquired: boolean; id?: string }>(
        (resolve, reject) => {
          child.stdout!.on("data", (chunk) => {
            output += String(chunk);
            if (output.includes("\n"))
              resolve(
                JSON.parse(output.trim()) as { acquired: boolean; id?: string }
              );
          });
          child.once("error", reject);
          child.once("exit", () => {
            if (!output) reject(new Error(errors));
          });
        }
      );
    };
    const stop = async (child: ReturnType<typeof spawn>) => {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.stdin!.end();
      const [code] = (await exited) as [number | null];
      expect(code).toBe(0);
    };
    try {
      for (let index = 0; index < 4; index++) {
        expect(await start()).toEqual({ acquired: true, id: "claude" });
        await expect(open(f.leaseFile, "wx", 0o600)).rejects.toMatchObject({
          code: "EEXIST"
        });
      }
      expect(await start()).toEqual({ acquired: false });
      expect(
        (JSON.parse(await readFile(f.leaseFile, "utf8")) as FixtureSharedState)
          .holders
      ).toHaveLength(4);
      const pool = new BenchmarkAuthPool(f.grants);
      const notification = pool.waitForAvailability([{ claude: 1 }]);
      await stop(children[0]!);
      await notification;
      expect(await start()).toEqual({ acquired: true, id: "claude" });
      expect(await readFile(f.tokenFile, "utf8")).toBe(
        "sk-ant-oat01-shared-fixture"
      );
      expect((await lstat(f.leaseFile)).mode & 0o777).toBe(0o600);
    } finally {
      await Promise.all(children.map(stop));
    }
    await expect(lstat(f.leaseFile)).rejects.toMatchObject({ code: "ENOENT" });
    const legacy = await open(f.leaseFile, "wx", 0o600);
    await legacy.close();
  }, 20000);

  it("keeps legacy, unknown, corrupt, unsafe and differently capped leases unavailable", async () => {
    const f = await sharedFixture(2);
    const pool = new BenchmarkAuthPool(f.grants);
    for (const contents of [
      "not-json",
      JSON.stringify({ key: "legacy", pid: 999999999 }),
      JSON.stringify({ schema_version: "future" })
    ]) {
      await writeFile(f.leaseFile, contents, { mode: 0o600 });
      expect(
        await pool.tryAcquire({ claude: 1 }, { planId: "p", jobId: "j" })
      ).toBeUndefined();
      expect(await readFile(f.leaseFile, "utf8")).toBe(contents);
      await rm(f.leaseFile);
    }
    const first = await pool.tryAcquire(
      { claude: 1 },
      { planId: "p", jobId: "first" }
    );
    expect(
      await new BenchmarkAuthPool([
        { ...f.grants[0]!, maxConcurrentReaders: 3 }
      ]).tryAcquire({ claude: 1 }, { planId: "p", jobId: "mismatch" })
    ).toBeUndefined();
    await first!.release();
    await symlink(f.tokenFile, f.leaseFile);
    expect(
      await pool.tryAcquire({ claude: 1 }, { planId: "p", jobId: "j" })
    ).toBeUndefined();
    await rm(f.leaseFile);
    await writeFile(f.leaseFile, "{}", { mode: 0o600 });
    await chmod(f.leaseFile, 0o644);
    expect(
      await pool.tryAcquire({ claude: 1 }, { planId: "p", jobId: "j" })
    ).toBeUndefined();
  });

  it("rolls back partial multi-provider acquisition without removing another reader", async () => {
    const f = await sharedFixture(2);
    const codex = await resolveBenchmarkAuthGrants(f.file, { codex: ["a"] });
    const pool = new BenchmarkAuthPool([...f.grants, ...codex]);
    const first = await pool.tryAcquire(
      { claude: 1, codex: 1 },
      { planId: "p", jobId: "first" }
    );
    expect(
      await pool.tryAcquire(
        { claude: 1, codex: 1 },
        { planId: "p", jobId: "blocked" }
      )
    ).toBeUndefined();
    const state = JSON.parse(
      await readFile(f.leaseFile, "utf8")
    ) as FixtureSharedState;
    expect(state.holders).toHaveLength(1);
    expect(state.holders[0]!.jobId).toBe("first");
    const second = await pool.tryAcquire(
      { claude: 1 },
      { planId: "p", jobId: "second" }
    );
    expect(
      await pool.tryAcquire({ claude: 1 }, { planId: "p", jobId: "third" })
    ).toBeUndefined();
    await Promise.all([first!.release(), second!.release()]);
    await expect(lstat(f.leaseFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("backpressures guard contention and refuses changed holder ownership on release", async () => {
    const f = await sharedFixture(2);
    const pool = new BenchmarkAuthPool(f.grants);
    await writeFile(
      `${f.leaseFile}.guard`,
      JSON.stringify({ key: "uncertain", pid: 999999999 }),
      { mode: 0o600 }
    );
    expect(
      await pool.tryAcquire({ claude: 1 }, { planId: "p", jobId: "busy" })
    ).toBeUndefined();
    await rm(`${f.leaseFile}.guard`);
    const lease = await pool.tryAcquire(
      { claude: 1 },
      { planId: "p", jobId: "owner" }
    );
    const original = await readFile(f.leaseFile, "utf8");
    const state = JSON.parse(original) as FixtureSharedState;
    state.holders[0]!.jobId = "other";
    await writeFile(f.leaseFile, JSON.stringify(state));
    await expect(lease!.release()).rejects.toThrow("ownership changed");
    expect(
      (JSON.parse(await readFile(f.leaseFile, "utf8")) as FixtureSharedState)
        .holders
    ).toHaveLength(1);
    await writeFile(f.leaseFile, "broken");
    await expect(lease!.release()).rejects.toThrow();
    expect(await readFile(f.leaseFile, "utf8")).toBe("broken");
    await writeFile(f.leaseFile, original);
    await lease!.release();
  });

  it("wakes releases on guard changes and reports stuck guards without deleting uncertain state", async () => {
    const f = await sharedFixture(2);
    const pool = new BenchmarkAuthPool(f.grants);
    const lease = await pool.tryAcquire(
      { claude: 1 },
      { planId: "p", jobId: "owner" }
    );
    const original = await readFile(f.leaseFile, "utf8");
    const guard = `${f.leaseFile}.guard`;
    await writeFile(guard, "", { mode: 0o600 });
    await expect(lease!.release()).rejects.toThrow(
      "guard remained busy; reconciliation required"
    );
    expect(await readFile(guard, "utf8")).toBe("");
    expect(await readFile(f.leaseFile, "utf8")).toBe(original);
    const released = lease!.release();
    await rm(guard);
    await released;
    await expect(lstat(f.leaseFile)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(guard)).rejects.toMatchObject({ code: "ENOENT" });
  }, 10000);
});

describe("benchmark-owned authentication authority", () => {
  it("resolves only explicit private grants without exposing credential contents", async () => {
    const f = await fixture();
    const grants = await resolveBenchmarkAuthGrants(f.file, {
      codex: ["a", "b"]
    });
    expect(grants.map((grant) => grant.id)).toEqual(["a", "b"]);
    expect(JSON.stringify(grants)).not.toContain("private-native-fixture");
    await expect(
      resolveBenchmarkAuthGrants(undefined, { codex: ["a"] })
    ).rejects.toThrow("operational");
    await expect(
      resolveBenchmarkAuthGrants(f.file, { claude: ["a"] })
    ).rejects.toThrow("mismatch");
  });
  it("keeps the target of a linked primary profile out of the benchmark pool", async () => {
    const f = await fixture();
    vi.stubEnv("CODEX_HOME", f.directory);
    await symlink(f.grants.a!.path, path.join(f.directory, "auth.json"));
    await expect(
      resolveBenchmarkAuthGrants(f.file, { codex: ["a"] })
    ).rejects.toThrow("Primary User authentication");
    await expect(
      resolveBenchmarkAuthGrants(f.file, { codex: ["b"] })
    ).resolves.toMatchObject([{ id: "b" }]);
  });

  it("rejects primary User authentication as a benchmark grant", async () => {
    const f = await fixture();
    const primary = path.join(f.directory, "auth.json");
    await writeFile(primary, "primary-private-fixture", { mode: 0o600 });
    vi.stubEnv("CODEX_HOME", f.directory);
    await writeFile(
      f.file,
      JSON.stringify({
        schema_version: "koed-benchmark-auth-grants-v1",
        grants: {
          primary: {
            harness: "codex",
            custody: "benchmark-owned",
            kind: "codex-chatgpt-file",
            path: primary
          }
        }
      })
    );
    await expect(
      resolveBenchmarkAuthGrants(f.file, { codex: ["primary"] })
    ).rejects.toThrow("Primary User");
    expect(await readFile(primary, "utf8")).toBe("primary-private-fixture");
  });
  it("does not count duplicate copies of one native authority as independent pool capacity", async () => {
    const f = await fixture();
    await writeFile(f.grants.b!.path, await readFile(f.grants.a!.path));
    await expect(
      resolveBenchmarkAuthGrants(f.file, { codex: ["a", "b"] })
    ).rejects.toThrow("independent native authorities");
  });
  it("leases independent pool slots across controllers and backpressures busy grants", async () => {
    const f = await fixture();
    const grants = await resolveBenchmarkAuthGrants(f.file, {
      codex: ["a", "b"]
    });
    const pool = new BenchmarkAuthPool(grants);
    const other = new BenchmarkAuthPool(grants);
    const first = await pool.tryAcquire(
      { codex: 1 },
      { planId: "plan", jobId: "one" }
    );
    const second = await other.tryAcquire(
      { codex: 1 },
      { planId: "plan", jobId: "two" }
    );
    expect(first!.grants[0]!.id).not.toBe(second!.grants[0]!.id);
    expect(
      await pool.tryAcquire({ codex: 1 }, { planId: "plan", jobId: "three" })
    ).toBeUndefined();
    const notification = pool.waitForAvailability([{ codex: 1 }]);
    await first!.release();
    await notification;
    const third = await pool.tryAcquire(
      { codex: 1 },
      { planId: "plan", jobId: "three" }
    );
    expect(third!.grants[0]!.id).toBe(first!.grants[0]!.id);
    await second!.release();
    await third!.release();
    const auth = JSON.parse(await readFile(grants[0]!.path, "utf8")) as {
      tokens: { access_token: string };
    };
    expect(auth.tokens.access_token).toBe("private-native-fixture-a");
  });
  it("requires full nested-process capacity and never steals an uncertain lease", async () => {
    const f = await fixture();
    const grants = await resolveBenchmarkAuthGrants(f.file, { codex: ["a"] });
    const pool = new BenchmarkAuthPool(grants);
    await expect(
      pool.tryAcquire({ codex: 2 }, { planId: "plan", jobId: "nested" })
    ).rejects.toThrow("capacity");
    await writeFile(
      `${grants[0]!.path}.koed-benchmark-lease`,
      JSON.stringify({ pid: 999999999, key: "old" })
    );
    expect(
      await pool.tryAcquire({ codex: 1 }, { planId: "plan", jobId: "new" })
    ).toBeUndefined();
    const lease = JSON.parse(
      await readFile(`${grants[0]!.path}.koed-benchmark-lease`, "utf8")
    ) as { key: string };
    expect(lease.key).toBe("old");
  });
  it("extracts exactly one explicit OAuth token without shell evaluation or API fallback", () => {
    expect(
      parseBenchmarkClaudeOAuthToken(
        "KOED_EXPERIENCE_REPLAY_CLAUDE_OAUTH_TOKEN=sk-ant-oat01-fixture\n"
      )
    ).toBe("sk-ant-oat01-fixture");
    expect(parseBenchmarkClaudeOAuthToken("sk-ant-oat01-fixture")).toBe(
      "sk-ant-oat01-fixture"
    );
    expect(() =>
      parseBenchmarkClaudeOAuthToken(
        "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-a\nCLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-b"
      )
    ).toThrow("exactly one");
    expect(() =>
      parseBenchmarkClaudeOAuthToken(
        "CLAUDE_CODE_OAUTH_TOKEN=$(cat /private/file)"
      )
    ).toThrow();
    expect(() =>
      parseBenchmarkClaudeOAuthToken("sk-ant-api03-fixture")
    ).toThrow("OAuth");
  });
});
