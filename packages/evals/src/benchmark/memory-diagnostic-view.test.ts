import { describe, expect, it } from "vitest";
import { memoryDiagnosticView } from "./memory-diagnostic-view.js";

const memory = (candidateCount = 0, evidence: unknown[] = []) => ({
  structuredAnswer: { memory_status: "insufficient" },
  diagnostics: {
    localMemoryWorker: {
      candidateCount,
      searchCount: 2,
      memoryStatus: "insufficient",
      usedFallback: true,
      failureKind: "validation"
    },
    evidenceBundle: {
      evidence,
      retrieval: {
        searches: [{ hitCount: 10 }, { hitCount: 10 }],
        trace: {
          budgets: {
            configured: { candidates: 40, searches: 2 },
            consumed: { candidates: candidateCount, searches: 2 },
            remaining: { candidates: 40 - candidateCount, searches: 0 },
            exhausted: ["searches"]
          }
        }
      }
    }
  }
});

describe("saved Memory Answer diagnostic view", () => {
  it("bounds numeric expansion observations and keeps malformed or missing counts unknown", () => {
    const view = memoryDiagnosticView({
      localMemoryWorker: { expandCount: 60 },
      evidenceBundle: {
        retrieval: {
          expansions: Array.from({ length: 60 }, (_, index) => ({
            nodeId: "private-source",
            sourceItemCount: index,
            omittedSourceCount: index === 0 ? "bad" : 2
          }))
        }
      }
    });
    expect(view.expansions).toMatchObject({
      observedExpansionCount: 60,
      expectedExpansionCount: 60,
      recordsTruncated: true,
      completeness: "incomplete"
    });
    expect(view.expansions.records).toHaveLength(50);
    expect(view.expansions.records?.[0]).toEqual({
      ordinal: 1,
      deliveredSourceCount: 0,
      omittedSourceCount: null
    });
    expect(JSON.stringify(view)).not.toContain("private-source");
    expect(memoryDiagnosticView({}).expansions).toMatchObject({
      observedExpansionCount: null,
      expectedExpansionCount: null,
      records: null,
      completeness: "unknown"
    });
    expect(memoryDiagnosticView({}).budgetCompleteness).toBe("unknown");
    expect(memoryDiagnosticView(memory()).budgetCompleteness).toBe(
      "incomplete"
    );
  });
  it("separates returned hit occurrences from retained candidates and final evidence", () => {
    const view = memoryDiagnosticView({ memory: memory() });
    expect(view.searches).toEqual({
      observedSearchCount: 2,
      expectedSearchCount: 2,
      returnedHitCounts: [10, 10],
      observedReturnedHitOccurrences: 20,
      completeness: "complete"
    });
    expect(view.retainedCandidateCount).toBe(0);
    expect(view.selectedFinalEvidenceCount).toBe(0);
    expect(view.structuredMemoryStatus).toBe("insufficient");
  });

  it("uses the final evidence list rather than candidate or identity snapshots", () => {
    const saved = memory(5, [
      { sourceId: "synthetic-a" },
      { sourceId: "synthetic-b" }
    ]);
    const view = memoryDiagnosticView(saved);
    expect(view.retainedCandidateCount).toBe(5);
    expect(view.selectedFinalEvidenceCount).toBe(2);
    expect(JSON.stringify(view)).not.toContain("synthetic-a");
  });

  it.each([
    { entry: null },
    { entry: "truncated" },
    { entry: 1 },
    { entry: false },
    { entry: [] }
  ])(
    "keeps the selected count unknown for malformed evidence entry $entry",
    ({ entry }) => {
      const view = memoryDiagnosticView(memory(5, [{}, entry]));
      expect(view.selectedFinalEvidenceCount).toBeNull();
      expect(view.observedFinalEvidenceCount).toBe(1);
      expect(
        memoryDiagnosticView(memory(5, [entry])).selectedFinalEvidenceCount
      ).toBeNull();
    }
  );

  it("counts structurally valid evidence records without requiring source metadata", () => {
    const view = memoryDiagnosticView(memory(5, [{}]));
    expect(view.selectedFinalEvidenceCount).toBe(1);
    expect(view.observedFinalEvidenceCount).toBe(1);
  });

  it("distinguishes missing diagnostics from explicitly empty counts and lists", () => {
    const missing = memoryDiagnosticView({});
    expect(missing.retainedCandidateCount).toBeNull();
    expect(missing.selectedFinalEvidenceCount).toBeNull();
    expect(missing.searches.observedReturnedHitOccurrences).toBeNull();
    expect(missing.searches.completeness).toBe("unknown");
    const empty = memoryDiagnosticView({
      localMemoryWorker: { candidateCount: 0, searchCount: 0 },
      evidenceBundle: { evidence: [], retrieval: { searches: [] } }
    });
    expect(empty.selectedFinalEvidenceCount).toBe(0);
    expect(empty.searches.observedReturnedHitOccurrences).toBe(0);
    expect(empty.searches.completeness).toBe("complete");
  });

  it("does not claim complete hit coverage without a search total", () => {
    const saved = memory();
    const worker: Record<string, unknown> = saved.diagnostics.localMemoryWorker;
    delete worker.searchCount;
    expect(memoryDiagnosticView(saved).searches.completeness).toBe("unknown");
  });

  it("reports partial observations for missing searches and unknown hit counts", () => {
    const saved = memory();
    saved.diagnostics.evidenceBundle.retrieval.searches = [{ hitCount: 7 }];
    expect(memoryDiagnosticView(saved).searches).toMatchObject({
      observedReturnedHitOccurrences: 7,
      completeness: "incomplete"
    });
    const view = memoryDiagnosticView({
      localMemoryWorker: { searchCount: 2 },
      evidenceBundle: { retrieval: { searches: [{ hitCount: 7 }, {}] } }
    });
    expect(view.searches.returnedHitCounts).toEqual([7, null]);
    expect(view.searches.observedReturnedHitOccurrences).toBe(7);
    expect(view.searches.completeness).toBe("incomplete");
  });

  it("accounts for explicit snapshot, list, and trace truncation", () => {
    expect(
      memoryDiagnosticView(memory(), { snapshotTruncated: true })
    ).toMatchObject({
      selectedFinalEvidenceCount: null,
      searches: { completeness: "incomplete" }
    });
    expect(
      memoryDiagnosticView(memory(), { searchesTruncated: true }).searches
        .completeness
    ).toBe("incomplete");
    expect(
      memoryDiagnosticView(memory(), { evidenceTruncated: true })
        .selectedFinalEvidenceCount
    ).toBeNull();
    const saved = memory();
    Object.assign(saved.diagnostics.evidenceBundle.retrieval.trace, {
      truncated: true
    });
    const view = memoryDiagnosticView(saved);
    expect(view.searches.completeness).toBe("incomplete");
    expect(view.selectedFinalEvidenceCount).toBe(0);
    expect(view.traceTruncated).toBe(true);
  });

  it("preserves structured failure classification independently of exhausted flags", () => {
    const view = memoryDiagnosticView(memory());
    expect(view.failureKind).toBe("validation");
    expect(view.memoryStatus).toBe("insufficient");
    expect(view.budgets?.exhausted).toEqual(["searches"]);
    expect(view.budgets?.consumed.candidates).toBe(0);
    expect(view.budgets?.consumed.evidenceItems).toBeNull();
    expect(view.budgets?.remaining.searches).toBe(0);
  });

  it("respects saved truncation markers without turning partial evidence into a final count", () => {
    const view = memoryDiagnosticView({
      localMemoryWorker: { candidateCount: 5, searchCount: 2 },
      evidenceBundle: {
        evidence: [{ sourceId: "synthetic-a" }, { truncated: true }],
        retrieval: { searches: [{ hitCount: 10 }], searchesTruncated: true }
      }
    });
    expect(view.selectedFinalEvidenceCount).toBeNull();
    expect(view.observedFinalEvidenceCount).toBe(1);
    expect(view.searches.completeness).toBe("incomplete");
    expect(
      memoryDiagnosticView({ memory: memory(), truncated: true })
        .selectedFinalEvidenceCount
    ).toBeNull();
  });

  it("keeps malformed or prose-only diagnostics unknown", () => {
    const view = memoryDiagnosticView({
      markdown:
        "Found 20 hits and stopped because the search budget was exhausted",
      localMemoryWorker: {
        candidateCount: -1,
        searchCount: "2",
        failureKind: "timeout"
      },
      evidenceBundle: {
        retrieval: {
          searches: [{ hitCount: Number.NaN }],
          trace: { budgets: { exhausted: ["searches", "unrecognized prose"] } }
        }
      }
    });
    expect(view.retainedCandidateCount).toBeNull();
    expect(view.failureKind).toBeNull();
    expect(view.memoryStatus).toBeNull();
    expect(view.searches.observedReturnedHitOccurrences).toBeNull();
    expect(view.budgets?.exhausted).toEqual(["searches"]);
  });
});
