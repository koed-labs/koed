import { expect, it } from "vitest";
import { toolChoiceObservedActions } from "./native-observations.js";
import { toolChoiceFixtureResult } from "./fixture-output.js";

it.each(["found", "not_found"] as const)(
  "builds the exact public structured and text wrapper for %s",
  (memoryStatus) => {
    const result = toolChoiceFixtureResult({
      memoryStatus,
      markdown: "fixture response"
    });
    expect(JSON.parse(result.content[0]!.text)).toEqual(
      result.structuredContent
    );
    expect(result.structuredContent).toEqual({
      markdown: "fixture response",
      localMemoryWorker: { status: "completed", memoryStatus },
      retrieval: { evidenceCount: memoryStatus === "found" ? 1 : 0 }
    });
  }
);

it("retains observed shell commands and exit codes, not inferred successful reads", () => {
  const result = toolChoiceObservedActions(
    [
      {
        type: "item.started",
        item: {
          id: "read",
          type: "command_execution",
          command: "cat failure.txt",
          status: "in_progress"
        }
      },
      {
        type: "item.completed",
        item: {
          id: "read",
          type: "command_execution",
          command: "cat failure.txt",
          status: "completed",
          exit_code: 1,
          aggregated_output: "private body"
        }
      }
    ]
      .map((event) => JSON.stringify(event))
      .join("\n"),
    "codex"
  );
  expect(result.events).toMatchObject([
    { command: "cat failure.txt", status: "in_progress" },
    { command: "cat failure.txt", exitCode: 1 }
  ]);
  expect(result.events[0]).not.toHaveProperty("exitCode");
  expect(JSON.stringify(result)).not.toContain("private body");
});

it("links native Read result envelopes without inventing missing result status or contents", () => {
  const result = toolChoiceObservedActions(
    [
      {
        message: {
          content: [
            {
              type: "tool_use",
              id: "read",
              name: "Read",
              input: { file_path: "failure.txt" }
            }
          ]
        }
      },
      {
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "read",
              content: "private body"
            },
            { type: "tool_result", tool_use_id: "unknown" }
          ]
        }
      }
    ]
      .map((event) => JSON.stringify(event))
      .join("\n"),
    "claude"
  );
  expect(result.events).toMatchObject([
    { kind: "read-request", id: "read", filePath: "failure.txt" },
    { kind: "read-result-envelope", id: "read", isError: null }
  ]);
  expect(result.events).toHaveLength(2);
  expect(JSON.stringify(result)).not.toContain("private body");
});

it("bounds action retention and reports invalid or truncated observations", () => {
  const event = JSON.stringify({
    item: { type: "command_execution", command: "x".repeat(9000) }
  });
  expect(
    toolChoiceObservedActions(`bad-json\n${event}`, "codex")
  ).toMatchObject({ events: [], invalidJsonLines: 1, truncated: true });
});
