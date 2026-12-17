import { useEffect, useRef, useState } from "react";
import {
  localAiClientDefaultSpec,
  memoryModelFlowKeys
} from "@koed-labs/shared/ai-client-flow-defaults";
import type { DesktopApi } from "../../types.js";
import type { SettingsError } from "./settings-controls.js";
import type {
  LocalAiClientReadModel,
  MemoryModelInput
} from "../../ipc/local-ai-client-protocol.js";
import {
  assignmentFrom,
  modelLabel,
  snapshotFor,
  statusFor
} from "../views/preferences/local-ai-client-settings-helpers.js";

type Selection = Omit<MemoryModelInput, "limits">;
type ReportedModel = Parameters<typeof modelLabel>[0];
export type MemoryModelApi = Pick<
  NonNullable<DesktopApi["localAiClients"]>,
  "list" | "refresh" | "setMemoryModel"
>;
const matches = (a: Selection | null, b: Selection | null) =>
  !!a &&
  !!b &&
  a.provider === b.provider &&
  a.ai_client_instance_id === b.ai_client_instance_id &&
  a.model === b.model &&
  a.reasoning_effort === b.reasoning_effort;
const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

// Claude can report a versioned display name but require an alias such as "haiku" to run it.
const onboardingModelNames = {
  codex: /(?:^|\/)(?:gpt[ -])?6[ -]luna$/i,
  claude:
    /(?:^|\/)(?:claude[ -])?(?:haiku[ -]5[.-]5|5[.-]5[ -]haiku)(?:-\d{8})?(?:\[1m\]| \(1m context\))?$/i
};
const onboardingModelLabel = (model: Parameters<typeof modelLabel>[0]) =>
  modelLabel(model)
    .replace(/\s*\(recommended\)$/i, "")
    .trim() ||
  model.model ||
  model.id;

function piModelLabel(model: ReportedModel, label: string): string {
  const provider = model.provider?.trim();
  if (!provider) return label;
  const prefix = `${provider}/`;
  const name = label.startsWith(prefix) ? label.slice(prefix.length) : label;
  return `${name || label} [${provider}]`;
}

export const reasoningLabel = (effort: string) =>
  effort === "xhigh"
    ? "Extra high"
    : effort.charAt(0).toUpperCase() + effort.slice(1);

// Existing Grok assignments use "none" to mean the CLI default. When the
// account permits one level, the default and that level are the same choice.
export function fixedGrokEffort(model?: ReportedModel) {
  const levels = model?.reasoningEfforts.filter((level) => level !== "none");
  return levels?.length === 1 ? levels[0] : undefined;
}

export function antigravityModelLabel(id: string, label: string) {
  const tier = id.match(/-(minimal|low|medium|high|xhigh|max)$/);
  return {
    key: tier ? id.slice(0, -tier[0].length) : id,
    label: tier
      ? label.replace(
          /\s+(?:\((?:minimal|low|medium|high|xhigh|max)\)|(?:minimal|low|medium|high|xhigh|max))$/i,
          ""
        )
      : label,
    reasoning: tier ? reasoningLabel(tier[1]!) : undefined
  };
}

function antigravityModelGroups(models: readonly ReportedModel[]) {
  const groups = new Map<
    string,
    { label: string; variants: { model: ReportedModel; label: string }[] }
  >();
  for (const model of models) {
    // Antigravity reports each reasoning level as a separate model ID.
    const { key, label, reasoning } = antigravityModelLabel(
      model.id,
      onboardingModelLabel(model)
    );
    const group = groups.get(key) ?? { label, variants: [] };
    group.variants.push({
      model,
      label: reasoning ?? "Default"
    });
    groups.set(key, group);
  }
  return groups;
}

function executionLimits(read: LocalAiClientReadModel) {
  const limits: Partial<MemoryModelInput["limits"]> = {};
  for (const key of memoryModelFlowKeys) {
    const limit =
      assignmentFrom(read, key) ?? read.defaults[key].executionLimits;
    if (
      !limit ||
      limit.timeout_ms < 1_000 ||
      limit.timeout_ms > 1_800_000 ||
      limit.max_attempts < 1 ||
      limit.max_attempts > 25
    ) {
      const prefix = localAiClientDefaultSpec[key].prefix;
      const timeout =
        key === "mcp_memory_answer" ? "HARD_TIMEOUT_MS" : "TIMEOUT_MS";
      return {
        error: `Check ${prefix}_${timeout} (1,000–1,800,000 milliseconds) and ${prefix}_MAX_ATTEMPTS (1–25) in the installation configuration.`,
        limits: null
      };
    }
    limits[key] = {
      timeout_ms: limit.timeout_ms,
      max_attempts: limit.max_attempts
    };
  }
  return { error: "", limits: limits as MemoryModelInput["limits"] };
}

