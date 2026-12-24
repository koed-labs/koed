// Hand-written examples. Both installations deliberately reuse the same IDs.
export const deviceInstanceId = "44444444-4444-4444-8444-444444444444";
export const session = "11111111-1111-4111-8111-111111111111";
export const first = "22222222-2222-4222-8222-222222222222";
export const second = "33333333-3333-4333-8333-333333333333";
export const folder = "/work/demo";
export const transcript = `work-demo/agent-transcripts/${session}/${session}.jsonl`;
export const prompt = "Remember 🐝 and the literal <user_query> tag.";
export const reply = "Saved 🐝.";
export const jsonl = (...items: unknown[]) =>
  Buffer.from(items.map((item) => JSON.stringify(item) + "\n").join(""));

export const userRecord = (
  desktop: boolean,
  text = prompt,
  timestamp = "Monday, Jan 5, 2026, 9:00 AM (UTC)"
) => ({
  role: "user",
  message: {
    content: [
      {
        type: "text",
        text: `<timestamp>${timestamp}</timestamp>\n${desktop ? "<message_address>t0u</message_address>\n" : ""}<user_query>\n${text}\n</user_query>`
      }
    ]
  }
});
export const assistantRecord = (text: string) => ({
  role: "assistant",
  message: { content: [{ type: "text", text }] }
});
export const toolRecord = {
  role: "assistant",
  message: {
    content: [
      { type: "text", text: "Intermediate update" },
      { type: "tool_use", name: "test_fact", input: { detail: "tool only" } }
    ]
  }
};
export const ended = { type: "turn_ended", status: "success" };

export function exampleTurn(
  desktop: boolean,
  text = prompt,
  answer = reply,
  timestamp?: string
) {
  return jsonl(
    userRecord(desktop, text, timestamp),
    toolRecord,
    assistantRecord(answer),
    ...(desktop ? [ended] : [])
  );
}

export function localTurn(timestamp: string, desktop = false) {
  return exampleTurn(desktop, prompt, reply, timestamp);
}

export function cliEvents(root: string, resumed = false) {
  const base = {
    sessionId: session,
    session_id: session,
    workspaceRoot: folder,
    cwd: folder
  };
  const file = {
    transcriptPath: `${root}/${transcript}`,
    transcript_path: `${root}/${transcript}`
  };
  const promptId = resumed ? second : first;
  const stop = { ...base, ...file, hook_event_name: "Stop" };
  return {
    request: {
      ...base,
      ...(resumed ? file : {}),
      hook_event_name: "UserPromptSubmit",
      hookEventName: "user_prompt_submit",
      promptId,
      prompt
    },
    tool: (server: string) => ({
      ...base,
      ...file,
      hook_event_name: "PreToolUse",
      hookEventName: "pre_tool_use",
      tool_name: server + "__test_fact",
      toolInput: { tool_name: server + "__test_fact", tool_input: {} }
    }),
    complete: {
      ...stop,
      promptId,
      reason: "end_turn",
      lastAssistantMessage: reply
    },
    shutdown: { ...stop, reason: "shutdown" },
    failure: { ...base, ...file, hook_event_name: "StopFailure", promptId }
  };
}

export function desktopEvents(root: string, resumed = false) {
  const base = {
    session_id: session,
    conversation_id: session,
    generation_id: resumed ? second : first,
    workspace_roots: [folder],
    cursor_version: "3.34.23"
  };
  const file = { transcript_path: `${root}/${transcript}` };
  const call = { ...base, tool_use_id: resumed ? "call-b" : "call-a" };
  const stop = { ...base, ...file, hook_event_name: "stop" };
  return {
    request: {
      ...base,
      ...(resumed ? file : { transcript_path: null }),
      hook_event_name: "beforeSubmitPrompt",
      prompt
    },
    tool: {
      ...call,
      hook_event_name: "preToolUse",
      tool_name: "MCP:test_fact",
      tool_input: {}
    },
    execution: (server: string) => ({
      ...call,
      hook_event_name: "beforeMCPExecution",
      mcp_server_name: server,
      tool_name: "test_fact",
      tool_input: "{}"
    }),
    complete: { ...stop, status: "completed" },
    failure: { ...stop, status: "error" }
  };
}
