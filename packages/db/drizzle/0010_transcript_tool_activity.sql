-- Match Codex's semantic and collapsed presentation defaults. Keep unknown
-- provider records outside both allowlists.
INSERT INTO projection_policy_rules
  (source_kind, source_adapter_version, transcript_type, description,
   create_memory_event, include_in_embedding, include_in_lcm)
SELECT source_kind, adapter, kind, 'Transcript tool call or result.', true, true, true
FROM (VALUES
  ('antigravity', 'antigravity-cli-transcript-v1'),
  ('antigravity-app', 'antigravity-app-transcript-v1'),
  ('grok-build-cli', 'grok-build-cli-transcript-v1'),
  ('grok-build-desktop', 'grok-build-desktop-transcript-v1')
) AS sources(source_kind, adapter)
CROSS JOIN (VALUES ('tool_call'), ('tool_result')) AS tools(kind)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO conversation_presentation_policy_rules
  (source_kind, source_adapter_version, item_type, description, presentation_mode, renderer_kind)
SELECT source_kind, source_adapter_version, transcript_type,
  'Show transcript tool activity collapsed.', 'collapsed', transcript_type
FROM projection_policy_rules
WHERE (source_kind, source_adapter_version) IN (
  ('antigravity', 'antigravity-cli-transcript-v1'),
  ('antigravity-app', 'antigravity-app-transcript-v1'),
  ('grok-build-cli', 'grok-build-cli-transcript-v1'),
  ('grok-build-desktop', 'grok-build-desktop-transcript-v1')
) AND transcript_type IN ('tool_call', 'tool_result')
ON CONFLICT DO NOTHING;