// Home reads recorded capability evidence on the existing status cadence.
// Opening Settings, not rendering Home, can run active discovery.
export function useMemoryModelRead(
  api: Pick<MemoryModelApi, "list"> | undefined,
  statusRevision: number,
  scope: string | null,
  settingsOpen: boolean
) {
  const [observation, setObservation] = useState<{
    api: typeof api;
    scope: typeof scope;
    read: LocalAiClientReadModel | null;
  } | null>(null);
  useEffect(() => {
    if (!api || settingsOpen) return;
    let active = true;
    void api.list().then(
      (result) => {
        if (active)
          setObservation({ api, scope, read: result?.readModel ?? null });
      },
      () => {
        if (active) setObservation({ api, scope, read: null });
      }
    );
    return () => {
      active = false;
    };
  }, [api, scope, settingsOpen, statusRevision]);
  return observation?.scope === scope && observation.api === api
    ? observation.read
    : null;
}

export function useMemoryModel(
  api?: MemoryModelApi,
  {
    connectedProviders,
    discover = true
  }: {
    connectedProviders?: readonly Selection["provider"][];
    discover?: boolean;
  } = {}
) {
  const [read, setRead] = useState<LocalAiClientReadModel | null>(null);
  const [draft, setDraft] = useState<Selection | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState<SettingsError | null>(null);
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  const [refreshing, setRefreshing] = useState(!!api);
  const [reload, setReload] = useState({ revision: 0, discover: true });
  const readFrom = useRef(api);
  const onboarding = !!connectedProviders;
  useEffect(() => {
    // Returning to Summaries during a save must not replace its result with an older read.
    if (writing.current && readFrom.current === api) return;
    let active = true;
    if (readFrom.current !== api || onboarding) {
      readFrom.current = api;
      setRead(null);
      setDraft(null);
    }
    setSaveError(null);
    setLoadError("");
    setRefreshing(!!api);
    if (api)
      void (async () => {
        try {
          const cached = await api.list();
          if (!active) return;
          setRead(cached.readModel);
          if (!discover || !reload.discover) return;
          const latest = await api.refresh();
          if (active) {
            setRead(latest.readModel);
            setLoadError(latest.refreshError ?? "");
          }
        } catch (cause) {
          if (active) setLoadError(errorText(cause));
        } finally {
          if (active) setRefreshing(false);
        }
      })();
    return () => {
      active = false;
    };
  }, [api, reload, onboarding, discover]);

  const assignments = read
    ? memoryModelFlowKeys.map((key) => assignmentFrom(read, key))
    : [];
  const first = assignments[0] ?? null;
  const common = assignments.every((item) => matches(item, first))
    ? first
    : null;
  const modelsFor = (id: string) =>
    read
      ? (snapshotFor(read, id)?.models.filter(
          (m) =>
            m.reasoningEfforts.length &&
            !(
              connectedProviders &&
              (m.model ?? m.id).split("/").at(-1)?.toLowerCase() === "default"
            )
        ) ?? [])
      : [];
  const eligible =
    read?.instances.filter(
      (i) =>
        statusFor(read, i.instanceId, undefined, true).available &&
        modelsFor(i.instanceId).length
    ) ?? [];
  const instances = connectedProviders
    ? connectedProviders.flatMap((provider) =>
        eligible.filter((instance) => instance.driverId === provider)
      )
    : eligible;
  type Instance = (typeof instances)[number];
  const selectionFor = (
    instance: Instance,
    model: ReturnType<typeof modelsFor>[number],
    effort?: string
  ): Selection => ({
    provider: instance.driverId,
    ai_client_instance_id: instance.instanceId,
    model: model.id,
    reasoning_effort:
      effort && model.reasoningEfforts.includes(effort)
        ? effort
        : instance.driverId === "grok-build" &&
            model.reasoningEfforts.includes("none")
          ? "none"
          : connectedProviders && model.reasoningEfforts.includes("medium")
            ? "medium"
            : model.reasoningEfforts[0]!
  });
  function startingSelection(instance: Instance, previousEffort?: string) {
    const models = modelsFor(instance.instanceId);
    if (
      !connectedProviders ||
      instance.driverId === "pi" ||
      instance.driverId === "grok-build" ||
      instance.driverId === "antigravity"
    ) {
      return selectionFor(instance, models[0]!, previousEffort);
    }
    const pattern = onboardingModelNames[instance.driverId];
    const preferred = models.find((model) =>
      [model.id, model.model, onboardingModelLabel(model), model.fullId].some(
        (name) => name && pattern.test(name.trim())
      )
    );
    return selectionFor(instance, preferred ?? models[0]!);
  }

  // A saved choice takes precedence over first-run suggestions.
  let initial: Selection | null = common;
  if (connectedProviders) {
    const persisted =
      read &&
      memoryModelFlowKeys.every((key) =>
        read.settings.some((s) => s.flowKey === key)
      );
    const current = instances.find(
      (i) =>
        i.instanceId === common?.ai_client_instance_id &&
        i.driverId === common.provider
    );
    const reusable =
      current &&
      common &&
      modelsFor(current.instanceId).some(
        (m) =>
          m.id === common.model &&
          m.reasoningEfforts.includes(common.reasoning_effort)
      );
    if (!persisted || !reusable) {
      initial = instances[0] ? startingSelection(instances[0]) : null;
    }
  }
  const choice = draft ?? initial;
  const instance = instances.find(
    (i) =>
      i.instanceId === choice?.ai_client_instance_id &&
      i.driverId === choice.provider
  );
  const models = instance ? modelsFor(instance.instanceId) : [];
  const model = models.find((m) => m.id === choice?.model);
  const effort = model?.reasoningEfforts.find(
    (e) => e === choice?.reasoning_effort
  );
  const fixedEffort =
    instance?.driverId === "grok-build" ? fixedGrokEffort(model) : undefined;
  const antigravityGroups =
    instance?.driverId === "antigravity"
      ? antigravityModelGroups(models)
      : null;
  const group = antigravityGroups
    ? [...antigravityGroups].find(([, entry]) =>
        entry.variants.some((variant) => variant.model.id === model?.id)
      )
    : undefined;
  const selectedReasoning = group?.[1].variants.find(
    (variant) => variant.model.id === model?.id
  )?.label;
  // The picker includes profile-setup candidates as well as ready instances.
  const requiresPrivateProfile = (candidate: Instance) =>
    !!read &&
    candidate.driverId === "antigravity" &&
    !statusFor(read, candidate.instanceId).available;
  const needsPrivateProfile = !!instance && requiresPrivateProfile(instance);
  const execution = read && executionLimits(read);
  const edit = (next: Selection) => {
    setDraft(next);
    setSaveError(null);
  };
  const fields = [
    {
      label: "AI Client",
      value: instance?.instanceId ?? null,
      placeholder: connectedProviders
        ? "Choose a connected client"
        : "Choose an AI Client",
      options: instances.map((i) => ({
        label: i.displayName,
        value: i.instanceId
      })),
      onChange: (id: string) => {
        const next = instances.find((i) => i.instanceId === id);
        if (next)
          edit(
            startingSelection(
              next,
              connectedProviders ? undefined : choice?.reasoning_effort
            )
          );
      }
    },
    {
      label: "Model",
      value: group?.[0] ?? model?.id ?? null,
      placeholder:
        connectedProviders && !instance
          ? "Choose an AI Client first"
          : "Choose a model",
      options: antigravityGroups
        ? [...antigravityGroups].map(([value, entry]) => ({
            value,
            label: entry.label
          }))
        : models.map((m) => {
            const label = connectedProviders
              ? onboardingModelLabel(m)
              : modelLabel(m);
            return {
              value: m.id,
              label:
                instance?.driverId === "pi" ? piModelLabel(m, label) : label
            };
          }),
      onChange: (id: string) => {
        const variants = antigravityGroups?.get(id)?.variants;
        const next = variants
          ? (
              variants.find(({ label }) => label === selectedReasoning) ??
              variants[0]
            )?.model
          : models.find((m) => m.id === id);
        if (instance && next)
          edit(selectionFor(instance, next, choice?.reasoning_effort));
      }
    },
    {
      label: "Reasoning",
      value: antigravityGroups ? (model?.id ?? null) : (effort ?? null),
      placeholder:
        connectedProviders && !model
          ? "Choose a model first"
          : "Choose reasoning",
      options: fixedEffort
        ? [
            {
              value: effort ?? fixedEffort,
              label: reasoningLabel(fixedEffort) + " (fixed)"
            }
          ]
        : antigravityGroups
          ? (group?.[1].variants ?? []).map(({ model, label }) => ({
              value: model.id,
              label
            }))
          : (model?.reasoningEfforts ?? []).map((e) => ({
              value: e,
              label:
                (instance?.driverId === "claude" ||
                  instance?.driverId === "grok-build") &&
                e === "none"
                  ? "Default"
                  : reasoningLabel(e)
            })),
      onChange: (value: string) => {
        if (antigravityGroups) {
          const variant = group?.[1].variants.find(
            ({ model }) => model.id === value
          );
          if (instance && variant) edit(selectionFor(instance, variant.model));
        } else if (choice) edit({ ...choice, reasoning_effort: value });
      }
    }
  ] as const;
  const canSubmit =
    !!(
      api?.setMemoryModel &&
      instance &&
      model &&
      effort &&
      execution?.limits
    ) &&
    !saving &&
    !refreshing;
  async function save(onPrivateProfileRequired: () => void) {
    if (!canSubmit || !choice || !execution?.limits) return false;
    if (needsPrivateProfile) {
      setDraft(choice);
      setSaveError(null);
      onPrivateProfileRequired();
      return false;
    }
    return saveSelection(choice, execution.limits);
  }
  async function finishPrivateProfile() {
    if (!api || choice?.provider !== "antigravity") return null;
    const { readModel } = await api.list();
    const instanceId = choice.ai_client_instance_id;
    if (!statusFor(readModel, instanceId).available) return null;
    setRead(readModel);
    const modelAvailable = snapshotFor(readModel, instanceId)?.models.some(
      (model) =>
        model.id === choice.model &&
        model.reasoningEfforts.includes(choice.reasoning_effort)
    );
    if (!modelAvailable) {
      setSaveError({
        message: "Choose a model from the list for this Antigravity account."
      });
      return false;
    }
    const { limits } = executionLimits(readModel);
    return limits ? saveSelection(choice, limits) : false;
  }
  async function saveSelection(
    selection: Selection,
    limits: MemoryModelInput["limits"]
  ) {
    if (!api?.setMemoryModel || writing.current) return false;
    writing.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const response = await api.setMemoryModel({
        provider: selection.provider,
        ai_client_instance_id: selection.ai_client_instance_id,
        model: selection.model,
        reasoning_effort: selection.reasoning_effort,
        limits
      });
      setRead(response.readModel);
      setDraft(null);
      return true;
    } catch (cause) {
      setSaveError({
        message: "Could not save the Memory Model.",
        detail: errorText(cause)
      });
      return false;
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }
  const settingsError =
    saveError ??
    (execution?.error
      ? {
          message: "Memory Model settings need attention.",
          detail: execution.error
        }
      : null);
  return {
    fields,
    reasoningFixed: !!fixedEffort && !!effort,
    hasClients: !!instances.length,
    offersAntigravityProfileSetup: instances.some(requiresPrivateProfile),
    canSubmit,
    canSetUpPrivateProfile: canSubmit && needsPrivateProfile,
    finishPrivateProfile,
    save,
    saving,
    refreshing,
    unchanged: matches(choice, common),
    mixed: !common && assignments.some(Boolean),
    read,
    common,
    selectedProvider: instance?.driverId,
    dirty: !!draft && !matches(draft, common),
    reset: () => {
      setDraft(null);
      setSaveError(null);
    },
    confirmedRead: refreshing || loadError ? null : read,
    loadError,
    settingsError,
    error: settingsError?.detail || settingsError?.message || loadError,
    retry: () =>
      setReload((previous) => ({
        revision: previous.revision + 1,
        discover: true
      })),
    reread: () =>
      setReload((previous) => ({
        revision: previous.revision + 1,
        discover: false
      }))
  };
}
