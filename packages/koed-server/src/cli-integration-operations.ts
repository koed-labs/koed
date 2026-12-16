import { manageGrokBuild } from "./grok-build-product.js";
import type { AiClientConnectionId } from "@koed-labs/shared/ai-client-connections";
import {
  connectionForAiClient,
  readAiClientConnections
} from "@koed-labs/shared/ai-client-connections";
import {
  checkAntigravityProductIntegration,
  removeAntigravityProduct,
  setupAntigravityProduct
} from "./antigravity-integration.js";
import { changeAntigravityPreference } from "./antigravity-preferences.js";
import {
  connectAiClientAfterSetup,
  disconnectAiClientThenRemove,
  verifyAiClientIntegration
} from "./ai-client-authorization.js";
import type { KoedServerCliDependencies } from "./cli-contract.js";
import type {
  IntegrationOptions,
  IntegrationOperation
} from "./cli-integrations.js";
import { createCliServiceContext } from "./cli-service-context.js";
import { printJson } from "./cli-service-output.js";
import { evaluateAiClientReadiness } from "./status.js";

export const runIntegrationCommand = async (
  command: IntegrationOperation,
  options: IntegrationOptions,
  dependencies: KoedServerCliDependencies
): Promise<number> => {
  const {
    collectStatus,
    setupCoreIntegration,
    setup,
    setupClaudeIntegration,
    setupPiIntegration,
    removeClaudeIntegration,
    removePiIntegration,
    removeCodexIntegrationFn,
    repairCodex,
    resolvePaths,
    stdout,
    stderr
  } = createCliServiceContext(dependencies);
  const subcommand = options.client;
  const wantsJson = options.json;
  const koedHome = () => resolvePaths(process.env).koedHome;
  const connectAfter = <R extends { ok: boolean; koedHome: string }>(
    client: AiClientConnectionId,
    run: () => Promise<R>,
    historicalImport?: true
  ) =>
    connectAiClientAfterSetup({
      client,
      koedHome: koedHome(),
      run,
      historicalImport,
      deferHistory: process.env.KOED_ONBOARDING_DEFER_HISTORY === "1",
      antigravityUnified: client === "antigravity" ? true : undefined,
      verify: (home) =>
        verifyAiClientIntegration(client, home, process.env, collectStatus)
    });
  try {
    if (subcommand === "grok-build") {
      const selected = (["cli", "desktop"] as const).filter(
        (id) => options[id]
      );
      if (options.importHistory && options.withoutHistory)
        throw new Error("Choose either --import-history or --without-history.");
      const result = await manageGrokBuild(
        options.importHistory
          ? "enableHistory"
          : options.withoutHistory
            ? "disableHistory"
            : command,
        selected,
        {
          ...process.env,
          KOED_HOME: koedHome()
        }
      );
      if (wantsJson) printJson(stdout, result);
      else {
        stdout.write(result.permissions + "\n");
        for (const entry of result.installations)
          stdout.write(
            "Grok Build " +
              (entry.installation === "cli" ? "CLI" : "Desktop") +
              (entry.version ? " " + entry.version : "") +
              (entry.profileKind
                ? " (" + entry.profileKind + " profile)"
                : "") +
              " — " +
              (entry.configured
                ? "configured"
                : entry.connected
                  ? "needs Repair"
                  : entry.installed
                    ? "disconnected"
                    : "not detected") +
              (entry.historyEnabled
                ? " · Historical Import " +
                  (entry.historyProgress?.phase ?? "pending") +
                  (entry.historyProgress?.selected != null
                    ? " (" +
                      entry.historyProgress.completed +
                      " of " +
                      entry.historyProgress.selected +
                      " complete, " +
                      entry.historyProgress.skipped +
                      " skipped)"
                    : "")
                : " · Historical Import off") +
              "\n"
          );
        if (result.error) stderr.write(result.error + "\n");
        if (result.nextStep) stdout.write(result.nextStep + "\n");
      }
      return result.ok ? 0 : 1;
    }
    if (subcommand === "antigravity") {
      const home = koedHome();
      if (options.importHistory && options.withoutHistory)
        throw new Error(
          "Use only one of --import-history or --without-history."
        );
      if (options.memoryModelProfile && options.withoutMemoryModelProfile)
        throw new Error("Use only one Memory Model profile option.");
      if (
        options.withoutHistory &&
        (options.memoryModelProfile || options.withoutMemoryModelProfile)
      )
        throw new Error(
          "Withdraw history authorization and change the Memory Model profile in separate commands."
        );
      const label = "Antigravity";
      const captureStatus = () => {
        const connections = readAiClientConnections(home);
        // Earlier builds could grant the App and CLI permissions separately.
        const grants = [
          connectionForAiClient(connections, "antigravity"),
          connectionForAiClient(connections, "antigravity-app")
        ];
        return {
          captureConnected: grants.some((grant) => grant?.connected),
          historyAuthorized: grants.some(
            (grant) => grant?.connected && grant.historicalImport
          )
        };
      };
      if (command === "setup" && options.withoutMemoryModelProfile) {
        if (options.importHistory)
          throw new Error(
            "Allow Historical Import and deselect the Memory Model profile in separate commands."
          );
        changeAntigravityPreference(home, "disable-antigravity-memory-profile");
        if (wantsJson)
          printJson(stdout, {
            ok: true,
            koedHome: home,
            client: subcommand,
            ...captureStatus(),
            memoryModelProfile: null
          });
        else
          stdout.write(
            "Private Antigravity Memory Model profile deselected. Its files were retained.\n"
          );
        return 0;
      }
      if (command === "setup" && options.withoutHistory) {
        changeAntigravityPreference(home, "disable-antigravity-history");
        if (wantsJson)
          printJson(stdout, {
            ok: true,
            koedHome: home,
            historyAuthorized: false
          });
        else stdout.write(`${label} history authorization withdrawn.\n`);
        return 0;
      }
      const result =
        command === "check"
          ? (() => {
              const installed = checkAntigravityProductIntegration(home);
              const { captureConnected } = captureStatus();
              return installed.ok && !captureConnected
                ? {
                    ...installed,
                    ok: false,
                    captureConnected,
                    error: `${label} is configured but not connected. Run setup to authorize Capture.`
                  }
                : { ...installed, captureConnected };
            })()
          : command === "remove"
            ? disconnectAiClientThenRemove({
                client: subcommand,
                koedHome: home,
                antigravityUnified: true,
                remove: () => removeAntigravityProduct(home)
              })
            : await connectAfter(
                subcommand,
                () =>
                  setupAntigravityProduct(
                    process.env,
                    dependencies.desktopRuntimeCapability,
                    { replaceKoedIntegration: command === "repair" }
                  ),
                command === "setup" && options.importHistory ? true : undefined
              );
      let memoryModelProfile: { loginCommand: string } | undefined;
      if (result.ok && command === "setup" && options.memoryModelProfile) {
        try {
          const profile = changeAntigravityPreference(
            home,
            "enable-antigravity-memory-profile"
          );
          if (!profile.loginCommand)
            throw new Error("No sign-in command was available.");
          memoryModelProfile = { loginCommand: profile.loginCommand };
        } catch (cause) {
          const capture = captureStatus();
          const error = `Private Memory Model profile setup failed. ${cause instanceof Error ? cause.message : String(cause)}`;
          if (wantsJson)
            printJson(stdout, {
              ...result,
              ok: false,
              client: subcommand,
              ...capture,
              memoryModelProfile: { ok: false, error },
              error
            });
          else
            stderr.write(
              `${error}\nCapture is ${capture.captureConnected ? "connected" : "disconnected"}. Historical Import is ${capture.historyAuthorized ? "on" : "off"}.\n`
            );
          return 1;
        }
      }
      const status =
        command === "check" && options.includeStatus
          ? await collectStatus(undefined, undefined, {
              capabilitiesRefreshedSince: options.capabilitiesRefreshedSince
            })
          : undefined;
      if (wantsJson)
        printJson(stdout, {
          ...result,
          client: subcommand,
          ...captureStatus(),
          memoryModelProfile,
          ...(status
            ? { status, readiness: status.aiClients.antigravity ?? null }
            : {})
        });
      else {
        stdout.write(
          `${result.ok ? `${label} ${command} completed.` : "error" in result ? String(result.error) : `${label} ${command} failed.`}\n`
        );
        if (memoryModelProfile)
          stdout.write(
            `Sign in directly with Antigravity in the private Memory Model profile:\n${memoryModelProfile.loginCommand}\n`
          );
      }
      return result.ok ? 0 : 1;
    }

    if (command === "setup" && subcommand === "core") {
      const result = await setupCoreIntegration();
      if (wantsJson) {
        printJson(stdout, result);
      } else {
        stdout.write(
          result.ok
            ? "Koed core setup completed.\n"
            : `${result.error ?? "Koed core setup failed."}\n`
        );
      }
      return result.ok ? 0 : 1;
    }

    if (command === "setup" && subcommand === "codex") {
      const withoutGuidance = Boolean(options.withoutMemoryGuidance);
      const withGuidance = Boolean(options.withMemoryGuidance);
      if (withoutGuidance && withGuidance) {
        throw new Error(
          "Use only one of --with-memory-guidance or --without-memory-guidance."
        );
      }
      const deferredRecall = Boolean(options.deferredRecall);
      const blockingRecall = Boolean(options.blockingRecall);
      if (deferredRecall && blockingRecall)
        throw new Error(
          "Use only one of --deferred-recall or --blocking-recall."
        );
      if (deferredRecall || blockingRecall) {
        stderr.write(
          "Legacy recall flags are deprecated; select delivery_mode on memory_answer instead.\n"
        );
      }
      const result = await connectAfter("codex", () =>
        setup({
          environment: {
            ...process.env,
            ...(withoutGuidance || withGuidance
              ? {
                  KOED_CODEX_GLOBAL_MEMORY_GUIDANCE_ENABLED:
                    String(withGuidance)
                }
              : {}),
            ...(deferredRecall || blockingRecall
              ? { KOED_CODEX_STOP_DELIVERY: deferredRecall ? "1" : "0" }
              : {})
          }
        })
      );
      if (wantsJson) {
        printJson(stdout, result);
      } else {
        stdout.write(
          result.ok
            ? "Codex setup completed.\n"
            : `${result.error ?? "Codex setup failed."}\n`
        );
      }
      return result.ok ? 0 : 1;
    }

    if (command === "setup" && subcommand === "pi") {
      const result = await connectAfter("pi", () => setupPiIntegration());
      if (wantsJson) {
        printJson(stdout, result);
      } else {
        stdout.write(
          result.ok
            ? result.authenticationState === "authenticated"
              ? "Pi setup completed.\n"
              : "Pi profile configured. Authenticate at least one model through Pi, then refresh capabilities; Pi-executed work remains unavailable until authentication.\n"
            : `${result.error ?? "Pi setup failed."}\n`
        );
      }
      return result.ok ? 0 : 1;
    }

    if (command === "setup" && subcommand === "claude") {
      const result = await connectAfter("claude", () =>
        options.backgroundRecall
          ? setupClaudeIntegration(undefined, undefined, {
              backgroundRecall: true
            })
          : setupClaudeIntegration()
      );
      if (wantsJson) {
        printJson(stdout, result);
      } else {
        stdout.write(
          result.ok
            ? result.authenticationState === "authenticated"
              ? "Claude Code setup completed. Restart Claude Code before verifying capture and recall.\n"
              : "Claude Code profile configured. Run `claude auth login`, then refresh capabilities; Claude-executed work remains unavailable until sign-in.\n"
            : `${result.error ?? "Claude Code setup failed."}\n`
        );
      }
      if (!wantsJson && result.backgroundRecall)
        stdout.write(`${result.backgroundRecall.message}\n`);
      return result.ok ? 0 : 1;
    }

    if (command === "repair" && subcommand === "codex") {
      const result = await connectAfter("codex", () => repairCodex());
      if (wantsJson) {
        printJson(stdout, result);
      } else {
        stdout.write(
          result.ok
            ? "Codex integration repaired. Restart Codex and trust updated hooks if prompted.\n"
            : `${result.error ?? "Codex integration repair failed."}\n`
        );
      }
      return result.ok ? 0 : 1;
    }

    if (command === "check" && subcommand) {
      const status = await collectStatus(undefined, undefined, {
        capabilitiesRefreshedSince: options.capabilitiesRefreshedSince
      });
      const components: Record<string, unknown> = {
        codex: status.codex,
        claude: status.claudeCode,
        pi: status.pi,
        antigravity: status.antigravity
      };
      const readiness = components[subcommand]
        ? status.aiClients?.[subcommand]
        : undefined;
      if (!components[subcommand])
        throw new Error(`Unable to check the ${subcommand} integration.`);
      const result = {
        client: subcommand,
        readiness: readiness ?? null,
        ...(options.includeStatus ? { status } : {}),
        ...evaluateAiClientReadiness(readiness)
      };
      if (wantsJson) printJson(stdout, result);
      else stdout.write(`${result.message}\n`);
      return result.ok ? 0 : 1;
    }

    if (command === "repair" && subcommand) {
      const result =
        subcommand === "codex"
          ? await connectAfter("codex", () => repairCodex())
          : subcommand === "claude"
            ? await connectAfter("claude", () => setupClaudeIntegration())
            : subcommand === "pi"
              ? await connectAfter("pi", () => setupPiIntegration())
              : null;
      if (!result)
        throw new Error("repair client must be codex, claude, or pi.");
      if (wantsJson) printJson(stdout, result);
      else
        stdout.write(
          `${result.ok ? "AI Client integration repaired." : (result.error ?? "AI Client integration repair failed.")}\n`
        );
      return result.ok ? 0 : 1;
    }

    if (command === "remove" && subcommand) {
      if (
        subcommand !== "codex" &&
        subcommand !== "claude" &&
        subcommand !== "pi"
      )
        throw new Error("remove client must be codex, claude, or pi.");
      // Disconnect first: capture stops even if removal fails or is cut short.
      const result = disconnectAiClientThenRemove({
        client: subcommand,
        koedHome: koedHome(),
        remove: () =>
          subcommand === "codex"
            ? removeCodexIntegrationFn()
            : subcommand === "claude"
              ? removeClaudeIntegration()
              : removePiIntegration()
      });
      if (wantsJson) printJson(stdout, result);
      else
        stdout.write(
          `${result.ok ? "AI Client integration removed." : (result.error ?? "AI Client integration removal failed.")}\n`
        );
      return result.ok ? 0 : 1;
    }

    throw new Error("Unknown AI Client integration operation.");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (wantsJson) printJson(stdout, { ok: false, error: message });
    else stderr.write(`${message}\n`);
    return 1;
  }
};
