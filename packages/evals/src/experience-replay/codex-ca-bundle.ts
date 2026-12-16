export const CODEX_CA_BUNDLE = {
  package: "certifi",
  version: "2026.7.22",
  wheel_sha256:
    "sha256:62f22742b58a1a33014a2b6b706588a8d7e2a88ae7bd1a6ebe8c992928483775",
  pem_sha256:
    "sha256:9cc2a774b5198dcff14d9be1e66091f538975d867ce029a96bce15a55dfd730f",
  pem_bytes: 240216,
  certificate_count: 121,
  container_path: "/usr/local/share/koed-benchmark/codex-ca.pem",
  strategy: "additive-native-roots-v1"
} as const;

export type CodexCaBundle = typeof CODEX_CA_BUNDLE;

export function parseCodexCaBundle(value: unknown): CodexCaBundle {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Invalid Codex CA bundle provenance");
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).length !== Object.keys(CODEX_CA_BUNDLE).length ||
    Object.entries(CODEX_CA_BUNDLE).some(
      ([key, expected]) => record[key] !== expected
    )
  )
    throw new Error("Codex CA bundle differs from locked public dependency");
  return record as CodexCaBundle;
}
