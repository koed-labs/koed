import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import ts from "typescript";
import { bundleControlPlane } from "./control-plane-bundle.mjs";
import { resolve } from "node:path";
import { writeDeterministicTarGz } from "./deterministic-tar-gzip.mjs";
import { createPackageReleaseIdentity } from "./package-release-identity.mjs";
import { canonicalComponentManifestBytes } from "./koed-server-package-lib.mjs";
import { buildComponentManifestCatalog } from "./component-manifest-catalog.mjs";
import { buildComponentReleaseSet } from "./component-release-lib.mjs";
import {
  setupCandidate as setup,
  addDesktopFixture,
  refreshCandidatePackage,
  hash
} from "./test-utils/release-candidate-fixture.mjs";
import { writeLinuxDesktopEvidence } from "./linux-desktop-build-evidence.mjs";
import { writeLinuxDesktopReleaseChecksum } from "./desktop-release-checksum.mjs";
import * as officialCandidate from "./release-candidate-verification.mjs";

const candidate = {
  ...officialCandidate,
  verifyReleaseCandidate: (input, readers) =>
    officialCandidate.verifyReleaseCandidate(input, readers, {
      allowLegacyNativeCatalog: true
    })
};

test("asset stream enforces actual size, private mode and cleans partial files", async () => {
  mkdirSync("scratch", { recursive: true });
  const root = mkdtempSync(resolve("scratch/asset-stream-test-"));
  const path = resolve(root, "asset");
  try {
    await candidate.writeCandidateAsset(
      (async function* () {
        yield Buffer.from("ab");
        yield Buffer.from("cd");
      })(),
      path,
      4
    );
    assert.equal(readFileSync(path, "utf8"), "abcd");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    rmSync(path);
    await assert.rejects(
      candidate.writeCandidateAsset(
        (async function* () {
          yield Buffer.from("ab");
          yield Buffer.from("cde");
        })(),
        path,
        4
      ),
      /size limit/
    );
    assert.equal(existsSync(path), false);
    await assert.rejects(
      candidate.writeCandidateAsset(
        (async function* () {
          yield Buffer.from("a");
          throw new Error("stream failed");
        })(),
        path,
        4
      ),
      /stream failed/
    );
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("asset stream is cancelled when destination cannot be created", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    cancel() {
      cancelled = true;
    }
  });
  await assert.rejects(
    candidate.writeCandidateAsset(stream, "scratch/missing-dir/asset"),
    /ENOENT/
  );
  assert.equal(cancelled, true);
});

const rehash = (f) => {
  f.expected.assets = [...f.contents].map(([name, bytes]) => ({
    name,
    sha256: hash(bytes)
  }));
};
const recatalog = (f) => {
  f.contents.set(
    "component-manifest-hashes.json",
    canonicalComponentManifestBytes(
      buildComponentManifestCatalog({
        version: "1.2.3",
        manifests: [...f.contents]
          .filter(([name]) => name.endsWith(".manifest.json"))
          .map(([, bytes]) => bytes)
      })
    )
  );
  rehash(f);
};

test("official candidate requires the installer rendered from the reviewed template", async () => {
  for (const mutate of [
    (f, asset) => {
      const bytes = Buffer.from("#!/bin/sh\necho substituted\n");
      f.contents.set(asset.name, bytes);
      asset.sha256 = officialCandidate.sha256(bytes);
    },
    (f, asset) => {
      f.contents.delete(asset.name);
      f.expected.assets.splice(f.expected.assets.indexOf(asset), 1);
      f.release.assets = f.release.assets.filter((a) => a.name !== asset.name);
    }
  ]) {
    const f = await setup({ native: true });
    try {
      const asset = f.expected.assets.find(
        (a) => a.name === "install-koed-server.sh"
      );
      assert.ok(asset);
      mutate(f, asset);
      await assert.rejects(
        officialCandidate.verifyReleaseCandidate(f.input, f.readers),
        /Server installer differs/
      );
    } finally {
      f.cleanup();
    }
  }
});

test("official candidate verifies frozen inventory against actual macOS archive bytes", async () => {
  const f = await setup({ native: true });
  const forged = await setup({ native: true, nativeArchivePayload: "evil" });
  try {
    assert.equal(
      (await officialCandidate.verifyReleaseCandidate(f.input, f.readers)).kind,
      "verified-release-candidate"
    );
    await assert.rejects(
      officialCandidate.verifyReleaseCandidate(forged.input, forged.readers)
    );
  } finally {
    f.cleanup();
    forged.cleanup();
  }
});

