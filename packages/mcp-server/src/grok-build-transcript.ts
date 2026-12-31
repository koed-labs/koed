import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { grokBuildSourceAdapters } from "@koed-labs/shared";
import { z } from "zod";
import {
  transcriptToolName,
  transcriptToolId,
  type TranscriptTool
} from "./transcript-tool.js";
import { toolResultMetadata } from "./transcript-observations.js";
import { isConversationDirectory } from "./conversation-directory.js";

export type GrokBuildInstallation = keyof typeof grokBuildSourceAdapters;
export interface GrokBuildTranscript {
  installation: GrokBuildInstallation;
  // Canonical registered GROK_HOME (CLI) or .cursor directory (Desktop).
  profile: string;
  folder: string;
  sessionId: string;
}

export const grokBuildTurnLimit = 4 * 1024 * 1024;
export const grokBuildDigest = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");

const text = z.strictObject({ type: z.literal("text"), text: z.string() });
const tool = z.object({
  type: z.literal("tool_use"),
  name: z.string(),
  id: z.unknown().optional(),
  input: z.unknown()
});
const result = z.object({
  type: z.literal("tool_result"),
  tool_use_id: transcriptToolId,
  content: z.union([z.string(), z.array(text)]),
  is_error: z.boolean().optional(),
  exit_code: z.int().optional()
});
const message = z.strictObject({
  role: z.enum(["user", "assistant"]),
  message: z.strictObject({
    content: z.array(z.discriminatedUnion("type", [text, tool, result])).min(1)
  })
});
const turnEnd = z.strictObject({
  type: z.literal("turn_ended"),
  status: z.enum(["success", "error", "failed", "cancelled", "canceled"])
});
const envelope =
  /^<timestamp>[^<>\r\n]+<\/timestamp>\n(<message_address>t[0-9]+u<\/message_address>\n)?<user_query>\n/;
const suffix = "\n</user_query>";

/** Accept exactly one observed range. Never search forward for a usable pair. */
export function parseGrokBuildTurn(
  installation: GrokBuildInstallation,
  bytes: Buffer
) {
  const result = inspectGrokBuildTurn(installation, bytes);
  return result && !("incomplete" in result) ? result : null;
}

