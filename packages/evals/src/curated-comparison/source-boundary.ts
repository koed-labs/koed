import type { MemoryAnswerRetrievalClient } from "@koed-labs/mcp-server";
import { z } from "zod";

const curatedStage = "curated_memory_search";
const hitSchema = z.object({
  sourceType: z.literal("curated_memory"),
  sourceId: z.uuid(),
  nodeId: z.uuid().nullable().optional(),
  score: z.number().optional(),
  semanticScore: z.number().optional(),
  exactScore: z.number().optional()
});
const scanSchema = z.object({
  stage: z.literal(curatedStage).optional(),
  name: z.literal(curatedStage).optional(),
  ran: z.boolean().optional(),
  hitCount: z.number().optional(),
  candidateCount: z.number().optional(),
  selectedCount: z.number().optional(),
  maxScore: z.number().optional(),
  topScore: z.number().optional(),
  scoreThreshold: z.number().optional(),
  countAboveThreshold: z.number().optional(),
  maxAllowed: z.number().optional()
});
const assertionSchema = z.object({
  id: z.uuid(),
  status: z.literal("current"),
  assertionText: z.string().trim().min(1)
});
type Assertion = z.infer<typeof assertionSchema>;

/**
 * An evaluation client boundary, not a production search mode. Request the
 * Curated stage before ranking, then expose authored assertions without their
 * linked raw sources. A separate full-product arm uses the unmodified client.
 */
export function curatedOnlyClient(
  client: MemoryAnswerRetrievalClient,
  readAssertion: (id: string) => Promise<unknown>
): MemoryAnswerRetrievalClient {
  const hydrated = new Map<string, Assertion>();
  return {
    async search(input) {
      const stage = input.retrieval_stage;
      if (stage && stage !== curatedStage && stage !== "score_scan")
        return {
          hits: [],
          retrieval: { stages: [], searchPasses: 1 }
        };
      const scan = stage === "score_scan";
      const result = await client.search({
        ...input,
        retrieval_stage: curatedStage,
        include_event_context: false
      });
      const ranked = z.array(hitSchema).parse(result.hits);
      const diagnostics = z
        .object({
          semanticRetrievalComplete: z.boolean().optional(),
          semanticRetrievalError: z.string().optional(),
          searchPasses: z.number().optional(),
          stages: z.array(z.unknown()).optional()
        })
        .parse(result.retrieval ?? {});
      const stages = (diagnostics.stages ?? []).flatMap((item) => {
        const candidate = scanSchema.safeParse(item);
        return candidate.success &&
          (candidate.data.stage === curatedStage ||
            candidate.data.name === curatedStage)
          ? [candidate.data]
          : [];
      });
      const hits = [];
      for (const item of scan ? [] : ranked) {
        let assertion = hydrated.get(item.sourceId);
        if (!assertion) {
          assertion = assertionSchema.parse(await readAssertion(item.sourceId));
          if (
            assertion.id !== item.sourceId ||
            assertion.assertionText.includes("[koed encrypted curated memory]")
          )
            throw new Error("Ranked Curated Memory assertion did not hydrate");
          hydrated.set(item.sourceId, assertion);
        }
        hits.push({
          ...item,
          retrievalStage: curatedStage,
          sourceChunkIndex: 0,
          sourceChunkCount: 1,
          summaryText: assertion.assertionText
        });
      }
      return {
        hits,
        retrieval: {
          ...diagnostics,
          stages,
          searchPasses: diagnostics.searchPasses ?? 1
        }
      };
    },
    expand() {
      return Promise.resolve({ sourceItems: [], sources: [] });
    }
  };
}
