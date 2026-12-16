import { describe, expect, it } from "vitest";
import { parseContainerRuntimeManifest } from "./runtime-manifest.js";
import { runtimeFixture } from "./runtime-manifest.test-fixtures.js";

describe("container runtime manifest", () => {
  it("binds immutable image, independent source/build and deployed artifact identities", () => {
    const parsed = parseContainerRuntimeManifest(runtimeFixture());
    expect(parsed.image.id).toMatch(/^sha256:/);
    expect(parsed.source.artifact_sha256).not.toBe(
      parsed.source.execution_fingerprint
    );
    expect(parsed.binaries.codex.path).toBe("/usr/local/bin/codex");
  });
  it("rejects mutable image tags, host executables, unknown fields and incomplete pins", () => {
    const mutable = runtimeFixture();
    mutable.image.reference = "runtime:latest";
    expect(() => parseContainerRuntimeManifest(mutable)).toThrow();
    const host = runtimeFixture();
    host.binaries.codex.path = "/home/operator/codex";
    expect(() => parseContainerRuntimeManifest(host)).toThrow();
    expect(() =>
      parseContainerRuntimeManifest({
        ...runtimeFixture(),
        docker_args: ["--privileged"]
      })
    ).toThrow();
    const incomplete = runtimeFixture();
    incomplete.source.repository_fingerprint = "";
    expect(() => parseContainerRuntimeManifest(incomplete)).toThrow();
  });
  it("accepts the exact release-bound bubblewrap companion while retaining historical manifests", () => {
    expect(
      parseContainerRuntimeManifest(runtimeFixture()).binaries.bwrap
    ).toBeUndefined();
    const bwrap = {
      version: "codex-rust-v0.163.0",
      path: "/usr/local/bin/bwrap",
      sha256:
        "77360cb751ccedc5971391444ac86a8a33c15b04d6b4a6fe45f5d25496e62c4c",
      source_commit: "83086188ae0614bd882818ff1aa23f3194962012",
      source_release:
        "https://github.com/openai/codex/releases/download/rust-v0.163.0/bwrap-x86_64-unknown-linux-musl.tar.gz",
      source_archive_sha256:
        "bcc196b1d25dc2c2b912dcedf780b562deb0552f3c50648761ced145c3466a23"
    };
    const fixture = runtimeFixture();
    const input = { ...fixture, binaries: { ...fixture.binaries, bwrap } };
    expect(parseContainerRuntimeManifest(input).binaries.bwrap).toEqual(bwrap);
    for (const patch of [
      { path: "/tmp/bwrap" },
      { sha256: "b".repeat(64) },
      { source_release: "https://example.test/bwrap" }
    ])
      expect(() =>
        parseContainerRuntimeManifest({
          ...input,
          binaries: { ...input.binaries, bwrap: { ...bwrap, ...patch } }
        })
      ).toThrow();
  });
});