test("paired Mac promotion verifies each archive against its own frozen evidence", async (t) => {
  const f = await setup({ native: true, mlx: {} });
  t.after(f.cleanup);
  const requested = [];
  const read = f.readers.getArtifactArchive;
  f.readers.getArtifactArchive = (repo, id) => {
    requested.push(id);
    return read(repo, id);
  };
  const verify = () =>
    officialCandidate.verifyReleaseCandidate(f.input, f.readers);
  assert.equal((await verify()).kind, "verified-release-candidate");
  assert.deepEqual(requested, [4, 5]);
  const pin = JSON.parse(f.contents.get("native-runtime-catalog.json")).macos
    .mlx.core;
  const archive = pin.url.split("/").at(-1);
  const name = archive + ".sha256";
  const wrong = Buffer.from(`${"0".repeat(64)}  ${archive}\n`);
  const checksumAsset = f.expected.assets.find((asset) => asset.name === name);
  f.expected.assets = f.expected.assets.filter(
    (asset) => asset !== checksumAsset
  );
  const releaseAsset = f.release.assets.find((asset) => asset.name === name);
  f.release.assets = f.release.assets.filter((asset) => asset !== releaseAsset);
  await assert.rejects(verify(), /Missing macOS archive checksum/);
  f.contents.set(name, wrong);
  f.expected.assets.push({ name, sha256: hash(wrong) });
  f.release.assets.push(releaseAsset);
  await assert.rejects(verify(), /checksum conflicts/);
  const checksum = Buffer.from(`${pin.sha256}  ${archive}\n`);
  f.contents.set(name, checksum);
  f.expected.assets.at(-1).sha256 = hash(checksum);
  f.readers.getArtifactArchive = (repo) => read(repo, 4);
  await assert.rejects(verify(), /digest/i);
  f.expected.artifacts = f.expected.artifacts.filter(({ id }) => id !== 5);
  await assert.rejects(verify(), /frozen macOS artifact/);
});

test("paired Mac promotion rejects a substituted MLX binary or inconsistent shader pin", async (t) => {
  for (const [mlx, reason] of [
    [{ archivePayload: "other" }, /hash|digest|content|payload/i],
    [{ shaderSha256: hash("wrong") }, /shader differs/]
  ]) {
    const f = await setup({ native: true, mlx });
    t.after(f.cleanup);
    await assert.rejects(
      officialCandidate.verifyReleaseCandidate(f.input, f.readers),
      reason
    );
  }
});

test("Mac promotion rejects MLX assets absent from the packaged catalog", async (t) => {
  const f = await setup({ native: true });
  t.after(f.cleanup);
  for (const name of [
    "native-core-manifest-mlx-macos-arm64.json",
    `koed-native-core-${"a".repeat(64)}-macos-arm64.tar.gz`
  ]) {
    const bytes = Buffer.from("unlisted");
    f.contents.set(name, bytes);
    f.expected.assets.push({ name, sha256: hash(bytes) });
    f.release.assets.push({ id: 1000, name });
    await assert.rejects(
      officialCandidate.verifyReleaseCandidate(f.input, f.readers),
      /Unlisted macOS native asset/
    );
    f.contents.delete(name);
    f.expected.assets.pop();
    f.release.assets.pop();
  }
});

test("official candidate fails closed for missing, expired, substituted, or corrupted private evidence", async () => {
  for (const kind of ["missing", "expired", "id", "run", "digest", "bytes"]) {
    const f = await setup({ native: true });
    try {
      if (kind === "missing")
        f.expected.artifacts = f.expected.artifacts.filter((a) => a.id !== 4);
      else if (kind === "bytes")
        f.readers.getArtifactArchive = async () =>
          (async function* () {
            yield Buffer.from("wrong zip");
          })();
      else {
        const getArtifact = f.readers.getArtifact;
        f.readers.getArtifact = async (...args) => {
          const artifact = await getArtifact(...args);
          if (args[1] === 4) {
            if (kind === "expired") artifact.expired = true;
            if (kind === "id") artifact.id = 5;
            if (kind === "run") artifact.workflow_run.id = 43;
            if (kind === "digest") artifact.digest = `sha256:${"0".repeat(64)}`;
          }
          return artifact;
        };
      }
      await assert.rejects(
        officialCandidate.verifyReleaseCandidate(f.input, f.readers),
        /artifact|digest/i,
        kind
      );
    } finally {
      f.cleanup();
    }
  }
});

test("official candidate rejects coherently pinned archive with unapproved actual payload", async () => {
  const f = await setup({ native: true, nativeArchivePayload: "evil" });
  try {
    await assert.rejects(
      officialCandidate.verifyReleaseCandidate(f.input, f.readers),
      /hash|digest|content|payload/i
    );
  } finally {
    f.cleanup();
  }
});

test("published-byte recheck requires explicit trusted verifier option", async () => {
  const f = await setup({ native: true });
  try {
    f.release.draft = false;
    await assert.rejects(
      officialCandidate.verifyReleaseCandidate(f.input, f.readers),
      /draft identity/
    );
    assert.equal(
      (
        await officialCandidate.verifyReleaseCandidate(f.input, f.readers, {
          expectPublished: true
        })
      ).kind,
      "verified-release-candidate"
    );
  } finally {
    f.cleanup();
  }
});

test("official candidate rejects a null native catalog even when candidate requests legacy policy", async () => {
  const f = await setup();
  const donor = await setup({ native: true });
  try {
    f.expected.artifacts.push(
      donor.expected.artifacts.find((artifact) => artifact.id === 4)
    );
    const getArtifact = f.readers.getArtifact;
    f.readers.getArtifact = (repo, id) =>
      id === 4 ? donor.readers.getArtifact(repo, id) : getArtifact(repo, id);
    f.input.allowLegacyNativeCatalog = true;
    await assert.rejects(
      officialCandidate.verifyReleaseCandidate(f.input, f.readers),
      /native.*catalog/i
    );
  } finally {
    f.cleanup();
    donor.cleanup();
  }
});

