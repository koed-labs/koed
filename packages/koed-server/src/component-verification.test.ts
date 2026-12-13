import {
  linkSync,
  mkdirSync,
  renameSync,
  writeFileSync,
  symlinkSync,
  truncateSync,
  unlinkSync
} from "node:fs";
import { createHash, verify as cryptoVerify } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  goldenComponentArchive,
  componentFixture
} from "./component-test-fixtures.js";
import {
  canonicalComponentManifestBytes,
  validateWindowsComponentPaths,
  verifyComponent,
  verifyComponentManifestPin,
  verifyExtractedComponent,
  verifyExtractedComponentWithTestSeams
} from "./component-verification.js";
import type { ComponentManifest } from "./component-contract.js";
import {
  validateManifestCatalog,
  type ManifestPinCatalog
} from "./component-manifest-catalog.js";
import {
  buildComponentManifest,
  canonicalComponentManifestBytes as releaseManifestBytes
} from "../../../scripts/koed-server-package-lib.mjs";

describe("Windows component paths", () => {
  it("accepts distinct relative ASCII file paths", () => {
    expect(() =>
      validateWindowsComponentPaths([
        "bin/server.exe",
        "lib/native-addon.node",
        "data/COM10.txt",
        "data/config.json"
      ])
    ).not.toThrow();
  });

  it.each([
    "",
    "/absolute",
    "../escape",
    "dir/./file",
    "dir//file",
    "C:/file",
    "C:file",
    "\\\\server\\share\\file",
    "dir\\file",
    "file:stream",
    "dir/CON.txt",
    "dir/con .txt",
    "aux",
    "CONIN$",
    "conout$.txt",
    "CLOCK$",
    "LPT9.log",
    "com1",
    "dir/name.",
    "dir/name ",
    "dir/bad?.txt",
    "dir/bad\u0001.txt",
    "dir/caf\u00e9.txt"
  ])("rejects unsafe path %j", (path) => {
    expect(() => validateWindowsComponentPaths([path])).toThrow(/unsafe/);
  });

  it("rejects case-insensitive duplicates and file-directory conflicts", () => {
    expect(() => validateWindowsComponentPaths(["Bin/a", "bin/A"])).toThrow(
      /duplicated/
    );
    expect(() => validateWindowsComponentPaths(["Bin", "bin/a"])).toThrow(
      /also a directory/
    );
    expect(() => validateWindowsComponentPaths(["Bin/a", "bin/b"])).toThrow(
      /directory casing is ambiguous/
    );
  });

  it("bounds member path depth, segment size, and list size", () => {
    expect(() =>
      validateWindowsComponentPaths([`${"a".repeat(256)}.txt`])
    ).toThrow(/unsafe/);
    expect(() =>
      validateWindowsComponentPaths([Array(129).fill("a").join("/")])
    ).toThrow(/unsafe/);
    expect(() =>
      validateWindowsComponentPaths(Array(100001).fill("a"))
    ).toThrow(/too large/);
  });
});

const fixtures: Awaited<ReturnType<typeof componentFixture>>[] = [];
const fixture = async () => {
  const created = await componentFixture();
  fixtures.push(created);
  return created;
};
const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const fixtureManifest = (bytes: Buffer): ComponentManifest => {
  const parsed: unknown = JSON.parse(bytes.toString());
  return parsed as ComponentManifest;
};

afterEach(() => {
  for (const item of fixtures.splice(0)) item.dispose();
});

const testCatalog = (
  manifestSha256: string,
  productVersion = "0.8.1",
  target: ManifestPinCatalog["entries"][number]["target"] = {
    platform: "linux",
    architecture: "x64"
  }
): ManifestPinCatalog => ({
  schemaVersion: 1,
  productVersion,
  entries: [{ component: "base", target, manifestSha256 }]
});

