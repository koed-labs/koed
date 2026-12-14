import path from "node:path";
import { describe, expect, it } from "vitest";
import { antigravityRecallHookOutput } from "../src/antigravity-recall-hook.js";
import { antigravityTranscriptLogsPath } from "../src/antigravity-transcript.js";

const home = path.resolve("/test-home");
const session = "a61cfe7b-e5e2-4bef-8fb5-c1e2c1487cdc";
const cwd = path.join(home, "working");
const extra = path.join(home, "secondary");
const logs = (surface: "cli" | "app") =>
  path.join(
    antigravityTranscriptLogsPath(home, session, surface),
    "transcript_full.jsonl"
  );
const hook = {
  hookEventName: "PreToolUse",
  conversationId: session,
  cwd,
  workspacePaths: [cwd],
  transcriptPath: logs("cli"),
  toolCall: {
    name: "mcp_koed_memory_answer",
    args: { query: "Find a decision" }
  }
};

describe("Antigravity native Project Recall context", () => {
  it("supplies native context to the eager tool without approving it", () => {
    expect(antigravityRecallHookOutput(hook, home, "cli")).toEqual({
      decision: "allow",
      overwrite: {
        conversation_id: session,
        conversation_source: "antigravity-cli",
        conversation_cwd: cwd
      }
    });
  });

  it.each([
    { label: "no-Folder", workspacePaths: [] },
    { label: "multi-Folder", workspacePaths: [cwd, extra] }
  ])("does not guess a directory for $label Recall", ({ workspacePaths }) => {
    expect(
      antigravityRecallHookOutput(
        {
          ...hook,
          cwd: workspacePaths.length ? cwd : "",
          workspacePaths,
          transcriptPath: logs("app"),
          toolCall: {
            name: "call_mcp_tool",
            args: {
              ServerName: "koed",
              ToolName: "memory_answer",
              Arguments: { query: "Find a decision", conversation_cwd: cwd }
            }
          }
        },
        home,
        "app"
      )
    ).toEqual({
      decision: "allow",
      overwrite: {
        Arguments: {
          query: "Find a decision",
          conversation_id: session,
          conversation_source: "antigravity-app",
          conversation_cwd: null
        }
      }
    });
  });

  it("delegates unrelated tools or an observation for the other surface", () => {
    expect(antigravityRecallHookOutput(hook, home, "app")).toEqual({
      decision: "allow"
    });
    expect(
      antigravityRecallHookOutput(
        {
          ...hook,
          toolCall: {
            name: "call_mcp_tool",
            args: {
              ServerName: "other",
              ToolName: "memory_answer",
              Arguments: { query: "Find a decision" }
            }
          }
        },
        home,
        "cli"
      )
    ).toEqual({ decision: "allow" });
  });
});
