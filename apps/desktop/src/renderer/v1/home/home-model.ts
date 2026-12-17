import type { PersonalProjectKin } from "@koed-labs/shared";
import type {
  HistoricalIngestionActivity,
  HistoricalIngestionIndexing,
  HistoricalIngestionLifecycle,
  HistoricalIngestionProgress
} from "@koed-labs/shared/historical-ingestion-progress";
import type { ComponentStatus, KoedServerStatus } from "../../../types.js";
import {
  projectLatestAt,
  type DesktopProject
} from "../../../project-memory-ui.js";
import {
  setupStepsFromStatus,
  type SetupStep
} from "../../views/onboarding/setup-model.js";
import {
  aiClientHealth,
  clientConnectionLabels,
  clientConnectionReasons,
  type savedMemoryModelProblems
} from "../client-health.js";
import { stageMagnets } from "../project-page/project-stage-model.js";
import { historyCounts } from "../history-counts.js";
import { clients, type ClientId } from "../onboarding/model.js";

export type HomeProblem = {
  id: string;
  title: string;
  message: string;
  // Only an existing command that applies to this problem; null means the
  // message is the guidance.
  action: SetupStep["action"];
  detail?: string;
  conflictingMcpName?: string | null;
};

export type HomeView =
  | { kind: "loading" }
  | { kind: "attention"; problems: HomeProblem[]; primary: HomeProblem | null }
  | { kind: "ingesting"; warnings: HomeProblem[]; ingestion: HomeIngestion }
  | { kind: "empty"; warnings: HomeProblem[]; ingestion?: HomeIngestion }
  // While history is still processed the Projects found so far take the
  // stage, with that progress alongside.
  | { kind: "projects"; warnings: HomeProblem[]; ingestion?: HomeIngestion };

const unhealthy = ({ state }: ComponentStatus) =>
  state === "needs_attention" || state === "not_configured";

const problemFromStep = (step: SetupStep): HomeProblem => ({
  id: step.id,
  title: step.title,
  message:
    step.components.find(({ status }) => unhealthy(status))?.status.message ??
    step.description,
  action: step.action
});

export const homeProblems = (status: KoedServerStatus): HomeProblem[] => {
  const problems = setupStepsFromStatus(status)
    // The health step repeats the last diagnostics run, which may be stale;
    // Home reports the live components instead.
    .filter(
      ({ id, state }) =>
        id !== "health" &&
        (state === "needs_attention" || state === "not_configured")
    )
    .map(problemFromStep);
  for (const { id, label } of clients) {
    const health = aiClientHealth(id, status);
    if (health.state !== "needs_attention") continue;
    const reason = health.reason && clientConnectionReasons[health.reason];
    problems.push({
      id: `client-${id}`,
      title: label,
      message: reason ?? clientConnectionLabels.needs_attention,
      detail: health.diagnostic ?? undefined,
      conflictingMcpName: health.conflictingMcpName,
      action:
        health.repairable && id !== "grok-build"
          ? {
              command: `repair_${id}`,
              label: `Repair ${label}`,
              requiresConsent: true
            }
          : null
    });
  }
  const otherCaptureReady = clients.some(
    ({ id }) => id !== "codex" && aiClientHealth(id, status).captureReady
  );
  if (
    unhealthy(status.captureHook) &&
    (status.codex.configured || !otherCaptureReady)
  )
    problems.push({
      id: "capture-hook",
      title: "Capture Hook",
      message: clientConnectionReasons.hook_fault,
      detail: status.captureHook.message,
      action: null
    });
  return problems;
};

// Home can't show Projects without the local API and its database; anything
// else is a warning above the normal content.
const blocking = (status: KoedServerStatus) =>
  status.lifecycle?.state === "stopped" ||
  status.lifecycle?.state === "unavailable" ||
  unhealthy(status.api) ||
  unhealthy(status.database);

