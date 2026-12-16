import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, lstat, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { setTimeout, clearTimeout } from "node:timers";
import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import console from "node:console";
import { pathToFileURL } from "node:url";
import { hashFile } from "./context.mjs";

const execute = promisify(execFile);
export async function discoverNativeMcp(request, notify, timeoutMs = 20000) {
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const initialization = await request("initialize", {
          clientInfo: { name: "koed-offline-mcp-smoke", version: "1" },
          capabilities: { experimentalApi: true }
        });
        notify("initialized", {});
        const status = await request("mcpServerStatus/list", {});
        return { initialization, status };
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("MCP discovery timed out")),
          timeoutMs
        );
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function validateNativeMcpProof(proof) {
  assert.equal(proof.error, null, "Native MCP discovery failed");
  assert.equal(proof.toolCallsObserved, 0);
  assert.equal(proof.diagnosticsTruncated, false);
  assert.deepEqual(
    proof.requests?.map((request) => request.method),
    ["initialize", "initialized", "mcpServerStatus/list"]
  );
  assert(proof.initialization && typeof proof.initialization === "object");
  assert(Array.isArray(proof.status?.data), "Missing MCP status response");
  const server = proof.status.data.find(
    (item) => item.name === "koed_tool_choice_eval"
  );
  assert(server, "Required fixture MCP server missing");
  assert.equal(server.toolsError, null, "Fixture MCP startup/discovery failed");
  assert.equal(server.serverInfo?.name, "koed-tool-choice-eval");
  assert.equal(server.serverInfo?.version, "0.1.0");
  const tool = server.tools?.memory_answer;
  assert.equal(tool?.name, "memory_answer");
  assert.equal(tool.inputSchema?.type, "object");
  assert.equal(tool.inputSchema.properties?.query?.type, "string");
  assert(tool.inputSchema.required?.includes("query"));
}

export function nativeMcpProbeScript() {
  async function probe(discover) {
    const fs = await import("node:fs");
    const { spawn } = await import("node:child_process");
    for (const directory of [process.env.CODEX_HOME, process.env.TMPDIR])
      fs.mkdirSync(directory, { recursive: true });
    const log = "/tmp/koed/mcp-calls.jsonl";
    const fixture = "/opt/koed/evals/dist/tool-choice/fake-memory-mcp.js";
    if (!fs.statSync(fixture).isFile())
      throw new Error("Packaged MCP fixture is not a regular file");
    fs.accessSync(fixture, fs.constants.R_OK);
    const args = [
      "--enable",
      "mcp_2026_07_28",
      "-c",
      'approval_policy="never"',
      "-c",
      'mcp_servers.koed_tool_choice_eval.command="node"',
      "-c",
      `mcp_servers.koed_tool_choice_eval.args=[${JSON.stringify(fixture)}]`,
      "-c",
      "mcp_servers.koed_tool_choice_eval.enabled=true",
      "-c",
      "mcp_servers.koed_tool_choice_eval.required=true",
      "-c",
      'mcp_servers.koed_tool_choice_eval.default_tools_approval_mode="approve"',
      "-c",
      `mcp_servers.koed_tool_choice_eval.env={CODEX_MCP_PROTOCOL_VERSION="2026-07-28",TOOL_CHOICE_LOG_PATH=${JSON.stringify(log)},TOOL_CHOICE_FAKE_MEMORY_ANSWER="null"}`,
      "app-server",
      "--listen",
      "stdio://"
    ];
    const environment = {
      HOME: process.env.HOME,
      CODEX_HOME: process.env.CODEX_HOME,
      TMPDIR: process.env.TMPDIR,
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8"
    };
    const child = spawn("/usr/local/bin/codex", args, {
      cwd: "/opt/koed",
      env: environment,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const pending = new Map();
    const requests = [];
    let nextId = 1,
      buffer = "",
      stdout = "",
      stderr = "",
      diagnosticsTruncated = false;
    const bounded = (old, chunk) => {
      const value = old + chunk.toString();
      if (value.length > 262144) diagnosticsTruncated = true;
      return value.slice(0, 262144);
    };
    const rejectPending = (error) => {
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
    };
    const closed = new Promise((resolve) =>
      child.once("close", (code, signal) => {
        rejectPending(
          new Error(`Native MCP app-server closed: ${code}/${signal}`)
        );
        resolve({ code, signal });
      })
    );
    child.on("error", rejectPending);
    child.stdin.on("error", rejectPending);
    child.stderr.on("data", (chunk) => {
      stderr = bounded(stderr, chunk);
    });
    child.stdout.on("data", (chunk) => {
      stdout = bounded(stdout, chunk);
      buffer += chunk.toString();
      if (buffer.length > 262144) {
        rejectPending(new Error("Native MCP response exceeded bound"));
        child.kill("SIGTERM");
        return;
      }
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          rejectPending(new Error("Invalid native MCP JSONL"));
          continue;
        }
        const entry = pending.get(message.id);
        if (!entry) continue;
        pending.delete(message.id);
        if (message.error)
          entry.reject(new Error(JSON.stringify(message.error)));
        else entry.resolve(message.result);
      }
    });
    const send = (message) => {
      requests.push(message);
      child.stdin.write(JSON.stringify(message) + "\n");
    };
    const request = (method, params) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        send({ id, method, params });
      });
    let discovery = {},
      error = null,
      exit;
    try {
      discovery = await discover(request, (method, params) =>
        send({ method, params })
      );
    } catch (failure) {
      error = failure.message;
    } finally {
      child.stdin.end();
      child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 2000);
      exit = await closed;
      clearTimeout(kill);
    }
    console.log(
      JSON.stringify({
        ...discovery,
        error,
        nativeArgv: ["/usr/local/bin/codex", ...args],
        environment,
        requests,
        stdout,
        stderr,
        diagnosticsTruncated,
        exit,
        toolCallsObserved: fs.existsSync(log)
          ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length
          : 0
      })
    );
  }
  return `(${probe.toString()})(${discoverNativeMcp.toString()}).catch(error => { console.error(error.message); process.exitCode = 1; })`;
}

