import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import lockfile from "proper-lockfile";
import { z } from "zod";

// Koed reads an AI Client's conversations only while the User has connected
// it. Only an explicit, verified setup or repair connects a client; removal
// disconnects it before its integration is changed. Status checks never
// connect a client. The Local AI Runtime starts and stops each client's
// Transcript Watcher and automatic history from this record.
//
// Every write happens under one per-KOED_HOME lock, so writers in different
// processes never lose each other's changes. Each client carries a revision
// that every change increments: a setup notes the revision before it changes
// the integration and may connect the client only if no change landed
// meanwhile, so a stale setup can never undo a later removal.
export type AiClientConnectionId =
  | "codex"
  | "claude"
  | "pi"
  | "antigravity"
  | "antigravity-app";

export const AI_CLIENT_CONNECTION_IDS: readonly AiClientConnectionId[] = [
  "codex",
  "claude",
  "pi",
  "antigravity",
  "antigravity-app"
];

export interface AiClientConnectionEntry {
  connected: boolean;
  revision: number;
  updatedAt: string;
  liveCaptureRevision?: number;
  historicalImport?: { id: string; grantedAt: string };
  historicalImportDisabled?: true;
  historyPending?: true;
  antigravityUnified?: true;
}

export type AntigravityConnectionId = "antigravity" | "antigravity-app";

export const isAntigravityConnectionId = (
  id: AiClientConnectionId
): id is AntigravityConnectionId =>
  id === "antigravity" || id === "antigravity-app";

// One local product revision serializes setup and removal. The installations
// keep independent live boundaries. Do not put these in the remote harness list.
const grokBuildGrant = z.strictObject({
  historyPending: z.literal(true).optional(),
  // The User confirmed New conversations only. No grant is active until
  // the runtime starts with a range that includes earlier Conversations.
  historyAwaitingRange: z.literal(true).optional(),
  historyId: z.uuid().optional(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.number().int().positive(),
  updatedAt: z.iso.datetime()
});
const grokBuildConnection = z
  .strictObject({
    revision: z.number().int().positive(),
    cli: grokBuildGrant.optional(),
    desktop: grokBuildGrant.optional()
  })
  .refine((entry) =>
    [entry.cli, entry.desktop].every(
      (grant) => !grant || grant.revision <= entry.revision
    )
  );
export type GrokBuildInstallation = "cli" | "desktop";
type GrokBuildConnection = z.infer<typeof grokBuildConnection>;

export interface AiClientConnectionsRecord {
  version: 2;
  updatedAt: string;
  clients: Partial<Record<AiClientConnectionId, AiClientConnectionEntry>> & {
    "grok-build"?: GrokBuildConnection;
  };
}

export const aiClientConnectionsPath = (koedHome: string): string =>
  path.join(koedHome, "state", "ai-client-connections.json");

type Parsed =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "valid"; record: AiClientConnectionsRecord };

const parseEntry = (
  value: unknown,
  id: AiClientConnectionId
): AiClientConnectionEntry | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const history =
    entry.historicalImport &&
    typeof entry.historicalImport === "object" &&
    !Array.isArray(entry.historicalImport)
      ? (entry.historicalImport as Record<string, unknown>)
      : undefined;
  const validHistory =
    isAntigravityConnectionId(id) &&
    entry.connected === true &&
    typeof history?.id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      history.id
    ) &&
    typeof history.grantedAt === "string" &&
    Number.isFinite(Date.parse(history.grantedAt))
      ? { id: history.id, grantedAt: history.grantedAt }
      : undefined;
  return typeof entry.connected === "boolean" &&
    (entry.historyPending === undefined || entry.historyPending === true) &&
    Number.isSafeInteger(entry.revision) &&
    (entry.revision as number) >= 0 &&
    typeof entry.updatedAt === "string"
    ? {
        connected: entry.connected,
        revision: entry.revision as number,
        updatedAt: entry.updatedAt,
        ...(isAntigravityConnectionId(id) &&
        typeof entry.liveCaptureRevision === "number" &&
        Number.isSafeInteger(entry.liveCaptureRevision) &&
        entry.liveCaptureRevision > 0 &&
        entry.liveCaptureRevision <= (entry.revision as number)
          ? { liveCaptureRevision: entry.liveCaptureRevision }
          : {}),
        ...(entry.historyPending === true
          ? { historyPending: true as const }
          : {}),
        ...(validHistory ? { historicalImport: validHistory } : {}),
        ...(isAntigravityConnectionId(id) &&
        !validHistory &&
        entry.historicalImportDisabled === true
          ? { historicalImportDisabled: true as const }
          : {}),
        ...(id === "antigravity" && entry.antigravityUnified === true
          ? { antigravityUnified: true as const }
          : {})
      }
    : null;
};