test("pin-only candidate verifies real npm/Desktop inventories without executing candidate or signer/mutators", async () => {
  const f = await setup({ desktop: true });
  try {
    const result = await candidate.verifyReleaseCandidate(f.input, f.readers);
    assert.equal(result.kind, "verified-release-candidate");
    assert.equal(result.components, 5);
    assert.equal(result.npm.integrity, f.identity.npm.integrity);
    assert.equal(result.repository, "org/repo");
    assert.equal(result.desktop.catalogVerified, true);
  } finally {
    f.cleanup();
  }
});

const linuxImage = "Koed-1.2.3-x86_64.AppImage";
const linuxChecksum = "koed-desktop-linux-x64.sha256";
const linuxEvidence = "koed-desktop-linux-x64.evidence.json";
const linuxIdentity = () => ({
  asset: linuxImage,
  checksum: linuxChecksum,
  evidence: linuxEvidence,
  asarEntry: "resources/app.asar"
});
const linuxArtifact = {
  id: 4,
  name: "koed-desktop-linux-final-assets",
  digest: `sha256:${"c".repeat(64)}`
};

// Produces evidence with the real build-side writer. The stand-in AppImage is a
// script honouring --appimage-extract by copying the Desktop fixture ASAR.
const addLinuxCandidate = async (f) => {
  const asar = resolve(f.root, "desktop/Koed.app/Contents/Resources/app.asar");
  const release = mkdtempSync(resolve(f.root, "linux-release-"));
  writeFileSync(
    resolve(release, linuxImage),
    `#!/bin/sh\nset -e\nmkdir -p squashfs-root/resources\ncp '${asar}' squashfs-root/resources/app.asar\n`,
    { mode: 0o755 }
  );
  writeLinuxDesktopReleaseChecksum({
    releaseVersion: "1.2.3",
    releaseDirectory: release
  });
  const catalogPath = resolve(release, "catalog.json");
  writeFileSync(catalogPath, f.contents.get("component-manifest-hashes.json"));
  await writeLinuxDesktopEvidence({
    releaseDirectory: release,
    catalogPath,
    version: "1.2.3",
    repository: "org/repo",
    commit: f.expected.commit,
    runId: 42,
    runAttempt: 1
  });
  for (const name of [linuxImage, linuxChecksum, linuxEvidence]) {
    f.contents.set(name, readFileSync(resolve(release, name)));
    f.release.assets.push({ id: 100 + f.release.assets.length, name });
  }
  rehash(f);
  f.expected.linuxDesktop = linuxIdentity();
  f.expected.artifacts.push({ ...linuxArtifact });
  const getArtifact = f.readers.getArtifact;
  f.readers.getArtifact = async (repo, id) =>
    id === linuxArtifact.id
      ? {
          ...linuxArtifact,
          expired: false,
          workflow_run: { id: 42, head_sha: f.expected.commit }
        }
      : getArtifact(repo, id);
};
const rewriteEvidence = (f, change) => {
  const evidence = JSON.parse(f.contents.get(linuxEvidence).toString("utf8"));
  change(evidence);
  f.contents.set(linuxEvidence, Buffer.from(JSON.stringify(evidence)));
  rehash(f);
};

test("protected Linux Desktop identity must bind exact assets and retained artifact", async () => {
  const f = await setup();
  try {
    f.expected.linuxDesktop = linuxIdentity();
    assert.throws(
      () => candidate.validateReviewedBuildIdentity(f.expected),
      /Linux Desktop identity/
    );
    f.expected.assets.push(
      { name: linuxImage, sha256: "a".repeat(64) },
      { name: linuxChecksum, sha256: "b".repeat(64) },
      { name: linuxEvidence, sha256: "e".repeat(64) }
    );
    assert.throws(
      () => candidate.validateReviewedBuildIdentity(f.expected),
      /Linux Desktop identity/
    );
    f.expected.artifacts.push({ ...linuxArtifact });
    assert.doesNotThrow(() =>
      candidate.validateReviewedBuildIdentity(f.expected)
    );
    for (const [field, value] of [
      ["asset", "Koed-1.2.4-x86_64.AppImage"],
      ["checksum", "other.sha256"],
      ["evidence", "other.json"],
      ["asarEntry", "../resources/app.asar"]
    ]) {
      const original = f.expected.linuxDesktop[field];
      f.expected.linuxDesktop[field] = value;
      assert.throws(
        () => candidate.validateReviewedBuildIdentity(f.expected),
        /Linux Desktop identity/
      );
      f.expected.linuxDesktop[field] = original;
    }
    f.expected.assets = f.expected.assets.filter(
      (a) => a.name !== linuxEvidence
    );
    assert.throws(
      () => candidate.validateReviewedBuildIdentity(f.expected),
      /Linux Desktop identity/
    );
    f.expected.assets.push({ name: linuxEvidence, sha256: "e".repeat(64) });
    f.expected.artifacts.push({ ...linuxArtifact, id: 5 });
    assert.throws(
      () => candidate.validateReviewedBuildIdentity(f.expected),
      /Linux Desktop identity/
    );
  } finally {
    f.cleanup();
  }
});

