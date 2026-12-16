import { describe, expect, it } from "vitest";
import { classifyStudyTranscript } from "./provenance.js";
import { extractTranscriptSessionMetadata as parse } from "../../../mcp-server/src/codex-transcript-parser.js";

const digest = "a".repeat(64);
const verified = { sessionId: "root", sha256: digest };
const root = {
  type: "session_meta",
  payload: { id: "root", thread_source: "user" }
};
const child = {
  type: "session_meta",
  payload: {
    id: "child",
    thread_source: "user",
    source: { subagent: { thread_spawn: { parent_thread_id: "root" } } }
  }
};
describe("study source provenance", () => {
  it("binds identity and ancestry to the same native header", () => {
    const records = [child, root];
    expect(
      classifyStudyTranscript(
        records,
        parse,
        { ...verified, sessionId: "child" },
        digest
      )
    ).toBe("subagent");
    expect(classifyStudyTranscript(records, parse, verified, digest)).toBe(
      "unverified"
    );
    expect(classifyStudyTranscript([root], parse, verified, digest)).toBe(
      "conversation"
    );
  });
  it("rejects changed files, missing identity and non-header input", () => {
    expect(
      classifyStudyTranscript([root], parse, verified, "b".repeat(64))
    ).toBe("unverified");
    expect(
      classifyStudyTranscript(
        [{ type: "session_meta", payload: {} }],
        parse,
        verified,
        digest
      )
    ).toBe("unverified");
    expect(
      classifyStudyTranscript(
        [{ type: "event_msg", payload: { session_id: "root" } }, root],
        parse,
        verified,
        digest
      )
    ).toBe("unverified");
  });
});
