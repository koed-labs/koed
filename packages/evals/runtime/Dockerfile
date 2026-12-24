ARG BASE=node:24.15.0-bookworm-slim@sha256:152aceace5c03e2597988763165ee33e3fd3633636db0fc983cd2e126b02cfde
FROM ${BASE} AS builder
LABEL koed.benchmark.run="container-runtime-20261020"
ARG LLAMA_ARCHIVE_SHA256
# Bootstrap CA certificates through Debian's signed APT metadata, not host roots.
RUN printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261020T000000Z bookworm main\n' > /etc/apt/sources.list && rm -f /etc/apt/sources.list.d/debian.sources && apt-get update --error-on=any && apt-get install -y --no-install-recommends ca-certificates build-essential cmake ninja-build python3 && rm -rf /var/lib/apt/lists/*
COPY assets/llama.tar.gz /tmp/llama.tar.gz
RUN echo "$LLAMA_ARCHIVE_SHA256  /tmp/llama.tar.gz" | sha256sum -c - && mkdir /llama && tar -xzf /tmp/llama.tar.gz --strip-components=1 -C /llama && cmake -S /llama -B /llama/build -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_BLAS=OFF -DGGML_VULKAN=OFF -DLLAMA_OPENSSL=OFF -DLLAMA_LLGUIDANCE=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_APP=OFF -DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF -DLLAMA_BUILD_NUMBER=9850 -DLLAMA_BUILD_COMMIT=4f31eedb0ccf546b7e8d6bb243b170f12522f54d && cmake --build /llama/build --target llama-tokenize llama-server -j 4
WORKDIR /workspace
COPY workspace/ ./
RUN corepack enable && corepack prepare pnpm@11.1.2 --activate && pnpm install --frozen-lockfile --filter @koed-labs/evals... --filter @koed-labs/embedding-service...
RUN pnpm --filter @koed-labs/evals exec tsc -b tsconfig.json && pnpm --filter @koed-labs/embedding-service exec tsc -b tsconfig.json && node packages/mcp-server/scripts/copy-prompts.mjs
RUN pnpm --filter @koed-labs/evals deploy --prod --legacy /out/evals && pnpm --filter @koed-labs/embedding-service deploy --prod --legacy /out/embedding-service
FROM ${BASE} AS payload
LABEL koed.benchmark.run="container-runtime-20261020" koed.benchmark.clean-policy="koed-clean-container-v1"
COPY --from=builder /out/ /opt/koed/
COPY --from=builder /workspace/LICENSE /workspace/packages/evals/src/benchmark/codex-seccomp-profile.NOTICE /opt/koed/licenses/
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=builder /llama/build/bin/llama-tokenize /llama/build/bin/llama-server /usr/local/bin/
COPY assets/codex assets/codex-code-mode-host assets/claude assets/bwrap /usr/local/bin/
COPY finalize.mjs /tmp/finalize.mjs
COPY native-pty-smoke.mjs /tmp/native-pty-smoke.mjs
RUN chmod -R a+rX /opt/koed && chmod 755 /usr/local/bin/codex /usr/local/bin/codex-code-mode-host /usr/local/bin/claude /usr/local/bin/bwrap /usr/local/bin/llama-* && node /tmp/finalize.mjs && rm /tmp/finalize.mjs
RUN timeout 10s node /tmp/native-pty-smoke.mjs && rm /tmp/native-pty-smoke.mjs
ENV HOME=/tmp/home CODEX_HOME=/tmp/home/.codex CLAUDE_CONFIG_DIR=/tmp/home/.claude XDG_CONFIG_HOME=/tmp/home/.config
USER 1000:1000
WORKDIR /tmp
ENTRYPOINT ["node"]
FROM payload AS runtime
ARG ARTIFACT_SHA256
ARG TOKENIZER_SHA256
ARG LLAMA_SERVER_SHA256
LABEL koed.benchmark.artifact-sha256="${ARTIFACT_SHA256}" \
      koed.benchmark.binary-sha256.codex="399ff69c431c066e40de318fba45c2b07f45a76b19939d247ee4828fc70c4215" \
      koed.benchmark.binary-sha256.code_mode_host="8724d73ec190536233ab4628d24a071bfbcf27e5124f08fe35129f26fe48b916" \
      koed.benchmark.binary-sha256.claude="ea0f135784631619a7a409d07322ecec964f9cc4fd377508ed1ba3f141f27912" \
      koed.benchmark.binary-sha256.bwrap="77360cb751ccedc5971391444ac86a8a33c15b04d6b4a6fe45f5d25496e62c4c" \
      koed.benchmark.binary-sha256.tokenizer="${TOKENIZER_SHA256}" \
      koed.benchmark.binary-sha256.llama_server="${LLAMA_SERVER_SHA256}"
