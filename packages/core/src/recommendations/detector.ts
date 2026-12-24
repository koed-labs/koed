/** What a detector reads and how it qualifies a result. The shared base owns
 * access checks, comparison and presentation. Version each part separately so
 * a change to one can invalidate only the results that depend on it. */
export interface DetectorContract {
  id: string;
  detectorVersion: number;
  comparisonVersion: number;
  qualificationVersion: number;
  reads: readonly (
    | "user_request"
    | "leaf_summary"
    | "agent_reply"
    | "tool_record"
  )[];
  scope: "selected_projects" | "unassigned_conversations";
  /** Whether the detector may ask for optional AI Client review. */
  review: boolean;
}
