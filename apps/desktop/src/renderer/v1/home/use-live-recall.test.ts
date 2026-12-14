import { expect, it } from "vitest";
import { kinReactionTiming, kinReactions } from "@koed-labs/kin-engine";
import { createRecallPlayer } from "./use-live-recall.js";

const task = (suffix: string, projectIds = ["one"]) => ({
  id: `672daf6d-6141-47f3-98fc-a3ae9db875${suffix}`,
  projectIds,
  outcome: null
});

it("uses all four gestures and keeps the same choice across Projects, reads and reopening Home", () => {
  const kinds = kinReactions.map((_, i) => {
    const active = task("0" + i, ["one", "two"]);
    const play = createRecallPlayer();
    const first = play([active]);
    expect(first.get("one")).toEqual(first.get("two"));
    expect(play([active])).toBe(first);
    expect(createRecallPlayer()([active])).toEqual(first);
    const finished = { ...active, outcome: "success" as const };
    const ending = play([finished]);
    expect(ending.get("one")).toEqual({
      ...first.get("one"),
      outcome: "success",
      fromMs: kinReactionTiming.outcomeMs,
      startedAt: expect.any(Number)
    });
    expect(play([finished])).toBe(ending);
    return first.get("one")!.kind;
  });
  expect(new Set(kinds)).toEqual(
    new Set(["thinking", "puzzled", "reading", "concentrating"])
  );
});

it("ignores old results, plays fast recalls once and clears cancelled or expired tasks", () => {
  const play = createRecallPlayer();
  const old = { ...task("01"), outcome: "success" as const };
  const fast = { ...task("02"), outcome: "failure" as const };
  expect(play([old]).size).toBe(0);
  const first = play([fast, old]);
  expect(first.get("one")).toEqual({
    key: fast.id,
    kind: "reading",
    outcome: "failure",
    startedAt: expect.any(Number)
  });
  expect(play([fast, old])).toBe(first);
  expect(play([task("03")]).get("one")?.outcome).toBeNull();
  expect(play([]).size).toBe(0);
});

it("keeps active work ahead of competing results and never replays a displaced ending", () => {
  const play = createRecallPlayer();
  const older = task("01", ["one", "two"]);
  const newer = task("03");
  play([older]);
  const both = play([newer, older]);
  expect(both.get("one")?.key).toBe(newer.id);
  const done = { ...older, outcome: "failure" as const };
  const partial = play([newer, done]);
  expect(partial.get("one")).toBe(both.get("one"));
  expect(partial.get("two")?.outcome).toBe("failure");
  expect(play([done]).has("one")).toBe(false);
});

it("hides stale cues and only plays newly confirmed endings after reconnecting", () => {
  const play = createRecallPlayer();
  const global = { ...task("01"), projectIds: null };
  const project = task("02");
  const finished = { ...project, outcome: "success" as const };
  play([global, project]);
  play([global, finished]);
  expect(play(null).size).toBe(0);
  const recovered = play([{ ...global, outcome: "failure" }, finished]);
  expect(recovered.get(null)).toMatchObject({
    key: global.id,
    outcome: "failure",
    fromMs: kinReactionTiming.outcomeMs
  });
  expect(recovered.has("one")).toBe(false);
});
