import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import bundledProfile from "./codex-seccomp-profile.json" with { type: "json" };
import type { ContainerRuntimeManifest } from "./runtime-manifest.js";

const sourceAssetSha256 =
  "369668e80cdfd0e8f6eec15e6a34ec44f04d9775898f6a958b6e6517319a4614";
const typeScriptEmittedAssetSha256 =
  "008a1e27f26efeb2119085d3063d4a3124324f9f0df282c5124a027d8e57e9d9";
export const CODEX_NAMESPACE_SANDBOX_PROFILE = {
  id: "koed-codex-0.163-namespace-seccomp-v1",
  sourceAssetSha256,
  typeScriptEmittedAssetSha256,
  approvedAssetSha256s: [sourceAssetSha256, typeScriptEmittedAssetSha256],
  base: {
    repository: "https://github.com/moby/profiles",
    commit: "4b8214fc4971e06172938a1f1554ccff6647ee80",
    url: "https://raw.githubusercontent.com/moby/profiles/4b8214fc4971e06172938a1f1554ccff6647ee80/seccomp/default.json",
    sha256: "6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6",
    jsonTwoSpaceSha256:
      "f3dea257ba5044a23685dee9c72f76f076370e398e8d6dadab8ffaae894121bc",
    syscallRules: 60
  },
  codex: {
    version: "0.163.0",
    sha256: "399ff69c431c066e40de318fba45c2b07f45a76b19939d247ee4828fc70c4215",
    path: "/usr/local/bin/codex"
  },
  bwrap: {
    version: "codex-rust-v0.163.0",
    sha256: "77360cb751ccedc5971391444ac86a8a33c15b04d6b4a6fe45f5d25496e62c4c",
    path: "/usr/local/bin/bwrap",
    source_commit: "83086188ae0614bd882818ff1aa23f3194962012",
    source_release:
      "https://github.com/openai/codex/releases/download/rust-v0.163.0/bwrap-x86_64-unknown-linux-musl.tar.gz",
    source_archive_sha256:
      "bcc196b1d25dc2c2b912dcedf780b562deb0552f3c50648761ced145c3466a23"
  },
  delta: {
    unshareFlags: 268435456,
    cloneFlags: 2013397009,
    mountFlags: [
      573440, 6, 3236810752, 53248, 36864, 14, 10, 311296, 36903, 2134055,
      2134063
    ],
    pivotRootArgumentsFiltered: false,
    umount2Flags: 2
  },
  scope:
    "Pinned linux/amd64 Codex and helper only. The official Moby base is not asserted byte-identical to any daemon's built-in profile.",
  securityBoundary:
    "Mount path arguments and pivot_root arguments are unfiltered. Kernel namespace/capability checks remain required; keep the outer non-root UID, read-only root, dropped capabilities, no-new-privileges and existing AppArmor policy. No outer CAP_SYS_ADMIN or privileged execution is authorized.",
  validation:
    "Zero-model allowed-command and denied-write probes, not a general security certification or arbitrary workload compatibility guarantee."
} as const;

/** Select only the reviewed packaged asset, never a caller-selected profile path. */
export function namespaceSandboxProfile(
  runtime: ContainerRuntimeManifest
): { path: string; sha256: string } | undefined {
  const helper = runtime.binaries.bwrap;
  if (!helper) return undefined;
  const metadata = CODEX_NAMESPACE_SANDBOX_PROFILE;
  if (
    runtime.image.platform !== "linux/amd64" ||
    Object.entries(metadata.codex).some(
      ([key, value]) =>
        runtime.binaries.codex[key as keyof typeof metadata.codex] !== value
    ) ||
    Object.entries(metadata.bwrap).some(
      ([key, value]) => helper[key as keyof typeof metadata.bwrap] !== value
    )
  )
    throw new Error("Unsupported Codex namespace sandbox runtime identity");

  // A value import makes TypeScript emit the JSON asset alongside this module.
  if (bundledProfile.defaultAction !== "SCMP_ACT_ERRNO")
    throw new Error("Invalid packaged Codex namespace sandbox profile");
  const profilePath = fileURLToPath(
    new URL("./codex-seccomp-profile.json", import.meta.url)
  );
  const before = lstatSync(profilePath);
  if (!before.isFile() || before.isSymbolicLink())
    throw new Error("Unsafe packaged Codex namespace sandbox profile");
  const bytes = readFileSync(profilePath),
    after = lstatSync(profilePath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const approvedBytes = metadata.approvedAssetSha256s.some(
    (approved) => sha256 === approved
  );
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    !approvedBytes
  )
    throw new Error("Changed packaged Codex namespace sandbox profile");
  const normalizedSha256 = createHash("sha256")
    .update(
      JSON.stringify(JSON.parse(bytes.toString("utf8")) as unknown, null, 2) +
        "\n"
    )
    .digest("hex");
  if (normalizedSha256 !== metadata.sourceAssetSha256)
    throw new Error("Changed packaged Codex namespace sandbox policy");
  return { path: profilePath, sha256 };
}
