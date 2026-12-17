import { expect, it, vi, afterEach } from "vitest";
import { z } from "zod";
import { GrokBuildRecallBindings } from "../src/grok-build-recall.js";
import {
  grokBuildExternalSessionId,
  type GrokBuildRequest
} from "../src/grok-build-events.js";
import {
  deviceInstanceId,
  desktopEvents,
  cliEvents,
  session,
  first,
  second,
  folder
} from "./grok-build-fixtures.js";

const request: GrokBuildRequest = {
  kind: "request",
  installation: "desktop",
  profile: "/home/.cursor",
  revision: 1,
  deviceInstanceId,
  sessionId: session,
  turnId: first,
  folder,
  start: null,
  promptDigest: "a".repeat(64)
};
const options = {
  query: "Where is my test?",
  search_domain: "project",
  delivery_mode: "non_blocking",
  response_detail: "with_citations"
};
const desktop = desktopEvents("/projects");
const tool = {
  ...desktop.tool,
  tool_name: "MCP:memory_answer",
  tool_input: { ...options, bind_call: "current" }
};
const args = z.record(z.string(), z.unknown());
function prepare(bindings: GrokBuildRecallBindings, req = request) {
  const event = {
    ...tool,
    conversation_id: req.sessionId,
    session_id: req.sessionId,
    generation_id: req.turnId
  };
  const input = args.parse(bindings.prepare(req, event).updated_input);
  expect(input).toEqual({
    ...options,
    bind_call: z.uuid().parse(input.bind_call)
  });
  expect(input.bind_call).not.toBe("current");
  expect(JSON.stringify(input)).not.toContain(req.sessionId);
  const execution = {
    ...desktop.execution("koed"),
    conversation_id: req.sessionId,
    session_id: req.sessionId,
    generation_id: req.turnId,
    tool_name: "memory_answer",
    tool_input: JSON.stringify(input)
  };
  return { input, execution };
}

afterEach(() => {
  vi.useRealTimers();
});

it("binds interleaved Desktop calls once without putting context on the wire", () => {
  const bindings = new GrokBuildRecallBindings(request, "koed");
  const other = { ...request, sessionId: second };
  const active = (id: string) => (id === session ? request : other);
  const a = prepare(bindings),
    b = prepare(bindings, other);
  expect(a.input.bind_call).not.toBe(b.input.bind_call);
  expect(bindings.confirmDesktop(other, a.execution)).toBe(false);
  expect(bindings.confirmDesktop(other, b.execution)).toBe(true);
  expect(bindings.confirmDesktop(request, a.execution)).toBe(true);
  for (const [input, req] of [
    [b.input, other],
    [a.input, request]
  ] as const) {
    expect(bindings.consume(input, active)).toEqual({
      ...options,
      conversation_id: grokBuildExternalSessionId(req),
      conversation_source: "grok-build-desktop",
      conversation_cwd: folder
    });
    expect(bindings.consume(input, active)).toBeNull();
  }
});

it("leaves a same-name tool untouched and rejects a copied placeholder at the server check", () => {
  const bindings = new GrokBuildRecallBindings(request, "koed");
  expect(bindings.prepare(request, { ...tool, tool_input: options })).toEqual(
    {}
  );
  expect(
    bindings.prepare(request, {
      ...tool,
      tool_input: { ...tool.tool_input, conversation_id: session }
    })
  ).toEqual({});
  const { input, execution } = prepare(bindings);
  expect(
    bindings.confirmDesktop(request, {
      ...execution,
      mcp_server_name: "unrelated"
    })
  ).toBe(false);
  expect(bindings.confirmDesktop(request, execution)).toBe(false);
  expect(bindings.consume(input, () => request)).toBeNull();
});

it.each([
  "reordered",
  "wrong call",
  "cancelled",
  "expired",
  "modified",
  "revoked",
  "disconnected",
  "later turn",
  "different profile"
])("rejects a %s call", (scenario) => {
  vi.useFakeTimers();
  const bindings = new GrokBuildRecallBindings(request, "koed");
  const { input, execution } = prepare(bindings);
  if (scenario !== "reordered")
    bindings.confirmDesktop(request, {
      ...execution,
      ...(scenario === "wrong call" ? { tool_use_id: "unrelated" } : {})
    });
  if (scenario === "cancelled") bindings.cancel(request, execution.tool_use_id);
  if (scenario === "expired") vi.advanceTimersByTime(120001);
  if (scenario === "modified") input.search_domain = "global";
  expect(
    bindings.consume(input, () =>
      scenario === "disconnected"
        ? null
        : {
            ...request,
            ...(scenario === "revoked" ? { revision: 2 } : {}),
            ...(scenario === "later turn" ? { turnId: second } : {}),
            ...(scenario === "different profile"
              ? { profile: "/elsewhere" }
              : {})
          }
    )
  ).toBeNull();
});

it("targets only the qualified CLI tool and preserves its native permission flow", () => {
  const cli = {
    ...request,
    installation: "cli" as const,
    profile: "/home/.grok"
  };
  const bindings = new GrokBuildRecallBindings(cli, "koed");
  const event = {
    ...cliEvents("/projects").tool("koed"),
    tool_name: "koed__memory_answer",
    tool_use_id: "test",
    toolInputTruncated: false,
    toolInput: { tool_name: "koed__memory_answer", tool_input: options }
  };
  expect(
    bindings.prepare(cli, { ...event, tool_name: "other__memory_answer" })
  ).toEqual({});
  expect(bindings.prepare(cli, { ...event, toolInputTruncated: true })).toEqual(
    {}
  );
  const result = bindings.prepare(cli, event);
  const wrapper = z
    .object({
      hookSpecificOutput: z.object({
        updatedInput: z.object({ tool_input: args })
      })
    })
    .parse(result);
  expect(result.hookSpecificOutput).not.toHaveProperty("permissionDecision");
  const input = wrapper.hookSpecificOutput.updatedInput.tool_input;
  expect(input).toEqual({
    ...options,
    bind_call: z.uuid().parse(input.bind_call)
  });
  expect(bindings.consume(input, () => cli)).toEqual({
    ...options,
    conversation_id: grokBuildExternalSessionId(cli),
    conversation_cwd: folder,
    conversation_source: "grok-build-cli"
  });
});