test("candidate with reviewed Linux build evidence verifies without executing the AppImage", async () => {
  const f = await setup({ desktop: true });
  try {
    await addLinuxCandidate(f);
    const result = await candidate.verifyReleaseCandidate(f.input, f.readers);
    assert.equal(result.desktop.catalogVerified, true);
    assert.equal(result.linuxDesktop.asset, linuxImage);
    assert.equal(result.linuxDesktop.catalogVerified, true);
    assert.equal(result.linuxDesktop.trust, "reviewed-build-extraction");
    assert.equal(
      result.linuxDesktop.appImageSha256,
      hash(f.contents.get(linuxImage))
    );
    assert.equal(
      result.linuxDesktop.asarSha256,
      hash(
        readFileSync(
          resolve(f.root, "desktop/Koed.app/Contents/Resources/app.asar")
        )
      )
    );
  } finally {
    f.cleanup();
  }
});

for (const [name, damage, pattern] of [
  [
    "evidence for different AppImage bytes",
    (f) => rewriteEvidence(f, (e) => (e.appImage.sha256 = "f".repeat(64))),
    /AppImage bytes do not match/
  ],
  [
    "evidence from another commit",
    (f) => rewriteEvidence(f, (e) => (e.commit = "f".repeat(40))),
    /reviewed build identity mismatch/
  ],
  [
    "evidence from another run",
    (f) => rewriteEvidence(f, (e) => (e.runId = 43)),
    /reviewed build identity mismatch/
  ],
  [
    "evidence from a later attempt",
    (f) => rewriteEvidence(f, (e) => (e.runAttempt = 2)),
    /reviewed build identity mismatch/
  ],
  [
    "evidence for another version",
    (f) => rewriteEvidence(f, (e) => (e.version = "1.2.4")),
    /reviewed build identity mismatch/
  ],
  [
    "evidence for another catalog",
    (f) => rewriteEvidence(f, (e) => (e.catalogSha256 = "f".repeat(64))),
    /component catalog mismatch/
  ],
  [
    "evidence without catalog verification",
    (f) => rewriteEvidence(f, (e) => (e.catalogVerified = false)),
    /unverified catalog/
  ],
  [
    "evidence with unexpected fields",
    (f) => rewriteEvidence(f, (e) => (e.extra = true)),
    /unexpected shape/
  ],
  [
    "evidence with a different ASAR entry",
    (f) => rewriteEvidence(f, (e) => (e.asar.entry = "resources/other.asar")),
    /invalid ASAR identity/
  ],
  [
    "malformed evidence",
    (f) => {
      f.contents.set(linuxEvidence, Buffer.from("{"));
      rehash(f);
    },
    /not valid JSON/
  ],
  [
    "checksum naming different bytes",
    (f) => {
      f.contents.set(
        linuxChecksum,
        Buffer.from(`${"f".repeat(64)}  ${linuxImage}\n`)
      );
      rehash(f);
    },
    /checksum file does not match/
  ],
  [
    "AppImage altered after review",
    (f) => f.contents.set(linuxImage, Buffer.from("tampered")),
    /Candidate asset digest mismatch/
  ]
])
  test(`Linux candidate rejects ${name}`, async () => {
    const f = await setup({ desktop: true });
    try {
      await addLinuxCandidate(f);
      damage(f);
      await assert.rejects(
        candidate.verifyReleaseCandidate(f.input, f.readers),
        pattern
      );
    } finally {
      f.cleanup();
    }
  });

for (const asset of [linuxImage, linuxEvidence])
  test(`candidate with unreviewed ${asset} fails closed without Linux identity`, async () => {
    const f = await setup();
    try {
      f.contents.set(asset, Buffer.from("untrusted"));
      rehash(f);
      await assert.rejects(
        candidate.verifyReleaseCandidate(f.input, f.readers),
        /Unreviewed Linux Desktop asset/
      );
    } finally {
      f.cleanup();
    }
  });

test("candidate verification accepts current-attempt identity and rejects a stale attempt", async () => {
  const f = await setup();
  try {
    const getWorkflowRun = f.readers.getWorkflowRun;
    f.expected.runAttempt = 2;
    f.input.runAttempt = 2;
    f.readers.getWorkflowRun = async (...args) => ({
      ...(await getWorkflowRun(...args)),
      run_attempt: 2
    });

    const result = await candidate.verifyReleaseCandidate(f.input, f.readers);
    assert.equal(result.runAttempt, 2);

    f.input.runAttempt = 1;
    await assert.rejects(
      candidate.verifyReleaseCandidate(f.input, f.readers),
      /Protected candidate identity mismatch: runAttempt/
    );
  } finally {
    f.cleanup();
  }
});

