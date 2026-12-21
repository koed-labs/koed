import { expect, it } from "vitest";
import { compileEmbeddingPolicy, embeddingContractId } from "@koed-labs/shared";
import {
  combineAuthorizedRecall,
  type AuthorizedRecallPage
} from "./combined-recall.js";

const request = Symbol();
const gguf = embeddingContractId("gguf-metal");
const mlx = embeddingContractId("mlx-metal");
const cuda = embeddingContractId("gguf-cuda");
const policy = compileEmbeddingPolicy([
  { consumer: gguf, document: mlx, use: "recall" },
  { consumer: mlx, document: gguf, use: "recall" },
  { consumer: mlx, document: cuda, use: "work" }
]);

type Result = {
  visibility: "personal" | "team";
  text: string;
  citation: { visibility: "personal" | "team"; id: string };
};
function store(
  queryContract: string,
  documentContract: string,
  visibility: Result["visibility"],
  score: number
) {
  const page: AuthorizedRecallPage<Result> = {
    request,
    queryContract,
    documentContracts: [documentContract],
    policyRevision: policy.revision,
    scoreTransform: "cosine_similarity",
    complete: true,
    items: [
      {
        logicalSource: "private-mapping",
        revision: "first",
        documentContract,
        score,
        evidence: {
          visibility,
          text:
            visibility === "personal" ? "Private original" : "Approved excerpt",
          citation: { visibility, id: visibility + "-citation" }
        }
      }
    ]
  };
  return { visibility, page };
}
it.each([
  [gguf, mlx],
  [mlx, gguf]
])(
  "chooses a whole representation before limiting for %s",
  (queryContract, other) => {
    const personal = store(queryContract, other, "personal", 0.8);
    const team = store(queryContract, queryContract, "team", 0.9);
    const next = {
      ...team.page.items[0]!,
      revision: "second",
      score: 0.7,
      evidence: { ...team.page.items[0]!.evidence, text: "Another revision" }
    };
    const stores = [
      personal,
      { ...team, page: { ...team.page, items: [...team.page.items, next] } }
    ];
    const result = combineAuthorizedRecall(
      { request, queryContract, stores, limit: 2 },
      policy
    );
    expect(result.semanticRetrievalComplete).toBe(true);
    expect(result.results).toEqual([
      team.page.items[0]!.evidence,
      next.evidence
    ]);
    expect(JSON.stringify(result)).not.toMatch(
      /private-mapping|personal-citation|Private original/
    );
    expect(
      combineAuthorizedRecall(
        { request, queryContract, stores: [team, personal], limit: 1 },
        policy
      ).results
    ).toEqual([team.page.items[0]!.evidence]);
  }
);
it("retains authorised results on outage, stale approval or incomparable scores", () => {
  const personal = store(mlx, gguf, "personal", 0.2);
  const team = store(mlx, mlx, "team", 1);
  const run = (page: AuthorizedRecallPage<Result> | null) =>
    combineAuthorizedRecall(
      {
        request,
        queryContract: mlx,
        limit: 1,
        stores: [personal, { visibility: "team", page }]
      },
      policy
    );
  const item = team.page.items[0]!;
  for (const page of [
    null,
    { ...team.page, request: Symbol() },
    { ...team.page, queryContract: gguf },
    { ...team.page, policyRevision: "stale" },
    { ...team.page, scoreTransform: "boosted" },
    { ...team.page, documentContracts: [] },
    { ...team.page, documentContracts: [cuda], items: [] },
    { ...team.page, items: [{ ...item, documentContract: cuda }] },
    { ...team.page, items: [{ ...item, score: NaN }] },
    {
      ...team.page,
      items: [{ ...item, evidence: personal.page.items[0]!.evidence }]
    },
    {
      ...team.page,
      items: [
        {
          ...item,
          evidence: {
            ...item.evidence,
            citation: personal.page.items[0]!.evidence.citation
          }
        }
      ]
    },
    store(mlx, cuda, "team", 1).page
  ])
    expect(run(page)).toMatchObject({
      semanticRetrievalComplete: false,
      results: [personal.page.items[0]!.evidence]
    });
  expect(run({ ...team.page, complete: false })).toMatchObject({
    semanticRetrievalComplete: false,
    results: [item.evidence]
  });
  expect(run({ ...team.page, items: [] })).toEqual({
    semanticRetrievalComplete: true,
    results: [personal.page.items[0]!.evidence]
  });
});
