export const runtimeFixture = () => {
  const binary = (name: string) => ({
    version: "1.0.0",
    sha256: "a".repeat(64),
    path: `/usr/local/bin/${name}`
  });
  return {
    schema_version: "koed-benchmark-container-runtime-v1",
    image: {
      reference: `sha256:${"b".repeat(64)}`,
      id: `sha256:${"b".repeat(64)}`,
      platform: "linux/amd64"
    },
    source: {
      repository_commit: "c".repeat(40),
      repository_fingerprint: "d".repeat(64),
      execution_fingerprint: "e".repeat(64),
      staging_sha256: "f".repeat(64),
      build_context_sha256: "a".repeat(64),
      artifact_sha256: "b".repeat(64)
    },
    binaries: {
      codex: {
        ...binary("codex"),
        version: "0.163.0",
        sha256:
          "399ff69c431c066e40de318fba45c2b07f45a76b19939d247ee4828fc70c4215"
      },
      code_mode_host: binary("codex-code-mode-host"),
      claude: binary("claude"),
      tokenizer: {
        ...binary("llama-tokenize"),
        version: "b9850",
        source_commit: "c".repeat(40)
      },
      llama_server: {
        ...binary("llama-server"),
        version: "b9850",
        source_commit: "c".repeat(40)
      }
    },
    clean_policy: "koed-clean-container-v1"
  };
};
