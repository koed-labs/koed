import type { AiClientConnectionId } from "@koed-labs/shared/ai-client-connections";
import {
  connectAiClientAfterSetup,
  verifyAiClientIntegration
} from "./ai-client-authorization.js";
import { setupClaude } from "./claude-setup.js";
import { setupPi } from "./pi-setup.js";
import { manageGrokBuild } from "./grok-build-product.js";
import { setupAntigravityProduct } from "./antigravity-integration.js";
import {
  changeAntigravityPreference,
  type AntigravityPreferenceAction
} from "./antigravity-preferences.js";
import { persistDoctorVerification } from "./cli-service-output.js";
import {
  resolveDesktopRuntimeOwner,
  type DesktopRuntimeCapability
} from "./desktop-runtime-capability.js";
import { resolveKoedServerPaths } from "./paths.js";
import {
  observeRuntimeLifecycle,
  runtimeOwnedBy
} from "./runtime-lifecycle.js";
import {
  collectKoedServerDoctor,
  collectKoedServerStartupStatus,
  collectKoedServerStatus
} from "./status.js";
import { repairCodexIntegration, setupCore, setupCodex } from "./setup.js";

export const createDesktopStatusRpcHandler = (options: {
  nonce: string;
  capability: DesktopRuntimeCapability;
  environment: NodeJS.ProcessEnv;
  send: (message: Record<string, unknown>) => void;
}): ((message: unknown) => boolean) => {
  const dependencies = { desktopRuntimeCapability: options.capability };
  const setupOptions = { ...dependencies, environment: options.environment };
  const clientEnvironment = (onboarding: boolean) =>
    onboarding
      ? { ...options.environment, KOED_ONBOARDING_DEFER_HISTORY: "1" }
      : options.environment;
  const grokBuild = (
    operation: "setup" | "repair",
    installation: "cli" | "desktop" | "both",
    deferHistory: boolean
  ) =>
    manageGrokBuild(
      operation,
      installation === "both" ? ["cli", "desktop"] : [installation],
      clientEnvironment(deferHistory),
      options.capability
    );
  const antigravityPreference = (action: AntigravityPreferenceAction) =>
    Promise.resolve().then(() =>
      changeAntigravityPreference(
        resolveKoedServerPaths(options.environment).koedHome,
        action,
        options.environment
      )
    );
  // Setup and repair connect the AI Client only once verified for this
  // KOED_HOME; status checks never connect one.
  const connect = <R extends { ok: boolean; koedHome: string }>(
    deferHistory: boolean,
    client: AiClientConnectionId,
    run: () => Promise<R>
  ) =>
    connectAiClientAfterSetup({
      client,
      deferHistory,
      antigravityUnified: client === "antigravity" ? true : undefined,
      koedHome: resolveKoedServerPaths(options.environment).koedHome,
      run,
      verify: (koedHome) =>
        verifyAiClientIntegration(
          client,
          koedHome,
          options.environment,
          collectKoedServerStatus,
          dependencies
        )
    });
  const actions = {
    status: (startup: boolean) =>
      startup
        ? collectKoedServerStartupStatus(options.environment, dependencies)
        : collectKoedServerStatus(options.environment, dependencies),
    doctor: async () => {
      const doctor = await collectKoedServerDoctor(
        options.environment,
        dependencies
      );
      persistDoctorVerification(
        resolveKoedServerPaths(options.environment),
        doctor
      );
      return doctor;
    },
    // Ownership is judged with the verified capability, never by API health.
    lifecycle: () => {
      const paths = resolveKoedServerPaths(options.environment);
      const observation = observeRuntimeLifecycle(paths);
      return Promise.resolve({
        ...observation,
        owned: runtimeOwnedBy(
          observation,
          resolveDesktopRuntimeOwner(options.capability, paths.koedHome)
        )
      });
    },
    "setup-core": () => setupCore(setupOptions),
    "setup-grok-build-both": (_startup: boolean, defer: boolean) =>
      grokBuild("setup", "both", defer),
    "repair-grok-build-both": (_startup: boolean, defer: boolean) =>
      grokBuild("repair", "both", defer),
    "setup-grok-build-cli": (_startup: boolean, defer: boolean) =>
      grokBuild("setup", "cli", defer),
    "repair-grok-build-cli": (_startup: boolean, defer: boolean) =>
      grokBuild("repair", "cli", defer),
    "setup-grok-build-desktop": (_startup: boolean, defer: boolean) =>
      grokBuild("setup", "desktop", defer),
    "repair-grok-build-desktop": (_startup: boolean, defer: boolean) =>
      grokBuild("repair", "desktop", defer),
    "setup-codex": (_startup: boolean, deferHistory: boolean) =>
      connect(deferHistory, "codex", () =>
        setupCodex({
          ...dependencies,
          environment: clientEnvironment(deferHistory)
        })
      ),
    "repair-codex": (_startup: boolean, deferHistory: boolean) =>
      connect(deferHistory, "codex", () =>
        repairCodexIntegration({
          ...dependencies,
          environment: clientEnvironment(deferHistory)
        })
      ),
    "setup-claude": (_startup: boolean, deferHistory: boolean) =>
      connect(deferHistory, "claude", () =>
        setupClaude(options.environment, undefined, {
          ...dependencies,
          desktopConsent: {}
        })
      ),
    "repair-claude": (
      _startup: boolean,
      deferHistory: boolean,
      replaceMcpEntryNamed?: string
    ) =>
      connect(deferHistory, "claude", () =>
        setupClaude(options.environment, undefined, {
          ...dependencies,
          desktopConsent: { replaceMcpEntryNamed }
        })
      ),
    "setup-pi": (_startup: boolean, deferHistory: boolean) =>
      connect(deferHistory, "pi", () =>
        setupPi(clientEnvironment(deferHistory), undefined, dependencies)
      ),
    "repair-pi": (_startup: boolean, deferHistory: boolean) =>
      connect(deferHistory, "pi", () =>
        setupPi(clientEnvironment(deferHistory), undefined, dependencies)
      ),
    "setup-antigravity": (_startup: boolean, deferHistory: boolean) =>
      connect(deferHistory, "antigravity", () =>
        setupAntigravityProduct(options.environment, options.capability)
      ),
    "repair-antigravity": (_startup: boolean, deferHistory: boolean) =>
      connect(deferHistory, "antigravity", () =>
        setupAntigravityProduct(options.environment, options.capability, {
          replaceKoedIntegration: true
        })
      ),
    "enable-antigravity-history": () =>
      antigravityPreference("enable-antigravity-history"),
    "disable-antigravity-history": () =>
      antigravityPreference("disable-antigravity-history"),
    "enable-antigravity-memory-profile": () =>
      antigravityPreference("enable-antigravity-memory-profile"),
    "disable-antigravity-memory-profile": () =>
      antigravityPreference("disable-antigravity-memory-profile")
  };
  return (message) => {
    if (!message || typeof message !== "object" || Array.isArray(message))
      return false;
    const item = message as Record<string, unknown>;
    if (
      item.type !== "koed.desktop.status.request" ||
      item.nonce !== options.nonce ||
      typeof item.requestId !== "string" ||
      !/^[a-f0-9-]{36}$/.test(item.requestId) ||
      typeof item.action !== "string" ||
      !Object.hasOwn(actions, item.action) ||
      typeof item.startup !== "boolean" ||
      (item.deferHistory !== undefined &&
        (item.deferHistory !== true ||
          !/^(setup|repair)-(codex|claude|pi|antigravity|grok-build-(cli|desktop|both))$/.test(
            item.action
          ))) ||
      (item.replaceMcpEntryNamed !== undefined &&
        (item.action !== "repair-claude" ||
          typeof item.replaceMcpEntryNamed !== "string" ||
          !item.replaceMcpEntryNamed.trim())) ||
      Object.keys(item).length !==
        5 +
          Number(item.deferHistory === true) +
          Number(item.replaceMcpEntryNamed !== undefined)
    )
      return false;
    const response = {
      type: "koed.desktop.status.response",
      nonce: options.nonce,
      requestId: item.requestId,
      action: item.action
    };
    void actions[item.action as keyof typeof actions](
      item.startup,
      item.deferHistory === true,
      item.replaceMcpEntryNamed
    ).then(
      (result) => options.send({ ...response, result }),
      (error: unknown) =>
        options.send({
          ...response,
          error: error instanceof Error ? error.message : String(error)
        })
    );
    return true;
  };
};
