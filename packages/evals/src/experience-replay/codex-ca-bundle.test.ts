import { describe, expect, it } from "vitest";
import { CODEX_CA_BUNDLE, parseCodexCaBundle } from "./codex-ca-bundle.js";

describe("locked public Codex CA provenance", () => {
  it("accepts the exact additive dependency identity", () => {
    expect(parseCodexCaBundle({ ...CODEX_CA_BUNDLE })).toEqual(CODEX_CA_BUNDLE);
  });
  it.each([
    "version",
    "wheel_sha256",
    "pem_sha256",
    "pem_bytes",
    "container_path",
    "strategy"
  ])("rejects altered %s", (key) => {
    expect(() =>
      parseCodexCaBundle({ ...CODEX_CA_BUNDLE, [key]: "changed" })
    ).toThrow();
  });
  it("rejects unknown metadata", () => {
    expect(() =>
      parseCodexCaBundle({ ...CODEX_CA_BUNDLE, unknown: true })
    ).toThrow();
  });
});