export function validateNativeSandboxProof(proof) {
  assert.equal(proof.policy, "read-only");
  assert.equal(proof.transport, "anonymous-pipe-combined");
  for (const result of [
    proof.allowed,
    proof.read,
    proof.asyncStdio,
    proof.childFailure,
    proof.denied
  ]) {
    assert.equal(result.error, null, "Native probe process failed to start");
    assert.equal(result.launcherStderr, "", "Native pipe launcher failed");
  }
  assert.equal(proof.allowed.status, 0, "Native allowed command failed");
  assert.equal(proof.allowed.combinedOutput, "");
  assert.equal(proof.read.status, 0, "Native file read failed");
  assert.equal(
    proof.read.combinedOutput,
    "before\n",
    "Native read saw different fixture"
  );
  assert.equal(proof.asyncStdio.status, 0, "Native asynchronous stdio failed");
  assert.equal(proof.asyncStdio.combinedOutput, "stdout-pipe\nstderr-pipe\n");
  assert.equal(
    proof.childFailure.status,
    23,
    "Pipeline lost child exit status"
  );
  assert.equal(proof.childFailure.combinedOutput, "");
  assert(Number.isInteger(proof.denied.status) && proof.denied.status !== 0);
  assert.match(proof.denied.combinedOutput, /EACCES|EROFS|EPERM/);
  assert.equal(
    proof.after,
    "before",
    "Native command changed read-only fixture"
  );
  assert.equal(proof.outerWriteSucceeded, true);
}

