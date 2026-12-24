import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  symlink,
  rm
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import { createRequire } from "node:module";
import process from "node:process";
import { execFileSync } from "node:child_process";
import {
  allowed,
  PINS,
  fileManifest,
  digest,
  createPrivateDirectory,
  stageSources,
  validateStagedProjectReferences,
  stagePublicAsset
} from "./context.mjs";
import {
  discoverNativeMcp,
  validateNativeMcpProof,
  validateNativeSandboxProof,
  reviewedSeccompArguments
} from "./smoke.mjs";
test("native MCP discovery initializes once and requires the packaged memory schema", async () => {
  const server = {
    name: "koed_tool_choice_eval",
    serverInfo: { name: "koed-tool-choice-eval", version: "0.1.0" },
    toolsError: null,
    runtimeStatus: null,
    tools: {
      memory_answer: {
        name: "memory_answer",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"]
        }
      }
    }
  };
  const methods = [];
  const discovery = await discoverNativeMcp(
    async (method, params) => {
      methods.push(method);
      if (method === "initialize") {
        assert.equal(params.capabilities.experimentalApi, true);
        return { userAgent: "offline-fixture" };
      }
      assert.deepEqual(params, {});
      return { data: [server] };
    },
    (method, params) => {
      methods.push(method);
      assert.deepEqual(params, {});
    }
  );
  assert.deepEqual(methods, [
    "initialize",
    "initialized",
    "mcpServerStatus/list"
  ]);
  const proof = {
    ...discovery,
    requests: methods.map((method) => ({ method })),
    error: null,
    toolCallsObserved: 0,
    diagnosticsTruncated: false
  };
  validateNativeMcpProof(proof);
  for (const patch of [
    { error: "MCP discovery timed out" },
    { toolCallsObserved: 1 },
    { diagnosticsTruncated: true },
    { requests: [{ method: "turn/start" }] },
    { initialization: null },
    { status: { data: [] } },
    { status: { data: [{ ...server, serverInfo: null }] } },
    { status: { data: [{ ...server, toolsError: "connection closed" }] } },
    { status: { data: [{ ...server, tools: {} }] } },
    {
      status: {
        data: [
          {
            ...server,
            tools: {
              memory_answer: {
                name: "memory_answer",
                inputSchema: { type: "object" }
              }
            }
          }
        ]
      }
    }
  ])
    assert.throws(() => validateNativeMcpProof({ ...proof, ...patch }));
});
test("native MCP discovery bounds startup and propagates native RPC errors", async () => {
  await assert.rejects(
    discoverNativeMcp(
      () => new Promise(() => {}),
      () => {},
      5
    ),
    /timed out/
  );
  await assert.rejects(
    discoverNativeMcp(
      async () => {
        throw new Error("native RPC error");
      },
      () => {}
    ),
    /native RPC error/
  );
});
test("curation includes runtime code, prompts and distribution notices", () => {
  for (const file of [
    "packages/evals/src/benchmark/cli.ts",
    "apps/embedding-service/src/index.ts",
    "prompts/ai-client/worker-developer.md",
    "pnpm-lock.yaml",
    "LICENSE",
    "packages/evals/src/benchmark/codex-seccomp-profile.NOTICE"
  ])
    assert.equal(allowed(file), true, file);
  for (const file of [
    "AGENTS.md",
    "CLAUDE.md",
    ".git/config",
    ".env",
    "planning/secret.json",
    "node_modules/x.js",
    "packages/evals/src/a.test.ts",
    "packages/evals/README.md",
    "prompts/README.md",
    "prompts/codex-global-agent-guidance.md",
    "packages/evals/src/../auth.json"
  ])
    assert.equal(allowed(file), false, file);
});
test("the Docker recipe uses the declared supported pinned Node runtime", async () => {
  const recipe = await readFile(new URL("Dockerfile", import.meta.url), "utf8");
  assert.equal(recipe.split("\n")[0], `ARG BASE=${PINS.base}`);
  assert.match(PINS.base, /^node:24\.15\.0-bookworm-slim@sha256:[a-f0-9]{64}$/);
});
test("context hashes actual bytes and rejects symlink inputs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-context-test-"));
  try {
    await mkdir(path.join(root, "a"));
    await writeFile(path.join(root, "a", "file"), "public code");
    assert.deepEqual(await fileManifest(root), [
      { path: "a/file", sha256: digest("public code") }
    ]);
    await symlink("/etc/passwd", path.join(root, "escape"));
    await assert.rejects(fileManifest(root), /regular files/);
  } finally {
    await rm(root, { recursive: true });
  }
});
test("new context requires an owned private parent without symlink traversal", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-context-path-"));
  try {
    await createPrivateDirectory(path.join(root, "context"));
    await assert.rejects(
      createPrivateDirectory(path.join(root, "context")),
      /EEXIST/
    );
    await symlink(path.join(root, "context"), path.join(root, "link"));
    await assert.rejects(
      createPrivateDirectory(path.join(root, "link", "escape")),
      /real directories/
    );
  } finally {
    await rm(root, { recursive: true });
  }
});
test("staging copies tracked runtime bytes with source hashes and no global configuration", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-source-stage-"));
  const repository = path.join(root, "repo");
  try {
    await mkdir(path.join(repository, "packages/evals/src"), {
      recursive: true
    });
    await writeFile(path.join(repository, "package.json"), "{}");
    await writeFile(
      path.join(repository, "packages/evals/src/run.ts"),
      "export const value = 1;"
    );
    await writeFile(
      path.join(repository, "AGENTS.md"),
      "private global instructions"
    );
    await writeFile(path.join(repository, ".env"), "secret");
    execFileSync("git", ["init", "-q", repository]);
    execFileSync("git", ["add", "."], { cwd: repository });
    const files = await stageSources(repository, path.join(root, "stage"));
    assert.deepEqual(
      files.map((file) => file.path),
      ["package.json", "packages/evals/src/run.ts"]
    );
    assert.equal(files[1].sha256, digest("export const value = 1;"));
    assert.deepEqual(await fileManifest(path.join(root, "stage")), files);
  } finally {
    await rm(root, { recursive: true });
  }
});
test("stages the complete runtime TypeScript project-reference closure", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-project-closure-"));
  try {
    const repository = fileURLToPath(new URL("../../../", import.meta.url));
    const stage = path.join(root, "workspace");
    const files = await stageSources(repository, stage);
    const configs = await validateStagedProjectReferences(stage);
    assert.ok(configs.includes("packages/koed-server/tsconfig.json"));
    assert.ok(configs.includes("packages/shared/tsconfig.json"));
    for (const config of configs)
      assert.ok(
        files.some((file) => file.path === config),
        config
      );
    for (const file of [
      "packages/koed-server/src/index.ts",
      "packages/koed-server/src/native-runtime-catalog-data.mjs",
      "packages/koed-server/src/component-manifest-catalog-data.ts"
    ])
      assert.equal(
        digest(await readFile(path.join(stage, file))),
        digest(await readFile(path.join(repository, file)))
      );
    const compiler = createRequire(import.meta.url).resolve(
      "typescript/bin/tsc"
    );
    execFileSync(process.execPath, [
      compiler,
      "--build",
      path.join(stage, "packages/evals/tsconfig.json"),
      path.join(stage, "apps/embedding-service/tsconfig.json"),
      "--dry"
    ]);
    await rm(path.join(stage, "packages/koed-server/tsconfig.json"));
    await assert.rejects(validateStagedProjectReferences(stage), {
      code: "ENOENT"
    });
  } finally {
    await rm(root, { recursive: true });
  }
});
test("public native assets preserve exact measured bytes and reject changed or indirect inputs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-public-asset-"));
  try {
    const source = path.join(root, "helper");
    await writeFile(source, "public release helper");
    await stagePublicAsset(
      source,
      path.join(root, "staged"),
      digest("public release helper")
    );
    assert.equal(
      await readFile(path.join(root, "staged"), "utf8"),
      "public release helper"
    );
    await assert.rejects(
      stagePublicAsset(
        source,
        path.join(root, "changed"),
        digest("other release")
      ),
      /hash mismatch/
    );
    await assert.rejects(
      stagePublicAsset(
        source,
        path.join(root, "staged"),
        digest("public release helper")
      ),
      /EEXIST/
    );
    await symlink(source, path.join(root, "indirect"));
    await assert.rejects(
      stagePublicAsset(
        path.join(root, "indirect"),
        path.join(root, "copy"),
        digest("public release helper")
      ),
      /regular public asset/
    );
  } finally {
    await rm(root, { recursive: true });
  }
});
test("native read-only smoke proves pipe stdio, exit propagation and denied writes", () => {
  const result = (status, combinedOutput = "") => ({
    status,
    combinedOutput,
    launcherStderr: "",
    error: null
  });
  const proof = {
    policy: "read-only",
    transport: "anonymous-pipe-combined",
    allowed: result(0),
    read: result(0, "before\n"),
    asyncStdio: result(0, "stdout-pipe\nstderr-pipe\n"),
    childFailure: result(23),
    denied: result(1, "Error: EROFS: read-only file system"),
    after: "before",
    outerWriteSucceeded: true
  };
  validateNativeSandboxProof(proof);
  for (const patch of [
    { transport: "socket" },
    { allowed: result(1) },
    { read: result(1) },
    { read: result(0, "different\n") },
    { asyncStdio: result(24) },
    { asyncStdio: result(0, "stdout-pipe\n") },
    { childFailure: result(0) },
    { childFailure: { ...result(23), error: "ETIMEDOUT" } },
    { read: { ...result(0, "before\n"), launcherStderr: "launcher error" } },
    { denied: result(0) },
    { denied: result(1, "command unavailable") },
    { after: "changed" },
    { outerWriteSucceeded: false }
  ])
    assert.throws(() => validateNativeSandboxProof({ ...proof, ...patch }));
});
test("non-default seccomp requires explicit image-bound approval and unchanged outer restrictions", async () => {
  assert.deepEqual(await reviewedSeccompArguments(undefined, "image"), {
    args: [],
    approval: null
  });
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-seccomp-review-"));
  try {
    const profilePath = path.join(root, "profile.json");
    const approvalPath = path.join(root, "approval.json");
    const profile = JSON.stringify({
      defaultAction: "SCMP_ACT_ERRNO",
      syscalls: [{ names: ["read"], action: "SCMP_ACT_ALLOW" }]
    });
    await writeFile(profilePath, profile);
    const approval = {
      schema_version: "koed-runtime-seccomp-review-v1",
      status: "approved",
      imageId: `sha256:${"a".repeat(64)}`,
      profileSha256: digest(profile),
      capabilitiesUnchanged: true,
      apparmorUnchanged: true,
      noNewPrivileges: true,
      readOnlyRoot: true
    };
    const input = {
      path: profilePath,
      sha256: digest(profile),
      approvalPath,
      approvalSha256: digest(JSON.stringify(approval))
    };
    await writeFile(approvalPath, JSON.stringify(approval));
    assert.deepEqual(
      (await reviewedSeccompArguments(input, approval.imageId)).args,
      ["--security-opt", `seccomp=${profilePath}`]
    );
    await assert.rejects(
      reviewedSeccompArguments(input, `sha256:${"b".repeat(64)}`)
    );
    for (const patch of [
      { status: "pending" },
      { noNewPrivileges: false },
      { apparmorUnchanged: false }
    ]) {
      const changed = JSON.stringify({ ...approval, ...patch });
      await writeFile(approvalPath, changed);
      await assert.rejects(
        reviewedSeccompArguments(
          { ...input, approvalSha256: digest(changed) },
          approval.imageId
        )
      );
    }
    await writeFile(approvalPath, JSON.stringify(approval));
    await writeFile(profilePath, profile + " ");
    await assert.rejects(
      reviewedSeccompArguments(input, approval.imageId),
      /input changed/
    );
  } finally {
    await rm(root, { recursive: true });
  }
});
