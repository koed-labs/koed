import { z } from "zod";
import {
  resolveKoedAppRuntimeExecution,
  resolveKoedRuntimeOwner
} from "./app-runtime.js";
import { resolveKoedServerConfig } from "./config.js";
import {
  resolveDesktopRuntimeOwner,
  type DesktopRuntimeCapability
} from "./desktop-runtime-capability.js";
import { resolveEffectiveRuntimeConfig } from "./effective-runtime-config.js";
import { readCurrentRuntimeOwner } from "./generation-lifecycle.js";
import { isPackagedRuntimeMode } from "./runtime-artifact-source.js";
import { observeRuntimeLifecycle } from "./runtime-lifecycle.js";
import { isSettingsChoiceRejection } from "./runtime-settings-contract.js";
import type { KoedServerPaths } from "./paths.js";
export interface SettingsOptions {
  paths: KoedServerPaths;
  environment: () => NodeJS.ProcessEnv;
  capability?: DesktopRuntimeCapability;
}
export function createSettingsContext(
  options: SettingsOptions,
  section: "performance" | "history"
) {
  const { paths } = options;
  const owner = options.capability
    ? resolveDesktopRuntimeOwner(options.capability, paths.koedHome)
    : resolveKoedRuntimeOwner();
  const read = async () => {
    const requested = options.environment();
    const execution =
      options.capability || isPackagedRuntimeMode(requested)
        ? "packaged"
        : resolveKoedAppRuntimeExecution();
    const { environment } = resolveEffectiveRuntimeConfig(
      paths,
      requested,
      execution
    );
    const config = resolveKoedServerConfig(paths, environment, {
      strict: true
    });
    const lifecycle = observeRuntimeLifecycle(paths);
    const externalReason =
      config.runtimeMode === "external"
        ? section === "performance"
          ? "Performance is managed by the external runtime."
          : "History is managed by the external runtime."
        : null;
    let ownershipError: string | null = null;
    try {
      const current =
        lifecycle.state === "stopped"
          ? await readCurrentRuntimeOwner(paths)
          : lifecycle.owner;
      if (
        lifecycle.state === "unavailable" ||
        (lifecycle.state !== "stopped" && !current)
      )
        ownershipError = `Runtime ownership could not be verified. Check service status before changing ${section}.`;
      else if (
        current &&
        (current.kind !== owner.kind ||
          current.installationId !== owner.installationId)
      )
        ownershipError = `Another Koed installation owns this runtime. Change ${section} from that installation.`;
    } catch {
      ownershipError = `Runtime ownership could not be verified. Check service status before changing ${section}.`;
    }
    return {
      environment,
      config,
      lifecycle,
      readOnlyReason: ownershipError ?? externalReason,
      externallyManaged: externalReason !== null && !ownershipError
    };
  };
  return { read, owner };
}
export function createSettingsRpc(
  channel: "performance" | "history",
  choice: z.ZodObject,
  options: {
    manager: {
      inspect: () => Promise<unknown>;
      save: (input: unknown) => Promise<unknown>;
    };
    nonce: string;
    send: (value: Record<string, unknown>) => void;
  }
) {
  const envelope = {
    type: z.literal(`koed.desktop.${channel}.request`),
    nonce: z.string(),
    requestId: z.string().uuid()
  };
  const requestSchema = z.discriminatedUnion("action", [
    z.object({ ...envelope, action: z.literal("inspect") }).strict(),
    z
      .object({ ...envelope, ...choice.shape, action: z.literal("save") })
      .strict()
  ]);
  const pending = new Map<string, Promise<unknown>>();
  let closing = false;
  const handle = (value: unknown): boolean => {
    if (closing) return false;
    const parsed = requestSchema.safeParse(value);
    if (!parsed.success || parsed.data.nonce !== options.nonce) return false;
    const request = parsed.data;
    if (pending.has(request.requestId)) return true;
    const task =
      request.action === "inspect"
        ? options.manager.inspect()
        : options.manager.save(choice.strip().parse(request));
    pending.set(request.requestId, task);
    const response = {
      type: `koed.desktop.${channel}.response`,
      nonce: options.nonce,
      requestId: request.requestId,
      action: request.action
    };
    void task
      .then(
        (result) => {
          if (!closing) options.send({ ...response, result });
        },
        (error: unknown) => {
          if (!closing)
            options.send({
              ...response,
              error:
                error instanceof Error
                  ? error.message
                  : "Settings could not be saved.",
              ...(isSettingsChoiceRejection(error) && { rejected: true })
            });
        }
      )
      .finally(() => pending.delete(request.requestId));
    return true;
  };
  return Object.assign(handle, {
    async close() {
      closing = true;
      await Promise.allSettled(pending.values());
    }
  });
}