for (const field of [
  "repository",
  "commit",
  "runId",
  "runAttempt",
  "version"
]) {
  test(`protected ${field} disagreement rejects candidate`, async () => {
    const f = await setup();
    try {
      f.input[field] = typeof f.input[field] === "number" ? 99 : "wrong";
      await assert.rejects(
        candidate.verifyReleaseCandidate(f.input, f.readers),
        /identity|version/i
      );
    } finally {
      f.cleanup();
    }
  });
}
for (const damage of [
  "missing",
  "duplicate",
  "bytes",
  "substitution",
  "registry",
  "artifact",
  "changed-input",
  "latest",
  "prerelease",
  "missing-prerelease",
  "run-origin"
]) {
  test(`${damage} rejects before any mutation capability exists`, async () => {
    const f = await setup();
    try {
      if (damage === "missing") f.release.assets.shift();
      if (damage === "duplicate") f.release.assets.push(f.release.assets[0]);
      if (damage === "bytes" || damage === "substitution") {
        for (const name of damage === "bytes"
          ? ["component-manifest-hashes.json"]
          : f.contents.keys())
          f.contents.set(name, Buffer.from("substituted"));
      }
      if (damage === "registry")
        f.readers.getRegistryVersion = async () => ({
          name: "@koed-labs/server",
          version: "1.2.3",
          dist: { integrity: "sha512-d3Jvbmc=" }
        });
      if (damage === "artifact")
        f.readers.getArtifact = async () => ({ expired: true });
      if (damage === "latest")
        f.readers.getRegistryVersion = async (_name, version) =>
          version === "latest" ? { version: "9.0.0" } : null;
      if (damage === "prerelease") f.release.prerelease = true;
      if (damage === "missing-prerelease") delete f.release.prerelease;
      if (damage === "run-origin")
        f.readers.getWorkflowRun = async () => ({
          id: 42,
          run_attempt: 2,
          head_sha: "f".repeat(40)
        });
      if (damage === "changed-input") {
        const original = f.readers.getWorkflowRun;
        f.readers.getWorkflowRun = async () => {
          f.expected.assets[0].sha256 = "c".repeat(64);
          return original();
        };
      }
      await assert.rejects(
        candidate.verifyReleaseCandidate(f.input, f.readers),
        /asset|digest|identity|registry|artifact|changed|downgrade/i
      );
    } finally {
      f.cleanup();
    }
  });
}

const preparePrereleaseAssets = (f, version) => {
  const manifests = [...f.contents]
    .filter(([name]) => name.endsWith(".manifest.json"))
    .map(([, bytes]) => JSON.parse(bytes));
  f.contents.clear();
  for (const manifest of manifests.filter((m) => m.component === "base"))
    buildComponentReleaseSet({
      componentsRoot: resolve(f.root, "components"),
      outDir: f.assetsDir,
      version,
      target: manifest.target,
      runtimes: manifest.runtimes,
      requiredFiles: { base: ["main.js"], privacy: ["main.js"] }
    });
  for (const name of readdirSync(f.assetsDir))
    if (name.includes(version))
      f.contents.set(name, readFileSync(resolve(f.assetsDir, name)));
  const catalog = buildComponentManifestCatalog({
    version,
    manifests: [...f.contents]
      .filter(([name]) => name.endsWith(".manifest.json"))
      .map(([, bytes]) => bytes)
  });
  f.contents.set(
    "component-manifest-hashes.json",
    canonicalComponentManifestBytes(catalog)
  );
  const packagePath = resolve(f.packageRoot, "package.json");
  const manifest = JSON.parse(readFileSync(packagePath));
  manifest.version = version;
  writeFileSync(packagePath, JSON.stringify(manifest));
  const entry = resolve(f.packageRoot, "vendor/control-plane.js");
  writeFileSync(
    entry,
    readFileSync(entry, "utf8").replace(
      JSON.stringify(f.catalog),
      JSON.stringify(catalog)
    )
  );
};

test("verifier blocks latest downgrade between hyphenated prereleases", async () => {
  const f = await setup();
  const version = "1.2.3-rc-1";
  try {
    preparePrereleaseAssets(f, version);
    f.input.version = f.expected.version = version;
    f.release.tag_name = `v${version}`;
    const tarball = resolve(f.assetsDir, "koed-labs-server.tgz");
    writeDeterministicTarGz({
      sourceDir: f.packageRoot,
      tarPath: tarball,
      rootName: "package"
    });
    const identity = createPackageReleaseIdentity({
      packageRoot: f.packageRoot,
      tarball,
      version
    });
    f.expected.npm = identity.npm;
    f.contents.set("koed-labs-server.tgz", readFileSync(tarball));
    f.contents.set(
      "koed-labs-server-release-identity.json",
      Buffer.from(JSON.stringify(identity))
    );
    f.release.assets = [...f.contents.keys()].map((name, i) => ({
      id: i + 10,
      name
    }));
    rehash(f);
    f.readers.getRegistryVersion = async (_name, tag) =>
      tag === "latest" ? { version: "1.2.3-rc-2" } : null;
    await assert.rejects(
      candidate.verifyReleaseCandidate(f.input, f.readers),
      /Refusing npm latest downgrade/
    );
  } finally {
    f.cleanup();
  }
});

test("coherent valid catalog/manifest/archive/npm substitution cannot replace reviewed build", async () => {
  const reviewed = await setup();
  const substitute = await setup({
    payload: "export const substituted = true;\n"
  });
  try {
    assert.equal(
      (
        await candidate.verifyReleaseCandidate(
          substitute.input,
          substitute.readers
        )
      ).kind,
      "verified-release-candidate"
    );
    reviewed.contents.clear();
    for (const [name, bytes] of substitute.contents)
      reviewed.contents.set(name, bytes);
    await assert.rejects(
      candidate.verifyReleaseCandidate(reviewed.input, reviewed.readers),
      /digest mismatch/
    );
  } finally {
    reviewed.cleanup();
    substitute.cleanup();
  }
});

