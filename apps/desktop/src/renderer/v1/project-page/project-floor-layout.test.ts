import { describe, expect, it } from "vitest";
import { buildProjectStage } from "./project-stage-model.js";
import {
  demoStageProject,
  stageProject,
  stageThread
} from "./project-stage.fixture.js";
import { insideEllipse, layoutFloor } from "./project-floor-layout.js";

const now = new Date("2026-11-26T15:00:00.000Z");
const demo = buildProjectStage(demoStageProject(now.getTime()), now);

describe("the Project floor", () => {
  it("lays each Anchor's area within the floor, under the Kin's", () => {
    const layout = layoutFloor(demo, 1000);
    expect(layout.areas.size).toBe(3);
    for (const area of layout.areas.values()) {
      expect(area.cx - area.rx).toBeGreaterThanOrEqual(0);
      expect(area.cx + area.rx).toBeLessThanOrEqual(1000);
      expect(area.cy - area.ry).toBeGreaterThan(
        layout.kinArea.cy + layout.kinArea.ry
      );
      expect(area.cy + area.ry).toBeLessThan(layout.height);
    }
  });

  it("overlaps two Anchors that share Conversations, and lays those coins where both glow", () => {
    const layout = layoutFloor(demo, 1000);
    const repo = layout.areas.get("git")!;
    const folder = layout.areas.get("local")!;
    const site = layout.areas.get("site")!;
    const apart = (a: typeof repo, b: typeof repo) =>
      Math.abs(a.cx - b.cx) >= a.rx + b.rx;
    expect(apart(repo, folder)).toBe(false);
    expect(apart(repo, site) && apart(folder, site)).toBe(true);
    const shared = layout.coins.filter((p) => p.region.kind === "both");
    expect(shared).toHaveLength(19);
    for (const p of shared) {
      expect(insideEllipse(p.x, p.y, repo)).toBe(true);
      expect(insideEllipse(p.x, p.y, folder)).toBe(true);
    }
    // A coin only one of them reaches lies outside the other.
    for (const p of layout.coins.filter(
      (p) => p.region.kind === "area" && p.region.id === "local"
    ))
      expect(insideEllipse(p.x, p.y, repo)).toBe(false);
  });

  it("lays Conversations added directly in the Kin's area, clear of its feet", () => {
    const layout = layoutFloor(demo, 1000);
    const direct = layout.coins.filter((p) => p.region.kind === "kin");
    expect(direct).toHaveLength(3);
    for (const p of direct) {
      expect(insideEllipse(p.x, p.y, layout.kinArea)).toBe(true);
      expect(Math.abs(p.x - layout.kin.x) > 40 || p.y > layout.kin.y).toBe(
        true
      );
    }
  });

  it("keeps each coin's spot from render to render", () => {
    const spots = (width: number) =>
      layoutFloor(demo, width).coins.map(
        (p) => `${p.coin.sessionId}@${p.x},${p.y}`
      );
    expect(spots(1000)).toEqual(spots(1000));
  });

  it("previews removing an Anchor: shared coins move, coins added directly go to the Kin, the rest leave", () => {
    const before = layoutFloor(demo, 1000);
    const after = layoutFloor(demo, 1000, { preview: "local" });
    const by = (layout: typeof before) =>
      new Map(layout.coins.map((p) => [p.coin.sessionId, p]));
    const was = by(before);
    const counts = { snap: 0, kin: 0, leave: 0, still: 0 };
    for (const p of after.coins) {
      const old = was.get(p.coin.sessionId)!;
      if (!p.coin.magnets.includes("local")) {
        // Nothing else moves.
        expect([p.x, p.y]).toEqual([old.x, old.y]);
        continue;
      }
      if (p.preview) counts[p.preview]++;
      else counts.still++;
    }
    expect(counts).toEqual({ snap: 19, kin: 2, leave: 3, still: 0 });
    for (const p of after.coins.filter((p) => p.preview === "snap"))
      expect(p.region).toEqual({ kind: "area", id: "git" });
  });

  it("keeps neighbouring labels apart", () => {
    const layout = layoutFloor(demo, 1000, { labelWidth: () => 180 });
    const xs = [...layout.labels.values()]
      .map((label) => label.x)
      .sort((a, b) => a - b);
    for (let i = 1; i < xs.length; i++)
      expect(xs[i]! - xs[i - 1]!).toBeGreaterThanOrEqual(180);
  });

  it("packs older coins into rolls at the back of their area", () => {
    const layout = layoutFloor(demo, 1000);
    const repo = layout.areas.get("git")!;
    const rolls = layout.rolls.filter((roll) => roll.magnetId === "git");
    expect(rolls.length).toBeGreaterThan(0);
    for (const roll of rolls) {
      expect(roll.y).toBeLessThan(repo.cy);
      expect(insideEllipse(roll.x, roll.y, repo)).toBe(true);
    }
  });

  it("fits all three long Anchor buttons inside a 640px floor", () => {
    const layout = layoutFloor(demo, 640, { labelWidth: () => 350 });
    const labels = [...layout.labels.values()].sort((a, b) => a.x - b.x);
    expect(labels).toHaveLength(3);
    let right = 0;
    for (const label of labels) {
      expect(label.width).toBeGreaterThan(0);
      expect(label.x - label.width / 2).toBeGreaterThanOrEqual(right);
      right = label.x + label.width / 2;
    }
    expect(right).toBeLessThanOrEqual(640);
  });

  it("fits all rolls from an open chest inside a narrow Anchor area", () => {
    const project = stageProject(
      Array.from({ length: 304 }, (_, i) =>
        stageThread(`c-${i}`, [{ kind: "repository", inclusionId: "git" }], {
          latestAt: "2026-09-01"
        })
      )
    );
    const chest = buildProjectStage(project, now).clusters[0]!.rolls[4]!;
    const layout = layoutFloor(
      buildProjectStage(project, now, new Set(), chest.id),
      640
    );
    expect(layout.rolls).toHaveLength(14);
    for (const [index, roll] of layout.rolls.entries()) {
      expect(layout.containsRoll("git", roll.x, roll.y)).toBe(true);
      for (const other of layout.rolls.slice(0, index))
        expect(
          Math.abs(other.x - roll.x) >= 32 || Math.abs(other.y - roll.y) >= 22
        ).toBe(true);
    }
  });

  it.each([480, 640, 672, 900])(
    "separates rolls in two overlapping Anchors at %i px",
    (width) => {
      const git = { kind: "repository" as const, inclusionId: "git" };
      const folder = { kind: "folder" as const, inclusionId: "local" };
      const project = stageProject(
        [
          ...Array.from({ length: 285 }, (_, i) =>
            stageThread("local-" + i, i < 24 ? [folder, git] : [folder], {
              latestAt: i < 24 ? "2026-11-20" : "2026-08-01"
            })
          ),
          ...Array.from({ length: 164 }, (_, i) =>
            stageThread("git-" + i, [git], { latestAt: "2026-08-01" })
          )
        ],
        stageProject([]).inclusionRules!.slice(0, 2)
      );
      const layout = layoutFloor(buildProjectStage(project, now), width);
      expect(layout.rolls).toHaveLength(20);
      for (const [i, roll] of layout.rolls.entries())
        for (const other of layout.rolls.slice(0, i))
          expect(
            Math.abs(roll.x - other.x) >= 32 || Math.abs(roll.y - other.y) >= 22
          ).toBe(true);
    }
  );

  it("packs large direct-only Projects and reveals a bounded batch of older Conversations", () => {
    const direct = { kind: "session" as const, inclusionId: "direct" };
    const threads = Array.from({ length: 2_000 }, (_, i) =>
      stageThread(`conversation-${i}`, [direct], { latestAt: "2026-09-01" })
    );
    const project = stageProject(threads, []);
    const packed = layoutFloor(buildProjectStage(project, now), 900);
    expect(packed.coins).toHaveLength(40);
    expect(packed.rolls.filter((roll) => roll.kind === "chest")).toHaveLength(
      9
    );
    const chests = packed.rolls.filter((r) => r.kind === "chest");
    for (const [index, chest] of chests.entries())
      for (const other of chests.slice(index + 1))
        expect(
          Math.abs(chest.x - other.x) >= 40 || Math.abs(chest.y - other.y) >= 30
        ).toBe(true);
    const first = chests[0]!;
    const opened = layoutFloor(
      buildProjectStage(project, now, new Set(), first.coins[0]!.sessionId),
      900
    );
    expect(opened.rolls[8]?.id).toBe(first.id);
    expect(opened.rolls.slice(8, 18).map((roll) => roll.kind)).toEqual(
      Array(10).fill("roll")
    );
    expect(opened.coins).toHaveLength(packed.coins.length);
    for (const roll of packed.rolls) {
      expect(roll.x).toBeGreaterThan(0);
      expect(roll.x).toBeLessThan(900);
      expect(roll.y).toBeLessThan(packed.height);
      expect(packed.containsRoll(null, roll.x, roll.y)).toBe(true);
    }
    expect(packed.containsRoll(null, packed.kin.x, packed.kin.y)).toBe(false);
    const oldestRoll = packed.rolls[7]!;
    const expandedIds = new Set(oldestRoll.coins.map((coin) => coin.sessionId));
    const expanded = layoutFloor(
      buildProjectStage(project, now, expandedIds),
      900
    );
    const visibleIds = expanded.coins.map(({ coin }) => coin.sessionId);
    expect(visibleIds.length).toBeLessThan(130);
    expect(visibleIds).toEqual(expect.arrayContaining([...expandedIds]));
    expect(
      [
        ...visibleIds,
        ...expanded.rolls.flatMap((roll) =>
          roll.coins.map((coin) => coin.sessionId)
        )
      ].sort()
    ).toEqual(threads.map((thread) => thread.sessionId).sort());
  });

  it("gives a Project without Anchors just the Kin's area", () => {
    const stage = buildProjectStage(
      stageProject(
        [stageThread("a", [{ kind: "session", inclusionId: "d" }])],
        []
      ),
      now
    );
    const layout = layoutFloor(stage, 800);
    expect(layout.areas.size).toBe(0);
    expect(layout.coins).toHaveLength(1);
    expect(layout.coins[0]!.region).toEqual({ kind: "kin" });
    expect(layout.height).toBeGreaterThanOrEqual(300);
  });
});