const parse = (koedHome: string): Parsed => {
  let text: string;
  try {
    text = readFileSync(aiClientConnectionsPath(koedHome), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "invalid" };
  }
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    // Earlier records (version 1) were written from status checks, which are
    // not consent. They are ignored, so those clients must be connected again.
    if (
      value.version !== 2 ||
      typeof value.updatedAt !== "string" ||
      !value.clients ||
      typeof value.clients !== "object" ||
      Array.isArray(value.clients)
    )
      return { kind: "invalid" };
    const clients: AiClientConnectionsRecord["clients"] = {};
    for (const id of AI_CLIENT_CONNECTION_IDS) {
      const raw = (value.clients as Record<string, unknown>)[id];
      if (raw === undefined) continue;
      const entry = parseEntry(raw, id);
      if (!entry) return { kind: "invalid" };
      clients[id] = entry;
    }
    const grok = (value.clients as Record<string, unknown>)["grok-build"];
    if (grok !== undefined)
      clients["grok-build"] = grokBuildConnection.parse(grok);
    return {
      kind: "valid",
      record: { version: 2, updatedAt: value.updatedAt, clients }
    };
  } catch {
    return { kind: "invalid" };
  }
};

/** Null when there is no usable record; nothing is then connected. */
export const readAiClientConnections = (
  koedHome: string
): AiClientConnectionsRecord | null => {
  const parsed = parse(koedHome);
  return parsed.kind === "valid" ? parsed.record : null;
};

export const isAiClientConnected = (
  record: AiClientConnectionsRecord | null,
  id: AiClientConnectionId
): boolean => connectionForAiClient(record, id)?.connected === true;

export const connectionForAiClient = (
  record: AiClientConnectionsRecord | null,
  id: AiClientConnectionId
): AiClientConnectionEntry | undefined =>
  id === "antigravity-app" && record?.clients.antigravity?.antigravityUnified
    ? record.clients.antigravity
    : record?.clients[id];

export const readAntigravityHistoricalImportConsent = (
  koedHome: string,
  id: AntigravityConnectionId
): NonNullable<AiClientConnectionEntry["historicalImport"]> | null =>
  connectionForAiClient(readAiClientConnections(koedHome), id)
    ?.historicalImport ?? null;

export const readAntigravityLiveCaptureConsent = (
  koedHome: string,
  id: AntigravityConnectionId
): { revision: number; updatedAt: string } | null => {
  const entry = connectionForAiClient(readAiClientConnections(koedHome), id);
  return entry?.connected
    ? {
        revision: entry.liveCaptureRevision ?? entry.revision,
        updatedAt: entry.updatedAt
      }
    : null;
};

/**
 * The revision a setup must note before it changes the client's integration.
 * Throws when the record cannot be read, so setup fails closed.
 */
export const aiClientConnectionRevision = (
  koedHome: string,
  id: AiClientConnectionId
): number => {
  const parsed = parse(koedHome);
  if (parsed.kind === "invalid")
    throw new Error(
      "The AI Client connection record could not be read; connect the AI Client again after Koed Server repairs it."
    );
  return parsed.kind === "valid"
    ? (parsed.record.clients[id]?.revision ?? 0)
    : 0;
};

const lockTimeoutMs = 5_000;

const withConnectionsLock = <T>(koedHome: string, operation: () => T): T => {
  const target = aiClientConnectionsPath(koedHome);
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + lockTimeoutMs;
  let release: () => void;
  while (true) {
    try {
      release = lockfile.lockSync(target, { realpath: false, stale: 30_000 });
      break;
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ELOCKED" ||
        Date.now() >= deadline
      )
        throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return operation();
  } finally {
    release();
  }
};

