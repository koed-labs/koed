ALTER TYPE "public"."source_runtime" ADD VALUE 'antigravity-cli';--> statement-breakpoint
ALTER TYPE "public"."source_runtime" ADD VALUE 'antigravity-app';--> statement-breakpoint
ALTER TABLE "conversation_source_artifacts" ADD COLUMN "antigravity_capture_scope" jsonb;
--> statement-breakpoint
INSERT INTO "projection_policy_rules" ("source_kind", "source_adapter_version", "transcript_type", "description", "create_memory_event", "include_in_embedding", "include_in_lcm") VALUES
  ('antigravity', 'antigravity-cli-transcript-v1', 'user_message', 'Explicit Antigravity CLI user request.', true, true, true),
  ('antigravity', 'antigravity-cli-transcript-v1', 'agent_message', 'Visible Antigravity CLI assistant reply.', true, true, true),
  ('antigravity-app', 'antigravity-app-transcript-v1', 'user_message', 'Explicit Antigravity App user request.', true, true, true),
  ('antigravity-app', 'antigravity-app-transcript-v1', 'agent_message', 'Visible Antigravity App assistant reply.', true, true, true);
--> statement-breakpoint
INSERT INTO "conversation_presentation_policy_rules" ("source_kind", "source_adapter_version", "item_type", "description", "presentation_mode", "renderer_kind") VALUES
  ('antigravity', 'antigravity-cli-transcript-v1', 'user_message', 'Show explicit Antigravity CLI user requests.', 'expanded', 'message'),
  ('antigravity', 'antigravity-cli-transcript-v1', 'agent_message', 'Show visible Antigravity CLI assistant replies.', 'expanded', 'message'),
  ('antigravity-app', 'antigravity-app-transcript-v1', 'user_message', 'Show explicit Antigravity App user requests.', 'expanded', 'message'),
  ('antigravity-app', 'antigravity-app-transcript-v1', 'agent_message', 'Show visible Antigravity App assistant replies.', 'expanded', 'message');
