import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, existsSync, lstatSync, realpathSync } from "node:fs";
import {
  isGrokBuildCliPath,
  resolveGrokBuildExecutable,
  supportsGrokBuild
} from "./grok-build-platform.js";
import { readMacAppVersion } from "./mac-app-version.js";
import { homedir } from "node:os";
import path from "node:path";
import {
  setGrokBuildHistory,
  readAiClientConnections,
  type GrokBuildInstallation
} from "@koed-labs/shared/ai-client-connections";
import {
  historicalImportEnabledByEnvironment,
  parseHistoryPreference,
  summarizeHistoricalIngestionState
} from "@koed-labs/shared/historical-ingestion-progress";
import { resolveEffectiveRuntimeConfig } from "./effective-runtime-config.js";
import { pendingHistoryUpgrade } from "./history-upgrade.js";
import { resolveExecutablePath } from "./ai-client-registry.js";
import {
  resolveKoedAppRuntime,
  resolveKoedAppRuntimeExecution
} from "./app-runtime.js";
import type { DesktopRuntimeCapability } from "./desktop-runtime-capability.js";
import { resolveVerifiedPackagedRuntime } from "./service-runtime-selection.js";
import { resolveKoedServerPaths } from "./paths.js";
import {
  hasNativeGrokBuildEntry,
  installGrokBuildRegistrations,
  readGrokBuildRegistration,
  readOwnedGrokBuildSpec,
  removeGrokBuildRegistrations
} from "./grok-build-integration.js";
import {
  grokBuildRegistrationFingerprint,
  verifyGrokBuildCli,
  type GrokBuildRegistrationSpec
} from "./grok-build-registration.js";

const installations = ["cli", "desktop"] as const;
type Operation =
  | "enableHistory"
  | "disableHistory"
  | "check"
  | "setup"
  | "remove"
  | "repair";
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const label = (id: GrokBuildInstallation) => (id === "cli" ? "CLI" : "Desktop");
const permissions =
  "Connect allows local Capture and Personal Project Recall. New connections import eligible history using your Koed history settings." +
  (supportsGrokBuild("desktop")
    ? " For Desktop Capture, use the editor chat. The Agents Window does not provide the required transcript. Desktop shares the .cursor profile with Cursor. Desktop history includes compatible Cursor Conversations."
    : "");
const reload =
  "Restart the selected Grok Build client and review its Koed MCP and hook permissions.";

const execFileAsync = promisify(execFile);

async function probe(
  environment: NodeJS.ProcessEnv,
  id: GrokBuildInstallation
) {
  const home = realpathSync(environment.HOME ?? homedir());
  const cli = id === "cli";
  const configured = cli
    ? (environment.GROK_HOME ?? path.join(home, ".grok"))
    : path.join(home, ".cursor");
  if (!path.isAbsolute(configured) || !lstatSync(configured).isDirectory())
    throw new Error("Missing profile");
  const profile = realpathSync(configured);
  if (cli && !isGrokBuildCliPath(environment, profile))
    throw new Error("Use a Grok Build profile inside WSL.");
  const executable = cli
    ? resolveGrokBuildExecutable(environment)
    : resolveExecutablePath(
        "Cursor",
        { PATH: "" },
        {},
        ["/Applications", path.join(home, "Applications")].map((root) =>
          path.join(root, "Grok Build.app", "Contents", "MacOS")
        )
      );
  const inspect = async (args: string[]) => {
    const result = await execFileAsync(executable, args, {
      cwd: home,
      env: {
        HOME: home,
        PATH: environment.PATH,
        GROK_HOME: profile,
        GROK_SHARED_DAEMON: "false"
      },
      timeout: 5000,
      killSignal: "SIGKILL",
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024
    });
    return result.stdout.trim();
  };
  const version = cli
    ? /^grok (\d+\.\d+\.\d+) .*\[unified\]$/.exec(
        await inspect(["--version"])
      )?.[1]
    : readMacAppVersion(executable);
  if (cli && !version) throw new Error("Unsupported CLI");
  return {
    profile,
    version,
    profileKind: cli
      ? profile === path.join(home, ".grok")
        ? "default"
        : "custom"
      : "shared-cursor",
    verify: async (spec: GrokBuildRegistrationSpec) => {
      if (spec.profile !== profile || spec.installation !== id) return false;
      if (!cli) return existsSync(executable);
      return verifyGrokBuildCli(
        spec,
        JSON.parse(await inspect(["inspect", "--json"])),
        JSON.parse(await inspect(["mcp", "list", "--json"]))
      );
    }
  };
}

async function discover(
  environment: NodeJS.ProcessEnv,
  id: GrokBuildInstallation
) {
  if (!supportsGrokBuild(id)) return null;
  try {
    return await probe(environment, id);
  } catch {
    return null;
  }
}

