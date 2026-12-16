import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  claudeFixtureArguments,
  claudeInstructionCondition,
  inspectNativeClient,
  nativeHarness,
  parseClaudeOutput,
  nativeClaudeEnvironment,
  nativeEventTrace,
  runNativeCommand,
  benchmarkNativeClientEnvironment
} from "./native-client.js";
import { probeCodexSubscriptionQuota } from "./native-client.js";

const roots: string[] = [];

it("streams positive quota evidence to the outer scheduler once per native measurement", async () => {
  const event = {
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed_warning",
      rateLimitType: "seven_day_opus",
      utilization: 0.85,
      resetsAt: 1793500000,
      oauth_token: "fixture-private-grant"
    },
    session_id: "fixture-private-session"
  };
  const { root, binary } = await stub(`
    const event = ${JSON.stringify(JSON.stringify(event))};
    process.stdout.write(event.slice(0, 30));
    setTimeout(() => { process.stdout.write(event.slice(30) + '\\n' + event + '\\n'); }, 10);
  `);
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    const result = await runNativeCommand(binary, [], {
      cwd: root,
      harness: "claude",
      env: { ...process.env, KOED_BENCHMARK_PROGRESS: "1" }
    });
    const lines = output.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith("KOED_BENCHMARK_QUOTA "));
    expect(lines).toHaveLength(1);
    const evidence = JSON.parse(
      lines[0]!.slice("KOED_BENCHMARK_QUOTA ".length)
    ) as { schema_version: string; signals: unknown[] };
    expect(evidence.schema_version).toBe("koed-subscription-quota-v1");
    expect(evidence.signals).toHaveLength(1);
    expect(evidence.signals[0]).toMatchObject({
      provider: "claude",
      status: "warning",
      scope: "seven_day_opus",
      usedPercent: 85,
      resetsAt: 1793500000
    });
    expect(lines[0]).not.toContain("private");
    expect(result.quotaSignals).toHaveLength(1);
  } finally {
    output.mockRestore();
  }
});

it.each([
  { harness: "codex" as const, progress: "0" },
  { harness: undefined, progress: "1" }
])(
  "keeps outer quota output opt-in with an explicit provider: %j",
  async ({ harness, progress }) => {
    const { root, binary } = await stub(
      `console.log(JSON.stringify({type:'error',message:"You've hit your usage limit"}));`
    );
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      await runNativeCommand(binary, [], {
        cwd: root,
        harness,
        env: { ...process.env, KOED_BENCHMARK_PROGRESS: progress }
      });
      expect(
        output.mock.calls.filter(([line]) =>
          String(line).startsWith("KOED_BENCHMARK_QUOTA ")
        )
      ).toHaveLength(0);
    } finally {
      output.mockRestore();
    }
  }
);

it("reads Codex subscription quota through initialized account RPCs without opening a turn", async () => {
  const { root, binary } = await stub(`
    const readline = require('node:readline');
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      let result;
      if (request.method === 'initialize') result = {};
      else if (request.method === 'initialized') return;
      else if (request.method === 'account/read') result = {account:{type:'chatgpt',email:'private@example.com'}};
      else if (request.method === 'account/rateLimits/read') result = {rateLimits:{limitId:'codex',primary:{usedPercent:100,resetsAt:1793500000,windowDurationMins:300}}};
      else process.exit(42);
      console.log(JSON.stringify({id:request.id,result}));
    });
  `);
  const result = await probeCodexSubscriptionQuota(binary, { cwd: root });
  expect(result).toMatchObject({
    available: true,
    reason: null,
    signals: [{ status: "exhausted", resetsAt: 1793500000 }]
  });
  expect(JSON.stringify(result)).not.toContain("private@example.com");
});