const write = (koedHome: string, record: AiClientConnectionsRecord): void => {
  const target = aiClientConnectionsPath(koedHome);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, {
      mode: 0o600,
      flag: "wx"
    });
    renameSync(temporary, target);
  } finally {
    if (existsSync(temporary)) rmSync(temporary, { force: true });
  }
};

const change = (
  koedHome: string,
  id: AiClientConnectionId,
  decide: (
    current: AiClientConnectionEntry | undefined,
    readable: boolean,
    updatedAt: string
  ) => Omit<AiClientConnectionEntry, "revision"> | null,
  now: Date
): boolean =>
  withConnectionsLock(koedHome, () => {
    const parsed = parse(koedHome);
    const record: AiClientConnectionsRecord =
      parsed.kind === "valid"
        ? parsed.record
        : { version: 2, updatedAt: now.toISOString(), clients: {} };
    const current = record.clients[id];
    const updatedAt = now.toISOString();
    const next = decide(current, parsed.kind !== "invalid", updatedAt);
    if (next === null) return false;
    write(koedHome, {
      version: 2,
      updatedAt,
      clients: {
        ...record.clients,
        [id]: {
          ...next,
          revision: (current?.revision ?? 0) + 1
        }
      }
    });
    return true;
  });

/**
 * Connects a client after its setup was verified. Returns false, changing
 * nothing, when the client changed since `expectedRevision` was noted and is
 * not connected now (for example, it was removed while setup ran).
 */
export const grantAiClientConnection = (
  koedHome: string,
  id: AiClientConnectionId,
  expectedRevision: number,
  now: Date = new Date(),
  options?: {
    historicalImport?: true | "default";
    antigravityUnified?: true;
    deferHistory?: boolean;
  }
): boolean => {
  const historicalImport = options?.historicalImport;
  if (historicalImport !== undefined && !isAntigravityConnectionId(id))
    throw new Error("This AI Client does not use separate historical consent.");
  const unified = options?.antigravityUnified === true;
  if (unified && id !== "antigravity")
    throw new Error(
      "Unified Antigravity consent must use Antigravity's product entry."
    );
  let granted = false;
  change(
    koedHome,
    id,
    (current, readable, updatedAt) => {
      if (!readable)
        throw new Error(
          "The AI Client connection record could not be read; the AI Client was not connected."
        );
      const expandsConsent = unified && current?.antigravityUnified !== true;
      const grantHistory =
        historicalImport === true ||
        (historicalImport === "default" &&
          !current?.connected &&
          !current?.historicalImportDisabled);
      if (current?.connected === true && !grantHistory && !expandsConsent) {
        granted = true;
        return null;
      }
      if ((current?.revision ?? 0) !== expectedRevision) return null;
      granted = true;
      if (
        current?.connected &&
        grantHistory &&
        current.historicalImport &&
        !expandsConsent
      )
        return null;
      return {
        connected: true,
        // Commit the hold with the grant so a watcher can never see a new
        // onboarding connection with unrestricted history, even after a crash.
        ...(current?.historyPending ||
        (!current?.connected && options?.deferHistory)
          ? { historyPending: true }
          : {}),
        // Granting or withdrawing history must not move the live frontier.
        updatedAt:
          current?.connected && !expandsConsent ? current.updatedAt : updatedAt,
        ...(current?.connected && !expandsConsent
          ? {
              liveCaptureRevision:
                current.liveCaptureRevision ?? current.revision
            }
          : {}),
        ...(grantHistory
          ? { historicalImport: { id: randomUUID(), grantedAt: updatedAt } }
          : current?.historicalImportDisabled
            ? { historicalImportDisabled: true }
            : {}),
        ...(unified || current?.antigravityUnified
          ? { antigravityUnified: true }
          : {})
      };
    },
    now
  );
  return granted;
};

/** The confirmed range applies to all connected clients in this profile.
 * Preserve independent permissions and the original live capture boundary. */