export function nativeSandboxProbeScript() {
  async function probe() {
    const fs = await import("node:fs");
    const cp = await import("node:child_process");
    for (const directory of [process.env.CODEX_HOME, process.env.TMPDIR])
      fs.mkdirSync(directory, { recursive: true });
    const fixture = "/sandbox-smoke/outer-writable";
    fs.writeFileSync(fixture, "before");
    const command = (args) => {
      const result = cp.spawnSync(
        "/bin/bash",
        [
          "-o",
          "pipefail",
          "-c",
          '"$@" 2>&1 | /bin/cat',
          "--",
          "/usr/local/bin/codex",
          "sandbox",
          "-c",
          'sandbox_mode="read-only"',
          "--",
          ...args
        ],
        { cwd: "/sandbox-smoke", encoding: "utf8", timeout: 30000 }
      );
      return {
        status: result.status,
        error: result.error?.code ?? null,
        combinedOutput: result.stdout ?? "",
        launcherStderr: result.stderr ?? ""
      };
    };
    const allowed = command(["/bin/true"]);
    const read = command([
      "/usr/local/bin/node",
      "-e",
      'const value=require("node:fs").readFileSync("/sandbox-smoke/outer-writable","utf8");if(value!=="before")process.exit(23);process.stdout.write(value+"\\n")'
    ]);
    const asyncStdio = command([
      "/usr/local/bin/node",
      "-e",
      'const fs=require("node:fs");if(!fs.fstatSync(1).isFIFO()||!fs.fstatSync(2).isFIFO())process.exit(24);process.stdout.write("stdout-pipe\\n",error=>{if(error)process.exit(25);process.stderr.write("stderr-pipe\\n",error=>{if(error)process.exit(26)})})'
    ]);
    const childFailure = command([
      "/usr/local/bin/node",
      "-e",
      "process.exit(23)"
    ]);
    const denied = command([
      "/usr/local/bin/node",
      "-e",
      'require("node:fs").writeFileSync("/sandbox-smoke/outer-writable","changed")'
    ]);
    const after = fs.readFileSync(fixture, "utf8");
    fs.writeFileSync(fixture, "outer-can-write");
    console.log(
      JSON.stringify({
        policy: "read-only",
        transport: "anonymous-pipe-combined",
        allowed,
        read,
        asyncStdio,
        childFailure,
        denied,
        after,
        outerWriteSucceeded:
          fs.readFileSync(fixture, "utf8") === "outer-can-write"
      })
    );
  }
  return `(${probe.toString()})().catch(error => { console.error(error.message); process.exitCode = 1; })`;
}

export async function reviewedSeccompArguments(input, imageId) {
  if (input === undefined) return { args: [], approval: null };
  assert(input && typeof input === "object");
  assert.deepEqual(Object.keys(input).sort(), [
    "approvalPath",
    "approvalSha256",
    "path",
    "sha256"
  ]);
  for (const [file, hash] of [
    [input.path, input.sha256],
    [input.approvalPath, input.approvalSha256]
  ]) {
    assert(typeof file === "string" && path.isAbsolute(file));
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.equal(
      await realpath(file),
      file,
      "Review inputs cannot traverse symlinks"
    );
    assert.equal(await hashFile(file), hash, "Reviewed profile input changed");
  }
  const profile = JSON.parse(await readFile(input.path, "utf8"));
  assert.equal(profile.defaultAction, "SCMP_ACT_ERRNO");
  assert(Array.isArray(profile.syscalls) && profile.syscalls.length > 0);
  const approval = JSON.parse(await readFile(input.approvalPath, "utf8"));
  assert.equal(approval.schema_version, "koed-runtime-seccomp-review-v1");
  assert.equal(approval.status, "approved");
  assert.equal(approval.imageId, imageId);
  assert.equal(approval.profileSha256, input.sha256);
  for (const field of [
    "capabilitiesUnchanged",
    "apparmorUnchanged",
    "noNewPrivileges",
    "readOnlyRoot"
  ])
    assert.equal(
      approval[field],
      true,
      "Reviewed outer policy must stay unchanged"
    );
  return {
    args: ["--security-opt", `seccomp=${input.path}`],
    approval: {
      profileSha256: input.sha256,
      approvalSha256: input.approvalSha256
    }
  };
}

