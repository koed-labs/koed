import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  readAiClientConnections,
  type GrokBuildInstallation
} from "@koed-labs/shared/ai-client-connections";
import { activeGrokBuildRegistration } from "./grok-build-signals.js";
import {
  grokBuildExternalSessionId,
  readGrokBuildCliSession
} from "./grok-build-events.js";
import {
  grokBuildDigest,
  grokBuildTranscriptPath,
  grokBuildTurnLimit,
  parseGrokBuildTurn,
  inspectGrokBuildTurn,
  type GrokBuildTranscript
} from "./grok-build-transcript.js";
import { grokBuildItems, grokBuildItemLimit } from "./grok-build-items.js";

export function grokBuildHistoryGrant(
  home: string,
  installation: GrokBuildInstallation,
  historyId: string
) {
  const registration = activeGrokBuildRegistration(home, installation);
  const grant =
    readAiClientConnections(home)?.clients["grok-build"]?.[installation];
  if (
    !registration ||
    !historyId ||
    grant?.historyId !== historyId ||
    grant.revision !== registration.revision
  )
    return null;
  return { ...registration, historyId, cutoff: Date.parse(grant.updatedAt) };
}
export type GrokHistoryGrant = NonNullable<
  ReturnType<typeof grokBuildHistoryGrant>
>;

const header = z.object({
  composerId: z.uuid(),
  workspaceId: z.string().regex(/^[a-f0-9]{32}$/),
  createdAt: z.int().positive(),
  lastUpdatedAt: z.int().positive(),
  folder: z.string(),
  workspace: z.string(),
  scheme: z.literal("file"),
  fsPath: z.string().nullable(),
  authority: z.string().nullish()
});

// Read only the per-Conversation workspace reference, never message bodies
// or the credentials and settings in the same database.
async function desktopHeaders(profile: string, id?: string) {
  const file = path.join(
    path.dirname(profile),
    "Library/Application Support/Cursor/User/globalStorage/state.vscdb"
  );
  if (
    (await realpath(file).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    })) !== file ||
    !(await lstat(file)).isFile()
  )
    return [];
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, {
    readOnly: true,
    enableDoubleQuotedStringLiterals: false
  });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    const sql = `select composerId, workspaceId, createdAt, lastUpdatedAt,
      json_extract(value,'$.workspaceIdentifier.id') workspace,
      json_extract(value,'$.workspaceIdentifier.uri.scheme') scheme,
      json_extract(value,'$.workspaceIdentifier.uri.authority') authority,
      json_extract(value,'$.workspaceIdentifier.uri.path') folder,
      json_extract(value,'$.workspaceIdentifier.uri.fsPath') fsPath
      from composerHeaders where isSubagent=0 and json_valid(value)
      and json_extract(value,'$.isWorktree')=0 and json_extract(value,'$.composerId')=composerId`;
    const rows = id
      ? db.prepare(sql + " and composerId=?").all(id)
      : db.prepare(sql).all();
    return rows.flatMap((row) => {
      const parsed = header.safeParse(row);
      if (!parsed.success) return [];
      const h = parsed.data;
      if (
        h.workspace !== h.workspaceId ||
        h.authority ||
        (h.fsPath !== null && h.fsPath !== h.folder)
      )
        return [];
      return [
        {
          sessionId: h.composerId,
          folder: h.folder,
          created: h.createdAt,
          updated: h.lastUpdatedAt
        }
      ];
    });
  } finally {
    db.close();
  }
}

export interface GrokHistoryCandidate extends GrokBuildTranscript {
  sourceSessionId: string;
  latestActivityAt: string;
  frontierOffset: number;
  snapshot: string;
  created: number;
}

function historySnapshot(
  file: string,
  created: number,
  updated: number,
  stat: BigIntStats
) {
  return grokBuildDigest(
    [file, created, updated, stat.dev, stat.ino, stat.size, stat.ctimeNs].join(
      "\0"
    )
  );
}

async function unredirected(folder: string) {
  for (let current = folder; ; current = path.dirname(current)) {
    try {
      return (
        (await lstat(current)).isDirectory() &&
        (await realpath(current)) === current
      );
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        path.dirname(current) === current
      )
        return false;
    }
  }
}