export const confirmPendingHistory = (
  koedHome: string,
  allowGrokHistory = true
): void =>
  withConnectionsLock(koedHome, () => {
    const parsed = parse(koedHome);
    if (parsed.kind === "invalid")
      throw new Error(
        "Koed could not read the connected clients. Check your connections and try again."
      );
    if (parsed.kind !== "valid") return;
    const { record } = parsed;
    let changed = false;
    const grok = record.clients["grok-build"];
    if (grok) {
      for (const installation of installations) {
        const grant = grok[installation];
        if (!grant?.historyPending) continue;
        delete grant.historyPending;
        if (allowGrokHistory) grant.historyId = randomUUID();
        else grant.historyAwaitingRange = true;
        grok.revision++;
        changed = true;
      }
    }
    for (const id of AI_CLIENT_CONNECTION_IDS) {
      const entry = record.clients[id];
      if (!entry?.connected || !entry.historyPending) continue;
      if (isAntigravityConnectionId(id))
        entry.liveCaptureRevision ??= entry.revision;
      delete entry.historyPending;
      entry.revision++;
      changed = true;
    }
    if (changed)
      write(koedHome, { ...record, updatedAt: new Date().toISOString() });
  });

/** Withdraw history without disconnecting Capture, even if the CLI is unavailable. */
export const revokeAntigravityHistoricalImportConsent = (
  koedHome: string,
  id: AntigravityConnectionId,
  now: Date = new Date()
): void => {
  change(
    koedHome,
    id,
    (current, readable, updatedAt) =>
      !readable
        ? null
        : current?.connected
          ? {
              connected: true,
              updatedAt: current.updatedAt,
              historicalImportDisabled: true,
              ...(current.historyPending ? { historyPending: true } : {}),
              ...(current.antigravityUnified
                ? { antigravityUnified: true }
                : {}),
              liveCaptureRevision:
                current.liveCaptureRevision ?? current.revision
            }
          : {
              connected: false,
              updatedAt,
              historicalImportDisabled: true,
              ...(current?.antigravityUnified
                ? { antigravityUnified: true }
                : {})
            },
    now
  );
};

/**
 * Disconnects a client. Explicit removal always records a new revision, so a
 * setup that started earlier cannot connect it afterwards. With
 * `ifRevision`, it disconnects only when nothing changed since that revision
 * (a status check that saw the integration move to another KOED_HOME must not
 * undo a setup that finished meanwhile). An unreadable record is replaced,
 * which disconnects every client: revocation must never be blocked.
 */
export const revokeAiClientConnection = (
  koedHome: string,
  id: AiClientConnectionId,
  options: { ifRevision?: number; now?: Date; antigravityUnified?: true } = {}
): boolean =>
  change(
    koedHome,
    id,
    (current, _readable, updatedAt) => {
      const disconnected = {
        connected: false,
        updatedAt,
        ...(isAntigravityConnectionId(id) &&
        (current?.historicalImportDisabled ||
          (current?.connected && !current.historicalImport))
          ? { historicalImportDisabled: true as const }
          : {}),
        ...(id === "antigravity" &&
        (current?.antigravityUnified || options.antigravityUnified)
          ? { antigravityUnified: true as const }
          : {})
      };
      if (options.ifRevision === undefined) return disconnected;
      if (current?.connected !== true) return null;
      return current.revision === options.ifRevision ? disconnected : null;
    },
    options.now ?? new Date()
  );

export const grokBuildRevision = (koedHome: string): number => {
  const state = parse(koedHome);
  if (state.kind === "invalid")
    throw new Error("Cannot verify Grok Build consent.");
  return state.kind === "valid"
    ? (state.record.clients["grok-build"]?.revision ?? 0)
    : 0;
};

export function readGrokBuildConsent(
  koedHome: string,
  installation: GrokBuildInstallation,
  fingerprint: string
) {
  const grant =
    readAiClientConnections(koedHome)?.clients["grok-build"]?.[installation];
  return grant?.fingerprint === fingerprint ? grant : null;
}

