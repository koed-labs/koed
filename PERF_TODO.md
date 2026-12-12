# Recall performance follow-ups

These wider-system follow-ups came from the review of
`perf/mcp-recall-search`. Measured results live in
[PERF_TRACKER.md](PERF_TRACKER.md).

- [ ] **Benchmark the production retrieval path in Retrieval Arena.** The
      Arena's runtime client sends searches to `/v1/memory/answer`. The MCP
      worker's retrieval client uses `/v1/memory/search`. Add a production-path
      comparison that exercises the same stage routing, authorization and
      Evidence Bundle assembly as the MCP worker. Keep results from the existing
      evaluation path identifiable. [Arena runtime client][arena]
      · [Recall routes][routes]

- [ ] **Cover prepared Project stages in evaluation.** Exercise the
      `project_stage_budget` request and `projectStages` response through the
      production search route. Compare eligible requests with and without reuse,
      including hinted queries. Verify evidence order, primary citations,
      observed references and budget charges alongside the reduction in physical
      API requests. [First-pass planner][worker] · [Recall routes][routes]

- [ ] **Count each physical retrieval operation once.** A prepared stage can
      repeat a scan's stage diagnostic in the trace even though no second query
      ran. Its metadata may also omit counters, causing the Arena aggregation to
      report `null` for the whole request. Report logical search passes and
      physical API calls, SQL reads, vector stages, embedding requests and
      hydration separately. Count preparation under the scan that performed it
      and preserve the distinction between measured zero and unavailable data.
      [Repository retrieval][repository] · [Arena aggregation][arena]

- [ ] **Separate the follow-up delivery limit from Global pool selection.**
      A budget reduction to one delivered result also removes the
      current-repository pool. Test whether retaining both pools when the search
      budget allows it preserves relevant repository evidence at acceptable
      cost. Hold the candidate budget fixed and compare ranking, citations,
      observed references and elapsed time. Include an explicit one-result
      request to check its existing behavior. [Pool policy][pools]
      · [Follow-up planner][worker]

- [ ] **Match cached score scans to the request.** A worker scan can reuse
      first-pass counts while labeling them with a different query. Match the
      normalized query, authorized selection, time bounds and parent scope before
      reuse. Use the original query when presenting cached counts, and charge a
      fresh scan to the existing budget when a reformulation requires one.
      [Worker scan handling][worker] · [Recorded follow-up replay][replay]

[arena]: packages/evals/src/retrieval-arena/product-harness.ts
[routes]: apps/api/src/memory/recall-routes.ts
[worker]: packages/mcp-server/src/answer-worker.ts
[repository]: packages/db/src/repository.ts
[pools]: packages/shared/src/repository-recall.ts
[replay]: PERF_TRACKER.md#broad-follow-up-search-investigation