export function selectHomeView(
  status: KoedServerStatus | null,
  projects: readonly HomeProjectEntry[] | null,
  showHomeWhileImporting = false
): HomeView {
  if (!status) return { kind: "loading" };
  const problems = homeProblems(status);
  if (blocking(status)) {
    // While Koed is stopped every component reports that; one row with the
    // real fix beats a list of symptoms.
    const stopped =
      status.lifecycle?.state === "stopped" ||
      status.lifecycle?.state === "unavailable";
    // Down services get the same plain wording and button as stopped Koed;
    // the component's own message stays available as detail.
    const listed =
      problems.length && !stopped
        ? problems.map((problem) =>
            problem.id === "services"
              ? ({
                  ...problem,
                  title: "Koed services",
                  message:
                    "Koed’s local services aren’t responding. Starting Koed again usually fixes this.",
                  detail: problem.message,
                  action: problem.action && {
                    ...problem.action,
                    label: "Start Koed"
                  }
                } satisfies HomeProblem)
              : problem
          )
        : [
            {
              id: "services",
              title: "Koed services",
              message:
                "Koed isn’t running. Starting it brings your Projects back.",
              action: {
                command: "start",
                label: "Start Koed",
                requiresConsent: false
              }
            } satisfies HomeProblem
          ];
    return {
      kind: "attention",
      problems: listed,
      primary: listed.find(({ action }) => action) ?? null
    };
  }
  // An AI Client that needs attention is flagged on its own keycap, with the
  // Repair action there, so the warnings chip leaves it out rather than
  // offering a second, competing repair.
  const warnings = problems.filter(({ id }) => !id.startsWith("client-"));
  const ingestion = homeIngestion(status);
  for (const client of ingestion.clients) {
    if (!client.stuck) continue;
    warnings.push({
      id: `ingestion-${client.id}`,
      // The chip reads "Check <title>", so the title is a noun phrase.
      title: `${client.name} history`,
      message: `Reading recent ${client.name} history keeps failing, so Koed keeps retrying. New conversations are still captured.`,
      detail: client.lastErrorCode ?? undefined,
      action: {
        command: "doctor",
        label: "Run diagnostics",
        requiresConsent: false
      }
    });
  }
  // Wait for inventory before choosing an empty-stage presentation. Startup
  // status can arrive before existing Projects have been loaded.
  if (!projects) return { kind: "loading" };
  return projects.length
    ? { kind: "projects", warnings, ...(ingestion.active && { ingestion }) }
    : ingestion.active &&
        !showHomeWhileImporting &&
        !historySummariesPending(ingestion)
      ? { kind: "ingesting", warnings, ingestion }
      : { kind: "empty", warnings, ...(ingestion.active && { ingestion }) };
}

export type HomeIngestionClient = {
  id: ClientId;
  name: string;
  lifecycle: HistoricalIngestionLifecycle;
  selected: number | null;
  completed: number;
  partial?: number;
  skipped: number;
  lastErrorCode: string | null;
  lastProgressAt?: string | null;
  activity?: Omit<HistoricalIngestionActivity, "indexing">;
  indexing?: HistoricalIngestionIndexing;
  // Failing with no progress for HOME_STUCK_MS: retries alone won't fix it.
  stuck: boolean;
};

export const HOME_STUCK_MS = 10 * 60 * 1_000;

export type HomeIngestion = {
  // Running, waiting, or retrying; stale and unknown runs do not hold Home here.
  active: boolean;
  clients: HomeIngestionClient[];
  // Finished Conversations (complete, partial or skipped) out of the selection; the
  // total is null until every listed client knows its selection.
  finished: number;
  selected: number | null;
  indexing?: HistoricalIngestionIndexing;
};

function combineIndexing(phases: (HistoricalIngestionIndexing | undefined)[]) {
  if (!phases.length || !phases.every((phase) => phase !== undefined))
    return undefined;
  return phases.reduce(
    (total, phase) => ({
      indexed: total.indexed + phase.indexed,
      pendingSummaries: total.pendingSummaries + phase.pendingSummaries
    }),
    { indexed: 0, pendingSummaries: 0 }
  );
}

export function historySummariesPending(ingestion: HomeIngestion): boolean {
  const { indexing, selected, clients } = ingestion;
  return (
    !!indexing &&
    indexing.pendingSummaries > 0 &&
    indexing.indexed +
      clients.reduce(
        (total, client) => total + client.skipped + (client.partial ?? 0),
        0
      ) ===
      selected
  );
}

