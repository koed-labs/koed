import { describe, expect, it, vi } from "vitest";
import { curatedOnlyClient } from "./source-boundary.js";

const id = "00000000-0000-4000-8000-000000000001";
const rawText = "Raw transcript must not reach the Curated Memory arm";
const curated = {
  sourceId: id,
  sourceType: "curated_memory",
  summaryText: "[koed encrypted curated memory]",
  sourceItems: [{ text: rawText }]
};

describe("Curated Memory-only benchmark source boundary", () => {
  it("limits implicit search and scan before ranking and only passes authorized assertion text", async () => {
    const reader = vi.fn(async () => ({
      id,
      status: "current",
      assertionText: "Keep the curated assertion."
    }));
    const search = vi.fn(async () => ({
      hits: [curated],
      evidenceBundle: { evidence: [rawText] },
      retrieval: {
        stages: [
          { stage: "curated_memory_search" },
          { stage: "raw_fallback_search" }
        ]
      }
    }));
    const expand = vi.fn(async () => ({ sourceItems: [{ text: rawText }] }));
    const client = curatedOnlyClient({ search, expand }, reader);
    const scan = await client.search({
      query: "fact",
      retrieval_stage: "score_scan"
    });
    expect(scan.hits).toEqual([]);
    expect(reader).not.toHaveBeenCalled();
    const result = await client.search({
      query: "fact",
      search_domain: "global"
    });
    expect(search).toHaveBeenLastCalledWith({
      query: "fact",
      search_domain: "global",
      retrieval_stage: "curated_memory_search",
      include_event_context: false
    });
    expect(result.hits).toEqual([
      expect.objectContaining({
        sourceId: id,
        summaryText: "Keep the curated assertion."
      })
    ]);
    expect(JSON.stringify(result)).not.toContain(rawText);
    expect(result.retrieval).toMatchObject({
      stages: [{ stage: "curated_memory_search" }]
    });
    expect(
      (await client.search({ retrieval_stage: "raw_fallback_search" })).hits
    ).toEqual([]);
    expect(search).toHaveBeenCalledTimes(2);
    expect(await client.expand(id)).toEqual({ sourceItems: [], sources: [] });
    expect(expand).not.toHaveBeenCalled();
  });

  it("fails closed if the stage returns a non-curated source or invalid assertion", async () => {
    const expand = vi.fn();
    const reader = vi.fn(async () => ({
      id,
      status: "superseded",
      assertionText: "stale"
    }));
    const search = vi.fn(async () => ({
      hits: [{ ...curated, sourceType: "memory_event" }]
    }));
    const client = curatedOnlyClient({ search, expand }, reader);
    await expect(client.search({})).rejects.toThrow();
    expect(reader).not.toHaveBeenCalled();
    search.mockResolvedValueOnce({ hits: [curated] });
    await expect(client.search({})).rejects.toThrow();
  });
});
