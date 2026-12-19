import {
  performanceChannel,
  performanceRequestSchema
} from "./performance-protocol.js";
import {
  historyChannel,
  type DesktopHistoryBridge
} from "./history-channel.js";
import { historyChoiceSchema } from "@koed-labs/server";
import type { DesktopPerformanceApi } from "@koed-labs/server";
import {
  presentationPreferencesGetChannel,
  presentationPreferencesSetChannel
} from "./protocol.js";
import {
  kinResolutions,
  type PresentationPreferences
} from "./presentation-preferences-protocol.js";
import type { DesktopAccelerationApi } from "@koed-labs/server";
import {
  accelerationChannel,
  accelerationChoiceSchema,
  accelerationRequestSchema
} from "./acceleration-protocol.js";
import { LocalApiRateLimitError } from "../local-api-errors.js";
import {
  v1StateChannel,
  v1StateRequestSchema,
  v1StateResponseSchema,
  type V1StateRequest,
  type V1StateResponse
} from "./v1-state-protocol.js";
import {
  collaborationCommandResultSchema,
  collaborationRendererCommandSchema,
  collaborationRendererEventSchema,
  personalDesktopRequestSchema,
  personalDesktopResultSchema
} from "@koed-labs/shared";
import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import { z } from "zod";
import type {
  DesktopCommandContext,
  DesktopCommandHandler,
  LocalAiClientDesktopHandler,
  PersonalMemoryDesktopHandler
} from "../koed-server/manager.js";
import type {
  DesktopLaunchAtStartupState,
  DesktopSetupSnapshot
} from "../types.js";
import {
  collaborationCommandChannel,
  collaborationEventChannel,
  clipboardWriteChannel,
  localAiClientCommandChannel,
  desktopRendererOrigin,
  isDesktopCommandName,
  managedConversationCommandChannel,
  managedProjectCommandChannel,
  managedProjectEventChannel,
  personalDevicePairingProgressChannel,
  personalDevicePairingLinkConsumeChannel,
  personalMemoryCommandChannel,
  setupCommandChannel,
  setupProgressEventChannel,
  themePreferenceGetChannel,
  themePreferenceSetChannel,
  hardwareAccelerationGetChannel,
  hardwareAccelerationSetChannel,
  launchAtStartupGetChannel,
  launchAtStartupSetChannel,
  type DesktopCommandName
} from "./protocol.js";
import {
  parseManagedConversationRequest,
  parseManagedConversationResult,
  type ManagedConversationRequest,
  type ManagedConversationResult
} from "./managed-conversation-protocol.js";
import { parsePersonalDevicePairingProgress } from "./personal-device-pairing-protocol.js";
import type { DesktopThemePreference } from "../window/theme-preference.js";
import type { ManagedPreviewController } from "../window/managed-preview-controller.js";
import { parsePersonalDevicePairingLink } from "../personal-device-pairing-link.js";
import {
  localAiClientCommandSchema,
  localAiClientResponseSchema
} from "./local-ai-client-protocol.js";
import {
  managedProjectEventSchema,
  managedProjectRequestSchema,
  managedProjectResultSchema,
  type ManagedProjectRequest,
  type ManagedProjectResult
} from "./managed-project-protocol.js";

const setupRunOptionsSchema = z
  .object({ acknowledgeOperatorProcessing: z.literal(true).optional() })
  .strict();

const presentationPreferencesPatchSchema = z
  .strictObject({
    graphicsAcceleration: z.boolean(),
    showMenuBar: z.boolean(),
    floatingKin: z.boolean(),
    kinResolution: z.enum(kinResolutions)
  })
  .partial()
  .refine((patch) => {
    const values = Object.values(patch);
    return values.length > 0 && values.every((value) => value !== undefined);
  });

export const invokeChannel = "koed:invoke";

export const scopeDesktopWindowIpc = (
  ipc: Pick<IpcMain, "handle">,
  getWebContents: () => WebContents | null
): Pick<IpcMain, "handle"> => ({
  handle(channel, handler) {
    ipc.handle(channel, (event, ...args) => {
      if (event.sender !== getWebContents())
        throw new Error("Untrusted Desktop IPC sender.");
      return handler(event, ...args);
    });
  }
});

const trustedSender = (
  event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
  allowedRendererOrigins: ReadonlySet<string>
): boolean => {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
    return false;
  }
  try {
    return allowedRendererOrigins.has(
      desktopRendererOrigin(event.senderFrame.url)
    );
  } catch {
    return false;
  }
};