export async function discoverGrokBuildHistory(
  grant: GrokHistoryGrant,
  check: () => void,
  only?: readonly string[],
  diagnostic?: (code: string) => void
) {
  const { profile, installation, cutoff } = grant;
  const wanted = only && new Set(only);
  const ids = only
    ?.map((id) => id.split(":").at(-1)!)
    .filter((id) => z.uuid().safeParse(id).success);
  const candidates: GrokHistoryCandidate[] = [];
  check();
  const desktop =
    installation === "desktop"
      ? await desktopHeaders(profile, ids?.length === 1 ? ids[0] : undefined)
      : undefined;
  const sessions = desktop
    ? desktop.map((entry) => entry.sessionId)
    : (ids ??
      (await readdir(path.join(profile, "agent-host/sessions")).catch(
        (error) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
      )));
  for (const [index, sessionId] of sessions.entries()) {
    if (!z.uuid().safeParse(sessionId).success) continue;
    const sourceSessionId = grokBuildExternalSessionId({ ...grant, sessionId });
    if (wanted && !wanted.has(sourceSessionId)) continue;
    check();
    try {
      const entry = desktop?.[index];
      const cli = desktop
        ? null
        : await readGrokBuildCliSession(profile, sessionId);
      const folder = entry?.folder ?? cli?.workspacePaths[0];
      const created = entry?.created ?? cli?.createdAtMs;
      const updated = entry?.updated ?? cli?.updatedAtMs;
      if (
        !folder ||
        !created ||
        !updated ||
        created > updated ||
        updated >= cutoff
      )
        continue;
      const source = { profile, installation, sessionId, folder };
      const file = grokBuildTranscriptPath(source);
      if (
        !file ||
        (await realpath(file)) !== file ||
        !(await unredirected(folder))
      )
        continue;
      const stat = await lstat(file, { bigint: true });
      if (
        !stat.isFile() ||
        stat.nlink !== 1n ||
        stat.size <= 0n ||
        stat.size > grokBuildTurnLimit ||
        stat.mtimeMs >= cutoff
      )
        continue;
      const snapshot = historySnapshot(file, created, updated, stat);
      candidates.push({
        ...source,
        sourceSessionId,
        latestActivityAt: new Date(updated).toISOString(),
        created,
        frontierOffset: Number(stat.size),
        snapshot
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        diagnostic?.("grok_history_metadata_invalid");
    }
  }
  check();
  return candidates;
}

// The caller checks Capture Policy before opening a transcript. Recheck
// native scope and file generation after reading and before publishing.
export async function readGrokBuildHistory(
  grant: GrokHistoryGrant,
  candidate: GrokHistoryCandidate,
  check: () => void
) {
  check();
  const file = grokBuildTranscriptPath(candidate)!;
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch((error: unknown) => {
    if (
      ["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(
        (error as NodeJS.ErrnoException).code ?? ""
      )
    )
      return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const stat = await handle.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.size <= 0n ||
      stat.size > grokBuildTurnLimit ||
      Number(stat.size) !== candidate.frontierOffset ||
      historySnapshot(
        file,
        candidate.created,
        Date.parse(candidate.latestActivityAt),
        stat
      ) !== candidate.snapshot
    )
      return null;
    check();
    const bytes = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset
      );
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    if ((await handle.stat({ bigint: true })).ctimeNs !== stat.ctimeNs)
      return null;
    const [after] = await discoverGrokBuildHistory(grant, check, [
      candidate.sourceSessionId
    ]);
    if (after?.snapshot !== candidate.snapshot) return null;
    const parsed = parseHistorySnapshot(candidate.installation, bytes);
    if (!parsed || "status" in parsed) return parsed;
    if (
      parsed.firstTime + 60000 <= candidate.created ||
      parsed.lastTime > Date.parse(candidate.latestActivityAt)
    )
      return invalidTimestamp;
    if (!parsed.turns.length)
      return {
        status: "skipped",
        diagnosticCode: "grok_history_incomplete_turn"
      } as const;
    // The live anchor stays at the original EOF. Only the contiguous
    // verified prefix is signed, stored and passed to Historical Import.
    return {
      bytes:
        parsed.prefixEnd === bytes.length
          ? bytes
          : Buffer.from(bytes.subarray(0, parsed.prefixEnd)),
      lines: parsed.lines,
      ...(parsed.prefixEnd < bytes.length
        ? { snapshotLines: parsed.snapshotLines }
        : {})
    };
  } finally {
    await handle.close();
  }
}

const invalidTimestamp = {
  status: "skipped",
  diagnosticCode: "grok_history_invalid_timestamp"
} as const;

const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const timestamp =
  /^<timestamp>[A-Za-z]+, ([A-Za-z]{3}) (\d{1,2}), (\d{4}), (\d{1,2}):([0-5]\d) ([AP]M) \(UTC([^()]*)\)<\/timestamp>/;

function offsetMinutes(zone: string) {
  if (!zone) return 0;
  const match = /^([+-])(\d{1,2})(?::([0-5]\d)|\.(25|5|75))?$/.exec(zone);
  if (!match) return null;
  const [, sign, hours, minutes, fraction] = match;
  const total =
    Number(hours) * 60 +
    (fraction ? Number("0." + fraction) * 60 : Number(minutes ?? 0));
  if (total > 14 * 60) return null;
  return sign === "-" ? -total : total;
}

// The offset belongs to this turn, even if the machine importing it is
// in another zone or the clocks changed during the Conversation.
function timestampMillis(text: unknown) {
  const match = typeof text === "string" && timestamp.exec(text);
  if (!match) return null;
  const [, monthName, day, year, hour, minute, period, zone] = match;
  const month = months.indexOf(monthName!);
  const offset = offsetMinutes(zone!);
  if (offset === null || month === -1 || Number(hour) < 1 || Number(hour) > 12)
    return null;
  const hour24 = (Number(hour) % 12) + (period === "PM" ? 12 : 0);
  const local = Date.UTC(
    Number(year),
    month,
    Number(day),
    hour24,
    Number(minute)
  );
  // Date.UTC normalizes impossible calendar dates such as February 30.
  if (new Date(local).getUTCDate() !== Number(day)) return null;
  return local - offset * 60_000;
}

export function parseGrokBuildHistory(
  installation: GrokBuildInstallation,
  bytes: Buffer
) {
  const parsed = parseHistorySnapshot(installation, bytes);
  return parsed && "turns" in parsed && parsed.prefixEnd === bytes.length
    ? { turns: parsed.turns, lines: parsed.lines }
    : null;
}

function parseHistorySnapshot(
  installation: GrokBuildInstallation,
  bytes: Buffer
) {
  if (!bytes.length || bytes.length > grokBuildTurnLimit || bytes.at(-1) !== 10)
    return null;
  const turns: {
    turn: NonNullable<ReturnType<typeof parseGrokBuildTurn>>;
    time: number;
    start: number;
    line: number;
  }[] = [];
  let lines = 0;
  let start = 0;
  let time = 0;
  let firstTime = 0;
  let prefixEnd = 0;
  let snapshotLines = 0;
  let ranges = 0;
  function finish(end: number) {
    if (++ranges > 500) return false;
    const turn = inspectGrokBuildTurn(installation, bytes.subarray(start, end));
    if (!turn) return false;
    if (start === 0) firstTime = time;
    snapshotLines += turn.lines;
    if (start === prefixEnd && !("incomplete" in turn)) {
      turns.push({ turn, time, start, line: lines });
      prefixEnd = end;
      lines += turn.lines;
    }
    start = end;
    return true;
  }
  for (let offset = 0; offset < bytes.length;) {
    const end = bytes.indexOf(10, offset);
    let record: {
      role?: unknown;
      message?: { content?: { text?: unknown; type?: unknown }[] };
    } | null;
    try {
      record = JSON.parse(bytes.toString("utf8", offset, end)) as typeof record;
    } catch {
      return null;
    }
    if (
      record?.role === "user" &&
      record.message?.content?.[0]?.type !== "tool_result"
    ) {
      if (offset && !finish(offset)) return null;
      const next = timestampMillis(record.message?.content?.[0]?.text);
      if (next === null || next < time) return invalidTimestamp;
      time = next;
    }
    offset = end + 1;
  }
  if (!finish(bytes.length)) return null;
  return { turns, lines, prefixEnd, snapshotLines, firstTime, lastTime: time };
}

export function buildGrokBuildHistory(
  installation: GrokBuildInstallation,
  bytes: Buffer,
  source: {
    sessionId: string;
    sourceSessionId: string;
    sourceFingerprint: string;
  }
) {
  const parsed = parseGrokBuildHistory(installation, bytes);
  if (!parsed) throw new Error("grok_history_invalid");
  let remainingToolItems = grokBuildItemLimit - 2 * parsed.turns.length;
  const items = parsed.turns.flatMap(({ turn, time, start, line }) => {
    const batch = grokBuildItems({
      remainingToolItems,
      installation,
      sessionId: source.sessionId,
      externalSessionId: source.sourceSessionId,
      sourceFingerprint: source.sourceFingerprint,
      turnId: "history-" + start,
      observedAt: new Date(time).toISOString(),
      lineIndexOffset: line,
      turn
    });
    remainingToolItems -= batch.length - 2;
    return batch.map(
      ({
        sourceKind: _sourceKind,
        sourceAdapterVersion: _sourceAdapterVersion,
        sourceTransport: _sourceTransport,
        externalSessionId: _externalSessionId,
        observedAt: _observedAt,
        ...item
      }) => ({
        ...item,
        metadata: { ...item.metadata, transcriptByteOffset: start }
      })
    );
  });
  return { items, sourceLine: parsed.lines, parserState: {} };
}
