import { describe, expect, it, vi } from "vitest";
import { AnalysisLimitError } from "./discovery.js";
import { prepareSample } from "./input.js";
import { projectSuggestionFixture } from "./project-suggestions-fixture.js";
import {
  evaluateProjectSuggestions,
  projectSuggestionLimits,
  proportion
} from "./project-suggestions.js";
import { runRecommendationSnapshotCli } from "./snapshot-cli.js";

describe("Offline Project suggestions", () => {
  it("answers the invented unassigned Conversations as planted", () => {
    const { suggestions, report } = evaluateProjectSuggestions(
      projectSuggestionFixture()
    );
    const answers = Object.fromEntries(
      suggestions[0]!.suggestions.map(({ conversationId, suggestion }) => [
        conversationId,
        suggestion.kind === "suggest"
          ? suggestion.project.projectId
          : suggestion.kind === "none"
            ? suggestion.reason
            : suggestion.kind
      ])
    );
    expect(answers).toEqual({
      "unassigned-medium": "project-medium",
      "unassigned-small": "project-small",
      "unassigned-unrelated": "no_clear_match",
      "unassigned-generic": "no_clear_match",
      "unassigned-excluded": "project_excluded",
      "unassigned-short": "too_little_to_compare"
    });
    // The report is meant to be shared. It must not identify anything.
    expect(JSON.stringify(report)).not.toMatch(
      /project-(?:large|medium|small)|unassigned-\w/
    );
  });

  it("predicts a hidden membership from earlier Conversations only", () => {
    const sample = projectSuggestionFixture();
    const { report } = evaluateProjectSuggestions(sample);
    const all = report.views.all_items!.hiddenMemberships.all!;
    expect(all.conversations).toBe(86);
    const chosen = all.byMinimumScore.find(
      ({ minimumScore }) => minimumScore === 4
    )!;
    expect(chosen.correctWhenSuggested.rate).toBeGreaterThan(
      all.alwaysLargestProject.rate!
    );
    // Give every Conversation the same time, so none is earlier than another.
    const { startedAt, lastActivityAt } = sample.sessions[0]!;
    const simultaneous = evaluateProjectSuggestions({
      ...sample,
      sessions: sample.sessions.map((session) => ({
        ...session,
        startedAt,
        lastActivityAt
      }))
    }).report.views.all_items!.hiddenMemberships.all!;
    expect(
      simultaneous.byMinimumScore.every(
        ({ correctWhenSuggested, silent }) =>
          correctWhenSuggested.total === 0 && silent === 86
      )
    ).toBe(true);
    expect(simultaneous.alwaysLargestProject.rate).toBeNull();
  });

  it("leaves out requests that reveal a location or repeat across Conversations", () => {
    const sample = projectSuggestionFixture();
    const located = [
      "Look at /home/person/orchard/src/index.ts",
      "Clone git@example.test:person/orchard.git",
      "See https://example.test/person/orchard",
      "Open C:\\work\\orchard"
    ];
    const sources = sample.sources.map((source, i) =>
      i < located.length ? { ...source, text: located[i]! } : source
    );
    const texts = new Map(sources.map(({ id, text }) => [id, text]));
    const prompts = sample.prompts.map((prompt) => ({
      ...prompt,
      representation:
        prompt.representation.kind === "complete"
          ? { ...prompt.representation, text: texts.get(prompt.sourceId)! }
          : prompt.representation
    }));
    const { views } = evaluateProjectSuggestions({
      ...sample,
      sources,
      prompts
    }).report;
    expect(views.all_items!.skipped).toMatchObject({
      itemsWithLocationText: 0,
      copiedRequests: 0
    });
    const strict = views.without_location_or_copies!.skipped;
    expect(strict.itemsWithLocationText).toBe(located.length);
    expect(strict.copiedRequests).toBeGreaterThan(80);
  });

  it("keeps unassigned Conversations out unless they are requested", () => {
    const sample = projectSuggestionFixture();
    expect(prepareSample(sample).sessions.size).toBe(86);
    expect(prepareSample(sample).exclusions.session_scope).toBe(6);
    expect(
      prepareSample(sample, { includeUnassigned: true }).sessions.size
    ).toBe(92);
    // A Conversation in a Project outside the selection is assigned.
    const elsewhere = {
      ...sample,
      scope: { ...sample.scope, projectIds: ["project-large"] }
    };
    expect(
      prepareSample(elsewhere, { includeUnassigned: true }).sessions.size
    ).toBe(66);
  });

  it("stops at its comparison limit and reports uncertainty for small samples", () => {
    expect(() =>
      evaluateProjectSuggestions(projectSuggestionFixture(), undefined, {
        ...projectSuggestionLimits,
        maxComparisons: 100
      })
    ).toThrow(AnalysisLimitError);
    const small = proportion(9, 10).interval95!;
    const large = proportion(900, 1000).interval95!;
    expect(small[0]).toBeLessThan(0.65);
    expect(large[0]).toBeGreaterThan(0.87);
    expect(proportion(0, 0).rate).toBeNull();
  });

  it("requires separate authorization to read unassigned Conversations", async () => {
    const write = vi.fn();
    const run = (...args: string[]) =>
      runRecommendationSnapshotCli(["project-suggestions", ...args], {}, write);
    await expect(run("--authorize-personal-snapshot")).rejects.toThrow(
      /unassigned Conversations requires its own/
    );
    await expect(run("--authorize-unassigned-conversations")).rejects.toThrow(
      /Explicit authorization/
    );
    await expect(run("--synthetic", "--user-id", "x")).rejects.toThrow(
      /no Personal Memory options/
    );
    expect(write).not.toHaveBeenCalled();
    await run("--synthetic");
    const report = JSON.parse(String(write.mock.calls[0]![0])) as {
      evidence: string;
      detector: { review: boolean };
    };
    expect(report).toMatchObject({
      evidence: "synthetic",
      detector: { review: false }
    });
  });
});