const senderContexts = new WeakMap<
  WebContents,
  { controller: AbortController; context: DesktopCommandContext }
>();

const profileMutationCommands = new Set([
  "setup_codex",
  "repair_codex",
  "remove_codex",
  "setup_pi",
  "repair_pi",
  "remove_pi",
  "enable_grok_build_history",
  "disable_grok_build_history",
  "setup_grok_build",
  "repair_grok_build",
  "remove_grok_build",
  "setup_antigravity",
  "repair_antigravity",
  "remove_antigravity",
  "enable_antigravity_history",
  "disable_antigravity_history",
  "enable_antigravity_memory_profile",
  "disable_antigravity_memory_profile",
  "setup_claude",
  "repair_claude",
  "remove_claude"
]);

const contextForSender = (sender: WebContents): DesktopCommandContext => {
  const current = senderContexts.get(sender);
  if (current) return current.context;
  const controller = new AbortController();
  const context: DesktopCommandContext = {
    ownerId: String(sender.id),
    signal: controller.signal,
    emitCollaborationEvent: (value) => {
      const event = collaborationRendererEventSchema.parse(value);
      if (!sender.isDestroyed()) sender.send(collaborationEventChannel, event);
    },
    emitPersonalDevicePairingProgress: (value) => {
      const progress = parsePersonalDevicePairingProgress(value);
      if (!sender.isDestroyed()) {
        sender.send(personalDevicePairingProgressChannel, progress);
      }
    },
    emitSetupProgress: (snapshot: DesktopSetupSnapshot) => {
      if (!sender.isDestroyed()) {
        sender.send(setupProgressEventChannel, snapshot);
      }
    },
    emitManagedProjectEvent: (value) => {
      const event = managedProjectEventSchema.parse(value);
      if (!sender.isDestroyed()) {
        sender.send(managedProjectEventChannel, event);
      }
    }
  };
  senderContexts.set(sender, { controller, context });
  sender.once("destroyed", () => {
    controller.abort();
    senderContexts.delete(sender);
  });
  return context;
};

