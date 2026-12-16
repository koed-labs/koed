// Offline audit of a frozen Codex import. Later session_meta records can
// belong to inherited history. Never use them to fill missing header fields.
type HeaderContext = {
  transcriptSessionId?: string;
  threadKind: "conversation" | "subagent";
  parentThreadId?: string;
  parentSessionId?: string;
  parentExternalSessionId?: string;
};

export function classifyStudyTranscript(
  records: readonly unknown[],
  parseHeader: (records: unknown[]) => HeaderContext,
  verified: { sessionId: string; sha256: string },
  fileDigest: string
): "unverified" | "subagent" | "conversation" {
  const firstRecord = records[0];
  if (
    !verified.sessionId ||
    !/^[0-9a-f]{64}$/.test(verified.sha256) ||
    verified.sha256 !== fileDigest ||
    !firstRecord ||
    typeof firstRecord !== "object" ||
    !("type" in firstRecord) ||
    firstRecord.type !== "session_meta"
  )
    return "unverified";
  const header = parseHeader([firstRecord]);
  if (header.transcriptSessionId !== verified.sessionId) return "unverified";
  if (
    header.threadKind === "subagent" ||
    header.parentThreadId ||
    header.parentSessionId ||
    header.parentExternalSessionId
  )
    return "subagent";
  return header.threadKind === "conversation" ? "conversation" : "unverified";
}
