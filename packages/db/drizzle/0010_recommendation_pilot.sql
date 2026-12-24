ALTER TABLE "memory_events" ADD CONSTRAINT "memory_events_owner_id_unique" UNIQUE("owner_user_id","id");
--> statement-breakpoint
CREATE TABLE "recommendation_observations" (
	"owner_user_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"generation" bigint DEFAULT 0 NOT NULL,
	"retry_at" timestamp with time zone,
	"gap" boolean DEFAULT false NOT NULL,
	"posting" jsonb,
	CONSTRAINT "recommendation_observations_owner_user_id_event_id_pk" PRIMARY KEY("owner_user_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "recommendation_pilots" (
	"preferences" jsonb,
	"owner_user_id" uuid PRIMARY KEY NOT NULL,
	"selection" text NOT NULL,
	"run_id" uuid,
	"generation" bigint DEFAULT 1 NOT NULL,
	"scan_until" timestamp with time zone NOT NULL,
	"cursor" uuid,
	"seeded" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recommendation_usage" (
	"owner_user_id" uuid NOT NULL,
	"attempt" text PRIMARY KEY NOT NULL,
	"started" timestamp with time zone DEFAULT now() NOT NULL,
	"tokens" bigint,
	"settled" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "recommendation_observations" ADD CONSTRAINT "recommendation_observations_pilot_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."recommendation_pilots"("owner_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendation_observations" ADD CONSTRAINT "recommendation_observations_owner_event_fk" FOREIGN KEY ("owner_user_id","event_id") REFERENCES "public"."memory_events"("owner_user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendation_pilots" ADD CONSTRAINT "recommendation_pilots_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendation_usage" ADD CONSTRAINT "recommendation_usage_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recommendation_observations_pending_idx" ON "recommendation_observations" USING btree ("owner_user_id","generation","event_id");--> statement-breakpoint
CREATE INDEX "recommendation_observations_retry_idx" ON "recommendation_observations" USING btree ("owner_user_id","retry_at") WHERE "recommendation_observations"."retry_at" is not null;--> statement-breakpoint
CREATE INDEX "recommendation_usage_window" ON "recommendation_usage" USING btree ("owner_user_id","started");--> statement-breakpoint
CREATE UNIQUE INDEX "recommendation_usage_pending" ON "recommendation_usage" USING btree ("owner_user_id") WHERE not "recommendation_usage"."settled";
--> statement-breakpoint
-- Generation zero means pending. Coalesce updates in the source transaction.
-- Never decrypt or invoke a service from a trigger.
CREATE FUNCTION recommendation_dirty_event(event_key uuid) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO recommendation_observations (owner_user_id,event_id)
    SELECT me.owner_user_id,me.id FROM memory_events me
    JOIN recommendation_pilots p ON p.owner_user_id=me.owner_user_id AND p.run_id IS NOT NULL
    WHERE me.id=event_key AND me.visibility='personal'
      AND (me.source_hash LIKE 'projection:%user_turn:%' OR EXISTS (
        SELECT 1 FROM recommendation_observations o
        WHERE o.owner_user_id=me.owner_user_id AND o.event_id=me.id))
    ON CONFLICT (owner_user_id,event_id) DO UPDATE
    SET generation=0, posting=null, retry_at=null, gap=false;
$$;
--> statement-breakpoint
CREATE FUNCTION recommendation_event_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM recommendation_pilots WHERE run_id IS NOT NULL) THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME='memory_events' THEN
    PERFORM recommendation_dirty_event(NEW.id);
  ELSIF TG_TABLE_NAME='memory_event_sources' THEN
    IF TG_OP <> 'INSERT' THEN
      PERFORM recommendation_dirty_event(OLD.memory_event_id);
    END IF;
    IF TG_OP <> 'DELETE' THEN
      PERFORM recommendation_dirty_event(NEW.memory_event_id);
    END IF;
  ELSIF TG_TABLE_NAME='conversation_items' THEN
    PERFORM recommendation_dirty_event(memory_event_id)
      FROM memory_event_sources WHERE conversation_item_id=NEW.id;
  ELSE
    IF TG_OP <> 'INSERT' AND OLD.source_table='memory_events' THEN
      PERFORM recommendation_dirty_event(OLD.source_id);
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.source_table='memory_events' THEN
      PERFORM recommendation_dirty_event(NEW.source_id);
    END IF;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER recommendation_event_dirty AFTER INSERT OR UPDATE ON memory_events
  FOR EACH ROW EXECUTE FUNCTION recommendation_event_changed();
--> statement-breakpoint
CREATE TRIGGER recommendation_link_dirty AFTER INSERT OR UPDATE OR DELETE ON memory_event_sources
  FOR EACH ROW EXECUTE FUNCTION recommendation_event_changed();
--> statement-breakpoint
CREATE TRIGGER recommendation_item_dirty AFTER UPDATE OF owner_user_id,visibility,session_id,
  personal_deleted_at,memory_excluded_at,event_time,source_hash,source_sequence,metadata,
  transport_chunk_count,canonical_item_key ON conversation_items
  FOR EACH ROW EXECUTE FUNCTION recommendation_event_changed();
--> statement-breakpoint
CREATE TRIGGER recommendation_ciphertext_dirty AFTER INSERT OR UPDATE OR DELETE ON encrypted_field_payloads
  FOR EACH ROW EXECUTE FUNCTION recommendation_event_changed();
--> statement-breakpoint
CREATE FUNCTION recommendation_scope_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='projection_policy_state' THEN
    UPDATE recommendation_pilots SET generation=generation+1;
  ELSE
    UPDATE recommendation_pilots SET generation=generation+1
      WHERE owner_user_id=OLD.owner_user_id OR owner_user_id=NEW.owner_user_id;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER recommendation_projection_epoch AFTER INSERT OR UPDATE OR DELETE ON projection_policy_state
  FOR EACH STATEMENT EXECUTE FUNCTION recommendation_scope_changed();
--> statement-breakpoint
-- A direct membership change or Capture Target edit affects one logical
-- Conversation. Revalidating every other Conversation on each import would
-- repeatedly hydrate unrelated history.
CREATE FUNCTION recommendation_session_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM recommendation_pilots WHERE run_id IS NOT NULL
      AND owner_user_id IN (OLD.owner_user_id, NEW.owner_user_id)) THEN
    RETURN NULL;
  END IF;
  UPDATE recommendation_observations o
    SET generation=0, posting=null, retry_at=null, gap=false
    FROM sessions s JOIN memory_events me ON me.owner_user_id=s.owner_user_id AND me.session_id=s.id
    WHERE o.owner_user_id=me.owner_user_id AND o.event_id=me.id
      AND ((s.owner_user_id=OLD.owner_user_id AND s.logical_session_id=OLD.logical_session_id)
        OR (s.owner_user_id=NEW.owner_user_id AND s.logical_session_id=NEW.logical_session_id));
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER recommendation_session_epoch AFTER UPDATE OF owner_user_id,logical_session_id,
  personal_deleted_at,invalidated_at,visibility,external_session_id,automatic_project_id,
  project_override_id,cwd,folder_assignment,repository_automatic_identity,repository_override_identity
  ON sessions FOR EACH ROW WHEN (
    (OLD.owner_user_id,OLD.logical_session_id,OLD.personal_deleted_at,OLD.invalidated_at,
     OLD.visibility,OLD.external_session_id,OLD.automatic_project_id,OLD.project_override_id,
     OLD.cwd,OLD.folder_assignment,OLD.repository_automatic_identity,OLD.repository_override_identity)
    IS DISTINCT FROM
    (NEW.owner_user_id,NEW.logical_session_id,NEW.personal_deleted_at,NEW.invalidated_at,
     NEW.visibility,NEW.external_session_id,NEW.automatic_project_id,NEW.project_override_id,
     NEW.cwd,NEW.folder_assignment,NEW.repository_automatic_identity,NEW.repository_override_identity)
  ) EXECUTE FUNCTION recommendation_session_changed();
