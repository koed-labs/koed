import { randomUUID } from "node:crypto";
import {
  canonicalJsonStringify,
  grokBuildSourceAdapters
} from "@koed-labs/shared";
import { z } from "zod";
import {
  grokBuildExternalSessionId,
  type GrokBuildRegistration,
  type GrokBuildRequest
} from "./grok-build-events.js";
import { grokBuildDigest } from "./grok-build-transcript.js";

const args = z.record(z.string(), z.unknown());
const call = z.object({
  tool_use_id: z.string().min(1).max(1024),
  session_id: z.uuid()
});
const desktop = call.extend({
  conversation_id: z.uuid(),
  generation_id: z.uuid(),
  workspace_roots: z.tuple([z.string()])
});
const desktopTool = desktop.extend({
  hook_event_name: z.literal("preToolUse"),
  tool_name: z.literal("MCP:memory_answer"),
  tool_input: args
});
const execution = desktop.extend({
  hook_event_name: z.literal("beforeMCPExecution"),
  tool_name: z.literal("memory_answer"),
  mcp_server_name: z.string(),
  tool_input: z.string().max(1024 * 1024)
});
const cliTool = call.extend({
  hook_event_name: z.literal("PreToolUse"),
  sessionId: z.uuid(),
  cwd: z.string(),
  workspaceRoot: z.string(),
  tool_name: z.string(),
  toolInputTruncated: z.literal(false),
  toolInput: z.looseObject({ tool_name: z.string(), tool_input: args })
});

const matchesDesktop = (
  request: GrokBuildRequest,
  event: z.infer<typeof desktop>
) =>
  request.installation === "desktop" &&
  event.session_id === request.sessionId &&
  event.conversation_id === request.sessionId &&
  event.generation_id === request.turnId &&
  event.workspace_roots[0] === request.folder;

function preparedTool(
  request: GrokBuildRequest,
  server: string,
  payload: unknown
) {
  if (request.installation === "desktop") {
    const result = desktopTool.safeParse(payload);
    if (!result.success || !matchesDesktop(request, result.data)) return null;
    return {
      id: result.data.tool_use_id,
      input: result.data.tool_input,
      wrapper: null
    };
  }
  const parsed = cliTool.safeParse(payload);
  if (!parsed.success) return null;
  const event = parsed.data;
  if (
    event.sessionId !== request.sessionId ||
    event.session_id !== request.sessionId ||
    event.cwd !== request.folder ||
    event.workspaceRoot !== request.folder ||
    event.tool_name !== server + "__memory_answer" ||
    event.toolInput.tool_name !== event.tool_name
  )
    return null;
  return {
    id: event.tool_use_id,
    input: event.toolInput.tool_input,
    wrapper: event.toolInput
  };
}

export const pendingGrokBuildCall = z.strictObject({
  token: z.uuid(),
  callId: z.string().min(1).max(1024),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  expires: z.int().positive(),
  confirmed: z.boolean()
});
type Saved = z.infer<typeof pendingGrokBuildCall>;
interface Pending {
  request: GrokBuildRequest;
  callId: string;
  digest: string;
  expires: number;
  confirmed: boolean;
}
const sameRequest = (a: GrokBuildRequest, b: GrokBuildRequest) =>
  a.installation === b.installation &&
  a.profile === b.profile &&
  a.revision === b.revision &&
  a.deviceInstanceId === b.deviceInstanceId &&
  a.sessionId === b.sessionId &&
  a.turnId === b.turnId &&
  a.folder === b.folder &&
  a.promptDigest === b.promptDigest;

/**
 * One table per verified registration. The hook and stdio adapter exchange
 * short-lived entries under the same lock as the active request.
 * The caller supplies the one active request, never the last call in a Folder.
 */
