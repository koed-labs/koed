import { z } from "zod";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const imageId = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const binary = (file: string) =>
  z.strictObject({
    version: z.string().min(1).max(100),
    sha256,
    path: z.literal(`/usr/local/bin/${file}`)
  });

export const containerRuntimeManifestSchema = z.strictObject({
  schema_version: z.literal("koed-benchmark-container-runtime-v1"),
  image: z.strictObject({
    reference: z
      .string()
      .regex(/^(?:sha256:[a-f0-9]{64}|[^\s@]+@sha256:[a-f0-9]{64})$/),
    id: imageId,
    platform: z.literal("linux/amd64")
  }),
  source: z.strictObject({
    repository_commit: z.string().regex(/^[a-f0-9]{40}$/),
    repository_fingerprint: sha256,
    execution_fingerprint: sha256,
    staging_sha256: sha256,
    build_context_sha256: sha256,
    artifact_sha256: sha256
  }),
  binaries: z.strictObject({
    codex: binary("codex"),
    code_mode_host: binary("codex-code-mode-host"),
    claude: binary("claude"),
    bwrap: binary("bwrap")
      .extend({
        version: z.literal("codex-rust-v0.163.0"),
        sha256: z.literal(
          "77360cb751ccedc5971391444ac86a8a33c15b04d6b4a6fe45f5d25496e62c4c"
        ),
        source_commit: z.literal("83086188ae0614bd882818ff1aa23f3194962012"),
        source_release: z.literal(
          "https://github.com/openai/codex/releases/download/rust-v0.163.0/bwrap-x86_64-unknown-linux-musl.tar.gz"
        ),
        source_archive_sha256: z.literal(
          "bcc196b1d25dc2c2b912dcedf780b562deb0552f3c50648761ced145c3466a23"
        )
      })
      .optional(),
    tokenizer: binary("llama-tokenize").extend({
      version: z.literal("b9850"),
      source_commit: z.string().regex(/^[a-f0-9]{40}$/)
    }),
    llama_server: binary("llama-server").extend({
      version: z.literal("b9850"),
      source_commit: z.string().regex(/^[a-f0-9]{40}$/)
    })
  }),
  clean_policy: z.literal("koed-clean-container-v1")
});

export type ContainerRuntimeManifest = z.infer<
  typeof containerRuntimeManifestSchema
>;

export function parseContainerRuntimeManifest(
  value: unknown
): ContainerRuntimeManifest {
  return containerRuntimeManifestSchema.parse(value);
}