describe("component manifest pin verification", () => {
  it("binds the Windows Privacy archive to the Desktop version, target and inventory", async () => {
    const sample = await fixture();
    const target = { platform: "windows", architecture: "x64" } as const;
    const original = fixtureManifest(sample.input.manifestBytes);
    const manifest = {
      ...original,
      component: "privacy" as const,
      target,
      archive: {
        ...original.archive,
        name: "koed-privacy-0.8.1-windows-x64.tar.gz"
      }
    };
    const manifestBytes = canonicalComponentManifestBytes(manifest);
    const input = {
      ...sample.input,
      manifestBytes,
      expectedComponent: manifest.component,
      target,
      manifestCatalog: validateManifestCatalog({
        schemaVersion: 1,
        productVersion: manifest.productVersion,
        entries: [
          {
            component: manifest.component,
            target,
            manifestSha256: digest(manifestBytes)
          }
        ]
      })
    };
    expect(verifyComponentManifestPin(input)).toEqual(manifest);
    expect(() =>
      verifyComponentManifestPin({ ...input, manifestCatalog: null })
    ).toThrow(/catalog is unavailable/);
    expect(() =>
      verifyComponentManifestPin({
        ...input,
        manifestBytes: canonicalComponentManifestBytes({
          ...manifest,
          archive: { ...manifest.archive, sha256: "1".repeat(64) }
        })
      })
    ).toThrow(/pin mismatch/);
    expect(() =>
      verifyComponentManifestPin({
        ...input,
        manifestBytes: canonicalComponentManifestBytes({
          ...manifest,
          files: [
            ...manifest.files,
            { ...manifest.files[0]!, path: "ENTRY.js" }
          ]
        })
      })
    ).toThrow(/duplicated/);
  });
  it("rejects variant substitution, renamed variant archives and old pins before executing payloads", async () => {
    const sample = await fixture();
    const original = fixtureManifest(sample.input.manifestBytes);
    const manifests = (["cpu", "cuda"] as const).map((variant) => ({
      ...original,
      schemaVersion: 2 as const,
      component: "privacy" as const,
      variant,
      archive: {
        ...original.archive,
        name: `koed-privacy-${original.productVersion}-linux-x64-${variant}.tar.gz`
      }
    }));
    const entries = manifests.map((manifest) => ({
      component: "privacy" as const,
      target: manifest.target,
      variant: manifest.variant,
      manifestSha256: digest(canonicalComponentManifestBytes(manifest))
    }));
    const manifestCatalog: ManifestPinCatalog = {
      schemaVersion: 2,
      productVersion: original.productVersion,
      entries
    };
    const input = {
      ...sample.input,
      expectedComponent: "privacy" as const,
      expectedVariant: "cpu" as const,
      manifestCatalog,
      manifestBytes: canonicalComponentManifestBytes(manifests[0]!)
    };
    expect(verifyComponentManifestPin(input).variant).toBe("cpu");
    expect(() =>
      verifyComponentManifestPin({
        ...input,
        manifestBytes: canonicalComponentManifestBytes(manifests[1]!)
      })
    ).toThrow(/pin mismatch/);
    expect(() =>
      verifyComponentManifestPin({
        ...input,
        manifestCatalog: testCatalog(digest(input.manifestBytes))
      })
    ).toThrow(/missing/);
    expect(() =>
      verifyComponentManifestPin({
        ...input,
        manifestBytes: canonicalComponentManifestBytes({
          ...manifests[0]!,
          archive: { ...original.archive, name: "renamed.tar.gz" }
        })
      })
    ).toThrow(/variant identity/);
  });
  it("rejects a historically signed manifest when catalog is absent", async () => {
    const sample = await componentFixture({}, undefined, {
      bytes: goldenComponentArchive
    });
    fixtures.push(sample);
    // Fixed legacy signature proves signing never substitutes for a compiled pin.
    const legacyMessage = Buffer.concat([
      Buffer.from("koed-component-manifest-sha256-v2\n"),
      createHash("sha256").update(sample.input.manifestBytes).digest()
    ]);
    expect(
      cryptoVerify(
        null,
        legacyMessage,
        "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAIkWBFG39HNtiazIrCwHn97s8hlX2MIb9zFe8f1F68n8=\n-----END PUBLIC KEY-----\n",
        Buffer.from(
          "+Brv/lpNY98g2hFE6+NKmod69ZezkPlnVTBji8NobALJWZgAG8Z3g5MllfK1v8shscL6CKCCrRUkR9BjkbAYAg==",
          "base64"
        )
      )
    ).toBe(true);
    await expect(
      verifyComponent({ ...sample.input, manifestCatalog: null })
    ).rejects.toThrow("Component manifest pin catalog is unavailable");
  });

  it("accepts only canonical bytes matching exact compiled pin", async () => {
    const sample = await fixture();
    const catalog = testCatalog(digest(sample.input.manifestBytes));
    await expect(
      verifyComponent({ ...sample.input, manifestCatalog: catalog })
    ).resolves.toBeDefined();
    await expect(
      verifyComponent({
        ...sample.input,
        manifestCatalog: testCatalog("0".repeat(64))
      })
    ).rejects.toThrow("component manifest pin mismatch");
  });

  it("rejects metadata mutation even when archive and payload stay unchanged", async () => {
    const sample = await fixture();
    const manifest = fixtureManifest(sample.input.manifestBytes);
    const mutated = canonicalComponentManifestBytes({
      ...manifest,
      runtimes: manifest.runtimes.map((runtime) => ({
        ...runtime,
        runtimeRange: ">=23 <24"
      }))
    });
    await expect(
      verifyComponent({
        ...sample.input,
        manifestBytes: mutated,
        manifestCatalog: testCatalog(digest(sample.input.manifestBytes))
      })
    ).rejects.toThrow("component manifest pin mismatch");
  });

  it("rejects archive metadata and inventory mutation against pinned manifest", async () => {
    const sample = await fixture();
    const manifest = fixtureManifest(sample.input.manifestBytes);
    const catalog = testCatalog(digest(sample.input.manifestBytes));
    const mutations = [
      canonicalComponentManifestBytes({
        ...manifest,
        archive: { ...manifest.archive, sha256: "0".repeat(64) }
      }),
      canonicalComponentManifestBytes({
        ...manifest,
        files: manifest.files.map((file) => ({
          ...file,
          sha256: "0".repeat(64)
        }))
      })
    ];
    for (const manifestBytes of mutations)
      await expect(
        verifyComponent({
          ...sample.input,
          manifestBytes,
          manifestCatalog: catalog
        })
      ).rejects.toThrow("component manifest pin mismatch");
  });

  it("rejects stale catalog product version", async () => {
    const sample = await fixture();
    await expect(
      verifyComponent({
        ...sample.input,
        manifestCatalog: testCatalog(
          digest(sample.input.manifestBytes),
          "0.8.0"
        )
      })
    ).rejects.toThrow("Component pin catalog version mismatch");
  });

  it("uses expected component and target rather than manifest identity for lookup", async () => {
    const sample = await fixture();
    const catalog = testCatalog(digest(sample.input.manifestBytes));
    await expect(
      verifyComponent({
        ...sample.input,
        expectedComponent: "privacy",
        manifestCatalog: catalog
      })
    ).rejects.toThrow("Required component manifest pin is missing");
    await expect(
      verifyComponent({
        ...sample.input,
        target: { platform: "macos", architecture: "arm64" },
        manifestCatalog: catalog
      })
    ).rejects.toThrow("Required component manifest pin is missing");
  });
});

