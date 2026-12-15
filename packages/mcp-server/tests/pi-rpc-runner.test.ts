import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  assertPiVersionCompatibility,
  checkPiAvailability,
  listPiModels,
  piRpcEnvironment,
  resolvePiExecutable,
  runPiRpcTask
} from "../src/pi-rpc-runner.js";

describe("Pi RPC runtime boundaries", () => {
  it("enforces supported minimum version", () => {
    expect(() => assertPiVersionCompatibility("0.84.2")).not.toThrow();
    expect(() => assertPiVersionCompatibility("0.85.0")).not.toThrow();
    expect(() => assertPiVersionCompatibility("0.84.1")).toThrow(
      "requires Pi 0.84.2 or newer"
    );
    expect(() => assertPiVersionCompatibility("unknown")).toThrow(
      "requires Pi 0.84.2 or newer"
    );
  });

  it.skipIf(process.platform === "win32")(
    "finds Pi under a colon-containing home without adding PATH fragments",
    () => {
      const root = mkdtempSync(join(tmpdir(), "koed-pi-colon-"));
      const platform = vi
        .spyOn(process, "platform", "get")
        .mockReturnValue("darwin");
      try {
        const env = { HOME: join(root, "pi:work"), PATH: "tools::/bin" };
        const bin = join(env.HOME, ".local/bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "pi"), "#!/bin/sh\n", { mode: 0o700 });
        expect(piRpcEnvironment(env).PATH?.split(":")).toEqual([
          "/bin",
          "/opt/homebrew/bin",
          "/usr/local/bin"
        ]);
        expect(resolvePiExecutable(env)).toBe(realpathSync(join(bin, "pi")));
      } finally {
        platform.mockRestore();
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it.each(["", "  "])(
    "only falls back for blank Pi overrides on macOS (%j)",
    (override) => {
      const root = mkdtempSync(join(tmpdir(), "koed-pi-override-"));
      try {
        const env = { PATH: root, KOED_PI_EXECUTABLE: override };
        const launcher = join(root, "pi");
        writeFileSync(launcher, "#!/bin/sh\n", { mode: 0o700 });
        expect(resolvePiExecutable(env, { platform: "darwin" })).toBe(
          realpathSync(launcher)
        );
        for (const platform of ["linux", "win32"] as const) {
          expect(() => resolvePiExecutable(env, { platform })).toThrow(
            "Pi was not found"
          );
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it("canonicalizes configured executable discovery", () => {
    const root = mkdtempSync(join(tmpdir(), "koed-pi-discovery-"));
    const executable = join(root, "pi-real");
    const link = join(root, "pi");
    writeFileSync(executable, "#!/bin/sh\nexit 0\n");
    chmodSync(executable, 0o700);
    symlinkSync(executable, link);
    expect(resolvePiExecutable({ KOED_PI_EXECUTABLE: link })).toBe(
      realpathSync(executable)
    );
    expect(() =>
      resolvePiExecutable({ KOED_PI_EXECUTABLE: "relative/pi" })
    ).toThrow("must be an absolute path");
  });

  it.skipIf(process.platform === "win32")(
    "uses one Finder PATH for Pi discovery and its launcher dependencies",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "koed-pi-finder-rpc-"));
      const inherited = join(root, "bin");
      const fallback = join(root, ".local/bin");
      const launcher = join(fallback, "pi");
      try {
        mkdirSync(inherited);
        mkdirSync(fallback, { recursive: true });
        writeFileSync(launcher, '#!/bin/sh\nexec koed-test-pi "$@"\n', {
          mode: 0o700
        });
        writeFileSync(
          join(inherited, "koed-test-pi"),
          `#!/bin/sh
if [ "$1" = --version ]; then echo 1.10.0; exit 0; fi
IFS= read -r request
id=$(printf '%s' "$request" | cut -d '"' -f 4)
printf '{"id":"%s","type":"response","success":true,"data":{"models":[]}}\\n' "$id"
`,
          { mode: 0o700 }
        );
        writeFileSync(
          join(fallback, "koed-test-pi"),
          '#!/bin/sh\n[ "$1" = --version ] && echo 0.84.1\n',
          { mode: 0o700 }
        );
        const env = {
          HOME: root,
          PATH: `${inherited}:/usr/bin:/bin:${inherited}`
        };
        const platform = vi
          .spyOn(process, "platform", "get")
          .mockReturnValue("darwin");
        try {
          expect(await checkPiAvailability(env)).toMatchObject({
            available: true,
            executablePath: realpathSync(launcher),
            version: "1.10.0",
            authenticationState: "unauthenticated"
          });
          expect(piRpcEnvironment(env).PATH?.split(":")).toEqual([
            inherited,
            "/usr/bin",
            "/bin",
            fallback,
            join(root, ".local/share/fnm/aliases/default/bin"),
            "/opt/homebrew/bin",
            "/usr/local/bin",
            join(root, ".pi/agent/bin")
          ]);
          platform.mockReturnValue("linux");
          expect(piRpcEnvironment(env).PATH).toBe(env.PATH);
        } finally {
          platform.mockRestore();
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "handles Pi closing stdin before the next capability request",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "koed-pi-closed-input-"));
      const executable = join(root, "pi");
      try {
        writeFileSync(
          executable,
          `#!/bin/sh
IFS= read -r request
exec 0<&-
id=$(printf '%s' "$request" | cut -d '"' -f 4)
printf '{"id":"%s","type":"response","success":true,"data":{"models":[{"provider":"local","id":"test"}]}}\\n' "$id"
sleep 2
`,
          { mode: 0o700 }
        );
        expect(
          await listPiModels({
            KOED_PI_EXECUTABLE: executable,
            PATH: "/usr/bin:/bin"
          })
        ).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it("resolves Windows npm shims to a verifiable Node entry point", () => {
    const root = mkdtempSync(join(tmpdir(), "koed-pi-windows-"));
    const shim = join(root, "pi.cmd");
    const entry = join(
      root,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "cli.js"
    );
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(shim, "@echo off\r\n");
    writeFileSync(entry, "console.log('0.84.2');\n");

    expect(
      resolvePiExecutable(
        { PATH: root, PATHEXT: ".CMD;.EXE" },
        { platform: "win32" }
      )
    ).toBe(realpathSync(entry));
  });

  it("derives effective reasoning levels from Pi RPC per model", async () => {
    const root = mkdtempSync(join(tmpdir(), "koed-pi-models-"));
    const executable = join(root, "pi");
    writeFileSync(
      executable,
      `#!/usr/bin/env node
let selected = "";
process.stdin.setEncoding("utf8");
let input = "";
process.stdin.on("data", chunk => {
  input += chunk;
  let newline;
  while ((newline = input.indexOf("\\n")) >= 0) {
    const command = JSON.parse(input.slice(0, newline));
    input = input.slice(newline + 1);
    let data = {};
    if (command.type === "get_available_models") data = { models: [
      { provider: "local", id: "plain", reasoning: false },
      { provider: "subscription", id: "thinking", reasoning: true }
    ] };
    if (command.type === "set_model") selected = command.modelId;
    if (command.type === "get_available_thinking_levels") data = {
      levels: selected === "plain" ? ["off"] : ["off", "low", "high"]
    };
    process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: command.type, success: true, data }) + "\\n");
  }
});
`
    );
    chmodSync(executable, 0o700);

    await expect(
      listPiModels({ KOED_PI_EXECUTABLE: executable, PATH: process.env.PATH })
    ).resolves.toEqual([
      {
        id: "local/plain",
        provider: "local",
        model: "plain",
        supportedReasoningEfforts: ["off"]
      },
      {
        id: "subscription/thinking",
        provider: "subscription",
        model: "thinking",
        supportedReasoningEfforts: ["off", "low", "high"]
      }
    ]);
  });

  it("reports unknown authentication for malformed model discovery", async () => {
    const root = mkdtempSync(join(tmpdir(), "koed-pi-invalid-models-"));
    const executable = join(root, "pi");
    writeFileSync(
      executable,
      `#!/usr/bin/env node
if (process.argv[2] === "--version") {
  process.stdout.write("0.84.2\\n");
  process.exit(0);
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  const command = JSON.parse(chunk.trim());
  process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: command.type, success: true, data: {} }) + "\\n");
});
`
    );
    chmodSync(executable, 0o700);

    await expect(
      checkPiAvailability({
        KOED_PI_EXECUTABLE: executable,
        PATH: process.env.PATH
      })
    ).resolves.toMatchObject({
      available: true,
      authenticated: false,
      authenticationState: "unknown",
      models: [],
      error: "Pi RPC returned an invalid available-models response"
    });
  });

  it("reports partial model capability discovery", async () => {
    const root = mkdtempSync(join(tmpdir(), "koed-pi-partial-models-"));
    const executable = join(root, "pi");
    writeFileSync(
      executable,
      `#!/usr/bin/env node
if (process.argv[2] === "--version") {
  process.stdout.write("0.84.2\\n");
  process.exit(0);
}
let selected = "";
process.stdin.setEncoding("utf8");
let input = "";
process.stdin.on("data", chunk => {
  input += chunk;
  let newline;
  while ((newline = input.indexOf("\\n")) >= 0) {
    const command = JSON.parse(input.slice(0, newline));
    input = input.slice(newline + 1);
    if (command.type === "get_available_models") {
      process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: command.type, success: true, data: { models: [{ provider: "test", id: "good" }, { provider: "test", id: "bad" }, { provider: " ", id: " " }] } }) + "\\n");
      continue;
    }
    if (command.type === "set_model") {
      selected = command.modelId;
      process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: command.type, success: selected !== "bad", error: selected === "bad" ? "unavailable" : undefined, data: {} }) + "\\n");
      continue;
    }
    process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: command.type, success: true, data: { levels: ["off"] } }) + "\\n");
  }
});
`
    );
    chmodSync(executable, 0o700);

    await expect(
      checkPiAvailability({
        KOED_PI_EXECUTABLE: executable,
        PATH: process.env.PATH
      })
    ).resolves.toMatchObject({
      available: true,
      authenticated: true,
      authenticationState: "authenticated",
      models: [
        {
          id: "test/good",
          provider: "test",
          model: "good",
          supportedReasoningEfforts: ["off"]
        }
      ],
      error: "Pi capability discovery skipped 2 of 3 model candidates."
    });
  });

  it("cancels RPC worker and terminates process tree", async () => {
    const root = mkdtempSync(join(tmpdir(), "koed-pi-cancel-"));
    const executable = join(root, "pi");
    const bridge = join(
      root,
      "integrations",
      "pi",
      "extensions",
      "structured-result.mjs"
    );
    mkdirSync(join(root, "integrations", "pi", "extensions"), {
      recursive: true
    });
    writeFileSync(bridge, "export default () => {};\n");
    writeFileSync(
      executable,
      `#!/usr/bin/env node
process.stdin.once("data",()=>{
  process.stdout.write(JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"toolUse",usage:{input:10,cacheRead:20,cacheWrite:5,output:7,totalTokens:42}}})+"\\n");
  setInterval(()=>{},1000);
});
`
    );
    chmodSync(executable, 0o700);
    const controller = new AbortController();
    await expect(
      runPiRpcTask(
        "wait",
        {
          provider: "pi",
          model: "test/model",
          reasoningEffort: "off",
          cwd: root,
          env: { KOED_HOME: root, PATH: process.env.PATH },
          executablePath: executable,
          clientName: "test",
          systemPrompt: "test",
          outputSchema: { type: "object" },
          signal: controller.signal,
          onProgress: () => controller.abort()
        },
        5_000
      )
    ).rejects.toMatchObject({
      message: "Pi RPC task was cancelled",
      tokenUsage: { last: { totalTokens: 42, inputTokens: 35 } }
    });
  });

  it("reports parsed RPC events as provider activity", async () => {
    const root = mkdtempSync(join(tmpdir(), "koed-pi-progress-"));
    const executable = join(root, "pi");
    const bridge = join(
      root,
      "integrations",
      "pi",
      "extensions",
      "structured-result.mjs"
    );
    mkdirSync(join(root, "integrations", "pi", "extensions"), {
      recursive: true
    });
    writeFileSync(bridge, "export default () => {};\n");
    writeFileSync(
      executable,
      `#!/usr/bin/env node
process.stdin.once("data", () => {
  process.stdout.write(JSON.stringify({ type: "message_update" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolName: "koed_structured_result", result: { details: { value: { ok: true } } } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
});
`
    );
    chmodSync(executable, 0o700);
    const onProgress = vi.fn();

    await expect(
      runPiRpcTask(
        "test",
        {
          provider: "pi",
          model: "test/model",
          reasoningEffort: "off",
          cwd: root,
          env: { KOED_HOME: root, PATH: process.env.PATH },
          executablePath: executable,
          clientName: "test",
          systemPrompt: "test",
          outputSchema: { type: "object" },
          onProgress
        },
        5_000
      )
    ).resolves.toMatchObject({ text: JSON.stringify({ ok: true }) });
    expect(onProgress).toHaveBeenCalledWith("Pi provider activity");
  });

  it("lets the Pi worker retrieve evidence and correct a rejected result before finishing", async () => {
    const root = mkdtempSync(join(tmpdir(), "koed-pi-tool-correction-"));
    const executable = join(root, "pi");
    mkdirSync(join(root, "integrations/pi/extensions"), { recursive: true });
    writeFileSync(
      join(root, "integrations/pi/extensions/structured-result.mjs"),
      "export default () => {};\n"
    );
    writeFileSync(
      executable,
      `#!/usr/bin/env node
import fs from "node:fs";
process.stdin.once("data", async () => {
  const bridge = JSON.parse(fs.readFileSync(process.env.KOED_PI_WORKER_TOOLS, "utf8"));
  const call = (name, value) => fetch(bridge.url, { method: "POST", headers: { authorization: bridge.authorization }, body: JSON.stringify({ name, value }) });
  if (!bridge.tools.some(t => t.wireName === "koed_memory_search")) process.exit(11);
  const evidence = await call("koed_memory_search", { query: "synthetic question" });
  if (!(await evidence.json()).success) process.exit(12);
  const rejected = await call("koed_structured_result", { valid: false });
  if (rejected.status !== 422) process.exit(13);
  const accepted = await call("koed_structured_result", { valid: true });
  const result = await accepted.json();
  if (accepted.status !== 200) process.exit(14);
  process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolName: "koed_structured_result", result: { details: result } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
});
`
    );
    chmodSync(executable, 0o700);
    const handler = vi.fn(async () => ({
      success: true,
      text: "synthetic evidence"
    }));
    const validate = vi.fn((value: unknown) => {
      if (!(value as { valid: boolean }).valid)
        throw new Error("Invalid synthetic result; correct valid");
    });
    try {
      await expect(
        runPiRpcTask(
          "test",
          {
            provider: "pi",
            model: "test/model",
            reasoningEffort: "off",
            cwd: root,
            env: { KOED_HOME: root, PATH: process.env.PATH },
            executablePath: executable,
            clientName: "test",
            systemPrompt: "test",
            outputSchema: { type: "object" },
            dynamicTools: [
              {
                namespace: "koed_memory",
                name: "search",
                description: "search",
                inputSchema: { type: "object" }
              }
            ],
            dynamicToolHandler: handler,
            validateOutput: validate
          },
          5000
        )
      ).resolves.toMatchObject({ text: '{"valid":true}' });
      expect(handler).toHaveBeenCalledOnce();
      expect(validate).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses minimal environment without Koed or provider credentials", () => {
    mkdirSync("/tmp", { recursive: true });
    const result = piRpcEnvironment({
      HOME: "/home/user",
      PATH: "/bin",
      PI_CODING_AGENT_DIR: "/profile",
      KOED_API_TOKEN: "secret",
      ANTHROPIC_API_KEY: "secret",
      OPENAI_API_KEY: "secret"
    });
    const { PATH, ...rest } = result;
    expect(PATH?.split(process.platform === "win32" ? ";" : ":")[0]).toBe(
      "/bin"
    );
    expect(rest).toEqual({
      HOME: "/home/user",
      PI_CODING_AGENT_DIR: "/profile"
    });
  });

  it.each([undefined, ""])(
    "omits an unset or empty Linux PATH (%j)",
    (PATH) => {
      const platform = vi
        .spyOn(process, "platform", "get")
        .mockReturnValue("linux");
      try {
        expect(piRpcEnvironment({ PATH })).not.toHaveProperty("PATH");
      } finally {
        platform.mockRestore();
      }
    }
  );

  it("rejects CRLF RPC framing", async () => {
    const root = mkdtempSync(join(tmpdir(), "koed-pi-crlf-"));
    const executable = join(root, "pi");
    const bridge = join(
      root,
      "integrations",
      "pi",
      "extensions",
      "structured-result.mjs"
    );
    mkdirSync(join(root, "integrations", "pi", "extensions"), {
      recursive: true
    });
    writeFileSync(bridge, "export default () => {};\n");
    writeFileSync(
      executable,
      '#!/bin/sh\nwhile read line; do printf \'{"type":"agent_settled"}\\r\\n\'; sleep 1; done\n'
    );
    chmodSync(executable, 0o700);

    await expect(
      runPiRpcTask(
        "test",
        {
          provider: "pi",
          model: "test/model",
          reasoningEffort: "off",
          cwd: root,
          env: { KOED_HOME: root, PATH: process.env.PATH },
          executablePath: executable,
          clientName: "test",
          systemPrompt: "test",
          outputSchema: { type: "object" }
        },
        5_000
      )
    ).rejects.toThrow("strict-LF");
  });

  it.each([
    [
      "OAuth refresh failed (401): invalid_refresh_token",
      "provider_authentication_failure",
      "Pi provider authentication failed"
    ],
    [
      "Provider could not run the selected model",
      "provider_execution_failure",
      "Pi provider request failed"
    ]
  ] as const)(
    "classifies native provider failure safely (%s)",
    async (nativeMessage, code, safeMessage) => {
      const root = mkdtempSync(join(tmpdir(), "koed-pi-provider-failure-"));
      const executable = join(root, "pi");
      const bridge = join(
        root,
        "integrations",
        "pi",
        "extensions",
        "structured-result.mjs"
      );
      mkdirSync(join(root, "integrations", "pi", "extensions"), {
        recursive: true
      });
      writeFileSync(bridge, "export default () => {};\n");
      writeFileSync(
        executable,
        `#!/usr/bin/env node
process.stdin.once("data", () => {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: ${JSON.stringify(`${nativeMessage}; synthetic-secret-private-content`)} } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  setInterval(() => {}, 1000);
});
`
      );
      chmodSync(executable, 0o700);
      const error = await runPiRpcTask(
        "synthetic question",
        {
          provider: "pi",
          model: "test/model",
          reasoningEffort: "off",
          cwd: root,
          env: { KOED_HOME: root, PATH: process.env.PATH },
          executablePath: executable,
          clientName: "test",
          systemPrompt: "test",
          outputSchema: { type: "object" }
        },
        5000
      ).then(
        () => null,
        (failure: unknown) => failure
      );
      expect(error).toMatchObject({
        memoryAnswerTaskErrorCode: code,
        retryable: code !== "provider_authentication_failure"
      });
      expect(String(error)).toContain(safeMessage);
      expect(String(error)).not.toContain("synthetic-secret-private-content");
      expect(JSON.stringify(error)).not.toContain(
        "synthetic-secret-private-content"
      );
    }
  );

  it("accepts structured completion after native provider retry recovery with safe diagnostics", async () => {
    const root = mkdtempSync(join(tmpdir(), "koed-pi-provider-recovery-"));
    const executable = join(root, "pi");
    const bridgeDir = join(root, "integrations", "pi", "extensions");
    mkdirSync(bridgeDir, { recursive: true });
    writeFileSync(
      join(bridgeDir, "structured-result.mjs"),
      "export default () => {};\n"
    );
    writeFileSync(
      executable,
      `#!/usr/bin/env node
process.stdin.once("data", () => {
  const failure = { role: "assistant", stopReason: "error", errorMessage: "Connection error; synthetic-secret-private-content" };
  const events = [
    { type: "message_end", message: failure },
    { type: "agent_end", messages: [failure], willRetry: true },
    { type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1, errorMessage: failure.errorMessage },
    { type: "auto_retry_end", success: true, attempt: 1, finalError: failure.errorMessage, error: failure.errorMessage },
    { type: "tool_execution_end", toolName: "synthetic_tool", result: { details: { errorMessage: "synthetic-tool-payload-preserved" } } },
    { type: "message_end", message: { role: "assistant", stopReason: "toolUse" } },
    { type: "tool_execution_end", toolName: "koed_structured_result", result: { details: { value: { ok: true } } } },
    { type: "agent_settled" }
  ];
  for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n");
  setInterval(() => {}, 1000);
});
`
    );
    chmodSync(executable, 0o700);
    const result = await runPiRpcTask(
      "synthetic question",
      {
        provider: "pi",
        model: "test/model",
        reasoningEffort: "off",
        cwd: root,
        env: { KOED_HOME: root, PATH: process.env.PATH },
        executablePath: executable,
        clientName: "test",
        systemPrompt: "test",
        outputSchema: { type: "object" }
      },
      5000
    );
    expect(JSON.parse(result.text)).toEqual({ ok: true });
    expect(JSON.stringify(result.providerEvents)).toContain(
      "Pi provider request failed"
    );
    expect(JSON.stringify(result.providerEvents)).not.toContain(
      "synthetic-secret-private-content"
    );
    expect(JSON.stringify(result.providerEvents)).toContain(
      "synthetic-tool-payload-preserved"
    );
  });

  it("terminates RPC workers that exceed the aggregate output bound", async () => {
    const root = mkdtempSync(join(tmpdir(), "koed-pi-output-bound-"));
    const executable = join(root, "pi");
    const bridge = join(
      root,
      "integrations",
      "pi",
      "extensions",
      "structured-result.mjs"
    );
    mkdirSync(join(root, "integrations", "pi", "extensions"), {
      recursive: true
    });
    writeFileSync(bridge, "export default () => {};\n");
    writeFileSync(
      executable,
      `#!/usr/bin/env node
process.stdin.once("data", () => {
  const payload = "x".repeat(2048);
  for (let index = 0; index < 5000; index += 1) {
    process.stdout.write(JSON.stringify({ type: "diagnostic", payload }) + "\\n");
  }
});
`
    );
    chmodSync(executable, 0o700);

    await expect(
      runPiRpcTask(
        "test",
        {
          provider: "pi",
          model: "test/model",
          reasoningEffort: "off",
          cwd: root,
          env: { KOED_HOME: root, PATH: process.env.PATH },
          executablePath: executable,
          clientName: "test",
          systemPrompt: "test",
          outputSchema: { type: "object" }
        },
        10_000
      )
    ).rejects.toThrow("aggregate output exceeded 8 MiB");
  });
});