async function runtime(
  environment: NodeJS.ProcessEnv,
  capability?: DesktopRuntimeCapability
) {
  const paths = resolveKoedServerPaths(environment);
  const files =
    resolveKoedAppRuntimeExecution() === "packaged"
      ? await resolveVerifiedPackagedRuntime(
          paths,
          environment,
          {
            components: ["base"],
            processes: ["local-ai-runtime"],
            queue: "bullmq",
            native: [],
            models: []
          },
          undefined,
          capability
        )
      : resolveKoedAppRuntime(paths, environment);
  if (
    ![files.captureHook, files.mcpCli].every((file) => lstatSync(file).isFile())
  )
    throw new Error("Missing Koed runtime");
  const node = resolveExecutablePath(
    environment.MEMORY_NODE_COMMAND?.trim() || process.execPath,
    environment
  );
  return {
    node,
    hook: files.captureHook,
    mcp: files.mcpCli,
    electron: node === process.execPath && Boolean(process.versions.electron)
  };
}

function registrationSpec(
  koedHome: string,
  installation: GrokBuildInstallation,
  profile: string,
  files: Awaited<ReturnType<typeof runtime>>
): GrokBuildRegistrationSpec {
  const env = {
    KOED_HOME: koedHome,
    KOED_GROK: installation,
    ...(files.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {})
  };
  const command = [
    files.node,
    files.hook,
    "--source=grok-build-" + installation,
    "--koed-home",
    koedHome
  ]
    .map(quote)
    .join(" ");
  return {
    installation,
    profile,
    mcp: { command: files.node, args: [files.mcp], env },
    hookCommand: (files.electron ? "ELECTRON_RUN_AS_NODE=1 " : "") + command
  };
}

function historyRange(environment: NodeJS.ProcessEnv) {
  try {
    const paths = resolveKoedServerPaths(environment);
    const effective = resolveEffectiveRuntimeConfig(
      paths,
      environment,
      "source"
    );
    if (
      !historicalImportEnabledByEnvironment(effective.environment) ||
      effective.config.runtimeMode === "external"
    )
      return "none";
    return (
      parseHistoryPreference(
        effective.environment.MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS
      ) ??
      effective.config.historicalImportLookbackDays ??
      pendingHistoryUpgrade(paths, effective.config)?.lookbackDays ??
      "all"
    );
  } catch {
    // A broken runtime setting must not prevent a disconnect or withdrawal.
    return "none";
  }
}

function historyProgress(
  home: string,
  installation: GrokBuildInstallation,
  historyId?: string
) {
  if (!historyId) return;
  try {
    const record: unknown = JSON.parse(
      readFileSync(
        path.join(
          home,
          "state",
          "grok-build-" + installation + "-historical-ingestion.json"
        ),
        "utf8"
      )
    );
    if (
      !record ||
      typeof record !== "object" ||
      !("selectionScope" in record) ||
      record.selectionScope !== historyId
    )
      return;
    const {
      phase,
      completed,
      selected,
      skipped,
      lifecycle,
      waitReason,
      lastErrorCode
    } = summarizeHistoricalIngestionState(record, Date.now());
    return {
      phase,
      completed,
      selected,
      skipped,
      lifecycle,
      waitReason,
      lastErrorCode
    };
  } catch {
    return;
  }
}

export type GrokBuildReport = Awaited<ReturnType<typeof manageGrokBuild>>;

