ALTER TYPE "public"."source_runtime" ADD VALUE 'grok-build-cli';--> statement-breakpoint
ALTER TYPE "public"."source_runtime" ADD VALUE 'grok-build-desktop';
--> statement-breakpoint
INSERT INTO "projection_policy_rules" (source_kind, source_adapter_version, transcript_type, description, create_memory_event, include_in_embedding, include_in_lcm) VALUES
  ('grok-build-cli', 'grok-build-cli-transcript-v1', 'user_message', 'Grok Build CLI User request.', true, true, true),
  ('grok-build-cli', 'grok-build-cli-transcript-v1', 'agent_message', 'Grok Build CLI final assistant reply.', true, true, true),
  ('grok-build-desktop', 'grok-build-desktop-transcript-v1', 'user_message', 'Grok Build Desktop User request.', true, true, true),
  ('grok-build-desktop', 'grok-build-desktop-transcript-v1', 'agent_message', 'Grok Build Desktop final assistant reply.', true, true, true);
--> statement-breakpoint
INSERT INTO "conversation_presentation_policy_rules" (source_kind, source_adapter_version, item_type, description, presentation_mode, renderer_kind) VALUES
  ('grok-build-cli', 'grok-build-cli-transcript-v1', 'user_message', 'Grok Build CLI User request.', 'expanded', 'message'),
  ('grok-build-cli', 'grok-build-cli-transcript-v1', 'agent_message', 'Grok Build CLI final assistant reply.', 'expanded', 'message'),
  ('grok-build-desktop', 'grok-build-desktop-transcript-v1', 'user_message', 'Grok Build Desktop User request.', 'expanded', 'message'),
  ('grok-build-desktop', 'grok-build-desktop-transcript-v1', 'agent_message', 'Grok Build Desktop final assistant reply.', 'expanded', 'message');
