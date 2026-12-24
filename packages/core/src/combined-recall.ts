import { releaseEmbeddingPolicy } from "@koed-labs/shared";

type Visibility = "personal" | "team";
type Evidence = {
  visibility: Visibility;
  citation: { visibility: Visibility };
};

export interface AuthorizedRecallPage<T extends Evidence> {
  /** Local request identity shared by the authorised readers for one query. */
  request: symbol;
  queryContract: string;
  policyRevision: string;
  /** A store must declare its document contracts even on an empty page. */
  documentContracts: readonly string[];
  scoreTransform: string;
  complete: boolean;
  items: readonly {
    /** Trusted replica mapping, including owner and source kind. Never text similarity. */
    logicalSource: string;
    revision: string;
    documentContract: string;
    score: number;
    evidence: T;
  }[];
}

// ADR 0071. This is an in-process operation over independently authorised,
// published results. Only the caller can establish a common source revision
// or request access to another store. Never join fields across representations.
export function combineAuthorizedRecall<T extends Evidence>(
  input: {
    request: symbol;
    queryContract: string;
    limit: number;
    stores: readonly {
      visibility: Visibility;
      /** A requested but unavailable store must be included with a null page. */
      page: AuthorizedRecallPage<T> | null;
    }[];
  },
  policy = releaseEmbeddingPolicy
) {
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    !input.stores.length
  )
    throw new RangeError(
      "Combined Recall needs a positive limit and at least one store."
    );
  const best = new Map<string, { score: number; evidence: T }>();
  let complete = true;
  for (const { visibility, page } of input.stores) {
    if (
      !page ||
      typeof input.request !== "symbol" ||
      page.policyRevision !== policy.revision ||
      page.request !== input.request ||
      page.queryContract !== input.queryContract ||
      page.scoreTransform !== "cosine_similarity" ||
      !page.documentContracts.length
    ) {
      complete = false;
      continue;
    }
    if (!page.complete) complete = false;
    const allowed = new Set<string>();
    for (const document of page.documentContracts) {
      const decision = policy.inspect(
        input.queryContract,
        document,
        page.policyRevision
      ).recall;
      if (decision === "exact_contract" || decision === "qualified_pair")
        allowed.add(document);
      else complete = false;
    }
    for (const item of page.items) {
      const { logicalSource, revision, documentContract, score, evidence } =
        item;
      if (
        !allowed.has(documentContract) ||
        !logicalSource ||
        !revision ||
        evidence.visibility !== visibility ||
        evidence.citation.visibility !== visibility ||
        !Number.isFinite(score) ||
        Math.abs(score) > 1
      ) {
        complete = false;
        continue;
      }
      const key = JSON.stringify([logicalSource, revision]);
      const prior = best.get(key);
      if (!prior || score > prior.score) best.set(key, { score, evidence });
    }
  }
  return {
    results: [...best.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, input.limit)
      .map((item) => item.evidence),
    semanticRetrievalComplete: complete,
    ...(!complete
      ? {
          semanticRetrievalError:
            "Some requested memories could not be searched."
        }
      : {})
  };
}