export async function smoke({
  manifestPath,
  output,
  modelPath,
  referenceTokenizer,
  reviewedSeccompProfile
}) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const id = manifest.image.id;
  if (!/^sha256:[a-f0-9]{64}$/.test(id))
    throw new Error("Smoke requires an immutable image ID");
  if (!manifest.binaries.bwrap)
    throw new Error(
      "Native sandbox smoke requires a runtime with pinned bubblewrap"
    );
  const seccomp = await reviewedSeccompArguments(reviewedSeccompProfile, id);
  const inspect = JSON.parse(
    (await execute("docker", ["image", "inspect", id])).stdout
  )[0];
  if (inspect.Id !== id || inspect.Config.User !== "1000:1000")
    throw new Error("Runtime identity/user mismatch");
  if (
    inspect.Config.Labels["koed.benchmark.artifact-sha256"] !==
    manifest.source.artifact_sha256
  )
    throw new Error("Smoke runtime artifact identity mismatch");
  for (const [key, binary] of Object.entries(manifest.binaries)) {
    if (
      inspect.Config.Labels[`koed.benchmark.binary-sha256.${key}`] !==
      binary.sha256
    )
      throw new Error("Smoke native binary identity mismatch");
  }
  const cases = [
    ["node", "node", ["--version"]],
    ["codex", "/usr/local/bin/codex", ["--version"]],
    ["code_mode_host_help", "/usr/local/bin/codex-code-mode-host", ["--help"]],
    ["claude", "/usr/local/bin/claude", ["--version"]],
    ["tokenizer_help", "/usr/local/bin/llama-tokenize", ["--help"]],
    ["server_version", "/usr/local/bin/llama-server", ["--version"]],
    [
      "production_imports",
      "node",
      [
        "--input-type=module",
        "-e",
        [
          "await import('/opt/koed/evals/dist/semantic-judge/index.js');",
          "await import('/opt/koed/embedding-service/dist/env-config.js');",
          "const { CODEX_NAMESPACE_SANDBOX_PROFILE: metadata, namespaceSandboxProfile } = await import('/opt/koed/evals/dist/benchmark/codex-seccomp-profile.js');",
          "const selected = namespaceSandboxProfile({ image: { platform: 'linux/amd64' }, binaries: { codex: metadata.codex, bwrap: metadata.bwrap } });",
          "if (!selected || !metadata.approvedAssetSha256s.includes(selected.sha256)) throw new Error('Compiled namespace profile selection failed');",
          "console.log(JSON.stringify({ productionImportsComplete: true, namespaceProfileSha256: selected.sha256 }));"
        ].join("\n")
      ]
    ]
  ];
  const results = [];
  const label = "container-runtime-smoke-20261020";
  async function cleanupOwned(container) {
    const state = JSON.parse(
      (await execute("docker", ["inspect", container])).stdout
    )[0];
    if (
      state.Image !== id ||
      state.Config.Labels["koed.benchmark.run"] !== label
    )
      throw new Error("Refusing cleanup of unowned container");
    if (state.State.Running)
      await execute("docker", ["stop", "--time", "5", container]);
    await execute("docker", ["rm", container]);
  }
  async function run(name, binary, args, mounts = [], nativeSandbox = false) {
    let container;
    try {
      container = (
        await execute("docker", [
          "create",
          "--name",
          `koed-runtime-${name}-${randomUUID().slice(0, 8)}`,
          "--label",
          `koed.benchmark.run=${label}`,
          "--network",
          "none",
          "--read-only",
          "--user",
          "1000:1000",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--pids-limit",
          "256",
          "--memory",
          "4g",
          "--memory-swap",
          "4g",
          "--cpus",
          "2",
          "--tmpfs",
          "/tmp:rw,noexec,nosuid,nodev,size=268435456,mode=1777",
          ...seccomp.args,
          ...(nativeSandbox
            ? [
                "--tmpfs",
                "/sandbox-smoke:rw,nosuid,nodev,noexec,size=1048576,uid=1000,gid=1000,mode=0700",
                "--env",
                "HOME=/tmp/koed/home",
                "--env",
                "CODEX_HOME=/tmp/koed/home/.codex",
                "--env",
                "TMPDIR=/tmp/koed/tmp",
                "--env",
                "PATH=/usr/local/bin:/usr/bin:/bin"
              ]
            : []),
          ...mounts,
          "--entrypoint",
          binary,
          id,
          ...args
        ])
      ).stdout.trim();
      const start = Date.now();
      const result = await execute("docker", ["start", "-a", container], {
        timeout: 120000,
        maxBuffer: 4 * 1024 * 1024
      });
      const state = JSON.parse(
        (await execute("docker", ["inspect", "--size", container])).stdout
      )[0];
      if (state.State.ExitCode !== 0)
        throw new Error("Offline runtime smoke exited unsuccessfully");
      return {
        name,
        exitCode: state.State.ExitCode,
        elapsedMs: Date.now() - start,
        stdout: result.stdout,
        stderr: result.stderr,
        reclaimedWritableBytes: state.SizeRw
      };
    } finally {
      if (container) await cleanupOwned(container);
    }
  }
  async function receipt(status) {
    await writeFile(
      output,
      JSON.stringify(
        {
          schema_version: "koed-runtime-offline-smoke-v1",
          status,
          imageId: id,
          providerCalls: 0,
          credentialsMounted: false,
          seccompReview: seccomp.approval,
          results
        },
        null,
        2
      ) + "\n",
      { mode: 0o600, flag: "wx" }
    );
  }
  try {
    for (const [name, binary, args] of cases)
      results.push(await run(name, binary, args));
    const nativeSandbox = await run(
      "native_read_only_sandbox",
      "node",
      ["-e", nativeSandboxProbeScript()],
      [],
      true
    );
    results.push(nativeSandbox);
    nativeSandbox.nativeSandboxProof = JSON.parse(nativeSandbox.stdout);
    nativeSandbox.nativeSandboxValidated = false;
    validateNativeSandboxProof(nativeSandbox.nativeSandboxProof);
    nativeSandbox.nativeSandboxValidated = true;
    const nativeMcp = await run(
      "native_mcp_discovery",
      "node",
      ["-e", nativeMcpProbeScript()],
      [],
      true
    );
    results.push(nativeMcp);
    nativeMcp.nativeMcpProof = JSON.parse(nativeMcp.stdout);
    nativeMcp.nativeMcpValidated = false;
    validateNativeMcpProof(nativeMcp.nativeMcpProof);
    nativeMcp.nativeMcpValidated = true;
    if (modelPath || referenceTokenizer) {
      if (
        !modelPath ||
        !referenceTokenizer ||
        !(await lstat(modelPath)).isFile()
      )
        throw new Error(
          "Exact regular GGUF and reference tokenizer required together"
        );
      if (
        (await hashFile(modelPath)) !==
          "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439" ||
        (await hashFile(referenceTokenizer)) !==
          "bcbcb2edd40314e078cc753c980e53324180ee9c4de96ed55c6384b9df2b5a58"
      )
        throw new Error("Unapproved model/reference tokenizer bytes");
      const prompt = "Source grounded Memory: hello, world! <|im_start|>\n";
      const flags = [
        "--ids",
        "--no-bos",
        "--no-escape",
        "--log-disable",
        "-p",
        prompt
      ];
      const reference = JSON.parse(
        (
          await execute(referenceTokenizer, ["-m", modelPath, ...flags], {
            maxBuffer: 1024 * 1024
          })
        ).stdout
      );
      const result = await run(
        "tokenizer_equivalence",
        "/usr/local/bin/llama-tokenize",
        ["-m", "/models/embedding.gguf", ...flags],
        [
          "--mount",
          `type=bind,src=${modelPath},dst=/models/embedding.gguf,readonly`
        ]
      );
      const actual = JSON.parse(result.stdout);
      if (JSON.stringify(reference) !== JSON.stringify(actual))
        throw new Error("Pinned tokenizer token IDs differ");
      results.push({
        ...result,
        tokenIdsMatch: true,
        tokenCount: actual.length
      });
    }
  } catch (error) {
    await receipt("failed");
    throw error;
  }
  await receipt("complete");
  return results.map(({ name, exitCode }) => ({ name, exitCode }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(
    JSON.stringify(
      await smoke(JSON.parse(await readFile(process.argv[2], "utf8")))
    )
  );
