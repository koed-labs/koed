import { describe, expect, it } from "vitest";
import {
  INGOT_SIZE,
  LOOSE_COIN_LIMIT,
  MIN_ROLL_SIZE,
  ROLL_SIZE,
  buildProjectStage,
  coinAge,
  coinWeight,
  compressCluster,
  reachedBy,
  removalOutcome,
  type StageCoin
} from "./project-stage-model.js";
import { rules, stageProject, stageThread } from "./project-stage.fixture.js";

const now = new Date("2026-11-26T15:00:00.000Z");
const git = { kind: "repository" as const, inclusionId: "git" };
const local = { kind: "folder" as const, inclusionId: "local" };
const kept = { kind: "session" as const, inclusionId: "direct" };

const cluster = (stage: ReturnType<typeof buildProjectStage>, id: string) =>
  stage.clusters.find((c) => c.magnet.id === id)!;
const ids = (coins: readonly StageCoin[]) => coins.map((c) => c.sessionId);

describe("Project stage", () => {
  it("draws each Anchor rule as a magnet, Git Anchors as horseshoes and Folders as pucks", () => {
    const stage = buildProjectStage(stageProject([]), now);
    expect(
      stage.clusters.map(({ magnet }) => [magnet.id, magnet.kind, magnet.label])
    ).toEqual([
      ["git", "git", "github.com/koed-labs/koed"],
      ["local", "folder", "/Users/me/agents/koed"],
      ["site", "folder", "/Users/me/agents/koed-site"]
    ]);
  });

  it("rests a coin reached by a Folder and its Git Anchor at the Folder, and counts it at both", () => {
    const stage = buildProjectStage(
      stageProject([stageThread("a", [git, local]), stageThread("b", [git])]),
      now
    );
    expect(ids(cluster(stage, "local").coins)).toEqual(["a"]);
    expect(ids(cluster(stage, "git").coins)).toEqual(["b"]);
    expect(cluster(stage, "git").reachedElsewhere).toBe(1);
    expect(cluster(stage, "local").coins[0]!.magnets).toEqual(["local", "git"]);
    expect(ids(reachedBy(stage, "git"))).toEqual(["a", "b"].sort());
  });

  it.each(["antigravity-cli", "antigravity-app"] as const)(
    "brands %s coins as Antigravity",
    (sourceAiClient) => {
      const stage = buildProjectStage(
        stageProject([stageThread("a", [git], { sourceAiClient })]),
        now
      );
      expect(cluster(stage, "git").coins[0]?.client).toBe("antigravity");
    }
  );

  it("prefers the deeper Folder, then the earlier rule", () => {
    const project = stageProject(
      [stageThread("a", [local, { kind: "folder", inclusionId: "deep" }])],
      [
        rules.folderRule("local", "/Users/me/agents/koed"),
        rules.folderRule("deep", "/Users/me/agents/koed/apps/desktop")
      ]
    );
    expect(buildProjectStage(project, now).clusters[1]!.coins).toHaveLength(1);
    const tie = stageProject(
      [stageThread("a", [git, { kind: "repository", inclusionId: "fork" }])],
      [
        rules.repositoryRule("git", "github.com/koed-labs/koed"),
        rules.repositoryRule("fork", "github.com/me/koed")
      ]
    );
    expect(ids(buildProjectStage(tie, now).clusters[0]!.coins)).toEqual(["a"]);
  });

  it("puts Conversations kept with no Anchor in the pouch, and marks kept coins at magnets", () => {
    const stage = buildProjectStage(
      stageProject([stageThread("a", [kept]), stageThread("b", [git, kept])]),
      now
    );
    expect(ids(stage.pouch)).toEqual(["a"]);
    expect(cluster(stage, "git").coins[0]!.kept).toBe(true);
    expect(stage.total).toBe(2);
  });

  it("leaves out subagents and keeps members with no reported reason apart", () => {
    const stage = buildProjectStage(
      stageProject([
        stageThread("sub", [git], { threadKind: "subagent" }),
        stageThread("odd", [], { membershipReasons: undefined })
      ]),
      now
    );
    expect(stage.total).toBe(1);
    expect(ids(stage.unsorted)).toEqual(["odd"]);
  });

  it("uses the inventory's logical Conversation key and merges reported reasons across bindings", () => {
    const logicalSessionId = "logical-session";
    const stage = buildProjectStage(
      stageProject([
        stageThread("origin", [git], {
          eventCount: 30,
          sourceReferences: [
            {
              sessionId: "origin",
              logicalSessionId,
              logicalMemoryId: "origin-memory"
            }
          ]
        }),
        stageThread("replica", [local], {
          latestAt: "2026-11-21T10:00:00.000Z",
          sourceReferences: [
            {
              sessionId: "replica",
              logicalSessionId,
              logicalMemoryId: "replica-memory"
            }
          ]
        }),
        stageThread("replica", [kept])
      ]),
      now
    );
    expect(stage.total).toBe(1);
    expect(cluster(stage, "local").coins).toMatchObject([
      { sessionId: "replica", magnets: ["local", "git"], kept: true, turns: 30 }
    ]);
    expect(ids(reachedBy(stage, "git"))).toEqual(["replica"]);
    expect(cluster(stage, "git").reachedElsewhere).toBe(1);
  });

  it("does not assign a coin to removed or mismatched Anchor reasons", () => {
    const stage = buildProjectStage(
      stageProject(
        [stageThread("old", [local, { kind: "folder", inclusionId: "git" }])],
        [
          rules.repositoryRule("git", "github.com/koed-labs/koed"),
          {
            ...rules.folderRule("local", "/Users/me/agents/koed"),
            removedAt: now.toISOString()
          }
        ]
      ),
      now
    );
    expect(ids(stage.unsorted)).toEqual(["old"]);
    expect(reachedBy(stage, "git")).toHaveLength(0);
    expect(stage.clusters.map(({ magnet }) => magnet.id)).toEqual(["git"]);
  });

  it("shows what removing an Anchor does: shared coins snap across, kept ones go to the pouch, the rest leave", () => {
    const stage = buildProjectStage(
      stageProject([
        stageThread("shared", [git, local]),
        stageThread("kept", [local, kept]),
        stageThread("only", [local]),
        stageThread("elsewhere", [git])
      ]),
      now
    );
    const outcome = removalOutcome(stage, "local");
    expect(outcome.snap.map(({ coin, to }) => [coin.sessionId, to])).toEqual([
      ["shared", "git"]
    ]);
    expect(ids(outcome.pouch)).toEqual(["kept"]);
    expect(ids(outcome.leave)).toEqual(["only"]);
    // Removing the Git Anchor leaves the shared coin at its Folder.
    expect(ids(removalOutcome(stage, "git").leave)).toEqual(["elsewhere"]);
  });
});

