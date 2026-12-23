import type pg from "pg";

export type ToolDisplayWrite = {
  session_id: string;
  turn_id: string | null;
  owner_user_id: string;
  visibility: string;
  tool_name: string;
  tool_input: unknown;
  tool_response: unknown;
  status: string | null;
  source_runtime: string;
  capture_method: string;
  transcript_item_id: string | null;
  idempotency_key: string;
  source_hash: string;
  source_event_time: Date | null;
  captured_at: Date;
  presentation_policy_key: string | null;
  presentation_policy_revision: number;
  presentation_mode: string;
  presentation_renderer: string | null;
};

// Ordered upserts retain the call ID for canonical records. With numeric
// IDs they retain the smaller sequence, which must be the call here.
const retainsCallId = (call: string, output: string) =>
  (call.endsWith(":tool_call") && output.endsWith(":tool_result")) ||
  (/^(0|[1-9][0-9]{0,14})$/.test(call) &&
    /^(0|[1-9][0-9]{0,14})$/.test(output) &&
    Number(call) < Number(output));

// Only combine a new call followed by its own output. More complex histories
// retain the ordered upserts, including transcript and identity reconciliation.
const completeToolPairs = (writes: ToolDisplayWrite[]) => {
  if (writes.length > 256 || writes.length % 2) return null;
  const pairs = [];
  for (let i = 0; i < writes.length; i += 2) {
    const call = writes[i]!;
    const output = writes[i + 1]!;
    if (
      call.tool_input == null ||
      call.tool_response != null ||
      output.tool_input != null ||
      output.tool_response == null ||
      call.idempotency_key !== output.idempotency_key ||
      call.session_id !== output.session_id ||
      call.turn_id !== output.turn_id ||
      call.visibility !== output.visibility ||
      call.owner_user_id !== output.owner_user_id ||
      call.tool_name !== output.tool_name ||
      !call.source_event_time ||
      !output.source_event_time ||
      call.source_event_time > output.source_event_time ||
      call.captured_at > output.captured_at ||
      !call.transcript_item_id ||
      !output.transcript_item_id ||
      !retainsCallId(call.transcript_item_id, output.transcript_item_id)
    )
      return null;
    pairs.push({ call, output });
  }
  return pairs;
};

// The caller owns the transaction. A partial insert must roll back rather
// than updating a pre-existing row with the same identity.
export const insertHistoricalToolPairs = async (
  pool: pg.Pool,
  writes: ToolDisplayWrite[]
): Promise<number | null> => {
  const pairs = completeToolPairs(writes);
  if (!pairs) return null;
  await pool.query("savepoint historical_tool_pairs");
  const inserted = await pool.query(
    `insert into tool_events (
      session_id, turn_id, owner_user_id, visibility, tool_name, tool_input,
      tool_response, status, source_runtime, capture_method, transcript_item_id,
      idempotency_key, source_hash, source_event_time, captured_at,
      presentation_policy_key, presentation_policy_revision, presentation_mode,
      presentation_renderer, started_at
    )
    select session_id, turn_id, owner_user_id, visibility, tool_name, tool_input,
      tool_response, status, source_runtime, capture_method, transcript_item_id,
      idempotency_key, source_hash, source_event_time, captured_at,
      presentation_policy_key, presentation_policy_revision, presentation_mode,
      presentation_renderer, source_event_time
    from jsonb_populate_recordset(null::tool_events, $1::jsonb)
    on conflict do nothing`,
    [JSON.stringify(pairs.map((pair) => pair.call))]
  );
  if (inserted.rowCount !== pairs.length) {
    // A replay can mix existing and fresh calls. Undo just this attempt
    // before applying the normal ordered upserts within the same page.
    await pool.query("rollback to savepoint historical_tool_pairs");
    await pool.query("release savepoint historical_tool_pairs");
    return null;
  }
  // Keep the update visible to change tracking and graph notifications.
  const updated = await pool.query(
    `update tool_events t
     set tool_response = output.tool_response,
         completed_at = output.source_event_time,
         status = coalesce(output.status, t.status),
         source_runtime = output.source_runtime,
         capture_method = output.capture_method,
         presentation_policy_key = output.presentation_policy_key,
         presentation_policy_revision = output.presentation_policy_revision,
         presentation_mode = output.presentation_mode,
         presentation_renderer = output.presentation_renderer
     from jsonb_populate_recordset(null::tool_events, $1::jsonb) output
     where t.owner_user_id = output.owner_user_id
       and t.visibility = output.visibility
       and t.idempotency_key = output.idempotency_key`,
    [JSON.stringify(pairs.map((pair) => pair.output))]
  );
  if (updated.rowCount !== pairs.length)
    throw new Error("Missing historical call");
  await pool.query("release savepoint historical_tool_pairs");
  return pairs.length;
};