export function homeIngestion(
  status: KoedServerStatus,
  now = Date.now()
): HomeIngestion {
  const listed = clients.flatMap(({ id, label: name }) => {
    const samples = [
      ...(id === "grok-build"
        ? [
            status.historicalIngestion?.["grok-build-cli"],
            status.historicalIngestion?.["grok-build-desktop"]
          ]
        : [status.historicalIngestion?.[id]]),
      ...(id === "antigravity"
        ? [status.historicalIngestion?.["antigravity-app"]]
        : [])
    ].filter(
      (progress): progress is HistoricalIngestionProgress =>
        progress !== undefined && progress.lifecycle !== "unknown"
    );
    if (!samples.length) return [];
    // Koed reads only connected AI Clients; progress left from before a
    // client was disconnected isn't ingestion happening now.
    if (!aiClientHealth(id, status).configured) return [];
    const priority = [
      "failed",
      "running",
      "waiting",
      "completed",
      "idle",
      "cancelled"
    ];
    const progress = [...samples].sort(
      (a, b) => priority.indexOf(a.lifecycle) - priority.indexOf(b.lifecycle)
    )[0]!;
    const activities = samples.flatMap(({ activity }) =>
      activity ? [activity] : []
    );
    const { progress: counts, partial, skipped } = historyCounts(samples);
    const indexing = counts
      ? { indexed: counts.searchable, pendingSummaries: counts.pending }
      : undefined;
    const activity =
      activities.length === samples.length
        ? activities.reduce(
            (total, sample) => ({
              recordsRead: total.recordsRead + sample.recordsRead,
              embedded: total.embedded + sample.embedded,
              eligible: total.eligible + sample.eligible
            }),
            { recordsRead: 0, embedded: 0, eligible: 0 }
          )
        : undefined;
    return [
      {
        id,
        name,
        lifecycle: progress.lifecycle,
        selected: samples.some((sample) => sample.selected === null)
          ? null
          : samples.reduce(
              (total, sample) => total + (sample.selected ?? 0),
              0
            ),
        completed: samples.reduce(
          (total, sample) =>
            total + (sample.outcomes?.fullyProcessed ?? sample.completed),
          0
        ),
        ...(partial > 0 && { partial }),
        skipped,
        lastErrorCode: progress.lastErrorCode,
        lastProgressAt:
          samples
            .map((sample) => sample.lastProgressAt ?? "")
            .sort()
            .at(-1) || undefined,
        activity,
        ...(indexing && { indexing }),
        stuck: samples.some(
          (sample) =>
            sample.lifecycle === "failed" &&
            sample.failingSince !== null &&
            now - Date.parse(sample.failingSince) >= HOME_STUCK_MS
        )
      }
    ];
  });
  const active = listed.some(
    ({ lifecycle }) =>
      lifecycle === "running" ||
      lifecycle === "waiting" ||
      lifecycle === "failed"
  );
  const indexing = combineIndexing(listed.map((client) => client.indexing));
  return {
    ...(indexing && { indexing }),
    active,
    clients: listed,
    finished: listed.reduce(
      (sum, client) =>
        sum + client.completed + (client.partial ?? 0) + client.skipped,
      0
    ),
    selected: listed.every(({ selected }) => selected !== null)
      ? listed.reduce((sum, client) => sum + (client.selected ?? 0), 0)
      : null
  };
}

export type HomeClient = {
  id: ClientId;
  name: string;
  state: "connected" | "detected" | "unsure" | "attention";
  label: string;
  version: string | null;
  repairable?: boolean;
  modelProblem?: boolean;
  detail?: string;
  detailAction?: string;
  conflictingMcpName?: string | null;
};

const clientLabels: Record<HomeClient["state"], string> = {
  connected: clientConnectionLabels.connected,
  detected: clientConnectionLabels.not_connected,
  unsure: clientConnectionLabels.unavailable,
  attention: clientConnectionLabels.needs_attention
};

export const MODEL_UNAVAILABLE = "Memory Model unavailable";

// What a keycap's pill says, and the reasons kept for its hover. An action
// (Connect or Repair) takes the pill; otherwise a short state does.
export const keycapPill = (client: HomeClient) => {
  const action = client.state === "detected" || client.repairable === true;
  const text = action
    ? null
    : client.state === "attention"
      ? "Needs attention"
      : client.modelProblem
        ? MODEL_UNAVAILABLE
        : null;
  const reasons = [
    client.state === "attention" ? client.label : null,
    client.modelProblem && text !== MODEL_UNAVAILABLE ? MODEL_UNAVAILABLE : null
  ].filter((reason): reason is string => !!reason);
  return { action, text, reasons };
};

