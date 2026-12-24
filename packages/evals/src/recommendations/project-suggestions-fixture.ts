import type { Access, RecommendationSample, SampleSession } from "./input.js";

const dimensions = 48;
const day = 86_400_000;
const start = Date.parse("2026-06-01T09:00:00.000Z");
const until = new Date(start + 200 * day).toISOString();
const contract = {
  provider: "fixture",
  model: "invented-vectors",
  revision: "1",
  dimensions
};

/** Small seeded generator, so every run sees the same invented history. */
function generator(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Three Projects of very different size, plus unassigned Conversations with a
 * known answer. Vectors are invented and say nothing about real accuracy. */
export function projectSuggestionFixture() {
  const random = generator(20_261_224);
  const direction = () => {
    const values = Array.from({ length: dimensions }, () => random() - 0.5);
    const length = Math.hypot(...values);
    return values.map((value) => value / length);
  };
  const near = (centre: readonly number[], noise: number) => {
    const offset = direction();
    return centre.map((value, i) => value + offset[i]! * noise);
  };
  const access: Access = {
    scopeId: "fixture-owner",
    personal: true,
    permitted: true,
    captureAllowed: true,
    retained: true,
    deleted: false
  };
  const topics = {
    "project-large": direction(),
    "project-medium": direction(),
    "project-small": direction()
  };
  const generic = direction();
  const sessions: SampleSession[] = [];
  const sources: RecommendationSample["sources"][number][] = [];
  const prompts: RecommendationSample["prompts"][number][] = [];
  const add = (
    id: string,
    at: number,
    projectIds: string[],
    requests: { text: string; vector: number[] }[],
    excludedProjectIds: string[] = []
  ) => {
    const startedAt = start + at * day;
    sessions.push({
      id,
      projectIds,
      directProjectIds: at % 2 ? projectIds : [],
      excludedProjectIds,
      startedAt: new Date(startedAt).toISOString(),
      lastActivityAt: new Date(
        startedAt + requests.length * 60_000
      ).toISOString(),
      access
    });
    for (const [index, { text, vector }] of requests.entries()) {
      const sourceId = `${id}-${index}`;
      sources.push({
        id: sourceId,
        sessionId: id,
        occurredAt: new Date(startedAt + index * 60_000).toISOString(),
        access,
        kind: "user_turn",
        logicalSubmissionId: `submission-${sourceId}`,
        text
      });
      prompts.push({
        sourceId,
        representation: {
          kind: "complete",
          text,
          wholeTurnEmbedding: { contract, values: vector }
        }
      });
    }
  };
  const work = (centre: readonly number[], label: string) => [
    { text: `First invented request ${label}`, vector: near(centre, 0.7) },
    { text: `Second invented request ${label}`, vector: near(centre, 0.7) },
    { text: "Run the tests again", vector: near(generic, 0.1) }
  ];
  const sizes = {
    "project-large": 60,
    "project-medium": 18,
    "project-small": 8
  };
  for (const [projectId, count] of Object.entries(sizes))
    for (let i = 0; i < count; i++) {
      const id = `${projectId}-${String(i).padStart(2, "0")}`;
      add(
        id,
        Math.floor((i * 150) / count),
        [projectId],
        work(topics[projectId as keyof typeof topics], id)
      );
    }
  add("unassigned-medium", 160, [], work(topics["project-medium"], "m"));
  add("unassigned-small", 161, [], work(topics["project-small"], "s"));
  add("unassigned-unrelated", 162, [], work(direction(), "u"));
  add(
    "unassigned-generic",
    163,
    [],
    ["Run the tests again", "Please continue"].map((text) => ({
      text,
      vector: near(generic, 0.1)
    }))
  );
  add("unassigned-excluded", 164, [], work(topics["project-small"], "e"), [
    "project-small"
  ]);
  add(
    "unassigned-short",
    165,
    [],
    [{ text: "Hello there", vector: near(topics["project-small"], 0.7) }]
  );
  const sample: RecommendationSample = {
    scope: {
      id: "fixture-owner",
      projectIds: Object.keys(topics),
      from: new Date(start).toISOString(),
      until
    },
    contracts: { prompt: contract, leaf: contract },
    sessions,
    sources,
    prompts,
    nodes: []
  };
  return sample;
}