export class GrokBuildRecallBindings {
  private readonly pending = new Map<string, Pending>();
  constructor(
    private readonly registration: GrokBuildRegistration,
    private readonly server: string
  ) {}
  restore(request: GrokBuildRequest, calls: Saved[]) {
    if (!this.current(request)) return;
    for (const { token, ...call } of calls)
      if (call.expires > Date.now())
        this.pending.set(token, { ...call, request });
  }
  snapshot(request: GrokBuildRequest): Saved[] {
    this.expire();
    return Array.from(this.pending).flatMap(
      ([token, { request: active, ...call }]) =>
        sameRequest(active, request) ? [{ token, ...call }] : []
    );
  }
  private current(request: GrokBuildRequest) {
    return (
      this.registration.installation === request.installation &&
      this.registration.revision === request.revision &&
      this.registration.deviceInstanceId === request.deviceInstanceId &&
      this.registration.profile === request.profile
    );
  }
  private expire() {
    const now = Date.now();
    for (const [key, value] of this.pending)
      if (value.expires <= now) this.pending.delete(key);
  }

  prepare(
    request: GrokBuildRequest,
    payload: unknown
  ): Record<string, unknown> {
    if (!this.current(request)) return {};
    const tool = preparedTool(request, this.server, payload);
    // The Desktop tool schema explicitly requests this placeholder. Do not
    // add fields to a same-name server's ordinary arguments.
    if (
      !tool ||
      (request.installation === "desktop" &&
        tool.input.bind_call !== "current") ||
      (request.installation === "cli" &&
        Object.hasOwn(tool.input, "bind_call")) ||
      ["conversation_id", "conversation_source", "conversation_cwd"].some((k) =>
        Object.hasOwn(tool.input, k)
      )
    )
      return {};
    this.expire();
    if (this.pending.size >= 256) return {};
    for (const entry of this.pending.values())
      if (entry.callId === tool.id && sameRequest(entry.request, request))
        return {};
    const token = randomUUID();
    const updated = { ...tool.input, bind_call: token };
    this.pending.set(token, {
      request: { ...request },
      callId: tool.id,
      digest: grokBuildDigest(canonicalJsonStringify(updated)),
      expires: Date.now() + 120_000,
      confirmed: request.installation === "cli"
    });
    if (!tool.wrapper) return { permission: "allow", updated_input: updated };
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        updatedInput: { ...tool.wrapper, tool_input: updated }
      }
    };
  }

  // This hook can run before the User approves. Only the eventual tools/call
  // can redeem the value. The server name cannot replace registration checks.
  confirmDesktop(request: GrokBuildRequest, payload: unknown): boolean {
    this.expire();
    const result = execution.safeParse(payload);
    if (
      !result.success ||
      !this.current(request) ||
      !matchesDesktop(request, result.data)
    )
      return false;
    const event = result.data;
    let input: Record<string, unknown>;
    try {
      input = args.parse(JSON.parse(event.tool_input));
    } catch {
      return false;
    }
    if (typeof input.bind_call !== "string") return false;
    const entry = this.pending.get(input.bind_call);
    if (
      !entry ||
      !sameRequest(entry.request, request) ||
      entry.callId !== event.tool_use_id
    )
      return false;
    if (
      event.mcp_server_name !== this.server ||
      entry.digest !== grokBuildDigest(canonicalJsonStringify(input))
    ) {
      this.pending.delete(input.bind_call);
      return false;
    }
    entry.confirmed = true;
    return true;
  }

  cancel(request: GrokBuildRequest, callId?: string) {
    for (const [key, value] of this.pending) {
      if (
        sameRequest(value.request, request) &&
        (callId === undefined || callId === value.callId)
      )
        this.pending.delete(key);
    }
  }

  consume(
    input: Record<string, unknown>,
    active: (sessionId: string) => GrokBuildRequest | null
  ) {
    this.expire();
    const { bind_call: token, ...options } = input;
    if (typeof token !== "string") return null;
    const entry = this.pending.get(token);
    this.pending.delete(token);
    if (
      !entry?.confirmed ||
      entry.digest !== grokBuildDigest(canonicalJsonStringify(input))
    )
      return null;
    const request = active(entry.request.sessionId);
    if (
      !request ||
      !this.current(request) ||
      !sameRequest(entry.request, request)
    )
      return null;
    return {
      ...options,
      conversation_id: grokBuildExternalSessionId(request),
      conversation_cwd: request.folder,
      conversation_source:
        grokBuildSourceAdapters[request.installation].sourceRuntime
    };
  }
}