// Detected or configured AI Clients; a configured client stays listed even
// when detection is unavailable. Health matches Settings via aiClientHealth.
export function homeClients(
  status: KoedServerStatus | null,
  modelProblems: ReturnType<typeof savedMemoryModelProblems> = []
): HomeClient[] {
  // A stand-in status inspects no AI Client. Home keeps the last known
  // keycaps instead, through settlingHomeClients.
  if (!status || status.diagnostic) return [];
  return clients.flatMap(({ id, label: name }) => {
    const health = aiClientHealth(id, status);
    const reason = health.reason && clientConnectionReasons[health.reason];
    const modelProblem = modelProblems.some(({ provider }) => provider === id);
    if (
      !health.installed &&
      !health.configured &&
      health.state !== "needs_attention" &&
      !modelProblem
    )
      return [];
    const state: HomeClient["state"] =
      health.state === "needs_attention"
        ? "attention"
        : health.state === "connected"
          ? "connected"
          : health.state === "not_connected"
            ? "detected"
            : "unsure";
    return [
      {
        id,
        name,
        state,
        modelProblem,
        repairable: health.repairable,
        label:
          state === "attention"
            ? (reason ?? clientLabels[state])
            : clientLabels[state],
        detail: health.diagnostic ?? undefined,
        detailAction: health.diagnosticAction ?? undefined,
        conflictingMcpName: health.conflictingMcpName,
        version: state === "detected" ? health.version : null
      }
    ];
  });
}

// While Koed is stopped or restarting, the last known AI Clients stay on Home
// dimmed and without a pill, until a real status reports their health.
export const settlingHomeClients = (
  previous: readonly HomeClient[]
): HomeClient[] =>
  previous.map((client) => ({
    ...client,
    state: "unsure",
    label: clientLabels.unsure,
    repairable: false,
    modelProblem: false,
    detail: undefined,
    detailAction: undefined,
    conflictingMcpName: undefined,
    version: null
  }));

export type HomeProjectEntry = {
  id: string;
  name: string;
  kin?: PersonalProjectKin;
  kinItems?: string[];
  anchorCount?: number;
  // Stored captured events (messages and tool events) for the Project.
  eventCount: number;
  latestAt: string | null;
};

// Named Projects with a conversation to open. The sidebar doesn't list
// subagent conversations on their own, so Home counts the same conversations
// it does, and leaves off a Project with none to view (the sidebar still
// lists it).
export const homeProjectEntries = (
  projects: readonly DesktopProject[]
): HomeProjectEntry[] =>
  projects
    .filter((project) => project.namedProject)
    .flatMap((project) => {
      const conversations = project.threads.filter(
        (thread) => thread.threadKind !== "subagent"
      );
      if (!conversations.length) return [];
      return [
        {
          id: project.id,
          name: project.name,
          ...(project.namedProject?.kin && { kin: project.namedProject.kin }),
          ...(project.kinItems && { kinItems: project.kinItems }),
          // A conversation read before its counts arrive has none yet.
          eventCount: conversations.reduce(
            (sum, thread) =>
              sum +
              (Number.isFinite(thread.eventCount) ? thread.eventCount : 0),
            0
          ),
          anchorCount: stageMagnets(project).length,
          latestAt: projectLatestAt({ ...project, threads: conversations })
        }
      ];
    });

const time = (value: string | null) => {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};

// Most recent activity first, then name, then id, so equal Projects never swap.
export const rankHomeProjects = (
  entries: readonly HomeProjectEntry[]
): string[] =>
  [...entries]
    .sort(
      (left, right) =>
        time(right.latestAt) - time(left.latestAt) ||
        left.name.localeCompare(right.name) ||
        left.id.localeCompare(right.id)
    )
    .map(({ id }) => id);

// While held, keep the shown order: drop removed Projects, add new ones last.
export const holdHomeOrder = (
  shown: readonly string[],
  ranked: readonly string[]
): string[] => {
  const present = new Set(ranked);
  const kept = shown.filter((id) => present.has(id));
  const known = new Set(kept);
  return [...kept, ...ranked.filter((id) => !known.has(id))];
};

export const HOME_STAGE_LIMIT = 7;

export function formatHomeAgo(latestAt: string | null, now: number): string {
  const at = time(latestAt);
  if (at === Number.NEGATIVE_INFINITY) return "no activity yet";
  const minutes = Math.max(0, (now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${Math.round(minutes)}m ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
}

export type HomeHeat = 0 | 1 | 2 | 3;

export function homeHeat(latestAt: string | null, now: number): HomeHeat {
  const minutes = (now - time(latestAt)) / 60_000;
  if (minutes < 5) return 3;
  if (minutes < 60) return 2;
  if (minutes < 1440) return 1;
  return 0;
}
