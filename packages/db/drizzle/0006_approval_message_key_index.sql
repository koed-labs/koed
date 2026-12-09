CREATE INDEX "conversation_items_approval_message_key_idx" ON "conversation_items" USING btree ("owner_user_id",md5('message:' || coalesce(metadata->>'canonicalConversationItemKey', canonical_item_key, logical_source_id, id::text))) WHERE (
  coalesce(coalesce(metadata, '{}'::jsonb) ->> 'approvalReview', 'false') = 'true'
  or coalesce(coalesce(metadata, '{}'::jsonb) ->> 'approvalHelperConversation', 'false') = 'true'
  or coalesce(metadata, '{}'::jsonb) ? 'approvalActivity'
  or coalesce(metadata, '{}'::jsonb) ? 'approvalKind'
  or coalesce(metadata, '{}'::jsonb) ? 'providerApprovalKind'
  or lower(btrim(coalesce(coalesce(metadata, '{}'::jsonb) ->> 'transcriptType', ''))) like 'approval\_%' escape '\'
  or lower(btrim(coalesce(coalesce(metadata, '{}'::jsonb) ->> 'toolEventKind', ''))) in (
    'approval_request',
    'request_approval',
    'exec_command_approval_request',
    'apply_patch_approval_request',
    'approval_decision',
    'approval_response',
    'approval_result',
    'automatic_approval_decision',
    'auto_approval_decision',
    'approval_tool_result',
    'approval_specific_tool_result'
  )
);