export async function manageGrokBuild(
  operation: Operation,
  selected: readonly GrokBuildInstallation[],
  environment: NodeJS.ProcessEnv = process.env,
  capability?: DesktopRuntimeCapability,
  dependencies = { discover, runtime }
) {
  const { koedHome } = resolveKoedServerPaths(environment);
  const wanted = installations.filter((id) => selected.includes(id));
  const connections = () =>
    readAiClientConnections(koedHome)?.clients["grok-build"];
  const historyChange =
    operation === "enableHistory" || operation === "disableHistory";
  const historyLookbackDays = historyRange(environment);
  const historyAllowed = historyLookbackDays !== "none";
  let runtimeFiles: ReturnType<typeof runtime> | undefined;
  const currentRuntime = () =>
    (runtimeFiles ??= dependencies.runtime(environment, capability));
  const report = async (error?: string) => {
    const grants = connections();
    const files = installations.some((id) => grants?.[id])
      ? await currentRuntime().catch(() => null)
      : null;
    const entries = await Promise.all(
      installations.map(async (installation) => {
        const installed = await dependencies.discover(
          environment,
          installation
        );
        const connected = Boolean(grants?.[installation]);
        let configured = false;
        try {
          const registered = readGrokBuildRegistration(koedHome, installation);
          if (registered && installed && files) {
            const expected = registrationSpec(
              koedHome,
              installation,
              installed.profile,
              files
            );
            configured =
              registered.fingerprint ===
                grokBuildRegistrationFingerprint(koedHome, expected) &&
              (await installed.verify(expected));
          }
        } catch {
          /* A missing or disabled entry needs Repair. */
        }
        return {
          installation,
          installed: Boolean(installed),
          ...(!configured &&
          installed &&
          hasNativeGrokBuildEntry(installation, installed.profile)
            ? { existingIntegration: true }
            : {}),
          version: installed?.version ?? null,
          profileKind: installed?.profileKind ?? null,
          connected,
          historyAllowed,
          historyLookbackDays,
          historyPending: Boolean(grants?.[installation]?.historyPending),
          historyEnabled: Boolean(grants?.[installation]?.historyId),
          historyBefore: grants?.[installation]?.updatedAt,
          historyProgress: historyProgress(
            koedHome,
            installation,
            grants?.[installation]?.historyId
          ),
          configured
        };
      })
    );
    const checked = entries.filter((entry) =>
      wanted.length ? wanted.includes(entry.installation) : entry.connected
    );
    const ok =
      !error &&
      (operation === "disableHistory" ||
        operation === "remove" ||
        (checked.length > 0 && checked.every((entry) => entry.configured)));
    return {
      client: "grok-build" as const,
      ok,
      installations: entries,
      permissions,
      ...(error ? { error } : {}),
      ...(ok && !historyChange && operation !== "remove"
        ? { nextStep: reload }
        : {})
    };
  };
  if (operation === "check") return report();
  if (historyChange) {
    if (!wanted.length) return report("Choose --cli, --desktop or both.");
    const current = connections();
    if (!current || wanted.some((id) => !current[id]))
      return report("Connect Grok Build before changing Historical Import.");
    const enable = operation === "enableHistory";
    if (enable) {
      if (!historyAllowed)
        return report("Enable Historical Import in Koed settings first.");
      if (!(await report()).ok)
        return report("Repair Grok Build before importing history.");
    }
    if (!setGrokBuildHistory(koedHome, wanted, current.revision, enable))
      return report("The connection changed. Check again before continuing.");
    return report();
  }
  if (operation === "setup" && !wanted.length)
    return report(
      "Select --cli, --desktop or both to grant local Capture and Recall."
    );
  // Pin the same consent snapshot for target selection and the eventual grant.
  const initial = connections();
  const targets = wanted.length
    ? wanted
    : installations.filter((id) => initial?.[id]);
  if (operation === "remove") {
    const specs: GrokBuildRegistrationSpec[] = [];
    let conflict = false;
    for (const id of targets) {
      try {
        const spec = readOwnedGrokBuildSpec(koedHome, id);
        if (spec) specs.push(spec);
        else if (connections()?.[id]) conflict = true;
      } catch {
        conflict = true;
      }
    }
    try {
      // Revoke the entire selection in one write, even if we can only
      // prove ownership of some of the native configuration entries.
      if (
        targets.length &&
        !removeGrokBuildRegistrations(koedHome, specs, targets).ok
      )
        conflict = true;
    } catch {
      return report("Could not verify Disconnect. Check Koed permissions.");
    }
    if (targets.some((id) => connections()?.[id]))
      return report("Could not verify Disconnect. Check Koed permissions.");
    return report(
      conflict
        ? "Access revoked. Check remaining Grok Build configuration entries."
        : undefined
    );
  }
  if (
    operation === "repair" &&
    (!targets.length || targets.some((id) => !initial?.[id]))
  )
    return report("Use setup to connect a new installation.");
  try {
    const onboarding = environment.KOED_ONBOARDING_DEFER_HISTORY === "1";
    const files = await currentRuntime();
    const detected = new Map(
      await Promise.all(
        targets.map(
          async (id) =>
            [id, await dependencies.discover(environment, id)] as const
        )
      )
    );
    const specs: GrokBuildRegistrationSpec[] = [];
    for (const installation of targets) {
      const native = detected.get(installation);
      if (!native && onboarding) continue;
      if (!native && installation === "desktop" && process.platform === "linux")
        return report(
          "Use --cli on Linux or WSL. Grok Build Desktop requires an Apple silicon Mac."
        );
      if (!native)
        return report(
          "Open Grok Build " +
            label(installation) +
            " and check its profile before setup."
        );
      specs.push(
        registrationSpec(koedHome, installation, native.profile, files)
      );
    }
    const verify = async (spec: GrokBuildRegistrationSpec) =>
      (await detected.get(spec.installation)?.verify(spec)) === true;
    const conflict =
      "Check Grok Build for conflicting Koed entries or a different profile.";
    let revision = initial?.revision ?? 0;
    if (onboarding) {
      // One selection can leave a usable installation when its sibling fails.
      // Advance only for our own grants. A concurrent Disconnect wins.
      for (const spec of specs) {
        const result = await installGrokBuildRegistrations(
          koedHome,
          [spec],
          verify,
          revision,
          "pending"
        );
        if (
          result.ok &&
          initial?.[spec.installation]?.fingerprint !==
            grokBuildRegistrationFingerprint(koedHome, spec)
        )
          revision++;
      }
      const checked = await report();
      return checked.ok ? checked : { ...checked, error: conflict };
    }
    const result = await installGrokBuildRegistrations(
      koedHome,
      specs,
      verify,
      revision,
      historyAllowed ? "enabled" : "awaitRange"
    );
    return report(result.ok ? undefined : conflict);
  } catch {
    return report(
      "Check the local Koed runtime and selected Grok Build installations."
    );
  }
}
