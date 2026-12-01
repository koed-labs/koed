ALTER TYPE "public"."source_runtime" ADD VALUE 'antigravity-app';--> statement-breakpoint
INSERT INTO "projection_policy_rules" ("source_kind", "source_adapter_version", "transcript_type", "description", "create_memory_event", "include_in_embedding", "include_in_lcm") VALUES
  ('antigravity-app', 'antigravity-app-transcript-v1', 'user_message', 'Explicit Antigravity App user request.', true, true, true),
  ('antigravity-app', 'antigravity-app-transcript-v1', 'agent_message', 'Visible Antigravity App assistant reply.', true, true, true);
--> statement-breakpoint
INSERT INTO "conversation_presentation_policy_rules" ("source_kind", "source_adapter_version", "item_type", "description", "presentation_mode", "renderer_kind") VALUES
  ('antigravity-app', 'antigravity-app-transcript-v1', 'user_message', 'Show explicit Antigravity App user requests.', 'expanded', 'message'),
  ('antigravity-app', 'antigravity-app-transcript-v1', 'agent_message', 'Show visible Antigravity App assistant replies.', 'expanded', 'message');