// History may stop at an incomplete but well-formed request. Corrupt
// records, ambiguous replies and unrecognised markers still fail closed.
export function inspectGrokBuildTurn(
  installation: GrokBuildInstallation,
  bytes: Buffer
) {
  if (!bytes.length || bytes.length > grokBuildTurnLimit || bytes.at(-1) !== 10)
    return null;
  const desktop = installation === "desktop";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let prompt: string | undefined;
  let answer: string | undefined;
  const tools: (TranscriptTool & { line: number; block: number })[] = [];
  const calls = new Map<string, string>();
  const ambiguous = new Set<string>();
  const answered = new Set<string>();
  let lines = 0;
  let completed = !desktop;
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(10, start);
    if (end < 0 || ++lines > 4096) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(decoder.decode(bytes.subarray(start, end)));
    } catch {
      return null;
    }
    start = end + 1;
    if (desktop && start === bytes.length) {
      const terminal = turnEnd.safeParse(raw);
      if (terminal.success) {
        completed = terminal.data.status === "success";
        break;
      }
    }
    const parsed = message.safeParse(raw);
    if (!parsed.success || answer !== undefined) return null;
    const {
      role,
      message: { content }
    } = parsed.data;
    const only = content.length === 1 ? content[0] : undefined;
    if (lines === 1) {
      if (role !== "user" || only?.type !== "text") return null;
      const match = envelope.exec(only.text);
      if (
        !match ||
        Boolean(match[1]) !== desktop ||
        !only.text.endsWith(suffix)
      )
        return null;
      prompt = only.text.slice(match[0].length, -suffix.length);
      if (!prompt.trim()) return null;
    } else {
      // Only a structurally linked result may occupy another User envelope.
      // Never accept a second prompt or interpret intermediate prose as output.
      if (role === "user") {
        for (const [block, part] of content.entries()) {
          if (part.type !== "tool_result") return null;
          const id = part.tool_use_id;
          const name = calls.get(id);
          if (name === undefined || ambiguous.has(id) || answered.has(id))
            return null;
          answered.add(id);
          if (!transcriptToolName.safeParse(name).success) continue;
          tools.push({
            kind: "output",
            name,
            id,
            value: part.content,
            line: lines - 1,
            block,
            ...toolResultMetadata(part.is_error, part.exit_code)
          });
        }
        continue;
      }
      if (content.some((part) => part.type === "tool_result")) return null;
      if (content.some((part) => part.type === "tool_use")) {
        for (const [block, part] of content.entries()) {
          if (part.type !== "tool_use") continue;
          // Tool headings and links are optional. Only a result envelope
          // requires an unambiguous call ID to distinguish it from a prompt.
          const id = transcriptToolId.safeParse(part.id).data;
          if (id) {
            if (calls.has(id)) ambiguous.add(id);
            else calls.set(id, part.name);
          }
          if (
            !transcriptToolName.safeParse(part.name).success ||
            (part.id !== undefined && !id)
          )
            continue;
          tools.push({
            kind: "call",
            name: part.name,
            id,
            value: part.input,
            line: lines - 1,
            block
          });
        }
        continue;
      }
      if (only?.type !== "text" || !only.text.trim()) return null;
      answer = only.text;
    }
  }
  if (prompt === undefined) return null;
  if (!completed || answer === undefined)
    return { lines, incomplete: true } as const;
  return {
    prompt,
    answer,
    lines,
    tools: tools.filter((tool) => !tool.id || !ambiguous.has(tool.id)),
    digest: grokBuildDigest(bytes)
  };
}

export function grokBuildTranscriptPath(source: GrokBuildTranscript) {
  const { profile, installation, folder, sessionId } = source;
  if (
    !Object.hasOwn(grokBuildSourceAdapters, installation) ||
    !isConversationDirectory(profile) ||
    !isConversationDirectory(folder) ||
    path.resolve(profile) !== profile ||
    path.resolve(folder) !== folder ||
    !z.uuid().safeParse(sessionId).success
  )
    return null;
  const directory = folder.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-/, "");
  if (!directory) return null;
  return path.join(
    profile,
    installation === "cli" ? "agent-host/projects" : "projects",
    directory,
    "agent-transcripts",
    sessionId,
    sessionId + ".jsonl"
  );
}

const fileId = (s: BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join(":");
export interface GrokBuildBoundary {
  fileId: string;
  offset: number;
}

const boundary = (stat: BigIntStats): GrokBuildBoundary | null => {
  const offset = Number(stat.size);
  return stat.isFile() && stat.nlink === 1n && Number.isSafeInteger(offset)
    ? { fileId: fileId(stat), offset }
    : null;
};

async function inspectFile(target: string) {
  try {
    if ((await realpath(target)) !== target) return null;
    return boundary(await lstat(target, { bigint: true }));
  } catch (error) {
    if (
      ["ENOENT", "ENOTDIR", "ELOOP"].includes(
        (error as NodeJS.ErrnoException).code ?? ""
      )
    )
      return null;
    throw error;
  }
}

/** Record metadata only. An absent first-turn path never grants a history scan. */
export async function grokBuildBoundary(
  source: GrokBuildTranscript,
  claimedPath: string
) {
  const target = grokBuildTranscriptPath(source);
  return target && claimedPath === target ? inspectFile(target) : null;
}

// Grok CLI replaces the file on each write. Verify just the signed live
// prefix in this generation. Never hash a pre-consent or excluded range.
interface SignedPrefix {
  startOffset: number;
  endOffset: number;
  digest: string;
}
async function verifyPrefix(
  handle: FileHandle,
  prefix: SignedPrefix,
  end: number
) {
  if (
    !Number.isSafeInteger(prefix.startOffset) ||
    prefix.startOffset < 0 ||
    prefix.startOffset >= end ||
    prefix.endOffset !== end
  )
    return false;
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(Math.min(128 * 1024, end - prefix.startOffset));
  for (let offset = prefix.startOffset; offset < end;) {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, end - offset),
      offset
    );
    if (!bytesRead) return false;
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest("hex") === prefix.digest;
}