test("rehashed archive with wrong inventory still rejects", async () => {
  const f = await setup();
  try {
    const name = "koed-base-1.2.3-linux-x64.tar.gz";
    writeFileSync(resolve(f.root, "components/base/main.js"), "tampered\n");
    writeDeterministicTarGz({
      sourceDir: resolve(f.root, "components/base"),
      tarPath: resolve(f.assetsDir, name)
    });
    f.contents.set(name, readFileSync(resolve(f.assetsDir, name)));
    const manifest = JSON.parse(f.contents.get(`${name}.manifest.json`));
    manifest.archive.sha256 = hash(f.contents.get(name));
    manifest.archive.bytes = f.contents.get(name).length;
    f.contents.set(
      `${name}.manifest.json`,
      canonicalComponentManifestBytes(manifest)
    );
    recatalog(f);
    await assert.rejects(
      candidate.verifyReleaseCandidate(f.input, f.readers),
      /file hash mismatch/
    );
  } finally {
    f.cleanup();
  }
});

for (const damage of ["version", "libc", "tuple", "missing-tuple"])
  test(`rehashed ${damage} cannot bypass tuple validation`, async () => {
    const f = await setup();
    try {
      const name = "koed-base-1.2.3-linux-x64.tar.gz.manifest.json";
      const manifest = JSON.parse(f.contents.get(name));
      if (damage === "version") manifest.productVersion = "2.0.0";
      if (damage === "libc") manifest.target.libc.minimumVersion = "2.36";
      if (damage === "tuple") manifest.component = "privacy";
      if (damage === "missing-tuple") {
        f.contents.delete(name);
        f.release.assets = f.release.assets.filter((a) => a.name !== name);
      } else f.contents.set(name, canonicalComponentManifestBytes(manifest));
      rehash(f);
      await assert.rejects(
        candidate.verifyReleaseCandidate(f.input, f.readers),
        /catalog|manifest|target|component/i
      );
    } finally {
      f.cleanup();
    }
  });

for (const damage of [
  "pins",
  "name",
  "bin",
  "inventory",
  "sri",
  "disconnected-cli",
  "disconnected-consumer",
  "uncalled-consumer",
  "comma-consumer",
  "spread-consumer",
  "reference-consumer",
  "alias-admission",
  "computed-override",
  "shorthand-override"
])
  test(`actual npm ${damage} mismatch rejects even with rehashed tarball`, async () => {
    const f = await setup();
    try {
      if (damage === "pins")
        writeFileSync(
          resolve(f.packageRoot, "vendor/control-plane.js"),
          "export const productionComponentManifestCatalog = null;"
        );
      if (damage === "disconnected-cli") {
        writeFileSync(
          resolve(f.packageRoot, "bin/koed.js"),
          "await import('../vendor/stale.js');"
        );
        writeFileSync(
          resolve(f.packageRoot, "vendor/stale.js"),
          "throw new Error('CANDIDATE_EXECUTED');"
        );
      }
      if (damage === "disconnected-consumer") {
        const path = resolve(f.packageRoot, "vendor/control-plane.js");
        writeFileSync(
          path,
          readFileSync(path, "utf8").replace(
            "validateManifestCatalog(productionComponentManifestCatalog)",
            "validateManifestCatalog(null)"
          )
        );
      }
      if (
        ["uncalled-consumer", "comma-consumer", "spread-consumer"].includes(
          damage
        )
      ) {
        const path = resolve(f.packageRoot, "vendor/control-plane.js");
        let source = readFileSync(path, "utf8");
        if (damage === "uncalled-consumer")
          source = source
            .replace(
              "export function runKoedServerCli(args) {",
              "export function runKoedServerCli(args) { return 0; function unused() {"
            )
            .replace(
              "export function shouldExitPackagedSupervisor",
              "} export function shouldExitPackagedSupervisor"
            );
        if (damage === "comma-consumer")
          source = source.replace(
            "manifestCatalog: catalog",
            "manifestCatalog: (catalog, null)"
          );
        if (damage === "spread-consumer")
          source = source.replace(
            "manifestCatalog: catalog",
            "manifestCatalog: catalog, ...{ manifestCatalog: null }"
          );
        writeFileSync(path, source);
      }
      if (
        [
          "reference-consumer",
          "alias-admission",
          "computed-override",
          "shorthand-override"
        ].includes(damage)
      ) {
        const path = resolve(f.packageRoot, "vendor/control-plane.js");
        let source = readFileSync(path, "utf8");
        if (damage === "reference-consumer")
          source =
            source.replace(
              "export function runKoedServerCli(args) {",
              "function connected(args) {"
            ) +
            " export function runKoedServerCli(args) { void connected; return 0; }";
        if (damage === "alias-admission")
          source =
            source.replace(
              "export function runKoedServerCli(args) {",
              "function connected(args) {"
            ) +
            " const admit = verifyComponent; export function runKoedServerCli(args) { connected(args); return admit({manifestCatalog: null}); }";
        if (damage === "computed-override")
          source = source.replace(
            "manifestCatalog: catalog",
            "manifestCatalog: catalog, ['manifestCatalog']: null"
          );
        if (damage === "shorthand-override")
          source = source
            .replace(
              "return verifyComponent",
              "const manifestCatalog = null; return verifyComponent"
            )
            .replace(
              "manifestCatalog: catalog",
              "manifestCatalog: catalog, manifestCatalog"
            );
        writeFileSync(path, source);
      }
      if (damage === "name" || damage === "bin") {
        const path = resolve(f.packageRoot, "package.json");
        const manifest = JSON.parse(readFileSync(path));
        if (damage === "name") manifest.name = "@attacker/server";
        else manifest.bin = { koed: "evil.js" };
        writeFileSync(path, JSON.stringify(manifest));
      }
      const tarball = resolve(f.assetsDir, "koed-labs-server.tgz");
      writeDeterministicTarGz({
        sourceDir: f.packageRoot,
        tarPath: tarball,
        rootName: "package"
      });
      const identity =
        damage === "name"
          ? structuredClone(f.identity)
          : createPackageReleaseIdentity({
              packageRoot: f.packageRoot,
              tarball,
              version: "1.2.3"
            });
      if (damage === "name") {
        const bytes = readFileSync(tarball);
        identity.npm.integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
        identity.npm.bytes = bytes.length;
      }
      if (damage === "inventory") identity.npm.inventorySha256 = "a".repeat(64);
      if (damage === "sri")
        identity.npm.integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
      f.expected.npm = identity.npm;
      f.readers.getRegistryVersion = async () => null;
      f.contents.set("koed-labs-server.tgz", readFileSync(tarball));
      f.contents.set(
        "koed-labs-server-release-identity.json",
        Buffer.from(JSON.stringify(identity))
      );
      rehash(f);
      await assert.rejects(
        candidate.verifyReleaseCandidate(f.input, f.readers),
        /catalog|npm|package/i
      );
    } finally {
      f.cleanup();
    }
  });