describe("component verification", () => {
  it("preserves pre-change golden manifest bytes in runtime and bootstrap tooling", async () => {
    const sample = await componentFixture({}, undefined, {
      bytes: goldenComponentArchive
    });
    fixtures.push(sample);
    const golden = Buffer.from(
      '{"archive":{"bytes":94,"name":"base.tar.gz","sha256":"a68f245c59a083f3d3180875b39630cabde2da43e50bdfe0f1481cd8644617e0"},"component":"base","files":[{"path":"entry.js","sha256":"7992a39d6cde5e050eb78461a8bf9ad986175a94826e835c110b3967290bd249"}],"productVersion":"0.8.1","requiredFiles":["entry.js"],"runtimes":[{"kind":"node","minimumNapi":10,"modulesAbi":"137","nodeRange":">=24 <25","runtimeRange":">=24 <25"}],"schemaVersion":1,"target":{"architecture":"x64","platform":"linux"}}',
      "utf8"
    );
    const manifest = fixtureManifest(sample.input.manifestBytes);
    expect(canonicalComponentManifestBytes(manifest)).toEqual(golden);
    expect(releaseManifestBytes(manifest)).toEqual(golden);
    await expect(verifyComponent(sample.input)).resolves.toEqual(manifest);
  });
  it.each([
    [
      "version",
      { expectedVersion: "0.8.2" },
      "Component pin catalog version mismatch"
    ],
    [
      "target",
      { target: { platform: "macos", architecture: "arm64" } },
      "Required component manifest pin is missing"
    ],
    [
      "Node version",
      {
        runtime: {
          kind: "node",
          version: "26.0.0",
          nodeVersion: "26.0.0",
          modulesAbi: "137",
          napiVersion: 10,
          platform: "linux",
          architecture: "x64"
        }
      },
      "runtime version is incompatible"
    ],
    [
      "Electron runtime",
      {
        runtime: {
          kind: "electron",
          version: "40.0.0",
          nodeVersion: "24.0.0",
          modulesAbi: "137",
          napiVersion: 10,
          platform: "linux",
          architecture: "x64"
        }
      },
      "runtime version is incompatible"
    ],
    [
      "runtime ABI",
      {
        runtime: {
          kind: "node",
          version: "24.13.1",
          nodeVersion: "24.13.1",
          modulesAbi: "999",
          napiVersion: 10,
          platform: "linux",
          architecture: "x64"
        }
      },
      "runtime ABI mismatch"
    ],
    [
      "N-API",
      {
        runtime: {
          kind: "node",
          version: "24.13.1",
          nodeVersion: "24.13.1",
          modulesAbi: "137",
          napiVersion: 1,
          platform: "linux",
          architecture: "x64"
        }
      },
      "runtime N-API version is incompatible"
    ]
  ] as const)("rejects incompatible %s", async (_name, override, reason) => {
    const sample = await fixture();
    await expect(
      verifyComponent({ ...sample.input, ...override })
    ).rejects.toThrow(reason);
  });

  it("enforces Node version and N-API bounds without requiring a modules ABI", async () => {
    const sample = await componentFixture({
      runtimes: [
        {
          kind: "node",
          runtimeRange: ">=24 <27",
          nodeRange: ">=24 <27",
          minimumNapi: 10
        }
      ]
    });
    fixtures.push(sample);
    for (const version of ["24.0.0", "26.0.0", "26.99.99"]) {
      await expect(
        verifyComponent({
          ...sample.input,
          runtime: {
            ...sample.input.runtime,
            version,
            nodeVersion: version,
            modulesAbi: "999"
          }
        })
      ).resolves.toBeDefined();
    }
    for (const version of ["23.99.99", "27.0.0"]) {
      await expect(
        verifyComponent({
          ...sample.input,
          runtime: { ...sample.input.runtime, version, nodeVersion: version }
        })
      ).rejects.toThrow("runtime version is incompatible");
    }
    await expect(
      verifyComponent({
        ...sample.input,
        runtime: { ...sample.input.runtime, napiVersion: 9 }
      })
    ).rejects.toThrow("runtime N-API version is incompatible");
  });

  it("accepts compatible Electron tuple and rejects mismatched Node ABI", async () => {
    const sample = await componentFixture({
      runtimes: [
        {
          kind: "electron",
          runtimeRange: ">=40 <41",
          nodeRange: ">=24 <25",
          modulesAbi: "137",
          minimumNapi: 10
        }
      ]
    });
    fixtures.push(sample);
    await expect(
      verifyComponent({
        ...sample.input,
        runtime: {
          ...sample.input.runtime,
          kind: "electron",
          version: "40.1.0"
        }
      })
    ).resolves.toBeDefined();
    await expect(
      verifyComponent({
        ...sample.input,
        runtime: {
          ...sample.input.runtime,
          kind: "electron",
          version: "40.1.0",
          modulesAbi: "999"
        }
      })
    ).rejects.toThrow("runtime ABI mismatch");
  });

  it("matches complete ABI tuples across overlapping compatibility entries", async () => {
    const sample = await componentFixture({
      runtimes: [
        {
          kind: "node",
          runtimeRange: ">=24 <25",
          nodeRange: ">=24 <25",
          modulesAbi: "999",
          minimumNapi: 20
        },
        {
          kind: "node",
          runtimeRange: ">=24 <25",
          nodeRange: ">=24 <25",
          modulesAbi: "137",
          minimumNapi: 10
        }
      ]
    });
    fixtures.push(sample);
    await expect(verifyComponent(sample.input)).resolves.toBeDefined();
  });

  it("rejects duplicate-key manifest JSON before pin admission", async () => {
    const sample = await fixture();
    const source = sample.input.manifestBytes.toString("utf8");
    const duplicated = source.replace(
      '{"archive":',
      '{"schemaVersion":1,"archive":'
    );
    await expect(
      verifyComponent({
        ...sample.input,
        manifestBytes: Buffer.from(duplicated)
      })
    ).rejects.toThrow("component manifest is not canonical");
  });

  it("rejects noncanonical metadata", async () => {
    const sample = await fixture();
    await expect(
      verifyComponent({
        ...sample.input,
        manifestBytes: Buffer.from(
          JSON.stringify(
            JSON.parse(sample.input.manifestBytes.toString()),
            null,
            2
          )
        )
      })
    ).rejects.toThrow("not canonical");
  });

  it("rejects pinned archive file hash corruption", async () => {
    const sample = await componentFixture({
      files: [{ path: "entry.js", sha256: "0".repeat(64) }]
    });
    fixtures.push(sample);
    await expect(verifyComponent(sample.input)).rejects.toThrow(
      "component archive file hash mismatch: entry.js"
    );
  });

  it("rejects archive size and hash mismatches", async () => {
    const sample = await fixture();
    writeFileSync(sample.input.archivePath, "tampered");
    await expect(verifyComponent(sample.input)).rejects.toThrow(
      /archive (size|SHA-256) mismatch/
    );
  });

  it("verifies extracted required-file hashes and rejects links or corruption", async () => {
    const sample = await fixture();
    const manifest = fixtureManifest(sample.input.manifestBytes);
    mkdirSync(resolve(sample.root, "nested"));
    writeFileSync(resolve(sample.root, "nested/file.js"), "nested");
    manifest.files = [
      ...manifest.files,
      { path: "nested/file.js", sha256: digest(Buffer.from("nested")) }
    ];
    manifest.requiredFiles = [...manifest.requiredFiles, "nested/file.js"];
    await expect(
      verifyExtractedComponent(sample.root, manifest)
    ).resolves.toBeUndefined();
    writeFileSync(resolve(sample.root, "entry.js"), "corrupt");
    await expect(
      verifyExtractedComponent(sample.root, manifest)
    ).rejects.toThrow("component file hash mismatch");
    unlinkSync(resolve(sample.root, "entry.js"));
    symlinkSync("/etc/passwd", resolve(sample.root, "entry.js"));
    await expect(
      verifyExtractedComponent(sample.root, manifest)
    ).rejects.toThrow("component files must not contain links");
  });

  it("rejects extracted hard links, extra files, and missing files", async () => {
    const sample = await fixture();
    const manifest = fixtureManifest(sample.input.manifestBytes);
    const extra = resolve(sample.root, "extra.js");
    linkSync(resolve(sample.root, "entry.js"), extra);
    await expect(
      verifyExtractedComponent(sample.root, manifest)
    ).rejects.toThrow(
      "component files must not contain links or special files"
    );
    unlinkSync(extra);
    writeFileSync(extra, "extra");
    await expect(
      verifyExtractedComponent(sample.root, manifest)
    ).rejects.toThrow("component file hash mismatch: extra.js");
    unlinkSync(extra);
    unlinkSync(resolve(sample.root, "entry.js"));
    await expect(
      verifyExtractedComponent(sample.root, manifest)
    ).rejects.toThrow(
      "required component file is missing or incomplete: entry.js"
    );
  });

  it("rejects extracted individual and aggregate byte limits", async () => {
    const sample = await fixture();
    const manifest = fixtureManifest(sample.input.manifestBytes);
    const oversized = resolve(sample.root, "oversized.js");
    writeFileSync(oversized, "");
    truncateSync(oversized, 1024 * 1024 * 1024 + 1);
    await expect(
      verifyExtractedComponent(sample.root, manifest)
    ).rejects.toThrow("component file exceeds individual file limit");
    unlinkSync(oversized);
  });

  it("rejects aggregate extracted bytes across individually valid files", async () => {
    const sample = await fixture();
    const manifest = fixtureManifest(sample.input.manifestBytes);
    writeFileSync(resolve(sample.root, "second.js"), "12345");
    manifest.files = [
      ...manifest.files,
      { path: "second.js", sha256: digest(Buffer.from("12345")) }
    ];
    await expect(
      verifyExtractedComponentWithTestSeams(sample.root, manifest, {
        limits: { maxFileBytes: 10, maxExpandedBytes: 14 }
      })
    ).rejects.toThrow("component tree exceeds expanded size limit");
  });

  it("rejects extracted file and directory entry count limits", async () => {
    const sample = await fixture();
    const manifest = fixtureManifest(sample.input.manifestBytes);
    writeFileSync(resolve(sample.root, "second.js"), "x");
    manifest.files = [
      ...manifest.files,
      { path: "second.js", sha256: digest(Buffer.from("x")) }
    ];
    await expect(
      verifyExtractedComponentWithTestSeams(sample.root, manifest, {
        limits: { maxEntries: 1 }
      })
    ).rejects.toThrow("component tree exceeds entry count limit");
    await expect(
      verifyExtractedComponentWithTestSeams(sample.root, manifest, {
        limits: { maxFiles: 1 }
      })
    ).rejects.toThrow("component tree exceeds file count limit");

    mkdirSync(resolve(sample.root, "nested"));
    await expect(
      verifyExtractedComponentWithTestSeams(sample.root, manifest, {
        limits: { maxDirectories: 0 }
      })
    ).rejects.toThrow("component tree exceeds directory count limit");
  });

  it("rejects extracted trees exceeding directory depth limit", async () => {
    const sample = await fixture();
    const manifest = fixtureManifest(sample.input.manifestBytes);
    let nested = sample.root;
    for (let index = 0; index < 129; index++) {
      nested = resolve(nested, "d");
      mkdirSync(nested);
    }
    await expect(
      verifyExtractedComponent(sample.root, manifest)
    ).rejects.toThrow("component tree exceeds directory depth limit");
  });

  it.each([
    ["traversal", "../escape", "0", "component archive path is unsafe"],
    ["absolute path", "/escape", "0", "component archive path is unsafe"],
    ["hard link", "entry.js", "1", "hard links"],
    ["symbolic link", "entry.js", "2", "symbolic links"],
    ["special entry", "entry.js", "3", "unsupported component tar entry type"]
  ])("rejects archive %s", async (_name, path, type, reason) => {
    const sample = await componentFixture({}, [{ path, type }]);
    fixtures.push(sample);
    await expect(verifyComponent(sample.input)).rejects.toThrow(reason);
  });

  it("rejects file path conflicts that cannot be extracted", async () => {
    const sample = await componentFixture({}, [
      { path: "entry.js" },
      { path: "entry.js/child" }
    ]);
    fixtures.push(sample);
    await expect(verifyComponent(sample.input)).rejects.toThrow(
      "component archive file path conflict: entry.js"
    );
  });

  it("rejects a persistent file replacement before no-follow open", async () => {
    const sample = await fixture();
    const file = resolve(sample.root, "entry.js");
    const moved = resolve(sample.root, "moved.js");
    let replaced = false;
    await expect(
      verifyExtractedComponentWithTestSeams(
        sample.root,
        fixtureManifest(sample.input.manifestBytes),
        {
          beforeOpenFile(path) {
            if (path !== file || replaced) return;
            replaced = true;
            renameSync(path, moved);
            writeFileSync(path, "replacement");
          }
        }
      )
    ).rejects.toThrow("component file changed during verification");
    expect(replaced).toBe(true);
  });

  it("rejects a persistent directory replacement during traversal", async () => {
    const sample = await fixture();
    const nested = resolve(sample.root, "nested");
    mkdirSync(nested);
    writeFileSync(resolve(nested, "entry.js"), "nested");
    const moved = resolve(sample.root, "moved");
    let replaced = false;
    await expect(
      verifyExtractedComponentWithTestSeams(
        sample.root,
        fixtureManifest(sample.input.manifestBytes),
        {
          beforeReadDirectory(path) {
            if (path !== nested || replaced) return;
            replaced = true;
            renameSync(path, moved);
            mkdirSync(path);
          }
        }
      )
    ).rejects.toThrow(
      "component directory ancestry changed during verification"
    );
    expect(replaced).toBe(true);
  });

  it.each([
    [
      "missing two-block terminator",
      { terminatorBlocks: 0 },
      "missing tar terminator"
    ],
    ["single zero record", { terminatorBlocks: 1 }, "missing tar terminator"],
    [
      "archive concatenation",
      { tail: Buffer.alloc(512, 1) },
      "data after tar terminator"
    ],
    ["partial block tail", { tail: Buffer.from([1]) }, "partial tar block"]
  ])("rejects %s", async (_name, options, reason) => {
    const sample = await componentFixture({}, undefined, options);
    fixtures.push(sample);
    await expect(verifyComponent(sample.input)).rejects.toThrow(reason);
  });

  it("rejects duplicate archive paths", async () => {
    const sample = await componentFixture({}, [
      { path: "entry.js" },
      { path: "entry.js" }
    ]);
    fixtures.push(sample);
    await expect(verifyComponent(sample.input)).rejects.toThrow(
      "duplicate component archive path"
    );
  });

  it("rejects duplicate and unsafe manifest file paths", async () => {
    const sample = await componentFixture({
      files: [{ path: "../escape", sha256: "0".repeat(64) }]
    });
    fixtures.push(sample);
    await expect(verifyComponent(sample.input)).rejects.toThrow(
      "component file path is unsafe"
    );
    const duplicate = await componentFixture({
      files: [
        { path: "entry.js", sha256: "0".repeat(64) },
        { path: "entry.js", sha256: "0".repeat(64) }
      ]
    });
    fixtures.push(duplicate);
    await expect(verifyComponent(duplicate.input)).rejects.toThrow(
      "component file inventory is invalid or duplicate"
    );
  });

  it("rejects malformed numeric glibc versions instead of passing NaN comparisons", async () => {
    const linux = await componentFixture({
      target: {
        platform: "linux",
        architecture: "x64",
        libc: { family: "glibc", minimumVersion: "2.28.1" }
      }
    });
    fixtures.push(linux);
    for (const libcVersion of [
      "2.28.0",
      "2.28.1.0",
      "2.28.x",
      "2.28.1-evil",
      "02.28.1",
      "2.028.1"
    ]) {
      await expect(
        verifyComponent({
          ...linux.input,
          runtime: { ...linux.input.runtime, libcVersion }
        })
      ).rejects.toThrow("runtime libc version is incompatible");
    }
    await expect(
      verifyComponent({
        ...linux.input,
        runtime: { ...linux.input.runtime, libcVersion: "2.28.2" }
      })
    ).resolves.toBeDefined();
  });

  it("checks glibc minimum and unsupported target", async () => {
    const linux = await componentFixture({
      target: {
        platform: "linux",
        architecture: "x64",
        libc: { family: "glibc", minimumVersion: "2.28" }
      }
    });
    fixtures.push(linux);
    await expect(
      verifyComponent({
        ...linux.input,
        runtime: { ...linux.input.runtime, libcVersion: "2.17" }
      })
    ).rejects.toThrow("runtime libc version is incompatible");
    await expect(
      verifyComponent({
        ...linux.input,
        runtime: { ...linux.input.runtime, libcVersion: "invalid" }
      })
    ).rejects.toThrow("runtime libc version is incompatible");
    const unsupported = await fixture();
    const unsupportedManifest = fixtureManifest(
      unsupported.input.manifestBytes
    );
    const unsupportedBytes = Buffer.from(
      JSON.stringify({
        ...unsupportedManifest,
        target: { platform: "windows", architecture: "arm64" }
      }),
      "utf8"
    );
    await expect(
      verifyComponent({
        ...unsupported.input,
        manifestBytes: unsupportedBytes
      })
    ).rejects.toThrow("unsupported component target");
  });

  it("interoperates with canonical JS package builder and catalog pins", async () => {
    const sample = await fixture();
    const original = fixtureManifest(sample.input.manifestBytes);
    const manifest = buildComponentManifest({
      componentRoot: sample.root,
      archivePath: sample.input.archivePath,
      component: original.component,
      productVersion: original.productVersion,
      target: original.target,
      runtimes: original.runtimes,
      requiredFiles: original.requiredFiles
    });
    const manifestBytes = releaseManifestBytes(manifest);
    const manifestCatalog: ManifestPinCatalog = {
      schemaVersion: 1,
      productVersion: manifest.productVersion,
      entries: [
        {
          component: manifest.component,
          target: manifest.target,
          manifestSha256: digest(manifestBytes)
        }
      ]
    };
    await expect(
      verifyComponent({ ...sample.input, manifestBytes, manifestCatalog })
    ).resolves.toEqual(manifest);
  });

  it("exposes archive digest as pinned metadata", async () => {
    const sample = await fixture();
    const actual = digest(
      await import("node:fs").then(({ readFileSync }) =>
        readFileSync(sample.input.archivePath)
      )
    );
    expect(fixtureManifest(sample.input.manifestBytes).archive.sha256).toBe(
      actual
    );
  });
});
