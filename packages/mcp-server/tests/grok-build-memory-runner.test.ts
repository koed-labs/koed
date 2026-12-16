import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi, onTestFinished } from "vitest";
import {
  aiClientDriverFor,
  runAiClientJsonTask,
  type AiClientRunConfig
} from "../src/ai-client-runner.js";
import { resolveLcmSummaryWorkerConfig } from "../src/lcm-summary-worker.js";
import { resolveMemoryAnswerWorkerConfig } from "../src/answer-worker.js";
import { resolveCuratedMemoryReviewConfig } from "../src/curated-memory-review-worker.js";
import { localAiClientInstancesFor } from "../src/ai-client-instance-registry.js";
const registration = vi.hoisted(() => ({
  connected: true,
  revision: 1,
  profile: "",
  executablePath: ""
}));
vi.mock("@koed-labs/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@koed-labs/server")>()),
  readGrokBuildRegistration: (_: string, id: string) =>
    registration.connected && id === "cli"
      ? {
          revision: registration.revision,
          profile: registration.profile,
          fingerprint: "abc"
        }
      : null,
  resolveGrokBuildExecutable: () => registration.executablePath
}));

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "koed-mock-grok-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const executablePath = join(root, "grok");
  Object.assign(registration, {
    connected: true,
    revision: 1,
    profile: root,
    executablePath
  });
  const log = join(root, "cwd");
  await writeFile(
    executablePath,
    "#!" +
      process.execPath +
      "\n" +
      String.raw`
const fs=require("node:fs"),path=require("node:path");
const args=process.argv.slice(2);
if(!process.env.GROK_AUTH_PATH || process.env.SECRET || process.env.KOED_HOME || process.env.GROK_SHARED_DAEMON!=="false" || process.env.HOME===__dirname)process.exit(1);
if(args[0]==="--version")console.log("grok 2.0.21 (mock) [unified]");
else if(args[0]==="models")console.log("You are logged in with cursor.com.\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.6");
else {
 for(const flag of ["--no-memory","--no-subagents","--disable-web-search","--verbatim"])if(!args.includes(flag))process.exit(1);
 for(const [key,value] of Object.entries({"--deny":"*","--tools":"","--permission-mode":"dontAsk","--max-turns":"1","--model":"grok-4.7"}))if(args[args.indexOf(key)+1]!==value)process.exit(1);
 if(args.join(" ").includes("TEST_FACT"))process.exit(1);
 fs.writeFileSync(path.join(__dirname,"cwd"),process.cwd());
 const prompt=fs.readFileSync(args[1],"utf8");
 if(prompt.includes("HANG"))setTimeout(()=>{},60000);
 else{
 const text=prompt.includes("INVALID")?"sensitive invalid payload":JSON.stringify(prompt.includes("TEST_FACT")?{title:"Orchid"}:{tool:"search",arguments:{query:"orchid"}});
 console.log(JSON.stringify({text,thought:"private",type:"result",subtype:"success",stopReason:"end_turn",num_turns:1,is_error:false,modelUsage:{[prompt.includes("MISMATCH")?"other":"grok-4.7"]:{}},usage:{input_tokens:10,cache_read_input_tokens:3,output_tokens:4,total_tokens:17}}));
 }
}
`,
    { mode: 0o700 }
  );
  const env = { HOME: root, KOED_HOME: root, SECRET: "not inherited" };
  const config: AiClientRunConfig = {
    provider: "grok-build",
    model: "grok-4.7",
    env,
    executablePath,
    cwd: root,
    clientName: "test",
    systemPrompt: "Synthetic",
    reasoningEffort: "none",
    outputSchema: {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
      additionalProperties: false
    }
  };
  return { config, log };
}

it("lists native models for the verified CLI and resolves all Memory workers", async () => {
  const { config } = await fixture();
  const driver = aiClientDriverFor("grok-build");
  const input = {
    instanceId: "grok-build.default",
    environment: config.env,
    executablePath: config.executablePath
  };
  const discovery = await driver.discover(input);
  expect(discovery.models.map((m) => m.id)).toEqual(["grok-4.7", "grok-4.6"]);
  expect(
    discovery.capabilities.find((c) => c.id === "local_synthesis")?.readiness
  ).toBe("ready");
  expect(
    discovery.capabilities.find((c) => c.id === "managed_conversation_start")
      ?.support
  ).toBe("unsupported");
  for (const resolve of [
    resolveLcmSummaryWorkerConfig,
    resolveMemoryAnswerWorkerConfig,
    resolveCuratedMemoryReviewConfig
  ]) {
    expect(
      resolve(config.env, { provider: "grok-build", model: config.model })
    ).toMatchObject({
      executablePath: config.executablePath,
      aiClientInstanceId: input.instanceId,
      reasoningEffort: "none"
    });
  }
  registration.connected = false;
  expect(
    localAiClientInstancesFor(config.env).some(
      (i) => i.driverId === "grok-build"
    )
  ).toBe(false);
  await expect(runAiClientJsonTask("TEST_FACT", config, 5000)).rejects.toThrow(
    "Connect Grok Build CLI"
  );
});
it("limits evidence to the provided handler, accounts for both turns and cleans up", async () => {
  const { config, log } = await fixture();
  const handler = vi.fn(async () => ({ success: true, text: "TEST_FACT" }));
  const result = await runAiClientJsonTask(
    "find it",
    {
      ...config,
      dynamicTools: [
        {
          name: "search",
          description: "search",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" } }
          }
        }
      ],
      dynamicToolHandler: handler
    },
    5000
  );
  expect(handler).toHaveBeenCalledWith(
    expect.objectContaining({ tool: "search", arguments: { query: "orchid" } })
  );
  expect(handler).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    transport: "grok_build_cli",
    tokenUsage: { total: { totalTokens: 34, cachedInputTokens: 6 } },
    text: '{"title":"Orchid"}'
  });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(existsSync(await readFile(log, "utf8"))).toBe(false);
});
it.each([
  ["INVALID", "invalid JSON"],
  ["MISMATCH", "requested model"],
  ["missing", "invalid Memory result"]
])("rejects %s without logging CLI output", async (prompt, reason) => {
  const { config } = await fixture();
  await expect(runAiClientJsonTask(prompt, config, 5000)).rejects.toThrow(
    reason
  );
});
it("rejects unlisted tools and stops after a revision change", async () => {
  const { config } = await fixture();
  const handler = vi.fn(async () => {
    registration.revision++;
    return { success: true, text: "TEST_FACT" };
  });
  const call = (name: string) =>
    runAiClientJsonTask(
      "search",
      {
        ...config,
        dynamicTools: [
          {
            name,
            description: "search",
            inputSchema: { type: "object", additionalProperties: true }
          }
        ],
        dynamicToolHandler: handler
      },
      5000
    );
  await expect(call("other")).rejects.toThrow(
    "Invalid Grok Build evidence request"
  );
  expect(handler).not.toHaveBeenCalled();
  await expect(call("search")).rejects.toThrow("connection changed");
});
it("stops a timed out CLI and removes its workspace", async () => {
  const { config, log } = await fixture();
  await expect(runAiClientJsonTask("HANG", config, 800)).rejects.toThrow(
    /timeout/i
  );
  expect(existsSync(await readFile(log, "utf8"))).toBe(false);
});