const rewriteGeneratedAdmissions = (fixture, rewrite) => {
  const vendor = resolve(fixture.packageRoot, "vendor");
  let count = 0;
  for (const name of readdirSync(vendor).filter((name) =>
    name.endsWith(".js")
  )) {
    const path = resolve(vendor, name);
    let text = readFileSync(path, "utf8");
    const source = ts.createSourceFile(
      path,
      text,
      ts.ScriptTarget.Latest,
      true
    );
    const edits = [];
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        /^verifyComponent(?:ManifestPin)?$/.test(node.expression.text) &&
        node.arguments[0]?.getText(source).includes("manifestCatalog: catalog")
      )
        edits.push({ start: node.getStart(source), end: node.end, node });
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (!edits.length) continue;
    const preambles = [];
    for (const { start, end, node } of edits.reverse()) {
      const replacement = rewrite(node, source, preambles.length);
      preambles.push(replacement.preamble ?? "");
      text =
        text.slice(0, start) +
        (replacement.expression ?? replacement) +
        text.slice(end);
    }
    count += edits.length;
    writeFileSync(path, preambles.join("\n") + "\n" + text);
  }
  assert.equal(count, 3, "mutate all real generated admission sites");
};

const damageGeneratedAdmission = (damage, node, source, index) => {
  const call = node.getText(source);
  const callee = node.expression.getText(source);
  const args = node.arguments[0].getText(source);
  const stale = args.replace(
    "manifestCatalog: catalog",
    "manifestCatalog: null"
  );
  if (damage === "dead-decoy-indirect")
    return `(false ? ${call} : [${callee}][0](${stale}))`;
  const alias = `admit${index}`;
  if (damage === "reassigned-alias")
    return {
      preamble: `let ${alias} = ${callee}; ${alias} = options => ${callee}({ manifestCatalog: null });`,
      expression: `${alias}(${args})`
    };
  if (damage === "writable-alias")
    return {
      preamble: `let ${alias} = ${callee};`,
      expression: `${alias}(${args})`
    };
  if (damage === "const-array-alias")
    return {
      preamble: `const ${alias} = [${callee}][0];`,
      expression: `(false ? ${call} : ${alias}(${stale}))`
    };
  return `(false ? ${call} : ${callee}.call(null, ${stale}))`;
};

const damagePackageScope = (f, damage) => {
  if (damage.startsWith("root-")) {
    const path = resolve(f.packageRoot, "package.json");
    const manifest = JSON.parse(readFileSync(path));
    if (damage === "root-untyped") delete manifest.type;
    else manifest.type = "commonjs";
    writeFileSync(path, JSON.stringify(manifest));
  }
  if (/^(bin|vendor)-/.test(damage)) {
    const dir = damage.split("-")[0];
    writeFileSync(
      resolve(f.packageRoot, dir, "package.json"),
      JSON.stringify(damage.endsWith("untyped") ? {} : { type: "commonjs" })
    );
  }
  if (damage === "nested-commonjs") {
    const dir = resolve(f.packageRoot, "vendor/nested");
    mkdirSync(dir);
    writeFileSync(resolve(dir, "package.json"), '{"type":"commonjs"}');
    writeFileSync(resolve(dir, "entry.js"), "export const value = 1;");
  }
};

