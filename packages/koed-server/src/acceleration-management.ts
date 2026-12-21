import {
  availableSwitchTargets,
  previewEmbeddingSwitch,
  type SwitchTarget
} from "./embedding-switch.js";
import { previewMlxTransition } from "./mlx-migration.js";
import { z } from "zod";
import { resolveKoedRuntimeOwner } from "./app-runtime.js";
import {
  createAccelerationInspector,
  resolveAccelerationEnvironment
} from "./acceleration-inspection.js";
import { resolveKoedServerConfig, writeKoedServerConfig } from "./config.js";
import { resolveDesktopRuntimeOwner } from "./desktop-runtime-capability.js";
import { withStoppedRuntime } from "./generation-lifecycle.js";
import {
  createAccelerationInstaller,
  accelerationInstallSchema
} from "./acceleration-installation.js";

export const accelerationSaveSchema = z
  .object({
    preference: z.enum(["auto", "cpu"]),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .strict();

export function createAccelerationManagement(
  options: Parameters<typeof createAccelerationInspector>[0]
) {
  const inspector = createAccelerationInspector(options);
  // Routine status polling must not start standalone PostgreSQL. A manual
  // recheck or lifecycle change refreshes the preview. Install always rechecks.
  let menu: { key: string; targets: SwitchTarget[] } | undefined;
  let preview:
    | { key: string; value: ReturnType<typeof previewMlxTransition> }
    | undefined;
  const owner = options.capability
    ? resolveDesktopRuntimeOwner(options.capability, options.paths.koedHome)
    : resolveKoedRuntimeOwner();
  return {
    ...createAccelerationInstaller(
      {
        ...options,
        environment: () => resolveAccelerationEnvironment(options)
      },
      inspector
    ),
    async previewSwitch(target: SwitchTarget) {
      return previewEmbeddingSwitch(
        options.paths,
        resolveAccelerationEnvironment(options),
        owner,
        target,
        { desktopReview: true }
      );
    },
    async inspect(refresh = false) {
      const snapshot = await inspector.inspect(refresh);
      const key = snapshot.revision + ":" + snapshot.runtimeEpoch;
      // Reading a selection verifies the native payload. Cache only the menu
      // during status polling. Review and installation recheck independently.
      if (refresh || menu?.key !== key) {
        menu = {
          key,
          targets:
            !snapshot.readOnlyReason &&
            snapshot.model.present &&
            snapshot.model.runtimeKind
              ? availableSwitchTargets(
                  options.paths,
                  snapshot.hardware.backend === "metal" &&
                    snapshot.hardware.state === "available"
                )
              : []
        };
      }
      const { targets } = menu;
      if (targets.length) snapshot.switchTargets = targets;
      if (
        !targets.length &&
        snapshot.hardware.backend === "metal" &&
        snapshot.hardware.state === "available" &&
        snapshot.model.runtimeKind === "llama-server" &&
        snapshot.model.present &&
        !snapshot.readOnlyReason
      ) {
        if (refresh || preview?.key !== key)
          preview = {
            key,
            value: previewMlxTransition(
              options.paths,
              resolveAccelerationEnvironment(options),
              owner
            )
          };
        snapshot.mlxTransition = await preview.value;
      } else {
        preview = undefined;
      }
      return snapshot;
    },
    async save(input: unknown) {
      const choice = accelerationSaveSchema.parse(input);
      return withStoppedRuntime(options.paths, owner, async () => {
        const current = await inspector.inspect(true);
        if (current.readOnlyReason) throw new Error(current.readOnlyReason);
        if (current.revision !== choice.expectedRevision)
          throw new Error(
            "Processing configuration changed. Check again before applying your choice."
          );
        if (
          choice.preference === "cpu" &&
          current.model.runtimeKind === "swift-mlx"
        )
          throw new Error(
            "CPU requires llama-server, GGUF and a compatible index. The current MLX installation was kept."
          );
        if (choice.preference === "auto" && current.preference !== "auto") {
          if (current.hardware.state !== "available")
            throw new Error(current.hardware.reason);
          if (
            current.hardware.backend === "cuda" &&
            !["installed", "outdated"].includes(current.cuda.state)
          )
            throw new Error(
              "Install a compatible CUDA add-on before enabling GPU processing."
            );
        }
        const config = resolveKoedServerConfig(
          options.paths,
          {},
          { strict: true }
        );
        writeKoedServerConfig(options.paths, {
          ...config,
          hardwareAcceleration: choice.preference
        });
        inspector.invalidate();
        return inspector.inspect();
      });
    }
  };
}

const requestSchema = z.discriminatedUnion("action", [
  z
    .object({
      type: z.literal("koed.desktop.acceleration.request"),
      nonce: z.string(),
      requestId: z.string().uuid(),
      action: z.literal("inspect"),
      refresh: z.boolean()
    })
    .strict(),
  z
    .object({
      type: z.literal("koed.desktop.acceleration.request"),
      nonce: z.string(),
      requestId: z.string().uuid(),
      action: z.literal("save"),
      ...accelerationSaveSchema.shape
    })
    .strict(),
  z
    .object({
      type: z.literal("koed.desktop.acceleration.request"),
      nonce: z.string(),
      requestId: z.string().uuid(),
      action: z.literal("preview-switch"),
      target: z.enum(["mlx-metal", "gguf-metal", "gguf-cpu"])
    })
    .strict(),
  z
    .object({
      type: z.literal("koed.desktop.acceleration.request"),
      nonce: z.string(),
      requestId: z.string().uuid(),
      action: z.literal("runtime-status")
    })
    .strict(),
  z
    .object({
      type: z.literal("koed.desktop.acceleration.request"),
      nonce: z.string(),
      requestId: z.string().uuid(),
      action: z.literal("install"),
      ...accelerationInstallSchema.shape
    })
    .strict(),
  z
    .object({
      type: z.literal("koed.desktop.acceleration.request"),
      nonce: z.string(),
      requestId: z.string().uuid(),
      action: z.literal("cancel"),
      targetRequestId: z.string().uuid()
    })
    .strict()
]);

export function createDesktopAccelerationRpcHandler(options: {
  manager: ReturnType<typeof createAccelerationManagement>;
  nonce: string;
  send: (message: Record<string, unknown>) => void;
}) {
  const installs = new Map<string, AbortController>();
  const pending = new Map<string, Promise<unknown>>();
  let closing = false;
  const send = (message: Record<string, unknown>) => {
    if (!closing) options.send(message);
  };
  const handle = (message: unknown): boolean => {
    if (closing) return false;
    const parsed = requestSchema.safeParse(message);
    if (!parsed.success || parsed.data.nonce !== options.nonce) return false;
    const request = parsed.data;
    // A duplicate cannot replace the cancellation target or settle the original
    // request with a different response while its work is still running.
    if (pending.has(request.requestId)) return true;
    const response = {
      type: "koed.desktop.acceleration.response",
      nonce: options.nonce,
      requestId: request.requestId,
      action: request.action
    };
    let task: Promise<unknown>;
    if (request.action === "install") {
      const controller = new AbortController();
      installs.set(request.requestId, controller);
      task = options.manager
        .install(
          {
            mode: request.mode,
            expectedRevision: request.expectedRevision,
            ...(request.confirmEmbeddingSwitch
              ? { confirmEmbeddingSwitch: request.confirmEmbeddingSwitch }
              : {}),
            ...(request.confirmMlxSwitch
              ? { confirmMlxSwitch: request.confirmMlxSwitch }
              : {})
          },
          controller.signal,
          (progress) =>
            send({
              ...response,
              type: "koed.desktop.acceleration.progress",
              progress
            })
        )
        .finally(() => installs.delete(request.requestId));
    } else if (request.action === "preview-switch") {
      task = options.manager.previewSwitch(request.target);
    } else if (request.action === "cancel") {
      installs.get(request.targetRequestId)?.abort();
      task = Promise.resolve({
        cancelled: installs.has(request.targetRequestId)
      });
    } else if (request.action === "runtime-status") {
      task = Promise.resolve(options.manager.runtimeStatus());
    } else
      task =
        request.action === "inspect"
          ? options.manager.inspect(request.refresh)
          : options.manager.save({
              preference: request.preference,
              expectedRevision: request.expectedRevision
            });
    pending.set(request.requestId, task);
    void task
      .then(
        (result) => send({ ...response, result }),
        (error: unknown) =>
          send({
            ...response,
            error:
              error instanceof Error
                ? error.message
                : "Acceleration operation failed."
          })
      )
      .finally(() => pending.delete(request.requestId));
    return true;
  };
  return Object.assign(handle, {
    async close() {
      closing = true;
      for (const controller of installs.values()) controller.abort();
      await Promise.allSettled(pending.values());
    }
  });
}
