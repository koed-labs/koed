import { describe, expect, it } from "vitest";
import { hashValue } from "../benchmark/provenance.js";
import { defaultQaJudge } from "../benchmark/qa-judge.js";
import { loadRapidDataset } from "./rapid-dataset.js";
import { verifyRapidProposalStream } from "./rapid-proposals.js";

const history = loadRapidDataset("development").histories[0]!;
const heldout = loadRapidDataset("heldout").histories[0]!;
const sessions = history.sourceSessions.sessions.map(({ id }, index) => ({
  sessionId: id,
  proposals: [
    { user_turn: 0, claim: `Fact ${index}`, tags: [], sensitivity: "normal" }
  ]
}));
const stream = {
  schemaVersion: "koed-curated-rapid-proposals-v1",
  sourceHash: hashValue(history.sourceSessions),
  sessionsHash: hashValue(sessions),
  producerSetupHash: "a".repeat(64),
  proposer: defaultQaJudge,
  policy: "reviewed",
  sessions
};

describe("rapid proposal stream", () => {
  it("replays an attested source in its original order and mode", () => {
    expect(
      verifyRapidProposalStream(stream, history, defaultQaJudge, "reviewed")
        .sessions
    ).toEqual(sessions);
    expect(() =>
      verifyRapidProposalStream(stream, heldout, defaultQaJudge, "reviewed")
    ).toThrow("do not match");
    expect(() =>
      verifyRapidProposalStream(
        stream,
        history,
        defaultQaJudge,
        "proposal-only"
      )
    ).toThrow("do not match");
  });

  it("refuses an edited stream and one re-attested in the wrong order", () => {
    const reverse = [...sessions].reverse();
    expect(() =>
      verifyRapidProposalStream(
        { ...stream, sessions: reverse },
        history,
        defaultQaJudge,
        "reviewed"
      )
    ).toThrow("do not match");
    expect(() =>
      verifyRapidProposalStream(
        { ...stream, sessions: reverse, sessionsHash: hashValue(reverse) },
        history,
        defaultQaJudge,
        "reviewed"
      )
    ).toThrow("do not match");
  });
});