/** A later append is fine. A replacement must preserve the signed bytes. */
export async function readGrokBuildTurn(
  source: GrokBuildTranscript,
  start: GrokBuildBoundary | null,
  end: GrokBuildBoundary,
  expected: {
    promptDigest: string;
    answerDigest?: string;
    rangeDigest?: string;
    // A chain of queued CLI turns can attest a newer file identity.
    cliContinuation?: GrokBuildBoundary;
    // The API may authorize the first retained range after an unsigned gap.
    initialOffset?: number;
    signedPrefix?: SignedPrefix;
    // A successor can start after an excluded range. Verify the old
    // generation only, without opening the gap for Capture.
    previousGeneration?: SignedPrefix;
  }
) {
  const target = grokBuildTranscriptPath(source);
  const from = start?.offset ?? 0;
  const length = end.offset - from;
  if (
    !target ||
    !Number.isSafeInteger(from) ||
    from < 0 ||
    !Number.isSafeInteger(end.offset) ||
    length <= 0 ||
    length > grokBuildTurnLimit ||
    (start &&
      start.fileId !== end.fileId &&
      (source.installation !== "cli" ||
        (!expected.signedPrefix &&
          !expected.previousGeneration &&
          expected.initialOffset !== from))) ||
    (source.installation === "cli" && !expected.answerDigest)
  )
    return null;
  // Linux can reuse an earlier inode between rapid replacements. Once a
  // later Stop is linked, only its file identity can attest the chain.
  // A retry with a recorded digest still verifies the exact original bytes.
  const continuation = expected.cliContinuation;
  const cli = source.installation === "cli";
  const latest =
    cli && continuation && continuation.offset > end.offset
      ? continuation
      : end;
  const retry = cli && Boolean(expected.rangeDigest);
  const minimumSize = retry ? end.offset : latest.offset;
  const current = await inspectFile(target);
  if (
    !current ||
    current.offset < minimumSize ||
    (!retry && current.fileId !== latest.fileId)
  )
    return null;
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
  );
  try {
    const opened = boundary(await handle.stat({ bigint: true }));
    if (
      !opened ||
      opened.fileId !== current.fileId ||
      opened.offset < minimumSize
    )
      return null;
    if (
      expected.signedPrefix &&
      !(await verifyPrefix(handle, expected.signedPrefix, from))
    )
      return null;
    if (
      expected.previousGeneration &&
      (expected.previousGeneration.endOffset >= from ||
        !Number.isSafeInteger(expected.previousGeneration.endOffset) ||
        !(await verifyPrefix(
          handle,
          expected.previousGeneration,
          expected.previousGeneration.endOffset
        )))
    )
      return null;
    const bytes = Buffer.alloc(length);
    for (let offset = 0; offset < length;) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        length - offset,
        from + offset
      );
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    const after = await inspectFile(target);
    if (!after || after.fileId !== current.fileId || after.offset < minimumSize)
      return null;
    const turn = parseGrokBuildTurn(source.installation, bytes);
    if (
      !turn ||
      grokBuildDigest(turn.prompt) !== expected.promptDigest ||
      (expected.answerDigest !== undefined &&
        grokBuildDigest(turn.answer) !== expected.answerDigest) ||
      (expected.rangeDigest !== undefined &&
        turn.digest !== expected.rangeDigest)
    )
      return null;
    return {
      ...turn,
      bytes,
      source: grokBuildSourceAdapters[source.installation],
      startOffset: from,
      endOffset: end.offset
    };
  } finally {
    await handle.close();
  }
}