for (const damage of [
  "dead-decoy-indirect",
  "reassigned-alias",
  "writable-alias",
  "const-array-alias",
  "call-dispatch",
  "root-commonjs",
  "root-untyped",
  "bin-commonjs",
  "vendor-commonjs",
  "vendor-untyped",
  "nested-commonjs",
  "valid-esm"
])
  test(`generated npm ${damage} full verifier ${damage === "valid-esm" ? "accepts" : "rejects"} without execution`, async () => {
    const f = await setup();
    try {
      await bundleControlPlane({
        repoRoot: resolve("."),
        vendorRoot: resolve(f.packageRoot, "vendor"),
        version: "1.2.3",
        catalog: f.catalog
      });
      if (
        [
          "dead-decoy-indirect",
          "reassigned-alias",
          "writable-alias",
          "const-array-alias",
          "call-dispatch"
        ].includes(damage)
      )
        rewriteGeneratedAdmissions(f, (node, source, index) =>
          damageGeneratedAdmission(damage, node, source, index)
        );
      damagePackageScope(f, damage);
      // Any accidental candidate execution fails even in the positive case.
      const entry = resolve(f.packageRoot, "vendor/control-plane.js");
      writeFileSync(
        entry,
        "throw new Error('CANDIDATE_EXECUTED');\n" + readFileSync(entry, "utf8")
      );
      refreshCandidatePackage(f);
      if (damage === "valid-esm")
        assert.equal(
          (await candidate.verifyReleaseCandidate(f.input, f.readers)).kind,
          "verified-release-candidate"
        );
      else
        await assert.rejects(
          candidate.verifyReleaseCandidate(f.input, f.readers),
          /npm package.*(?:binding|scope)/i
        );
    } finally {
      f.cleanup();
    }
  });

test("final Desktop ZIP must use the CLI’s reviewed native pins and MLX approvals", async (t) => {
  const f = await setup({ desktop: true, native: true, mlx: {} });
  t.after(f.cleanup);
  const verify = () =>
    officialCandidate.verifyReleaseCandidate(f.input, f.readers);
  const pack = async (nativeCatalog, nativeConsumer) => {
    const { asset } = await addDesktopFixture(f, {
      nativeCatalog,
      nativeConsumer
    });
    f.contents.set(asset, readFileSync(resolve(f.assetsDir, asset)));
    rehash(f);
  };
  assert.equal((await verify()).desktop.catalogVerified, true);
  await pack();
  await assert.rejects(verify(), /native-runtime-catalog/);
  const catalog = JSON.parse(f.contents.get("native-runtime-catalog.json"));
  const { core, mlx } = catalog.macos;
  const host = { cpu: "Apple M2", darwin: "25.6.0" };
  for (const change of [
    { freshInstall: { enabled: true, exclusions: [] } },
    { freshInstall: { enabled: false, exclusions: [host] } },
    { qualifiedHosts: [host] },
    {
      switches: [
        {
          ...host,
          sourceRecipeId: mlx.core.recipeId,
          targetRecipeId: core.recipeId,
          target: "gguf-cpu",
          rule: "c".repeat(64)
        }
      ]
    }
  ]) {
    const stale = structuredClone(catalog);
    Object.assign(stale.macos.mlx, change);
    await pack(stale);
    await assert.rejects(verify(), /native pins differ/i);
  }
  const consumer = readFileSync(
    "packages/koed-server/dist/native-runtime-catalog.js",
    "utf8"
  );
  const selection =
    "return selectNativeRuntimeCatalog(productionNativeRuntimeCatalog,";
  for (const replacement of [
    "return selectNativeRuntimeCatalog(null,",
    "return null; " + selection
  ]) {
    await pack(catalog, consumer.replace(selection, replacement));
    await assert.rejects(verify(), /does not select.*native catalog/i);
  }
  await pack(
    catalog,
    consumer +
      "\nproductionNativeRuntimeCatalog.macos.mlx.qualifiedHosts.push({});"
  );
  await assert.rejects(verify(), /mutable or reassigned/i);
});

test("stale effective Desktop pins reject protected final ZIP", async () => {
  const f = await setup({ desktop: true });
  try {
    await addDesktopFixture(f, { stalePins: true });
    f.contents.set(
      f.expected.desktop.asset,
      readFileSync(resolve(f.assetsDir, f.expected.desktop.asset))
    );
    rehash(f);
    await assert.rejects(
      candidate.verifyReleaseCandidate(f.input, f.readers),
      /catalog/i
    );
  } finally {
    f.cleanup();
  }
});

for (const damage of ["missing", "candidate-ABI", "candidate-Electron"])
  test(`reviewed identity rejects ${damage} runtime matrix before readers`, async () => {
    const f = await setup();
    try {
      if (damage === "missing") delete f.expected.runtimeIdentities;
      if (damage === "candidate-ABI")
        f.expected.runtimeIdentities[0].modulesAbi = "999";
      if (damage === "candidate-Electron")
        f.expected.runtimeIdentities[2].version = "40.0.0";
      let reads = 0;
      f.readers.getWorkflowRun = async () => {
        reads++;
        throw new Error("unexpected reader");
      };
      await assert.rejects(
        candidate.verifyReleaseCandidate(f.input, f.readers),
        /runtime|matrix/i
      );
      assert.equal(reads, 0);
    } finally {
      f.cleanup();
    }
  });
