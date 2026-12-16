import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  CODEX_NAMESPACE_SANDBOX_PROFILE,
  namespaceSandboxProfile
} from "./codex-seccomp-profile.js";
import type { ContainerRuntimeManifest } from "./runtime-manifest.js";

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const metadata = CODEX_NAMESPACE_SANDBOX_PROFILE;
const profilePath = fileURLToPath(
  new URL("./codex-seccomp-profile.json", import.meta.url)
);
const sha = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
function runtime(): ContainerRuntimeManifest {
  const binary = (name: string) => ({
    version: "fixture",
    sha256: "a".repeat(64),
    path: `/usr/local/bin/${name}`
  });
  return {
    schema_version: "koed-benchmark-container-runtime-v1",
    image: {
      reference: `sha256:${"a".repeat(64)}`,
      id: `sha256:${"a".repeat(64)}`,
      platform: "linux/amd64"
    },
    source: {
      repository_commit: "a".repeat(40),
      repository_fingerprint: "a".repeat(64),
      execution_fingerprint: "a".repeat(64),
      staging_sha256: "a".repeat(64),
      build_context_sha256: "a".repeat(64),
      artifact_sha256: "a".repeat(64)
    },
    binaries: {
      codex: { ...metadata.codex },
      bwrap: { ...metadata.bwrap },
      code_mode_host: {
        ...binary("codex-code-mode-host"),
        path: "/usr/local/bin/codex-code-mode-host"
      },
      claude: { ...binary("claude"), path: "/usr/local/bin/claude" },
      tokenizer: {
        ...binary("llama-tokenize"),
        path: "/usr/local/bin/llama-tokenize",
        version: "b9850",
        source_commit: "b".repeat(40)
      },
      llama_server: {
        ...binary("llama-server"),
        path: "/usr/local/bin/llama-server",
        version: "b9850",
        source_commit: "b".repeat(40)
      }
    },
    clean_policy: "koed-clean-container-v1"
  };
}

describe("pinned Codex namespace seccomp profile", () => {
  it("binds the exact reviewed native runtime to the packaged, hash-verified JSON asset", () => {
    expect(namespaceSandboxProfile(runtime())).toEqual({
      path: profilePath,
      sha256: metadata.sourceAssetSha256
    });
    expect(sha(readFileSync(profilePath))).toBe(
      "369668e80cdfd0e8f6eec15e6a34ec44f04d9775898f6a958b6e6517319a4614"
    );
  });

  it("preserves legacy runtime selection when no bubblewrap metadata is present", () => {
    const legacy = runtime();
    delete legacy.binaries.bwrap;
    legacy.binaries.codex = {
      ...legacy.binaries.codex,
      version: "legacy",
      sha256: "b".repeat(64)
    };
    expect(namespaceSandboxProfile(legacy)).toBeUndefined();
  });

  it.each([
    ["codex", "version", "0.164.0"],
    ["codex", "sha256", "b".repeat(64)],
    ["codex", "path", "/other/codex"],
    ["bwrap", "version", "other"],
    ["bwrap", "sha256", "b".repeat(64)],
    ["bwrap", "path", "/other/bwrap"],
    ["bwrap", "source_commit", "b".repeat(40)],
    ["bwrap", "source_release", "https://example.invalid/helper"],
    ["bwrap", "source_archive_sha256", "b".repeat(64)]
  ])("rejects unreviewed %s %s identities", (binary, key, value) => {
    const manifest = runtime();
    const binaries = manifest.binaries as unknown as Record<
      string,
      Record<string, string>
    >;
    binaries[binary]![key] = value;
    expect(() => namespaceSandboxProfile(manifest)).toThrow(
      "Unsupported Codex namespace sandbox runtime identity"
    );
  });

  it("fails closed if the packaged asset bytes no longer match the reviewed policy", () => {
    vi.mocked(readFileSync).mockReturnValueOnce(
      Buffer.from('{"defaultAction":"SCMP_ACT_ALLOW"}')
    );
    expect(() => namespaceSandboxProfile(runtime())).toThrow(
      "Changed packaged Codex namespace sandbox profile"
    );
  });

  it("accepts the precisely pinned TypeScript-emitted bytes and returns their actual hash", () => {
    const source = readFileSync(profilePath, "utf8");
    const emitted = Buffer.from(
      JSON.stringify(JSON.parse(source) as unknown, null, 4) + "\n"
    );
    expect(sha(emitted)).toBe(metadata.typeScriptEmittedAssetSha256);
    expect(JSON.parse(emitted.toString("utf8"))).toEqual(JSON.parse(source));
    vi.mocked(readFileSync).mockReturnValueOnce(emitted);
    expect(namespaceSandboxProfile(runtime())).toEqual({
      path: profilePath,
      sha256: metadata.typeScriptEmittedAssetSha256
    });
  });

  it("rejects other byte encodings even when their JSON policy is semantically identical", () => {
    const alternate = Buffer.from(
      JSON.stringify(JSON.parse(readFileSync(profilePath, "utf8")) as unknown)
    );
    vi.mocked(readFileSync).mockReturnValueOnce(alternate);
    expect(() => namespaceSandboxProfile(runtime())).toThrow(
      "Changed packaged Codex namespace sandbox profile"
    );
  });

  it("retains the cryptographically pinned official default-deny rules and appends only the reviewed namespace delta", () => {
    const profile = JSON.parse(readFileSync(profilePath, "utf8")) as {
      defaultAction: string;
      defaultErrnoRet: number;
      syscalls: Record<string, unknown>[];
    };
    expect(profile.defaultAction).toBe("SCMP_ACT_ERRNO");
    expect(profile.defaultErrnoRet).toBe(1);
    const base = {
      ...profile,
      syscalls: profile.syscalls.slice(0, metadata.base.syscallRules)
    };
    expect(sha(JSON.stringify(base, null, 2) + "\n")).toBe(
      metadata.base.jsonTwoSpaceSha256
    );
    const allow = (name: string, index?: number, value?: number) => ({
      names: [name],
      action: "SCMP_ACT_ALLOW",
      ...(index === undefined
        ? {}
        : { args: [{ index, value, op: "SCMP_CMP_EQ" }] })
    });
    expect(profile.syscalls.slice(metadata.base.syscallRules)).toEqual([
      allow("unshare", 0, metadata.delta.unshareFlags),
      allow("clone", 0, metadata.delta.cloneFlags),
      ...metadata.delta.mountFlags.map((flags) => allow("mount", 3, flags)),
      allow("pivot_root"),
      allow("umount2", 1, metadata.delta.umount2Flags)
    ]);
    expect(base.syscalls).toContainEqual({
      names: ["clone3"],
      action: "SCMP_ACT_ERRNO",
      errnoRet: 38,
      excludes: { caps: ["CAP_SYS_ADMIN"] }
    });
    const privileged = base.syscalls.find(
      (rule) =>
        JSON.stringify(rule.includes) ===
          JSON.stringify({ caps: ["CAP_SYS_ADMIN"] }) &&
        Array.isArray(rule.names) &&
        rule.names.includes("mount")
    );
    expect(privileged?.action).toBe("SCMP_ACT_ALLOW");
    expect(privileged?.names).toEqual(
      expect.arrayContaining(["mount", "unshare", "setns"])
    );
    expect(metadata.delta.pivotRootArgumentsFiltered).toBe(false);
  });
});
