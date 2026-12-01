import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  openAntigravityCliTranscript,
  parseAntigravityTranscriptMessage
} from "../src/antigravity-transcript.js";

const base = {
  created_at: "2026-12-01T10:02:32Z",
  status: "DONE"
};

describe("Antigravity transcript messages", () => {
  it("reads the user request without copying the harness metadata", () => {
    const request = "Keep my literal </USER_REQUEST> in this example.";
    expect(
      parseAntigravityTranscriptMessage({
        ...base,
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: [
          "<USER_REQUEST>",
          request,
          "</USER_REQUEST>",
          "<ADDITIONAL_METADATA>",
          "The current local time is: 2026-12-01T10:02:32Z.",
          "</ADDITIONAL_METADATA>",
          "<USER_SETTINGS_CHANGE>",
          "Synthetic settings notice.",
          "</USER_SETTINGS_CHANGE>"
        ].join("\n")
      })
    ).toEqual({
      stepIndex: 0,
      actor: "user",
      text: request,
      eventTime: "2026-12-01T10:02:32.000Z"
    });
  });

  it("reads a visible model response with its step and actual model identity", () => {
    expect(
      parseAntigravityTranscriptMessage({
        ...base,
        step_index: 6,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        model: "gemini-4-hydrogen-high",
        content: "Synthetic model reply",
        input_tokens: 123,
        output_tokens: 9
      })
    ).toEqual({
      stepIndex: 6,
      actor: "assistant",
      text: "Synthetic model reply",
      eventTime: "2026-12-01T10:02:32.000Z",
      model: "gemini-4-hydrogen-high"
    });
  });

  it.each([
    { type: "PLANNER_RESPONSE", content: undefined, tool_calls: [{}] },
    { type: "GENERIC", content: "Tool output" },
    { type: "SYSTEM_MESSAGE", source: "SYSTEM" },
    { type: "USER_INPUT", source: "USER_EXPLICIT" },
    { type: "PLANNER_RESPONSE", status: "IN_PROGRESS" },
    { type: "PLANNER_RESPONSE", created_at: "not a timestamp" }
  ])("skips non-visible, unknown, or incomplete records: %o", (step) => {
    expect(
      parseAntigravityTranscriptMessage({
        ...base,
        step_index: 3,
        source: "MODEL",
        content: "Not a visible message",
        ...step
      })
    ).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")(
  "Antigravity transcript source",
  () => {
    const sessionId = "39bdf04f-2008-4129-a62b-256e1a05ac52";
    const withHome = async (
      run: (home: string, logs: string) => Promise<void>
    ) => {
      const home = await mkdtemp(
        path.join(os.tmpdir(), "koed-antigravity-source-")
      );
      const logs = path.join(
        home,
        ".gemini",
        "antigravity-cli",
        "brain",
        sessionId,
        ".system_generated",
        "logs"
      );
      try {
        await run(home, logs);
      } finally {
        await rm(home, { recursive: true });
      }
    };

    it("opens only the CLI's public transcript for the exact native session ID", () =>
      withHome(async (home, logs) => {
        await mkdir(logs, { recursive: true });
        await writeFile(path.join(logs, "transcript_full.jsonl"), "internal");
        expect(await openAntigravityCliTranscript(home, sessionId)).toBeNull();
        await writeFile(path.join(logs, "transcript.jsonl"), "visible");
        const file = await openAntigravityCliTranscript(home, sessionId);
        try {
          expect(await file?.readFile("utf8")).toBe("visible");
        } finally {
          await file?.close();
        }
        expect(
          await openAntigravityCliTranscript(home, "../untrusted")
        ).toBeNull();
      }));

    it("skips symlinked transcript files or parent directories", () =>
      withHome(async (home, logs) => {
        const outside = path.join(home, "unrelated");
        await mkdir(outside);
        await writeFile(path.join(outside, "transcript.jsonl"), "unrelated");
        await mkdir(logs, { recursive: true });
        await symlink(
          path.join(outside, "transcript.jsonl"),
          path.join(logs, "transcript.jsonl")
        );
        expect(await openAntigravityCliTranscript(home, sessionId)).toBeNull();
        await rm(logs, { recursive: true });
        await symlink(outside, logs);
        expect(await openAntigravityCliTranscript(home, sessionId)).toBeNull();
      }));
  }
);