it("does not treat API-key accounts as subscription allowance", async () => {
  const { root, binary } = await stub(`
    const readline = require('node:readline');
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      if(request.method==='initialized') return;
      console.log(JSON.stringify({id:request.id,result:request.method==='account/read'?{account:{type:'apiKey'}}:{}}));
    });
  `);
  expect(await probeCodexSubscriptionQuota(binary, { cwd: root })).toEqual({
    available: false,
    reason: "not_subscription",
    signals: []
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
});

const controlledEnvironment = (): NodeJS.ProcessEnv => ({
  KOED_BENCHMARK_CONTAINER_POLICY: "koed-clean-container-v1",
  HOME: "/roles/subject",
  PATH: process.env.PATH,
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  TMPDIR: "/tmp",
  CODEX_HOME: "/roles/subject/.codex",
  CODEX_CONFIG_PATH: "/roles/subject/.codex/config.toml",
  KOED_BENCHMARK_CODEX_AUTHORITY: "/auth/codex.json",
  CLAUDE_CONFIG_DIR: "/roles/subject/.claude",
  CLAUDE_CODE_OAUTH_TOKEN: "fixture-subscription-grant",
  XDG_CONFIG_HOME: "/roles/subject/.config",
  XDG_CACHE_HOME: "/roles/subject/.cache",
  DATABASE_URL: "postgres://fixture:secret@database/fixture",
  PG_PASSWORD: "fixture-pg-secret",
  EMBEDDING_SERVICE_TOKEN: "fixture-embedding-secret",
  REDIS_URL: "redis://fixture:secret@redis/0",
  OPENAI_API_KEY: "fixture-other-provider-secret",
  ANTHROPIC_API_KEY: "fixture-api-secret",
  ANTHROPIC_AUTH_TOKEN: "fixture-bearer-secret",
  HTTP_PROXY: "http://fixture:secret@proxy",
  HTTPS_PROXY: "http://fixture:secret@proxy",
  NO_PROXY: "fixture-proxy-routing",
  OPENAI_BASE_URL: "http://fixture-provider",
  ANTHROPIC_BASE_URL: "http://fixture-provider",
  DOCKER_HOST: "unix:///fixture/docker.sock",
  SSH_AUTH_SOCK: "/fixture/ssh.sock",
  KOED_CAPTURE_TOKEN: "fixture-capture-secret",
  NODE_OPTIONS: "--inspect=0"
});

it.each(["codex", "claude"] as const)(
  "limits controlled %s subprocesses to runtime metadata and its subscription grant",
  async (harness) => {
    const { root, binary } = await stub(
      "console.log(JSON.stringify({env:process.env,args:process.argv.slice(2)}))"
    );
    const environment = controlledEnvironment();
    const fixtureArguments = [
      "--mcp-config",
      JSON.stringify({
        mcpServers: { fixture: { env: { FIXTURE_RESULT: "case payload" } } }
      })
    ];
    const result = await runNativeCommand(binary, fixtureArguments, {
      cwd: root,
      harness,
      env:
        harness === "claude"
          ? nativeClaudeEnvironment(environment)
          : environment
    });
    expect(result.exitCode).toBe(0);
    const observed = JSON.parse(result.stdout) as {
      env: Record<string, string>;
      args: string[];
    };
    expect(observed.args).toEqual(fixtureArguments);
    expect(observed.env).toMatchObject({
      HOME: environment.HOME,
      LANG: "C.UTF-8",
      XDG_CONFIG_HOME: environment.XDG_CONFIG_HOME,
      KOED_BENCHMARK_CONTAINER_POLICY: "koed-clean-container-v1"
    });
    for (const name of [
      "DATABASE_URL",
      "PG_PASSWORD",
      "EMBEDDING_SERVICE_TOKEN",
      "REDIS_URL",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
      "OPENAI_BASE_URL",
      "ANTHROPIC_BASE_URL",
      "DOCKER_HOST",
      "SSH_AUTH_SOCK",
      "KOED_CAPTURE_TOKEN",
      "NODE_OPTIONS"
    ])
      expect(observed.env[name], name).toBeUndefined();
    if (harness === "codex") {
      expect(observed.env).toMatchObject({
        CODEX_HOME: environment.CODEX_HOME,
        CODEX_CONFIG_PATH: environment.CODEX_CONFIG_PATH,
        KOED_BENCHMARK_CODEX_AUTHORITY:
          environment.KOED_BENCHMARK_CODEX_AUTHORITY
      });
      expect(observed.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(observed.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    } else {
      expect(observed.env).toMatchObject({
        CLAUDE_CODE_OAUTH_TOKEN: "fixture-subscription-grant",
        CLAUDE_CONFIG_DIR: environment.CLAUDE_CONFIG_DIR,
        CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS: "1"
      });
      expect(observed.env.CODEX_HOME).toBeUndefined();
      expect(observed.env.CODEX_CONFIG_PATH).toBeUndefined();
      expect(observed.env.KOED_BENCHMARK_CODEX_AUTHORITY).toBeUndefined();
    }
  }
);

it("keeps host diagnostic custody unchanged and requires an explicit controlled harness", async () => {
  const environment = {
    HOME: "/host/fixture",
    DATABASE_URL: "host-diagnostic-fixture"
  };
  expect(benchmarkNativeClientEnvironment("codex", environment)).toBe(
    environment
  );
  const { root, binary } = await stub("console.log('fixture')");
  await expect(
    runNativeCommand(binary, [], { cwd: root, env: controlledEnvironment() })
  ).rejects.toThrow(/explicit harness/);
  expect(() =>
    benchmarkNativeClientEnvironment("codex", {
      KOED_BENCHMARK_CONTAINER_POLICY: "unknown"
    })
  ).toThrow();
});

it("inspects controlled Claude version and effort support without an auth grant", async () => {
  const { binary } = await stub(
    "if(process.env.DATABASE_URL)process.exit(9);console.log(process.argv.includes('--version')?'fixture-native 1':'--effort <level> Effort (low, medium, high)')"
  );
  vi.stubEnv("KOED_BENCHMARK_CONTAINER_POLICY", "koed-clean-container-v1");
  vi.stubEnv("DATABASE_URL", "fixture-controlplane-secret");
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  expect(inspectNativeClient("claude", binary, "low")).toMatchObject({
    harnessVersion: "fixture-native 1"
  });
});

async function stub(source: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-native-stub-"));
  roots.push(root);
  const binary = path.join(root, "native");
  await writeFile(binary, `#!${process.execPath}\n${source}`);
  await chmod(binary, 0o700);
  return { root, binary };
}

it("runs the native binary with explicit Claude configuration and exact model/effort", async () => {
  const { root, binary } = await stub(`
    const args = process.argv.slice(2);
    if (args[0] === '--version') console.log('stub-native 1.0');
    else if (args[0] === '--help') console.log('--effort <level> Effort (low, medium, high, xhigh, max)');
    else console.log(JSON.stringify(args));
  `);
  expect(inspectNativeClient("claude", binary, "high")).toMatchObject({
    harnessVersion: "stub-native 1.0",
    requestedReasoningEffort: "high"
  });
  const argv = claudeFixtureArguments({
    model: "haiku-model",
    reasoningEffort: "high",
    serverName: "fixture",
    serverPath: "/fixture.js",
    serverEnvironment: { CASE: "one" },
    allowedTools: ["memory_answer"],
    prompt: "Exact fixture prompt"
  });
  const result = await runNativeCommand(binary, argv, { cwd: root });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(argv);
  expect(argv).toEqual(
    expect.arrayContaining([
      "--strict-mcp-config",
      "--no-session-persistence",
      "--permission-mode",
      "dontAsk",
      "--effort",
      "high",
      "haiku-model"
    ])
  );
  expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("");
  expect(JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!)).toMatchObject({
    mcpServers: {
      fixture: {
        command: process.execPath,
        args: ["/fixture.js"],
        env: { CASE: "one" }
      }
    }
  });
  expect(argv.at(-1)).toBe("Exact fixture prompt");
});

it("rejects unadvertised effort and unknown harnesses", async () => {
  const { binary } = await stub(
    `console.log(process.argv.includes('--version') ? 'native 1' : '--effort <level> Effort (low, medium, high)');`
  );
  expect(() => inspectNativeClient("claude", binary, "max")).toThrow(
    "does not advertise effort max"
  );
  expect(() => nativeHarness("other")).toThrow("Unsupported native harness");
});

it("uses the product local-subscription environment and original secure-storage identity", () => {
  expect(
    nativeClaudeEnvironment({
      HOME: "/operator-home",
      PATH: "/native/bin",
      CLAUDE_CONFIG_DIR: "/operator-config",
      ANTHROPIC_API_KEY: "not-forwarded",
      CLAUDE_CODE_OAUTH_TOKEN: "not-copied",
      DATABASE_URL: "not-forwarded"
    })
  ).toEqual({
    HOME: "/operator-home",
    PATH: "/native/bin",
    CLAUDE_CONFIG_DIR: "/operator-config",
    CLAUDE_SECURESTORAGE_CONFIG_DIR: "/operator-config",
    CLAUDE_AGENT_SDK_CLIENT_APP: "koed/benchmark-native-client",
    MCP_SDK_GENERATION: "v2",
    MCP_PROTOCOL_NEGOTIATION: "auto",
    CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS: "1"
  });
  expect(
    nativeClaudeEnvironment({ HOME: "/operator-home" })
      .CLAUDE_SECURESTORAGE_CONFIG_DIR
  ).toBe("");
});

it("reports only global instruction presence and hash, distinguishing unavailable observations", async () => {
  const { root } = await stub("");
  const env = { CLAUDE_CONFIG_DIR: root };
  expect(claudeInstructionCondition(env).potentialGlobalClaudeMd).toEqual({
    present: false,
    sha256: null,
    status: "absent"
  });
  await writeFile(path.join(root, "CLAUDE.md"), "synthetic instructions");
  expect(claudeInstructionCondition(env).potentialGlobalClaudeMd).toEqual({
    present: true,
    sha256: "cd0f22e22c95e40000b8e4fe08edda424ca80e0a8d2853c5cdf805bcb43301ed",
    status: "present"
  });
  expect(
    claudeInstructionCondition({ CLAUDE_CONFIG_DIR: path.join(root, "native") })
      .potentialGlobalClaudeMd
  ).toEqual({ present: null, sha256: null, status: "unavailable" });
});

it("retains native process failures and parses native terminal events", async () => {
  const { root, binary } = await stub(
    `console.error('unsupported effort for model'); process.exitCode = 2;`
  );
  expect(await runNativeCommand(binary, [], { cwd: root })).toMatchObject({
    exitCode: 2,
    stderr: "unsupported effort for model\n"
  });
  expect(
    parseClaudeOutput(
      '{"type":"system","subtype":"init","model":"actual-model"}\n{"type":"result","result":"answer"}\n'
    )
  ).toEqual({
    observedModel: "actual-model",
    finalResponse: "answer",
    error: null
  });
  expect(
    parseClaudeOutput(
      '{"type":"result","is_error":true,"errors":["unsupported model"]}'
    ).error
  ).toBe("unsupported model");
  expect(parseClaudeOutput("").error).toContain("no terminal result");
});

it("retains bounded native model/usage/event diagnostics with explicit instruction-free scope", () => {
  const trace = nativeEventTrace(
    [
      {
        type: "system",
        subtype: "init",
        model: "actual-model",
        instructions: "private source",
        cwd: "/private/path"
      },
      {
        type: "assistant",
        message: {
          model: "actual-model",
          content: [{ type: "text", text: "private output" }],
          usage: { input_tokens: 12 }
        }
      },
      {
        type: "item.completed",
        item: {
          type: "mcp_tool_call",
          tool: "memory_answer",
          arguments: { query: "fixture query" },
          result: "private tool result"
        }
      },
      { type: "result", usage: { output_tokens: 7 } }
    ]
      .map((event) => JSON.stringify(event))
      .join("\n")
  );
  expect(trace).toMatchObject({
    observedModel: "actual-model",
    truncated: false,
    usage: [{ input_tokens: 12 }, { output_tokens: 7 }],
    invalidJsonLines: 0
  });
  expect(trace.events).toEqual([
    { type: "system", subtype: "init", model: "actual-model" },
    {
      type: "assistant",
      contentBlockTypes: ["text"],
      usage: { input_tokens: 12 }
    },
    {
      type: "item.completed",
      item: {
        type: "mcp_tool_call",
        tool: "memory_answer",
        arguments: { query: "fixture query" }
      }
    },
    { type: "result", usage: { output_tokens: 7 } }
  ]);
  const bounded = nativeEventTrace(
    Array.from({ length: 200 }, () =>
      JSON.stringify({ type: "item.started", subtype: "x".repeat(1000) })
    ).join("\n")
  );
  expect(bounded.truncated).toBe(true);
  expect(bounded.retainedBytes).toBeLessThanOrEqual(64_000);
  expect(bounded.events.length).toBeLessThanOrEqual(100);
});

it("retains sanitized native startup errors without tool bodies or environment objects", () => {
  const trace = nativeEventTrace(
    [
      {
        type: "item.completed",
        item: {
          type: "error",
          message:
            "MCP startup failed: handshake denied secret-credential\u001b",
          result: "private tool result",
          env: { PRIVATE_VALUE: "private environment" }
        }
      },
      { type: "error", message: "Transport closed" },
      {
        type: "turn.failed",
        error: { message: "MCP initialization timed out" }
      },
      {
        type: "result",
        is_error: true,
        errors: ["Authentication failed: secret-credential"],
        result: "MCP unavailable"
      }
    ]
      .map((event) => JSON.stringify(event))
      .join("\n"),
    "codex",
    { API_TOKEN: "secret-credential" }
  );
  expect(trace.events).toEqual([
    {
      type: "item.completed",
      item: {
        type: "error",
        message:
          "MCP startup failed: handshake denied [REDACTED_EXECUTION_CREDENTIAL] "
      }
    },
    { type: "error", message: "Transport closed" },
    { type: "turn.failed", error: "MCP initialization timed out" },
    {
      type: "result",
      is_error: true,
      errors: ["Authentication failed: [REDACTED_EXECUTION_CREDENTIAL]"],
      message: "MCP unavailable"
    }
  ]);
  expect(trace.truncated).toBe(false);
});

it("bounds error text after credential redaction and retains the error event", () => {
  const secret = "credential".repeat(300);
  const trace = nativeEventTrace(
    JSON.stringify({
      type: "item.completed",
      item: {
        type: "error",
        message: `MCP startup failure: ${secret} ${"x".repeat(10_000)}`
      }
    }),
    "codex",
    { API_TOKEN: secret }
  );
  const item = trace.events[0]!.item as { message: string };
  expect(item.message).toHaveLength(2_000);
  expect(item.message).toContain("[REDACTED_EXECUTION_CREDENTIAL]");
  expect(item.message).not.toContain("credential");
  expect(trace.truncated).toBe(true);
  expect(trace.retainedBytes).toBeLessThanOrEqual(8_000);
});

async function descendantFixture() {
  const { root, binary } = await stub(`
    const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(`
      const fs = require('node:fs');
      process.on('SIGTERM', () => {});
      process.on('SIGINT', () => {});
      fs.writeFileSync(process.env.READY_PATH, 'ready');
      setTimeout(() => fs.writeFileSync(process.env.LEAK_PATH, 'leaked'), 1400);
      setInterval(() => {}, 1000);
    `)}], { stdio: 'inherit' });
    setInterval(() => {}, 1000);
  `);
  return {
    root,
    binary,
    ready: path.join(root, "ready"),
    leak: path.join(root, "leak")
  };
}

it.skipIf(process.platform === "win32")(
  "kills timeout descendants that retain output pipes and ignore SIGTERM",
  async () => {
    const fixture = await descendantFixture();
    const started = performance.now();
    const result = await runNativeCommand(fixture.binary, [], {
      cwd: fixture.root,
      timeoutMs: 300,
      env: {
        ...process.env,
        READY_PATH: fixture.ready,
        LEAK_PATH: fixture.leak
      }
    });
    expect(result.exitCode).toBe(-1);
    expect(performance.now() - started).toBeLessThan(1200);
    expect(await readFile(fixture.ready, "utf8")).toBe("ready");
    await new Promise((resolve) => setTimeout(resolve, 1400));
    await expect(readFile(fixture.leak, "utf8")).rejects.toMatchObject({
      code: "ENOENT"
    });
  }
);

it.skipIf(process.platform === "win32").each(["SIGTERM", "SIGINT"] as const)(
  "forwards umbrella %s cancellation to detached native descendants",
  async (cancellationSignal) => {
    const fixture = await descendantFixture();
    const adapter = fileURLToPath(
      new URL("./native-client.ts", import.meta.url)
    );
    const worker = path.join(fixture.root, "umbrella.mjs");
    await writeFile(
      worker,
      `
    import { registerHooks } from 'node:module';
    registerHooks({resolve(specifier, context, nextResolve) {
      if (specifier === './subscription-quota.js' && context.parentURL?.endsWith('/native-client.ts'))
        return nextResolve('./subscription-quota.ts', context);
      if (specifier === '../semantic-judge/execution-privacy.js' && context.parentURL?.endsWith('/native-client.ts'))
        return nextResolve('../semantic-judge/execution-privacy.ts', context);
      return nextResolve(specifier, context);
    }});
    const { runNativeCommand } = await import(${JSON.stringify(adapter)});
    import { existsSync } from 'node:fs';
    const pending = runNativeCommand(${JSON.stringify(fixture.binary)}, [], { cwd: ${JSON.stringify(fixture.root)} });
    const ready = setInterval(() => {
      if (existsSync(process.env.READY_PATH)) { clearInterval(ready); console.log('ready'); }
    }, 10);
    await pending;
  `
    );
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", worker],
      {
        env: {
          ...process.env,
          READY_PATH: fixture.ready,
          LEAK_PATH: fixture.leak
        },
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    const closed = once(child, "close") as Promise<
      [number | null, NodeJS.Signals | null]
    >;
    try {
      await once(child.stdout, "data");
      child.kill(cancellationSignal);
      const [code, signal] = await closed;
      expect(code).toBeNull();
      expect(signal).toBe(cancellationSignal);
      await new Promise((resolve) => setTimeout(resolve, 1400));
      await expect(readFile(fixture.leak, "utf8")).rejects.toMatchObject({
        code: "ENOENT"
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
    }
  }
);

it("shares cancellation listeners across concurrent adapters and removes them after completion or spawn failure", async () => {
  const { root, binary } = await stub("setTimeout(() => {}, 100);");
  const before = [
    process.listenerCount("SIGTERM"),
    process.listenerCount("SIGINT")
  ];
  const runs = [
    runNativeCommand(binary, [], { cwd: root }),
    runNativeCommand(binary, [], { cwd: root })
  ];
  expect([
    process.listenerCount("SIGTERM"),
    process.listenerCount("SIGINT")
  ]).toEqual(before.map((count) => count + 1));
  await Promise.all(runs);
  expect([
    process.listenerCount("SIGTERM"),
    process.listenerCount("SIGINT")
  ]).toEqual(before);
  await expect(
    runNativeCommand(path.join(root, "missing"), [], { cwd: root })
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect([
    process.listenerCount("SIGTERM"),
    process.listenerCount("SIGINT")
  ]).toEqual(before);
});
