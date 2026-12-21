import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export async function checkSourceKinds({
  before,
  pool,
  actor,
  event,
  embedHistorical,
  audit
}) {
  // Keep the separately observed original event as a control. None of the
  // additional unstamped rows may be approved by that observation.
  async function check(type, id, text, change, otherChanges = []) {
    await embedHistorical(type, id, text);
    const current = await audit();
    assert.equal(
      current.historical,
      2,
      `${type} should be recognised as historical: ${JSON.stringify(current)}`
    );
    assert.equal(current.verified, 0);
    for (const [query, params] of otherChanges) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        assert.equal((await client.query(query, params)).rowCount, 1);
        assert.equal((await audit(client)).invalid, 1, query);
      } finally {
        await client.query("rollback");
        client.release();
      }
    }
    await change();
    const stale = await audit();
    assert.equal(
      stale.invalid,
      1,
      `${type} with stale evidence must be rejected`
    );
    assert.equal(stale.historical, 1);
    const removed = await pool.query(
      "update memory_embeddings set invalidated_at=now() where coalesce(memory_node_id,curated_memory_assertion_id)=$1 and invalidated_at is null",
      [id]
    );
    assert.equal(removed.rowCount, 1);
  }
  for (const pending of [true, false]) {
    const text = pending ? "Fixture outline" : "Completed fixture summary";
    const node = await before.createMemoryNode(actor, {
      visibility: "personal",
      summaryText: text,
      sourceHash: randomUUID()
    });
    await pool.query(
      "insert into memory_node_sources(memory_node_id,memory_event_id,source_order) values($1,$2,0)",
      [node.id, event.id]
    );
    if (!pending)
      await before.updateLcmNodeSummary({
        nodeId: node.id,
        summaryText: text,
        summaryModel: "fixture",
        summaryTokenEstimate: 4,
        summaryPromptVersion: "fixture",
        summaryStructuredSchemaVersion: "lcm-semantic-summary-v1",
        summaryStructuredJson: {
          schema_version: "lcm-semantic-summary-v1",
          title: "Summary",
          summary_text: text,
          lexical_anchors: ["alpha", "beta"]
        }
      });
    await check(
      "memory_node",
      node.id,
      pending ? text : text + "\n\nLexical anchors:\n- alpha\n- beta",
      () =>
        pool.query(
          "update memory_nodes set summary_embedding_revision=gen_random_uuid() where id=$1",
          [node.id]
        ),
      pending
        ? [
            [
              "update memory_nodes set summary_model='completed' where id=$1",
              [node.id]
            ]
          ]
        : [
            [
              "update memory_nodes set summary_structured_json=jsonb_set(summary_structured_json,'{lexical_anchors}','[\"delta\"]') where id=$1",
              [node.id]
            ]
          ]
    );
  }
  const id = randomUUID();
  await pool.query(
    `insert into curated_memory_assertions(
      id,owner_user_id,visibility,assertion_text,normalized_assertion,sensitivity,confidence,tags,metadata,status,observed_at)
    values($1,$2,'personal','Synthetic assertion','synthetic assertion','normal',95,'{alpha,beta}','{}','current',now())`,
    [id, actor.userId]
  );
  await pool.query(
    `insert into curated_memory_sources(assertion_id,source_type,source_role,memory_event_id)
    values($1,'memory_event','primary_evidence',$2)`,
    [id, event.id]
  );
  await check(
    "curated_memory",
    id,
    "Synthetic assertion\nTags: alpha, beta",
    () =>
      pool.query(
        "update curated_memory_assertions set suppressed_at=now() where id=$1",
        [id]
      ),
    [["delete from curated_memory_sources where assertion_id=$1", [id]]]
  );
}
