ALTER TABLE "recommendation_pilots" ADD COLUMN "preferences" jsonb;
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