const installations = ["cli", "desktop"] as const;
// Changing history must not invalidate pending live turns or move the cutoff.
export function setGrokBuildHistory(
  koedHome: string,
  selection: GrokBuildInstallation | readonly GrokBuildInstallation[],
  expectedRevision: number,
  enabled: boolean
) {
  return withConnectionsLock(koedHome, () => {
    const state = parse(koedHome);
    if (state.kind !== "valid") return false;
    const product = state.record.clients["grok-build"];
    if (!product || product.revision !== expectedRevision) return false;
    const targets = typeof selection === "string" ? [selection] : selection;
    if (!targets.length || targets.some((id) => !product[id])) return false;
    let changed = false;
    for (const id of targets) {
      const grant = product[id]!;
      if (
        !grant.historyPending &&
        !grant.historyAwaitingRange &&
        Boolean(grant.historyId) === enabled
      )
        continue;
      delete grant.historyPending;
      delete grant.historyAwaitingRange;
      if (enabled) grant.historyId = randomUUID();
      else delete grant.historyId;
      changed = true;
    }
    if (!changed) return true;
    product.revision++;
    write(koedHome, { ...state.record, updatedAt: new Date().toISOString() });
    return true;
  });
}

export type GrokBuildHistoryChoice =
  | "enabled"
  | "pending"
  | "awaitRange"
  | "off";

function grokHistoryChoice(
  previous: GrokBuildConnection["cli"],
  initial: GrokBuildHistoryChoice
) {
  if (previous?.historyPending || (!previous && initial === "pending"))
    return { historyPending: true as const };
  if (previous?.historyAwaitingRange || (!previous && initial === "awaitRange"))
    return { historyAwaitingRange: true as const };
  if (previous?.historyId || (!previous && initial === "enabled"))
    return { historyId: randomUUID() };
  // Existing grants without a history choice may be explicit opt-outs.
  return {};
}

type GrokBuildChange = Partial<Record<GrokBuildInstallation, string | null>>;

function updateGrokBuild(
  koedHome: string,
  changes: GrokBuildChange,
  expectedRevision?: number,
  history: GrokBuildHistoryChoice = "off"
) {
  return withConnectionsLock(koedHome, () => {
    const state = parse(koedHome);
    if (state.kind === "invalid" && expectedRevision !== undefined)
      throw new Error("Cannot verify Grok Build consent.");
    const clients = state.kind === "valid" ? state.record.clients : {};
    const prior = clients["grok-build"];
    const revision = prior?.revision ?? 0;
    if (expectedRevision !== undefined && revision !== expectedRevision)
      return false;
    const updatedAt = new Date().toISOString();
    const next: GrokBuildConnection = { ...prior, revision: revision + 1 };
    let changed = false;
    for (const installation of installations) {
      const fingerprint = changes[installation];
      if (fingerprint === undefined) continue;
      // Even removal of an absent entry must invalidate setup in flight.
      if (fingerprint === null) delete next[installation];
      else if (prior?.[installation]?.fingerprint === fingerprint) continue;
      else
        next[installation] = {
          fingerprint,
          updatedAt,
          revision: next.revision,
          // Only a new connection gets the default. A repaired registration
          // retains the previous choice, with a fresh scope for changed files.
          ...grokHistoryChoice(prior?.[installation], history)
        };
      changed = true;
    }
    if (changed) {
      clients["grok-build"] = grokBuildConnection.parse(next);
      write(koedHome, { version: 2, updatedAt, clients });
    }
    return true;
  });
}

/** Publish the verified registrations in one write, after checking every selection. */
export function grantGrokBuildConsent(
  koedHome: string,
  expectedRevision: number,
  verified: Partial<Record<GrokBuildInstallation, string>>,
  history?: GrokBuildHistoryChoice
) {
  if (!installations.some((installation) => verified[installation]))
    return false;
  return updateGrokBuild(koedHome, verified, expectedRevision, history);
}

export function revokeGrokBuildConsent(
  koedHome: string,
  selected: readonly GrokBuildInstallation[]
) {
  if (
    !selected.length ||
    selected.some((installation) => !installations.includes(installation))
  )
    throw new Error("Select a Grok Build installation to disconnect.");
  const changes: GrokBuildChange = {};
  for (const installation of selected) changes[installation] = null;
  return updateGrokBuild(koedHome, changes);
}
