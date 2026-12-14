import { execSync } from "node:child_process";
import { watch } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  configureAntigravityMemoryProfile,
  readAntigravityCaptureRegistration,
  readAntigravityMemoryProfileHome,
  removeAntigravity,
  setupAntigravity
} from "@koed-labs/server";
import {
  grantAiClientConnection,
  readAntigravityHistoricalImportConsent
} from "@koed-labs/shared/ai-client-connections";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryApiClient } from "../src/index.js";
import { publishAiClientCapabilities } from "../src/ai-client-capability-publisher.js";
import {
  discoverAntigravityMemoryModels,
  resolveAntigravityMemoryConnection,
  runAntigravityMemoryTask
} from "../src/antigravity-memory-runner.js";
import { isAntigravityMemoryWorkspace } from "../src/antigravity-memory-workspace.js";

const roots: string[] = [];
const prompt = "From evidence E1, extract the invoice: TEST-184";
const model = "gemini-4-hydrogen-low";
const schema = {
  type: "object",
  properties: { ref: { type: "string" } },
  required: ["ref"],
  additionalProperties: false
};

const nativeFixture = async (mode = "complete") => {
  const root = await mkdtemp(path.join(os.tmpdir(), "koed-agy-test-"));
  roots.push(root);
  const home = path.join(root, "home");
  const koedHome = path.join(root, "koed");
  await mkdir(home);
  await mkdir(koedHome);
  const executablePath = path.join(root, "agy");
  const assertionPath = path.join(root, "workspace");
  await writeFile(
    executablePath,
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const mode = ${JSON.stringify(mode)};
const prompt = ${JSON.stringify(prompt)};
if (process.argv[2] === "--version") {
  console.log("1.5.22");
  process.exit(0);
}
const fileStorage = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
if (process.argv[2] === "acp" && process.argv[3] === "--login") {
  if (fileStorage !== "1" || process.cwd() !== process.env.HOME || process.umask() !== 0o077) process.exit(7);
  fs.writeFileSync(path.join(process.env.HOME, "native-sign-in"), "synthetic sign-in");
  process.exit(0);
}
if (process.argv[2] === "models") {
  if (fileStorage !== (fs.realpathSync(process.env.HOME) === fs.realpathSync(${JSON.stringify(home)}) ? undefined : "1")) process.exit(7);
  if (!fs.existsSync(path.join(process.env.HOME, "native-sign-in"))) {
    console.error("Authentication required: hidden test profile data");
    process.exit(1);
  }
  console.log("gemini-4-hydrogen-low\tGemini 4 Hydrogen Low");
  process.exit(0);
}
const id = "0e97cb78-0130-42e7-b3ce-569386f4f721";
const arg = (key) => process.argv[process.argv.indexOf(key) + 1];
const model = arg("--model");
const agent = arg("--agent");
const schema = JSON.parse(arg("--json-schema"));
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const cwd = process.cwd();
const definition = fs.readFileSync(path.join(cwd, ".agents", "agents", agent, "agent.md"), "utf8");
const deny = JSON.parse(arg("--settings")).permissions.deny;
if (!definition.includes("tools: [finish]") || !deny.includes("mcp(*)") || !deny.includes("command(*)") || process.argv.join(" ").includes(prompt) || process.env.MEMORY_API_TOKEN || fileStorage !== "1") process.exit(7);
const receipt = ${JSON.stringify(assertionPath)};
fs.writeFileSync(receipt + ".tmp", cwd);
fs.renameSync(receipt + ".tmp", receipt);
const input = readline.createInterface({input: process.stdin});
if (mode === "hang") setInterval(() => {}, 1000);
else write({event: "init", conversation_id: id, init: {cwd, agent, model: mode === "bad-init" ? "wrong-model" : model, permission_mode: "request-review", json_schema: schema}});
input.on("line", (line) => {
  if (mode === "bad-init" || JSON.parse(line).message.content !== prompt) process.exit(7);
  if (mode === "tool") write({event: "step_update", step_update: {step_type: "tool", tool_name: "run_command", conversation_id: id}});
  if (mode.startsWith("provider-")) {
    const rejected = mode === "provider-rejected";
    const status = rejected ? "INVALID_ARGUMENT" : "RESOURCE_EXHAUSTED";
    if (mode === "provider-oversized-diagnostics") console.error("x".repeat(16 * 1024));
    if (mode !== "provider-unknown") {
      console.error("AGY_ERROR: " + JSON.stringify({status, error_code: rejected ? 400 : 429, code_kind: "http", short_error: "private fixture diagnostic"}));
    } else console.error("AGY_ERROR: not-json");
    write({event: "result", result: {status: "ERROR", num_turns: 1, conversation_id: mode === "provider-wrong-session" ? "d52b6816-7cc6-41aa-a341-86db11a85daa" : id, json_schema: schema, error: "private fixture error"}});
    process.exitCode = mode === "provider-success-exit" ? 0 : 3;
    return;
  }
  const directory = path.join(process.env.HOME, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
  fs.mkdirSync(directory, {recursive: true});
  fs.writeFileSync(path.join(directory, "transcript.jsonl"), JSON.stringify({source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", model: mode === "wrong-model" ? "fallback-model" : model}) + "\\n");
  write({event: "result", result: {status: "SUCCESS", num_turns: 1, conversation_id: id, json_schema: schema, ...(mode === "text" ? {response: "E1"} : {structured_output: {ref: "E1"}}), usage: {total_tokens: 17, input_tokens: 14, output_tokens: 3}}});
});`,
    { mode: 0o700 }
  );
  return {
    assertionPath,
    executablePath,
    home,
    koedHome,
    model,
    schema,
    prompt,
    instructions: "Extract the evidence reference.",
    timeoutMs: 5_000,
    env: { ...process.env, MEMORY_API_TOKEN: "synthetic-do-not-forward" }
  };
};

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true }))
  );
});

describe.skipIf(process.platform === "win32")(
  "Antigravity bounded native Memory Model",
  () => {
    it("returns the structured result and measured model usage, then removes the excluded workspace", async () => {
      const options = await nativeFixture();
      await expect(runAntigravityMemoryTask(options)).resolves.toMatchObject({
        text: '{"ref":"E1"}',
        model,
        tokenUsage: { total: { totalTokens: 17 } }
      });
      const cwd = await readFile(options.assertionPath, "utf8");
      expect(isAntigravityMemoryWorkspace(cwd)).toBe(true);
      await expect(
        readFile(
          path.join(cwd, ".agents", "agents", "koed-memory-worker", "agent.md")
        )
      ).rejects.toMatchObject({ code: "ENOENT" });
    });

    it.each([
      ["bad-init", "antigravity_memory_session_changed"],
      ["tool", "antigravity_memory_unexpected_step"],
      ["wrong-model", "antigravity_memory_model_mismatch"],
      ["text", "antigravity_memory_protocol_failure"]
    ])(
      "rejects %s instead of returning a Memory Model result",
      async (mode, reason) => {
        await expect(
          runAntigravityMemoryTask(await nativeFixture(mode))
        ).rejects.toThrow(reason);
      }
    );

    it.each([
      ["provider-rejected", "Antigravity rejected the Memory Model request."],
      [
        "provider-quota",
        "Antigravity is rate limited or has exhausted its quota."
      ],
      [
        "provider-unknown",
        "Antigravity could not complete the Memory Model request."
      ],
      [
        "provider-oversized-diagnostics",
        "Antigravity could not complete the Memory Model request."
      ],
      ["provider-wrong-session", "antigravity_memory_invalid_result"],
      ["provider-success-exit", "antigravity_memory_no_structured_result"]
    ])(
      "reports %s without publishing native diagnostic text",
      async (mode, message) => {
        await expect(
          runAntigravityMemoryTask(await nativeFixture(mode))
        ).rejects.toMatchObject({ message });
      }
    );

    it("rejects a customized profile before starting the native process", async () => {
      const options = await nativeFixture();
      const config = path.join(options.home, ".gemini", "config");
      await mkdir(config, { recursive: true });
      await writeFile(path.join(config, "hooks.json"), '{"third-party":{}}');
      await expect(runAntigravityMemoryTask(options)).rejects.toThrow(
        "without third-party hooks or MCP servers"
      );
      await expect(readFile(options.assertionPath)).rejects.toMatchObject({
        code: "ENOENT"
      });
    });

    it("uses independent sign-in and synthesis for a configured private profile", async () => {
      const options = await nativeFixture();
      const fakeRepo = path.join(
        path.dirname(options.executablePath),
        "source"
      );
      const dist = path.join(fakeRepo, "packages", "mcp-server", "dist");
      await mkdir(dist, { recursive: true });
      await writeFile(path.join(dist, "cli.js"), "");
      await writeFile(path.join(dist, "capture-hook.js"), "");
      const config = path.join(options.home, ".gemini", "config");
      await mkdir(config, { recursive: true });
      const hooks = path.join(config, "hooks.json");
      const env = {
        ...options.env,
        HOME: options.home,
        KOED_HOME: options.koedHome,
        KOED_REPO_ROOT: fakeRepo,
        KOED_ANTIGRAVITY_EXECUTABLE: options.executablePath,
        MEMORY_NODE_COMMAND: process.execPath
      };
      expect((await setupAntigravity(env)).ok).toBe(true);
      expect(
        grantAiClientConnection(options.koedHome, "antigravity", 0, undefined, {
          historicalImport: "default",
          antigravityUnified: true
        })
      ).toBe(true);
      const history = readAntigravityHistoricalImportConsent(
        options.koedHome,
        "antigravity"
      );
      expect(history).not.toBeNull();
      const before = await readFile(hooks, "utf8");
      const captureHome = readAntigravityCaptureRegistration(
        options.koedHome
      )?.home;
      const { loginCommand } = configureAntigravityMemoryProfile(
        options.koedHome,
        true
      )!;
      const privateHome = readAntigravityMemoryProfileHome(options.koedHome)!;
      expect(privateHome).not.toBe(captureHome);
      const signIn = path.join(privateHome, "native-sign-in");
      await expect(discoverAntigravityMemoryModels(env)).rejects.toThrow(
        "Sign in to the private Antigravity Memory Model profile"
      );
      await writeFile(
        path.join(options.home, "native-sign-in"),
        "ordinary synthetic sign-in"
      );
      const apiClient = {
        upsertAiClientInstance: vi.fn(async () => ({})),
        recordAiClientCapabilitySnapshot: vi.fn(async () => ({}))
      } as unknown as MemoryApiClient;
      await expect(
        publishAiClientCapabilities(apiClient, env, { driverId: "antigravity" })
      ).resolves.toMatchObject([{ published: true }]);
      expect(
        vi.mocked(apiClient.recordAiClientCapabilitySnapshot).mock.calls
      ).toMatchObject([
        [
          "antigravity.default",
          {
            authentication_state: "unauthenticated",
            health_state: "healthy",
            models: [{ id: model }],
            capabilities: {
              descriptors: {
                local_synthesis: {
                  readiness: "not_ready",
                  diagnostics: [
                    { code: "antigravity_private_profile_sign_in_required" }
                  ]
                }
              }
            }
          }
        ]
      ]);
      expect(resolveAntigravityMemoryConnection(env).home).toBe(privateHome);
      execSync(loginCommand, { env });
      await expect(discoverAntigravityMemoryModels(env)).resolves.toMatchObject(
        {
          home: privateHome,
          isolated: true,
          synthesisReady: true,
          models: new Map([[model, "Gemini 4 Hydrogen Low"]])
        }
      );
      await expect(
        runAntigravityMemoryTask({
          ...options,
          ...resolveAntigravityMemoryConnection(env)
        })
      ).resolves.toMatchObject({ text: '{"ref":"E1"}', model });
      expect(await readFile(hooks, "utf8")).toBe(before);
      expect(readAntigravityCaptureRegistration(options.koedHome)?.home).toBe(
        captureHome
      );
      expect(
        configureAntigravityMemoryProfile(options.koedHome, false)
      ).toBeNull();
      expect(() => resolveAntigravityMemoryConnection(env)).toThrow(
        "Set up a private Antigravity Memory Model profile first."
      );
      await expect(discoverAntigravityMemoryModels(env)).resolves.toMatchObject(
        {
          home: captureHome,
          isolated: false,
          synthesisReady: false,
          models: new Map([[model, "Gemini 4 Hydrogen Low"]])
        }
      );
      expect(
        readAntigravityHistoricalImportConsent(options.koedHome, "antigravity")
      ).toEqual(history);
      configureAntigravityMemoryProfile(options.koedHome, true);
      expect(removeAntigravity(options.koedHome).ok).toBe(true);
      expect(readAntigravityMemoryProfileHome(options.koedHome)).toBeNull();
      expect(await readFile(signIn, "utf8")).toBe("synthetic sign-in");
    });

    it("bounds a native process which never completes its handshake", async () => {
      const options = await nativeFixture("hang");
      await expect(
        runAntigravityMemoryTask({ ...options, timeoutMs: 250 })
      ).rejects.toThrow("antigravity_memory_timed_out");
    });

    it("does not send the worker prompt when the profile changes before native init", async () => {
      const options = await nativeFixture();
      let profileChecks = 0;
      await expect(
        runAntigravityMemoryTask({
          ...options,
          verifyProfile: () => {
            if (++profileChecks > 1)
              throw new Error("antigravity_memory_connection_changed");
          }
        })
      ).rejects.toThrow("antigravity_memory_connection_changed");
      expect(profileChecks).toBe(2);
      await expect(
        readFile(path.join(options.home, ".gemini", "antigravity-cli", "brain"))
      ).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("cancels an in-flight native task and removes its workspace", async () => {
      const options = await nativeFixture("hang");
      const controller = new AbortController();
      const monitor = watch(
        path.dirname(options.assertionPath),
        (_event, name) => {
          if (name === path.basename(options.assertionPath)) controller.abort();
        }
      );
      try {
        await expect(
          runAntigravityMemoryTask({ ...options, signal: controller.signal })
        ).rejects.toThrow("antigravity_memory_canceled");
        const cwd = await readFile(options.assertionPath, "utf8");
        await expect(
          readFile(
            path.join(
              cwd,
              ".agents",
              "agents",
              "koed-memory-worker",
              "agent.md"
            )
          )
        ).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        monitor.close();
      }
    });
  }
);
