import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  readAiClientConnections,
  revokeGrokBuildConsent,
  type GrokBuildInstallation
} from "@koed-labs/shared/ai-client-connections";
import { resolveExecutablePath } from "./ai-client-registry.js";
import {
  resolveKoedAppRuntime,
  resolveKoedAppRuntimeExecution
} from "./app-runtime.js";
import type { DesktopRuntimeCapability } from "./desktop-runtime-capability.js";
import { resolveVerifiedPackagedRuntime } from "./service-runtime-selection.js";
import { resolveKoedServerPaths } from "./paths.js";
import {
  installGrokBuildRegistrations,
  readGrokBuildRegistration,
  readOwnedGrokBuildSpec,
  removeGrokBuildRegistrations
} from "./grok-build-integration.js";
import {
  verifyGrokBuildCli,
  type GrokBuildRegistrationSpec
} from "./grok-build-registration.js";

const installations = ["cli", "desktop"] as const;
type Operation = "check" | "setup" | "remove" | "repair";
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const label = (id: GrokBuildInstallation) => (id === "cli" ? "CLI" : "Desktop");
const permissions =
  "Connect allows local Capture and Personal Project Recall. For Desktop Capture, use the editor chat. The Agents Window does not provide the required transcript. Desktop shares the .cursor profile with Cursor. Historical Import stays off.";
const reload =
  "Restart the selected Grok Build client and review its Koed MCP and hook permissions.";

function probe(environment: NodeJS.ProcessEnv, id: GrokBuildInstallation) {
  const home = realpathSync(environment.HOME ?? homedir());
  const cli = id === "cli";
  const configured = cli
    ? (environment.GROK_HOME ?? path.join(home, ".grok"))
    : path.join(home, ".cursor");
  if (!path.isAbsolute(configured) || !lstatSync(configured).isDirectory())
    throw new Error("Missing profile");
  const profile = realpathSync(configured);
  const executable = resolveExecutablePath(
    cli ? "grok" : "Cursor",
    cli ? environment : { PATH: "" },
    {},
    cli
      ? [path.join(home, ".local", "bin")]
      : ["/Applications", path.join(home, "Applications")].map((root) =>
          path.join(root, "Grok Build.app", "Contents", "MacOS")
        )
  );
  const inspect = (args: string[]) => {
    const result = spawnSync(executable, args, {
      cwd: home,
      env: {
        HOME: home,
        PATH: environment.PATH,
        GROK_HOME: profile,
        GROK_SHARED_DAEMON: "false"
      },
      timeout: 5000,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024
    });
    if (result.status !== 0) throw new Error("Grok Build inspection failed");
    return result.stdout.trim();
  };
  if (cli && !/^grok [\d.]+ .*\[unified\]$/.test(inspect(["--version"])))
    throw new Error("Unsupported CLI");
  return {
    profile,
    verify: (spec: GrokBuildRegistrationSpec) => {
      if (spec.profile !== profile || spec.installation !== id) return false;
      if (!cli) return existsSync(executable);
      return verifyGrokBuildCli(
        spec,
        JSON.parse(inspect(["inspect", "--json"])),
        JSON.parse(inspect(["mcp", "list", "--json"]))
      );
    }
  };
}

function discover(environment: NodeJS.ProcessEnv, id: GrokBuildInstallation) {
  if (process.platform !== "darwin" || process.arch !== "arm64") return null;
  try {
    return probe(environment, id);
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
  const report = (error?: string) => {
    const grants = connections();
    const entries = installations.map((installation) => {
      const installed = dependencies.discover(environment, installation);
      const connected = Boolean(grants?.[installation]);
      let configured = false;
      try {
        const registered = readGrokBuildRegistration(koedHome, installation);
        const spec =
          registered && readOwnedGrokBuildSpec(koedHome, installation);
        configured = Boolean(spec && installed?.verify(spec));
      } catch {
        /* A missing or disabled entry needs Repair. */
      }
      return {
        installation,
        installed: Boolean(installed),
        connected,
        configured
      };
    });
    const checked = entries.filter((entry) =>
      wanted.length ? wanted.includes(entry.installation) : entry.connected
    );
    const ok =
      !error &&
      (operation === "remove" ||
        (checked.length > 0 && checked.every((entry) => entry.configured)));
    return {
      client: "grok-build" as const,
      ok,
      installations: entries,
      permissions,
      ...(error ? { error } : {}),
      ...(ok && operation !== "remove" ? { nextStep: reload } : {})
    };
  };
  if (operation === "check") return report();
  if (
    (operation === "setup" || operation === "repair") &&
    environment.KOED_GROK_PREVIEW !== "1"
  )
    return report("Grok Build setup is limited to the developer preview.");
  if (operation === "setup" && !wanted.length)
    return report(
      "Select --cli, --desktop or both to grant local Capture and Recall."
    );
  const targets = wanted.length
    ? wanted
    : installations.filter((id) => connections()?.[id]);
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
      // A lost registration must never prevent revocation.
      const missing = targets.filter(
        (id) => !specs.some((spec) => spec.installation === id)
      );
      if (missing.length) revokeGrokBuildConsent(koedHome, missing);
      for (const spec of specs)
        if (!removeGrokBuildRegistrations(koedHome, [spec]).ok) conflict = true;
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
    (!targets.length || targets.some((id) => !connections()?.[id]))
  )
    return report("Use setup to connect a new installation.");
  try {
    const files = await dependencies.runtime(environment, capability);
    const detected = new Map(
      targets.map((id) => [id, dependencies.discover(environment, id)])
    );
    const specs: GrokBuildRegistrationSpec[] = [];
    for (const installation of targets) {
      const native = detected.get(installation);
      if (!native)
        return report(
          "Open Grok Build " +
            label(installation) +
            " and check its profile before setup."
        );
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
      specs.push({
        installation,
        profile: native.profile,
        mcp: { command: files.node, args: [files.mcp], env },
        hookCommand: (files.electron ? "ELECTRON_RUN_AS_NODE=1 " : "") + command
      });
    }
    const result = await installGrokBuildRegistrations(
      koedHome,
      specs,
      (spec) =>
        Promise.resolve(detected.get(spec.installation)?.verify(spec) === true)
    );
    return report(
      result.ok
        ? undefined
        : "Check Grok Build for conflicting Koed entries or a different profile."
    );
  } catch {
    return report(
      "Check the local Koed runtime and selected Grok Build installations."
    );
  }
}