--> statement-breakpoint
CREATE TRIGGER recommendation_session_context AFTER UPDATE OF metadata ON sessions
  FOR EACH ROW WHEN (
    (OLD.metadata->>'threadKind',OLD.metadata->>'thread_kind',
      OLD.metadata ?| array['approvalActivity','approvalReview','approvalHelperConversation','recommendationReview','generatedRecommendation','reviewerSession'])
    IS DISTINCT FROM
    (NEW.metadata->>'threadKind',NEW.metadata->>'thread_kind',
      NEW.metadata ?| array['approvalActivity','approvalReview','approvalHelperConversation','recommendationReview','generatedRecommendation','reviewerSession'])
  ) EXECUTE FUNCTION recommendation_session_changed();
--> statement-breakpoint
DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['personal_capture_target_bindings',
      'personal_project_inclusions','personal_project_exclusions']
  LOOP
    EXECUTE format('CREATE TRIGGER recommendation_session_dirty AFTER INSERT OR UPDATE OR DELETE
      ON %I FOR EACH ROW EXECUTE FUNCTION recommendation_session_changed()',target);
  END LOOP;
  FOREACH target IN ARRAY ARRAY['capture_policies','personal_named_projects',
      'personal_project_rules','personal_membership_entities','personal_source_bindings']
  LOOP
    EXECUTE format('CREATE TRIGGER recommendation_scope_epoch AFTER INSERT OR UPDATE OR DELETE
      ON %I FOR EACH ROW EXECUTE FUNCTION recommendation_scope_changed()',target);
  END LOOP;
END $$;
--> statement-breakpoint
-- A change to recorded ancestry can invalidate a previously eligible turn.
CREATE TRIGGER recommendation_session_ancestry AFTER UPDATE OF
  parent_session_id,parent_external_thread_id,thread_source,source_metadata,metadata ON sessions
  FOR EACH ROW WHEN (
    (OLD.parent_session_id,OLD.parent_external_thread_id,OLD.thread_source,
      OLD.source_metadata->>'threadKind',OLD.source_metadata->>'thread_kind',
      OLD.source_metadata#>>'{source,subagent}',OLD.metadata#>>'{source,subagent}')
    IS DISTINCT FROM
    (NEW.parent_session_id,NEW.parent_external_thread_id,NEW.thread_source,
      NEW.source_metadata->>'threadKind',NEW.source_metadata->>'thread_kind',
      NEW.source_metadata#>>'{source,subagent}',NEW.metadata#>>'{source,subagent}')
  ) EXECUTE FUNCTION recommendation_session_changed();