describe("coin appearance", () => {
  it("gleams today, patinates after 30 days", () => {
    expect(coinAge("2026-11-26T09:00:00.000Z", now)).toBe("fresh");
    expect(coinAge("2026-11-20T09:00:00.000Z", now)).toBe("current");
    expect(coinAge("2026-10-01T09:00:00.000Z", now)).toBe("aged");
    expect(coinAge("not a date", now)).toBe("current");
  });

  it("weighs a long session more than a quick one", () => {
    expect(coinWeight(0)).toBe(0);
    expect(coinWeight(3)).toBeLessThan(coinWeight(80));
    expect(coinWeight(10_000)).toBe(1);
  });
});

describe("cluster compression", () => {
  const coins = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      sessionId: `c${String(i).padStart(4, "0")}`,
      title: "",
      latestAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
      client: null,
      weight: 0,
      turns: 0,
      age: "aged" as const,
      magnets: [],
      kept: false
    }));

  it("keeps small clusters loose", () => {
    const small = compressCluster(coins(LOOSE_COIN_LIMIT + MIN_ROLL_SIZE - 1));
    expect(small.rolls).toEqual([]);
    expect(small.coins).toHaveLength(LOOSE_COIN_LIMIT + MIN_ROLL_SIZE - 1);
  });

  it("packs everything past the loose limit, the last roll short", () => {
    const packed = compressCluster(coins(82));
    expect(packed.coins).toHaveLength(LOOSE_COIN_LIMIT);
    expect(packed.rolls.map((r) => r.coins.length)).toEqual([20, 20, 18]);
  });

  it("packs the oldest coins into full ingots and rolls, newest stay loose", () => {
    const total = LOOSE_COIN_LIMIT + INGOT_SIZE + 2 * ROLL_SIZE + 7;
    const packed = compressCluster(coins(total));
    expect(packed.rolls.map((r) => [r.kind, r.coins.length])).toEqual([
      ["ingot", INGOT_SIZE],
      ["roll", ROLL_SIZE],
      ["roll", ROLL_SIZE],
      ["roll", 7]
    ]);
    expect(packed.coins).toHaveLength(LOOSE_COIN_LIMIT);
    expect(packed.coins[0]!.sessionId).toBe(
      `c${String(total - 1).padStart(4, "0")}`
    );
    expect(
      packed.coins.length + packed.rolls.reduce((n, r) => n + r.coins.length, 0)
    ).toBe(total);
  });
});
