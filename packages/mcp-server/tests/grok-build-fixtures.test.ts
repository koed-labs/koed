import { describe, expect, it } from "vitest";
import {
  cliEvents,
  desktopEvents,
  ended,
  exampleTurn,
  first,
  second,
  session
} from "./grok-build-fixtures.js";

describe("Grok Build native examples", () => {
  it.each(["cli", "desktop"])(
    "pairs %s requests with adjacent byte ranges across resume",
    (client) => {
      const desktop = client === "desktop";
      const bytes = exampleTurn(desktop);
      const file = Buffer.concat([bytes, bytes]);
      const events = desktop ? desktopEvents : cliEvents;
      const initial = events("/projects");
      const resume = events("/projects", true);
      if (desktop)
        expect(initial.request).toHaveProperty("transcript_path", null);
      else expect(initial.request).not.toHaveProperty("transcript_path");
      expect(resume.request).toHaveProperty(
        "transcript_path",
        initial.complete.transcript_path
      );
      expect(bytes.length).toBeGreaterThan(bytes.toString().length);
      const id = desktop ? "generation_id" : "promptId";
      for (const [start, turn, key] of [
        [0, initial, first],
        [bytes.length, resume, second]
      ] as const) {
        for (const event of [turn.request, turn.complete, turn.failure]) {
          expect(event.session_id).toBe(session);
          expect(event).toHaveProperty(id, key);
        }
        const records = file
          .subarray(start, start + bytes.length)
          .toString()
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        if (desktop) expect(records.pop()).toEqual(ended);
        expect(records.map((r) => r.role)).toEqual([
          "user",
          "assistant",
          "assistant"
        ]);
      }
      expect(cliEvents("/projects").shutdown).not.toHaveProperty("promptId");
    }
  );
  it("distinguishes same-name servers at different stages", () => {
    const cli = cliEvents("/projects");
    const desktop = desktopEvents("/projects");
    expect(cli.tool("one").tool_name).not.toBe(cli.tool("two").tool_name);
    expect(desktop.tool).not.toHaveProperty("mcp_server_name");
    for (const server of ["one", "two"]) {
      const execution = desktop.execution(server);
      expect(execution.tool_use_id).toBe(desktop.tool.tool_use_id);
      expect("MCP:" + execution.tool_name).toBe(desktop.tool.tool_name);
      expect(execution.mcp_server_name).toBe(server);
    }
  });
});
