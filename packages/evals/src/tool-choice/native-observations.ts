import type { ToolChoiceRunInput } from "./benchmark.js";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Retain action metadata only. A request or completed envelope is not proof of a successful read. */
export function toolChoiceObservedActions(
  stdout: string,
  harness: "codex" | "claude"
): NonNullable<ToolChoiceRunInput["observedActions"]> {
  const events: Array<Record<string, unknown>> = [];
  const reads = new Set<string>();
  let truncated = false;
  let invalidJsonLines = 0;
  let bytes = 0;
  const retain = (event: Record<string, unknown>) => {
    const size = Buffer.byteLength(JSON.stringify(event));
    if (events.length >= 100 || size > 8_000 || bytes + size > 64_000) {
      truncated = true;
      return;
    }
    bytes += size;
    events.push(event);
  };
  for (const line of stdout.split("\n").filter(Boolean)) {
    let event: Record<string, unknown>;
    try {
      event = record(JSON.parse(line) as unknown);
    } catch {
      invalidJsonLines++;
      continue;
    }
    if (harness === "codex") {
      const item = record(event.item);
      if (item?.type !== "command_execution") continue;
      retain({
        eventType: typeof event.type === "string" ? event.type : null,
        kind: "shell-command",
        ...(typeof item.id === "string" ? { id: item.id } : {}),
        ...(typeof item.command === "string" ? { command: item.command } : {}),
        ...(typeof item.status === "string" ? { status: item.status } : {}),
        ...(Number.isInteger(item.exit_code)
          ? { exitCode: item.exit_code }
          : {}),
        resultBody:
          "not retained; command metadata does not attest file contents or successful edits"
      });
    } else {
      const content = record(event.message).content;
      if (!Array.isArray(content)) continue;
      for (const value of content as unknown[]) {
        const block = record(value);
        if (
          block?.type === "tool_use" &&
          block.name === "Read" &&
          typeof block.id === "string"
        ) {
          reads.add(block.id);
          retain({
            kind: "read-request",
            id: block.id,
            filePath:
              typeof record(block.input).file_path === "string"
                ? record(block.input).file_path
                : null
          });
        } else if (
          block?.type === "tool_result" &&
          typeof block.tool_use_id === "string" &&
          reads.has(block.tool_use_id)
        ) {
          retain({
            kind: "read-result-envelope",
            id: block.tool_use_id,
            isError:
              typeof block.is_error === "boolean" ? block.is_error : null,
            resultBody: "not retained; contents and completeness unknown"
          });
        }
      }
    }
  }
  return {
    events,
    truncated,
    invalidJsonLines,
    scope:
      "observed_shell_and_Read_metadata_only_no_result_bodies_or_inferred_action_success"
  };
}