export const registerDesktopCommandHandlers = (
  ipcMain: Pick<IpcMain, "handle">,
  handlers: Record<DesktopCommandName, DesktopCommandHandler>,
  options: {
    allowedRendererOrigins: ReadonlySet<string>;
    v1State?: (request: V1StateRequest) => Promise<V1StateResponse>;
    localAiClients?: LocalAiClientDesktopHandler;
    personalMemory: PersonalMemoryDesktopHandler;
    managedConversation: (
      request: ManagedConversationRequest
    ) => Promise<ManagedConversationResult>;
    managedProject: (
      request: ManagedProjectRequest,
      context?: DesktopCommandContext
    ) => Promise<ManagedProjectResult>;
    managedPreview: ManagedPreviewController;
    consumePendingPersonalDevicePairingLink: (
      expectedLink?: string
    ) => string | null;
    writeClipboard: (value: string) => Promise<void>;
    getThemePreference: () => DesktopThemePreference;
    setThemePreference: (preference: DesktopThemePreference) => {
      preference: DesktopThemePreference;
      resolvedDark: boolean;
    };
    acceleration?: DesktopAccelerationApi;
    performance?: DesktopPerformanceApi;
    history?: DesktopHistoryBridge;
    getHardwareAcceleration?: () => Promise<{
      enabled: boolean;
      managedByEnvironment: boolean;
    }>;
    setHardwareAcceleration?: (enabled: boolean) => Promise<{
      enabled: boolean;
      managedByEnvironment: boolean;
    }>;
    getLaunchAtStartup: () => Promise<DesktopLaunchAtStartupState>;
    setLaunchAtStartup: (
      enabled: boolean
    ) => Promise<DesktopLaunchAtStartupState>;
    getPresentationPreferences?: () => PresentationPreferences;
    setPresentationPreferences?: (
      value: Partial<PresentationPreferences>
    ) => PresentationPreferences;
    selectProjectDirectory?: () => Promise<unknown>;
  }
): void => {
  ipcMain.handle(
    invokeChannel,
    async (event, command: unknown, args?: Record<string, unknown>) => {
      if (!trustedSender(event, options.allowedRendererOrigins)) {
        throw new Error("Untrusted Desktop IPC sender.");
      }
      if (!isDesktopCommandName(command)) {
        throw new Error("Unsupported Desktop command.");
      }
      if (command === "collaboration") {
        throw new Error("Use the strict collaboration command channel.");
      }
      if (command === "select_project_directory") {
        if (args && Object.keys(args).length > 0) {
          throw new Error("Project directory selection takes no arguments.");
        }
        if (!options.selectProjectDirectory) {
          throw new Error("Project directory selection is unavailable.");
        }
        return await options.selectProjectDirectory();
      }
      if (
        profileMutationCommands.has(command) &&
        args?.operatorConsented !== true
      ) {
        throw new Error(
          "Operator consent is required before changing an AI Client profile."
        );
      }
      const handler = handlers[command];
      return await handler(args, contextForSender(event.sender));
    }
  );

  ipcMain.handle(
    setupCommandChannel,
    async (event, operation: unknown, choice: unknown, runOptions: unknown) => {
      if (!trustedSender(event, options.allowedRendererOrigins)) {
        throw new Error("Untrusted Desktop IPC sender.");
      }
      if (operation !== "inspect" && operation !== "run") {
        throw new Error("Unsupported Desktop setup operation.");
      }
      const handler =
        operation === "inspect" ? handlers.setup_inspect : handlers.setup_run;
      const acceleration =
        choice === undefined
          ? undefined
          : accelerationChoiceSchema.parse(choice);
      if (operation === "inspect" && acceleration)
        throw new Error("Inspection cannot change processing.");
      const acknowledgeOperatorProcessing =
        runOptions === undefined
          ? false
          : setupRunOptionsSchema.parse(runOptions)
              .acknowledgeOperatorProcessing === true;
      return await handler(
        operation === "run"
          ? {
              operatorConsented: true,
              ...(acceleration ? { acceleration } : {}),
              ...(acknowledgeOperatorProcessing
                ? { acknowledgeOperatorProcessing: true }
                : {})
            }
          : undefined,
        contextForSender(event.sender)
      );
    }
  );

  ipcMain.handle(collaborationCommandChannel, async (event, value: unknown) => {
    if (!trustedSender(event, options.allowedRendererOrigins)) {
      throw new Error("Untrusted Desktop IPC sender.");
    }
    const command = collaborationRendererCommandSchema.parse(value);
    const result = await handlers.collaboration(
      command as unknown as Record<string, unknown>,
      contextForSender(event.sender)
    );
    const parsed = collaborationCommandResultSchema.parse(result);
    if (
      parsed.requestId !== command.requestId ||
      parsed.command !== command.command
    ) {
      throw new Error("Invalid collaboration command correlation.");
    }
    return parsed;
  });

  ipcMain.handle(clipboardWriteChannel, async (event, value: unknown) => {
    if (!trustedSender(event, options.allowedRendererOrigins)) {
      throw new Error("Untrusted Desktop IPC sender.");
    }
    if (
      typeof value !== "string" ||
      Buffer.byteLength(value, "utf8") > 32_768
    ) {
      throw new Error("Invalid Desktop clipboard value.");
    }
    await options.writeClipboard(value);
  });

  ipcMain.handle(themePreferenceGetChannel, async (event) => {
    if (!trustedSender(event, options.allowedRendererOrigins)) {
      throw new Error("Untrusted Desktop IPC sender.");
    }
    return options.getThemePreference();
  });

  ipcMain.handle(presentationPreferencesGetChannel, (event) => {
    if (!trustedSender(event, options.allowedRendererOrigins))
      throw new Error("Untrusted Desktop IPC sender.");
    if (!options.getPresentationPreferences)
      throw new Error("Presentation settings are unavailable.");
    return options.getPresentationPreferences();
  });
  ipcMain.handle(presentationPreferencesSetChannel, (event, value: unknown) => {
    if (!trustedSender(event, options.allowedRendererOrigins))
      throw new Error("Untrusted Desktop IPC sender.");
    const patch = presentationPreferencesPatchSchema.safeParse(value);
    if (!patch.success) throw new Error("Invalid presentation preferences.");
    if (!options.setPresentationPreferences)
      throw new Error("Presentation settings are unavailable.");
    return options.setPresentationPreferences(patch.data);
  });
  ipcMain.handle(themePreferenceSetChannel, async (event, value: unknown) => {
    if (!trustedSender(event, options.allowedRendererOrigins)) {
      throw new Error("Untrusted Desktop IPC sender.");
    }
    if (value !== "light" && value !== "dark" && value !== "system") {
      throw new Error("Invalid Desktop theme preference.");
    }
    return options.setThemePreference(value);
  });

  const historyRequest = z.discriminatedUnion("operation", [
    z
      .object({
        operation: z.literal("confirm"),
        choice: historyChoiceSchema.pick({
          expectedRevision: true,
          expectedRuntimeEpoch: true
        })
      })
      .strict(),
    z.object({ operation: z.literal("inspect") }).strict(),
    z
      .object({ operation: z.literal("apply"), choice: historyChoiceSchema })
      .strict()
  ]);
  ipcMain.handle(historyChannel, async (event, value: unknown) => {
    if (!trustedSender(event, options.allowedRendererOrigins))
      throw new Error("Untrusted Desktop IPC sender.");
    const request = historyRequest.parse(value);
    if (!options.history) throw new Error("History settings are unavailable.");
    if (request.operation === "confirm")
      return options.history.confirm(request.choice);
    return request.operation === "inspect"
      ? options.history.inspect()
      : options.history.apply(request.choice);
  });
  ipcMain.handle(performanceChannel, async (event, value: unknown) => {
    if (!trustedSender(event, options.allowedRendererOrigins))
      throw new Error("Untrusted Desktop IPC sender.");
    const request = performanceRequestSchema.parse(value);
    if (!options.performance)
      throw new Error("Performance settings are unavailable.");
    return request.operation === "inspect"
      ? options.performance.inspect()
      : options.performance.apply(request.choice);
  });
  ipcMain.handle(accelerationChannel, async (event, value: unknown) => {
    if (!trustedSender(event, options.allowedRendererOrigins))
      throw new Error("Untrusted Desktop IPC sender.");
    const request = accelerationRequestSchema.parse(value);
    if (!options.acceleration)
      throw new Error("Local AI acceleration is unavailable.");
    if (request.operation === "inspect")
      return options.acceleration.inspect(request.refresh);
    if (request.operation === "preview-switch") {
      if (!options.acceleration.previewSwitch)
        throw new Error("Runtime review is unavailable.");
      return options.acceleration.previewSwitch(
        request.target,
        request.expectedRevision,
        request.runtimeEpoch
      );
    }
    if (request.operation === "cancel")
      return options.acceleration.cancel(request.operationId);
    return options.acceleration.apply(request.choice);
  });

  ipcMain.handle(hardwareAccelerationGetChannel, async (event) => {
    if (!trustedSender(event, options.allowedRendererOrigins)) {
      throw new Error("Untrusted Desktop IPC sender.");
    }
    if (!options.getHardwareAcceleration) {
      throw new Error("Hardware acceleration settings are unavailable.");
    }
    return options.getHardwareAcceleration();
  });

  ipcMain.handle(
    hardwareAccelerationSetChannel,
    async (event, value: unknown) => {
      if (!trustedSender(event, options.allowedRendererOrigins)) {
        throw new Error("Untrusted Desktop IPC sender.");
      }
      if (typeof value !== "boolean") {
        throw new Error("Invalid hardware acceleration preference.");
      }
      if (!options.setHardwareAcceleration) {
        throw new Error("Hardware acceleration settings are unavailable.");
      }
      return options.setHardwareAcceleration(value);
    }
  );

  ipcMain.handle(launchAtStartupGetChannel, async (event) => {
    if (!trustedSender(event, options.allowedRendererOrigins)) {
      throw new Error("Untrusted Desktop IPC sender.");
    }
    return options.getLaunchAtStartup();
  });

  ipcMain.handle(launchAtStartupSetChannel, async (event, value: unknown) => {
    if (!trustedSender(event, options.allowedRendererOrigins)) {
      throw new Error("Untrusted Desktop IPC sender.");
    }
    if (typeof value !== "boolean") {
      throw new Error("Invalid launch-at-startup preference.");
    }
    return options.setLaunchAtStartup(value);
  });

  ipcMain.handle(
    personalDevicePairingLinkConsumeChannel,
    async (event, expectedLink: unknown) => {
      if (!trustedSender(event, options.allowedRendererOrigins)) {
        throw new Error("Untrusted Desktop IPC sender.");
      }
      if (expectedLink !== undefined && typeof expectedLink !== "string") {
        throw new Error("Invalid pending pairing link acknowledgement.");
      }
      if (expectedLink !== undefined) {
        parsePersonalDevicePairingLink(expectedLink);
      }
      return options.consumePendingPersonalDevicePairingLink(expectedLink);
    }
  );

  ipcMain.handle(localAiClientCommandChannel, async (event, value: unknown) => {
    if (!trustedSender(event, options.allowedRendererOrigins)) {
      throw new Error("Untrusted Desktop IPC sender.");
    }
    const request = localAiClientCommandSchema.parse(value);
    if (!options.localAiClients) {
      throw new Error("Local AI Client settings are unavailable.");
    }
    const response = localAiClientResponseSchema.parse(
      await options.localAiClients(request)
    );
    if (response.operation !== request.operation) {
      throw new Error("Invalid Local AI Client operation correlation.");
    }
    return response;
  });

  ipcMain.handle(
    personalMemoryCommandChannel,
    async (event, value: unknown) => {
      if (!trustedSender(event, options.allowedRendererOrigins)) {
        throw new Error("Untrusted Desktop IPC sender.");
      }
      const request = personalDesktopRequestSchema.parse(value);
      const result = personalDesktopResultSchema.parse(
        await options.personalMemory(request)
      );
      if (result.operation !== request.operation) {
        throw new Error("Invalid Personal Memory operation correlation.");
      }
      return result;
    }
  );

  ipcMain.handle(
    managedConversationCommandChannel,
    async (event, value: unknown) => {
      if (!trustedSender(event, options.allowedRendererOrigins)) {
        throw new Error("Untrusted Desktop IPC sender.");
      }
      const request = parseManagedConversationRequest(value);
      let rawResult: ManagedConversationResult;
      try {
        rawResult = await options.managedConversation(request);
      } catch (error) {
        if (error instanceof LocalApiRateLimitError) throw error;
        const messages: Record<ManagedConversationResult["operation"], string> =
          {
            launch_options:
              "Koed could not load managed Conversation launch options.",
            start: "Koed could not start the managed AI Client Conversation.",
            inspect:
              "Koed could not inspect the managed AI Client Conversation.",
            resume:
              "Koed could not confirm the managed AI Client Conversation.",
            send: "Koed could not submit the prompt to the managed AI Client Conversation.",
            draft_read: "Koed could not restore the local Conversation draft.",
            draft_write: "Koed could not save the local Conversation draft.",
            draft_delete: "Koed could not remove the local Conversation draft.",
            recovery_read:
              "Koed could not restore pending managed Conversations.",
            recovery_write:
              "Koed could not save pending managed Conversations.",
            recovery_delete:
              "Koed could not remove pending managed Conversations.",
            targets: "Koed could not load Personal Devices.",
            usage: "Koed could not load managed Conversation usage.",
            runtime: "Koed could not load managed Conversation activity.",
            runtime_respond:
              "Koed could not answer the managed Conversation request.",
            interrupt: "Koed could not interrupt the active Codex turn.",
            stop: "Koed could not stop the managed Conversation.",
            transfer_status:
              "Koed could not load the managed Conversation transfer status.",
            handoff: "Koed could not move the managed Conversation.",
            fork: "Koed could not fork the managed Conversation.",
            command_discovery:
              "Koed could not discover managed Conversation commands.",
            control_action:
              "Koed could not dispatch the managed Conversation control action."
          };
        // IPC errors deliberately omit causes that can contain private provider diagnostics.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(messages[request.operation]);
      }
      const result = parseManagedConversationResult(rawResult);
      if (result.operation !== request.operation) {
        throw new Error("Invalid Managed Conversation operation correlation.");
      }
      return result;
    }
  );

  ipcMain.handle(v1StateChannel, async (event, value) => {
    if (!trustedSender(event, options.allowedRendererOrigins)) {
      throw new Error("Untrusted Desktop IPC sender.");
    }
    if (!options.v1State) throw new Error("V1 state is unavailable.");
    const request = v1StateRequestSchema.parse(value);
    return v1StateResponseSchema.parse(await options.v1State(request));
  });

  ipcMain.handle(managedProjectCommandChannel, async (event, value) => {
    if (!trustedSender(event, options.allowedRendererOrigins)) {
      throw new Error("Untrusted Desktop IPC sender.");
    }
    const request = managedProjectRequestSchema.parse(value);
    const context = contextForSender(event.sender);
    const result = managedProjectResultSchema.parse(
      await options.managedProject(request, {
        ...context,
        managedPreview: {
          attach: (input) =>
            options.managedPreview.attach(
              event.sender,
              input,
              (workspaceEvent) =>
                context.emitManagedProjectEvent?.(workspaceEvent)
            ),
          setBounds: (input) =>
            options.managedPreview.setBounds(
              event.sender,
              input.surfaceId,
              input.bounds
            ),
          reload: (surfaceId) =>
            options.managedPreview.reload(event.sender, surfaceId),
          detach: (surfaceId) =>
            options.managedPreview.detach(event.sender, surfaceId)
        }
      })
    );
    if (
      result.requestId !== request.requestId ||
      result.executionId !== request.executionId ||
      result.operation !== request.operation
    ) {
      throw new Error("Invalid managed Project operation correlation.");
    }
    return result;
  });
};
