import { historyChannel } from "./history-channel.js";
import { performanceChannel } from "./performance-protocol.js";
import { LocalApiRateLimitError } from "../local-api-errors.js";
import { EventEmitter } from "node:events";
import {
  COLLABORATION_CONTRACT_VERSION,
  PERSONAL_DESKTOP_CONTRACT_VERSION,
  collaborationSafeErrorMessages,
  personalDesktopResultSchema
} from "@koed-labs/shared";
import type {
  ManagedProjectDesktopHandler,
  PersonalMemoryDesktopHandler
} from "../koed-server/manager.js";
import { describe, expect, it, vi } from "vitest";
import {
  invokeChannel,
  registerDesktopCommandHandlers,
  scopeDesktopWindowIpc
} from "./commands.js";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { accelerationChannel } from "./acceleration-protocol.js";
import { defaultPresentationPreferences } from "./presentation-preferences-protocol.js";
import {
  presentationPreferencesGetChannel,
  presentationPreferencesSetChannel,
  clipboardWriteChannel,
  collaborationCommandChannel,
  hardwareAccelerationGetChannel,
  hardwareAccelerationSetChannel,
  launchAtStartupGetChannel,
  launchAtStartupSetChannel,
  isDesktopCommandName,
  managedConversationCommandChannel,
  managedProjectCommandChannel,
  personalDevicePairingLinkConsumeChannel,
  personalDevicePairingProgressChannel,
  personalMemoryCommandChannel,
  setupCommandChannel,
  setupProgressEventChannel,
  themePreferenceGetChannel,
  themePreferenceSetChannel
} from "./protocol.js";

const requestId = "768ae5ae-fcbe-4e17-9d83-14a97d5f92a6";
const pairingLink =
  "http://192.168.1.20:3310/pair/11111111-2222-4333-8444-555555555555#token=abcdefghijklmnopqrstuvwxyzABCDEFGH123456789";

const renderer = (url = "koed://app/") => {
  const sender = new EventEmitter() as EventEmitter & {
    id: number;
    mainFrame: { url: string };
    isDestroyed: () => boolean;
    send: ReturnType<typeof vi.fn>;
  };
  sender.id = 7;
  sender.mainFrame = { url };
  sender.isDestroyed = () => false;
  sender.send = vi.fn();
  return { sender, senderFrame: sender.mainFrame };
};

it("scopes privileged commands to the main window even on the same origin", () => {
  const main = renderer() as unknown as IpcMainInvokeEvent;
  const overlay = renderer(
    "koed://app/#floating-kin"
  ) as unknown as IpcMainInvokeEvent;
  let invoke!: (event: IpcMainInvokeEvent) => unknown;
  let current: WebContents | null = main.sender;
  const scoped = scopeDesktopWindowIpc(
    {
      handle: (_channel, callback) => {
        invoke = callback;
      }
    },
    () => current
  );
  scoped.handle("example", () => "accepted");
  expect(() => invoke(overlay)).toThrow("Untrusted");
  expect(invoke(main)).toBe("accepted");
  current = null;
  expect(() => invoke(main)).toThrow("Untrusted");
});

describe("desktop IPC command registry", () => {
  const register = () => {
    const registered = new Map<string, (...args: any[]) => Promise<unknown>>();
    const collaboration = vi.fn(
      (
        ...invocation: [
          args?: Record<string, unknown>,
          context?: { signal: AbortSignal }
        ]
      ) => {
        void invocation;
        return {
          contractVersion: COLLABORATION_CONTRACT_VERSION,
          requestId,
          command: "collaboration.load",
          ok: false,
          error: {
            code: "offline",
            userMessage: collaborationSafeErrorMessages.offline,
            retryable: true,
            retryAfterMs: null
          }
        };
      }
    );
    const personalMemoryImplementation: PersonalMemoryDesktopHandler = async (
      request
    ) =>
      personalDesktopResultSchema.parse({
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: request.operation,
        ok: true,
        data:
          request.operation === "personal.projects.list" ||
          request.operation === "personal.projects.metadata.list"
            ? { projects: [] }
            : request.operation === "personal.events.load_page"
              ? { events: [] }
              : { projectId: null }
      });
    const personalMemory = vi.fn(personalMemoryImplementation);
    const managedConversation = vi.fn(async (request: any) => {
      if (request.operation === "start") {
        return {
          operation: "start" as const,
          status: "ready" as const,
          executionId: "execution-1",
          conversation: {
            executionId: "execution-1",
            projectId: request.projectId,
            capturedSessionId: "captured-1",
            threadId: "thread-1"
          }
        };
      }
      throw new Error("Unexpected Managed Conversation request.");
    });
    const managedProject = vi.fn<ManagedProjectDesktopHandler>(async () => {
      throw new Error("Unexpected managed Project request.");
    });
    const setupInspect = vi.fn(async () => ({ state: "ready" }));
    const setupRun = vi.fn(async (_args, context) => {
      context.emitSetupProgress({ state: "running" });
      return { state: "complete" };
    });
    const writeClipboard = vi.fn();
    const consumePendingPersonalDevicePairingLink = vi
      .fn()
      .mockReturnValue(pairingLink);
    const selectProjectDirectory = vi.fn(async () => ({
      localProjectId: "project-1"
    }));
    let themePreference: "light" | "dark" | "system" = "system";
    const getThemePreference = vi.fn(() => themePreference);
    const setThemePreference = vi.fn(
      (preference: "light" | "dark" | "system") => {
        themePreference = preference;
        return { preference, resolvedDark: preference === "dark" };
      }
    );
    let presentation = { ...defaultPresentationPreferences };
    const getPresentationPreferences = vi.fn(() => presentation);
    const setPresentationPreferences = vi.fn(
      (value: Partial<typeof presentation>) => {
        presentation = { ...presentation, ...value };
        return presentation;
      }
    );
    let hardwareAccelerationEnabled = true;
    const history = {
      confirm: vi.fn(async () => {}),
      inspect: vi.fn(async () => ({ snapshot: null, operation: null })),
      apply: vi.fn(async () => ({ snapshot: null, operation: null }))
    };
    const performance = {
      inspect: vi.fn(async () => ({ snapshot: null, operation: null })),
      apply: vi.fn(async () => ({ snapshot: null, operation: null }))
    };
    const acceleration = {
      previewSwitch: vi.fn(),
      inspect: vi.fn(async () => ({ snapshot: null, operation: null })),
      apply: vi.fn(async () => ({ snapshot: null, operation: null })),
      cancel: vi.fn(async () => ({ snapshot: null, operation: null }))
    };
    const getHardwareAcceleration = vi.fn(async () => ({
      enabled: hardwareAccelerationEnabled,
      managedByEnvironment: false
    }));
    const setHardwareAcceleration = vi.fn(async (enabled: boolean) => {
      hardwareAccelerationEnabled = enabled;
      return { enabled, managedByEnvironment: false };
    });
    let launchAtStartupEnabled = false;
    const getLaunchAtStartup = vi.fn(async () => ({
      enabled: launchAtStartupEnabled,
      status: launchAtStartupEnabled
        ? ("enabled" as const)
        : ("disabled" as const),
      supported: true
    }));
    const setLaunchAtStartup = vi.fn(async (enabled: boolean) => {
      launchAtStartupEnabled = enabled;
      return {
        enabled,
        status: enabled ? ("enabled" as const) : ("disabled" as const),
        supported: true
      };
    });
    const mutatingHandlers = Object.fromEntries(
      [
        "setup_codex",
        "repair_codex",
        "remove_codex",
        "setup_pi",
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
        "repair_pi",
        "remove_pi",
        "setup_claude",
        "repair_claude",
        "remove_claude"
      ].map((command) => [command, vi.fn(async () => ({ ok: true }))])
    );
    const checkHandlers = Object.fromEntries(
      ["check_codex", "check_pi", "check_antigravity", "check_claude"].map(
        (command) => [command, vi.fn(async () => ({ ok: true }))]
      )
    );
    registerDesktopCommandHandlers(
      {
        handle: (channel, handler) => {
          registered.set(
            channel,
            handler as (...args: any[]) => Promise<unknown>
          );
        }
      },
      {
        status: (
          args?: Record<string, unknown>,
          context?: {
            emitPersonalDevicePairingProgress: (value: unknown) => void;
          }
        ) => {
          if (args?.emitPairing) {
            context?.emitPersonalDevicePairingProgress({
              contractVersion: 2,
              requestId: "11111111-2222-4333-8444-555555555555",
              state: "connecting"
            });
          }
          return {
            ok: true,
            value: args?.value
          };
        },
        collaboration,
        setup_inspect: setupInspect,
        setup_run: setupRun,
        ...mutatingHandlers,
        ...checkHandlers
      } as never,
      {
        allowedRendererOrigins: new Set(["koed://app"]),
        personalMemory,
        managedConversation: managedConversation as never,
        managedProject: managedProject as never,
        managedPreview: {
          attach: vi.fn(),
          setBounds: vi.fn(),
          reload: vi.fn(),
          detach: vi.fn(),
          detachSender: vi.fn(),
          close: vi.fn()
        },
        consumePendingPersonalDevicePairingLink,
        writeClipboard,
        getThemePreference,
        setThemePreference,
        getPresentationPreferences,
        setPresentationPreferences,
        getHardwareAcceleration,
        acceleration,
        performance,
        history,
        setHardwareAcceleration,
        getLaunchAtStartup,
        setLaunchAtStartup,
        selectProjectDirectory
      }
    );
    return {
      registered,
      collaboration,
      managedConversation,
      managedProject,
      personalMemory,
      setupInspect,
      setupRun,
      consumePendingPersonalDevicePairingLink,
      writeClipboard,
      getThemePreference,
      setThemePreference,
      getHardwareAcceleration,
      acceleration,
      performance,
      history,
      setHardwareAcceleration,
      getLaunchAtStartup,
      setLaunchAtStartup,
      selectProjectDirectory,
      mutatingHandlers,
      checkHandlers
    };
  };

  it("isolates window preferences from inference and rejects untrusted or malformed writes", async () => {
    const { registered, setHardwareAcceleration } = register();
    const get = registered.get(presentationPreferencesGetChannel)!;
    const set = registered.get(presentationPreferencesSetChannel)!;
    expect(await get(renderer())).toEqual(defaultPresentationPreferences);
    expect(
      await set(renderer(), { graphicsAcceleration: false, showMenuBar: false })
    ).toEqual({
      ...defaultPresentationPreferences,
      graphicsAcceleration: false,
      showMenuBar: false
    });
    expect(
      await set(renderer(), {
        graphicsAcceleration: false,
        showMenuBar: true,
        floatingKin: true
      })
    ).toEqual({
      graphicsAcceleration: false,
      showMenuBar: true,
      floatingKin: true,
      kinResolution: "max"
    });
    expect(await set(renderer(), { kinResolution: "classic" })).toEqual({
      graphicsAcceleration: false,
      showMenuBar: true,
      floatingKin: true,
      kinResolution: "classic"
    });
    expect(await set(renderer(), { showMenuBar: false })).toMatchObject({
      showMenuBar: false,
      kinResolution: "classic"
    });
    for (const patch of [
      {},
      { kinResolution: 96 },
      { kinResolution: "ultra" },
      { showMenuBar: true, kinResolution: undefined }
    ])
      expect(() => set(renderer(), patch)).toThrow("Invalid");
    expect(() =>
      set(renderer(), {
        graphicsAcceleration: false,
        showMenuBar: true,
        floatingKin: "true"
      })
    ).toThrow("Invalid");
    expect(setHardwareAcceleration).not.toHaveBeenCalled();
    expect(() =>
      set(renderer("https://example.com"), {
        graphicsAcceleration: false,
        showMenuBar: false
      })
    ).toThrow("Untrusted");
    expect(() =>
      set(renderer(), {
        graphicsAcceleration: false,
        showMenuBar: false,
        backend: true
      })
    ).toThrow("Invalid");
    expect(() =>
      set(renderer(), { graphicsAcceleration: "false", showMenuBar: true })
    ).toThrow("Invalid");
  });

  it("opens Project selection without accepting renderer filesystem authority", async () => {
    const { registered, selectProjectDirectory } = register();
    const invoke = registered.get(invokeChannel)!;

    await expect(
      invoke(renderer(), "select_project_directory")
    ).resolves.toEqual({ localProjectId: "project-1" });
    expect(selectProjectDirectory).toHaveBeenCalledOnce();
    await expect(
      invoke(renderer(), "select_project_directory", { path: "/tmp/unsafe" })
    ).rejects.toThrow("takes no arguments");
    await expect(
      invoke(renderer("https://attacker.example/"), "select_project_directory")
    ).rejects.toThrow("Untrusted Desktop IPC sender");
  });

  it("consumes retained pairing links only for the trusted main frame", async () => {
    const { registered, consumePendingPersonalDevicePairingLink } = register();
    const invoke = registered.get(personalDevicePairingLinkConsumeChannel)!;

    await expect(invoke(renderer(), pairingLink)).resolves.toBe(pairingLink);
    expect(consumePendingPersonalDevicePairingLink).toHaveBeenCalledWith(
      pairingLink
    );
    await expect(
      invoke(renderer("https://attacker.example/"), pairingLink)
    ).rejects.toThrow("Untrusted Desktop IPC sender");
    await expect(invoke(renderer(), { url: "expected-link" })).rejects.toThrow(
      "Invalid pending pairing link acknowledgement"
    );
  });

  it("isolates setup behind its trusted channel and forwards progress", async () => {
    const { registered, setupInspect, setupRun } = register();
    const invoke = registered.get(setupCommandChannel)!;
    const event = renderer();

    await expect(invoke(event, "inspect")).resolves.toEqual({
      state: "ready"
    });
    expect(setupInspect).toHaveBeenCalledOnce();

    await expect(invoke(event, "run")).resolves.toEqual({
      state: "complete"
    });
    expect(setupRun).toHaveBeenCalledWith(
      { operatorConsented: true },
      expect.objectContaining({ ownerId: "7" })
    );
    expect(event.sender.send).toHaveBeenCalledWith(setupProgressEventChannel, {
      state: "running"
    });
    await expect(
      invoke(renderer("https://attacker.example/"), "run")
    ).rejects.toThrow("Untrusted Desktop IPC sender");
    await expect(invoke(renderer(), "invalid")).rejects.toThrow(
      "Unsupported Desktop setup operation"
    );
    const choice = {
      preference: "cpu",
      installCuda: false,
      expectedRevision: "a".repeat(64)
    };
    await invoke(event, "run", choice);
    expect(setupRun).toHaveBeenLastCalledWith(
      { operatorConsented: true, acceleration: choice },
      expect.any(Object)
    );
    await expect(invoke(event, "inspect", choice)).rejects.toThrow(
      "Inspection cannot change"
    );
    await invoke(event, "run", undefined, {
      acknowledgeOperatorProcessing: true
    });
    expect(setupRun).toHaveBeenLastCalledWith(
      { operatorConsented: true, acknowledgeOperatorProcessing: true },
      expect.any(Object)
    );
    await expect(
      invoke(event, "run", undefined, { acknowledgeOperatorProcessing: false })
    ).rejects.toThrow();
    await expect(
      invoke(event, "run", undefined, { overrideOperator: true })
    ).rejects.toThrow();
    await expect(
      invoke(event, "run", { ...choice, preference: "cuda" })
    ).rejects.toThrow();
    await expect(
      invoke(event, "run", { ...choice, capability: {} })
    ).rejects.toThrow();
  });

  it("allows only known legacy commands from the trusted main frame", async () => {
    const { registered } = register();
    const invoke = registered.get(invokeChannel)!;
    const event = renderer();
    await expect(invoke(event, "status", { value: 42 })).resolves.toEqual({
      ok: true,
      value: 42
    });
    await expect(invoke(event, "missing", {})).rejects.toThrow(
      "Unsupported Desktop command"
    );
    expect(isDesktopCommandName("reveal_local_project")).toBe(true);
    expect(isDesktopCommandName("open_path")).toBe(false);
    expect(isDesktopCommandName("team_read")).toBe(false);
    expect(isDesktopCommandName("explorer_credential")).toBe(false);
    expect(isDesktopCommandName("personal_sync_pairing_approve")).toBe(false);
    await expect(invoke(event, "team_read", {})).rejects.toThrow(
      "Unsupported Desktop command"
    );
    await expect(
      invoke(event, "personal_sync_pairing_approve", {})
    ).rejects.toThrow("Unsupported Desktop command");
    await expect(invoke(event, "collaboration", {})).rejects.toThrow(
      "strict collaboration command channel"
    );
  });

  it("rejects every mutating AI Client command without explicit consent", async () => {
    const { registered, mutatingHandlers, checkHandlers } = register();
    const invoke = registered.get(invokeChannel)!;
    const mutationCommands = Object.keys(mutatingHandlers);
    for (const command of mutationCommands) {
      await expect(invoke(renderer(), command, undefined)).rejects.toThrow(
        "Operator consent is required"
      );
      await expect(
        invoke(renderer(), command, { operatorConsented: false })
      ).rejects.toThrow("Operator consent is required");
      expect(mutatingHandlers[command]).not.toHaveBeenCalled();
    }
    for (const command of Object.keys(checkHandlers)) {
      await expect(invoke(renderer(), command)).resolves.toEqual({ ok: true });
      expect(checkHandlers[command]).toHaveBeenCalledOnce();
    }
  });

  it("correlates validated pairing progress to the invoking renderer", async () => {
    const { registered } = register();
    const invoke = registered.get(invokeChannel)!;
    const event = renderer();

    await expect(
      invoke(event, "status", { emitPairing: true })
    ).resolves.toMatchObject({ ok: true });
    expect(event.sender.send).toHaveBeenCalledWith(
      personalDevicePairingProgressChannel,
      {
        contractVersion: 2,
        requestId: "11111111-2222-4333-8444-555555555555",
        state: "connecting"
      }
    );
  });

  it("validates exact Personal Memory requests and results", async () => {
    const { registered, personalMemory } = register();
    const invoke = registered.get(personalMemoryCommandChannel)!;
    const request = {
      contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
      operation: "personal.projects.list",
      input: {}
    };
    await expect(invoke(renderer(), request)).resolves.toMatchObject({
      operation: "personal.projects.list",
      ok: true,
      data: { projects: [] }
    });
    expect(personalMemory).toHaveBeenCalledWith(request);
    await expect(
      invoke(renderer(), {
        ...request,
        input: { authorization: "Bearer raw-token" }
      })
    ).rejects.toThrow();
    await expect(
      invoke(renderer("https://attacker.example/"), request)
    ).rejects.toThrow("Untrusted Desktop IPC sender");
  });

  it("validates Managed Conversation IPC without exposing execution authority", async () => {
    const { registered, managedConversation } = register();
    const invoke = registered.get(managedConversationCommandChannel)!;
    await expect(
      invoke(renderer(), {
        operation: "start",
        projectId: "project-1",
        aiClientDriverId: "codex",
        aiClientInstanceId: "codex.default",
        model: "gpt-test",
        reasoningEffort: "low",
        permissionMode: "full_access",
        runnerKind: "local_device",
        idempotencyKey: "start-1"
      })
    ).resolves.toEqual({
      operation: "start",
      status: "ready",
      executionId: "execution-1",
      conversation: {
        executionId: "execution-1",
        projectId: "project-1",
        capturedSessionId: "captured-1",
        threadId: "thread-1"
      }
    });
    expect(managedConversation).toHaveBeenCalledWith({
      operation: "start",
      projectId: "project-1",
      contextKind: "project",
      aiClientDriverId: "codex",
      aiClientInstanceId: "codex.default",
      model: "gpt-test",
      reasoningEffort: "low",
      permissionMode: "full_access",
      runnerKind: "local_device",
      idempotencyKey: "start-1"
    });
    await expect(
      invoke(renderer(), {
        operation: "start",
        projectId: "project-1",
        aiClientDriverId: "codex",
        aiClientInstanceId: "codex.default",
        model: "gpt-test",
        reasoningEffort: "low",
        permissionMode: "full_access",
        runnerKind: "local_device",
        idempotencyKey: "start-1",
        cwd: "/private/project"
      })
    ).rejects.toThrow("unexpected fields");
    await expect(
      invoke(renderer("https://attacker.example/"), {
        operation: "start",
        projectId: "project-1",
        aiClientDriverId: "codex",
        aiClientInstanceId: "codex.default",
        model: "gpt-test",
        reasoningEffort: "low",
        permissionMode: "full_access",
        runnerKind: "local_device",
        idempotencyKey: "start-1"
      })
    ).rejects.toThrow("Untrusted Desktop IPC sender");
    managedConversation.mockRejectedValueOnce(
      new Error("failed at /private/managed/codex-home")
    );
    const failedStart = invoke(renderer(), {
      operation: "start",
      projectId: "project-1",
      aiClientDriverId: "codex",
      aiClientInstanceId: "codex.default",
      model: "gpt-test",
      reasoningEffort: "low",
      permissionMode: "full_access",
      runnerKind: "local_device",
      idempotencyKey: "start-1"
    });
    await expect(failedStart).rejects.toThrow("Koed could not start");
    await expect(failedStart).rejects.not.toThrow("/private/managed");
  });

  it("preserves safe rate-limit retry guidance across managed Conversation IPC", async () => {
    const { registered, managedConversation } = register();
    managedConversation.mockRejectedValueOnce(new LocalApiRateLimitError(30));
    await expect(
      registered.get(managedConversationCommandChannel)!(renderer(), {
        operation: "draft_read",
        projectId: "project-1",
        capturedSessionId: "session-1",
        threadId: "thread-1"
      })
    ).rejects.toThrow("Koed is busy. Try again in 30 seconds.");
  });

  it("validates and correlates managed Project IPC for trusted renderers", async () => {
    const { registered, managedProject } = register();
    const invoke = registered.get(managedProjectCommandChannel)!;
    const executionId = "768ae5ae-fcbe-4e17-9d83-14a97d5f92a6";
    const request = {
      requestId: "5a1f3c7c-72f2-49c1-9c83-d8e81e5c57ec",
      executionId,
      operation: "terminal_list" as const
    };
    managedProject.mockResolvedValueOnce({
      ...request,
      terminals: []
    });

    await expect(invoke(renderer(), request)).resolves.toEqual({
      ...request,
      terminals: []
    });
    expect(managedProject).toHaveBeenCalledWith(
      request,
      expect.objectContaining({ ownerId: "7", signal: expect.any(AbortSignal) })
    );
    await expect(
      invoke(renderer("https://attacker.example/"), request)
    ).rejects.toThrow("Untrusted Desktop IPC sender");
    await expect(
      invoke(renderer(), { ...request, authorization: "Koed-Desktop secret" })
    ).rejects.toThrow();

    managedProject.mockResolvedValueOnce({
      ...request,
      requestId: "11111111-1111-4111-8111-111111111111",
      terminals: []
    });
    await expect(invoke(renderer(), request)).rejects.toThrow(
      "Invalid managed Project operation correlation"
    );
  });

  it("writes bounded text to the native clipboard for trusted renderers", async () => {
    const { registered, writeClipboard } = register();
    const invoke = registered.get(clipboardWriteChannel)!;
    await expect(
      invoke(renderer(), "invitation link")
    ).resolves.toBeUndefined();
    expect(writeClipboard).toHaveBeenCalledWith("invitation link");
    await expect(
      invoke(renderer("https://attacker.example/"), "stolen")
    ).rejects.toThrow("Untrusted Desktop IPC sender");
    await expect(invoke(renderer(), { value: "not text" })).rejects.toThrow(
      "Invalid Desktop clipboard value"
    );
    await expect(invoke(renderer(), "x".repeat(32_769))).rejects.toThrow(
      "Invalid Desktop clipboard value"
    );
  });

  it("propagates asynchronous clipboard failures", async () => {
    const { registered, writeClipboard } = register();
    writeClipboard.mockRejectedValueOnce(new Error("clipboard unavailable"));
    await expect(
      registered.get(clipboardWriteChannel)!(renderer(), "text")
    ).rejects.toThrow("clipboard unavailable");
  });

  it("gets and sets only a bounded theme preference for trusted renderers", async () => {
    const { registered, getThemePreference, setThemePreference } = register();
    const get = registered.get(themePreferenceGetChannel)!;
    const set = registered.get(themePreferenceSetChannel)!;
    await expect(get(renderer())).resolves.toBe("system");
    await expect(set(renderer(), "dark")).resolves.toEqual({
      preference: "dark",
      resolvedDark: true
    });
    expect(getThemePreference).toHaveBeenCalledOnce();
    expect(setThemePreference).toHaveBeenCalledWith("dark");
    await expect(set(renderer(), "midnight")).rejects.toThrow(
      "Invalid Desktop theme preference"
    );
    await expect(
      set(renderer("https://attacker.example/"), "light")
    ).rejects.toThrow("Untrusted Desktop IPC sender");
  });

  it("restricts history changes to trusted senders and exact, bounded choices", async () => {
    const { registered, history } = register();
    const invoke = registered.get(historyChannel)!;
    const choice = {
      lookbackDays: 45,
      expectedRuntimeEpoch: "one",
      expectedRevision: "a".repeat(64)
    };
    await expect(
      invoke(renderer("https://foreign.invalid"), {
        operation: "apply",
        choice
      })
    ).rejects.toThrow("Untrusted");
    const frame = renderer();
    frame.senderFrame = { url: "koed://app/" };
    await expect(invoke(frame, { operation: "inspect" })).rejects.toThrow(
      "Untrusted"
    );
    for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER, "90", null])
      await expect(
        invoke(renderer(), {
          operation: "apply",
          choice: { ...choice, lookbackDays: invalid }
        })
      ).rejects.toThrow();
    await expect(
      invoke(renderer(), {
        operation: "apply",
        choice: { ...choice, path: "other" }
      })
    ).rejects.toThrow();
    expect(history.apply).not.toHaveBeenCalled();
    await invoke(renderer(), { operation: "inspect" });
    expect(history.inspect).toHaveBeenCalledOnce();
    await invoke(renderer(), { operation: "apply", choice });
    expect(history.apply).toHaveBeenCalledWith(choice);
    const confirmation = {
      expectedRevision: choice.expectedRevision,
      expectedRuntimeEpoch: choice.expectedRuntimeEpoch
    };
    await expect(
      invoke(renderer("https://foreign.invalid"), {
        operation: "confirm",
        choice: confirmation
      })
    ).rejects.toThrow("Untrusted");
    await expect(
      invoke(renderer(), { operation: "confirm", choice })
    ).rejects.toThrow();
    expect(history.confirm).not.toHaveBeenCalled();
    await invoke(renderer(), { operation: "confirm", choice: confirmation });
    expect(history.confirm).toHaveBeenCalledWith(confirmation);
  });
  it("validates performance choices and restricts them to trusted top-level renderers", async () => {
    const { registered, performance } = register();
    const invoke = registered.get(performanceChannel)!;
    const choice = {
      profile: "low",
      overrides: { embeddingThreads: 3 },
      expectedRevision: "a".repeat(64)
    };
    await expect(
      invoke(renderer("https://foreign.invalid"), {
        operation: "apply",
        choice
      })
    ).rejects.toThrow("Untrusted");
    const subframe = renderer();
    subframe.senderFrame = { url: "koed://app/" };
    await expect(
      invoke(subframe, { operation: "apply", choice })
    ).rejects.toThrow("Untrusted");
    for (const bad of [
      { ...choice, overrides: { backgroundNice: 20 } },
      { ...choice, overrides: { embeddingThreads: 0 } },
      { ...choice, overrides: { transcriptPollMs: 60001 } },
      { ...choice, extra: true }
    ])
      await expect(
        invoke(renderer(), { operation: "apply", choice: bad })
      ).rejects.toThrow();
    expect(performance.apply).not.toHaveBeenCalled();
    await invoke(renderer(), { operation: "apply", choice });
    expect(performance.apply).toHaveBeenCalledWith(choice);
  });

  it("validates processing choices and rejects untrusted acceleration IPC", async () => {
    const { registered, acceleration } = register();
    const invoke = registered.get(accelerationChannel)!;
    const choice = {
      preference: "cpu",
      installCuda: false,
      expectedRevision: "a".repeat(64)
    };
    await expect(
      invoke(renderer("https://foreign.invalid"), {
        operation: "apply",
        choice
      })
    ).rejects.toThrow("Untrusted");
    const subframe = renderer();
    subframe.senderFrame = { url: "koed://app/" };
    await expect(
      invoke(subframe, { operation: "apply", choice })
    ).rejects.toThrow("Untrusted");
    await expect(
      invoke(renderer(), {
        operation: "apply",
        choice: { ...choice, preference: "cuda" }
      })
    ).rejects.toThrow();
    await expect(
      invoke(renderer(), {
        operation: "apply",
        choice: { ...choice, capability: {} }
      })
    ).rejects.toThrow();
    expect(acceleration.apply).not.toHaveBeenCalled();
    await invoke(renderer(), { operation: "apply", choice });
    expect(acceleration.apply).toHaveBeenCalledWith(choice);
    const review = {
      operation: "preview-switch",
      target: "gguf-metal",
      expectedRevision: choice.expectedRevision,
      runtimeEpoch: "stopped"
    };
    await expect(invoke(subframe, review)).rejects.toThrow("Untrusted");
    await expect(
      invoke(renderer(), { ...review, target: "unknown" })
    ).rejects.toThrow();
    await expect(
      invoke(renderer(), { ...review, planId: "a".repeat(64) })
    ).rejects.toThrow();
    expect(acceleration.previewSwitch).not.toHaveBeenCalled();
    await invoke(renderer(), review);
    expect(acceleration.previewSwitch).toHaveBeenCalledWith(
      "gguf-metal",
      choice.expectedRevision,
      "stopped"
    );
  });

  it("gets and sets hardware acceleration only for trusted renderers", async () => {
    const { registered, getHardwareAcceleration, setHardwareAcceleration } =
      register();
    const get = registered.get(hardwareAccelerationGetChannel)!;
    const set = registered.get(hardwareAccelerationSetChannel)!;

    await expect(get(renderer())).resolves.toEqual({
      enabled: true,
      managedByEnvironment: false
    });
    await expect(set(renderer(), false)).resolves.toEqual({
      enabled: false,
      managedByEnvironment: false
    });
    expect(getHardwareAcceleration).toHaveBeenCalledOnce();
    expect(setHardwareAcceleration).toHaveBeenCalledWith(false);
    await expect(set(renderer(), "cuda")).rejects.toThrow(
      "Invalid hardware acceleration preference"
    );
    await expect(get(renderer("https://attacker.example/"))).rejects.toThrow(
      "Untrusted Desktop IPC sender"
    );
  });

  it("gets and sets launch at startup only for trusted renderers", async () => {
    const { registered, getLaunchAtStartup, setLaunchAtStartup } = register();
    const get = registered.get(launchAtStartupGetChannel)!;
    const set = registered.get(launchAtStartupSetChannel)!;

    await expect(get(renderer())).resolves.toEqual({
      enabled: false,
      status: "disabled",
      supported: true
    });
    await expect(set(renderer(), true)).resolves.toEqual({
      enabled: true,
      status: "enabled",
      supported: true
    });
    expect(getLaunchAtStartup).toHaveBeenCalledOnce();
    expect(setLaunchAtStartup).toHaveBeenCalledWith(true);
    await expect(set(renderer(), "yes")).rejects.toThrow(
      "Invalid launch-at-startup preference"
    );
    await expect(get(renderer("https://attacker.example/"))).rejects.toThrow(
      "Untrusted Desktop IPC sender"
    );
  });

  it("rejects untrusted, missing, malformed, and non-main-frame senders", async () => {
    const { registered } = register();
    const invoke = registered.get(invokeChannel)!;
    await expect(
      invoke(renderer("https://attacker.example/"), "status", {})
    ).rejects.toThrow("Untrusted Desktop IPC sender");
    await expect(
      invoke({ sender: renderer().sender, senderFrame: null }, "status", {})
    ).rejects.toThrow("Untrusted Desktop IPC sender");
    await expect(invoke(renderer("not a url"), "status", {})).rejects.toThrow(
      "Untrusted Desktop IPC sender"
    );
    const childFrame = renderer();
    await expect(
      invoke(
        { ...childFrame, senderFrame: { url: "koed://app/child" } },
        "status",
        {}
      )
    ).rejects.toThrow("Untrusted Desktop IPC sender");
  });

  it("validates collaboration commands and correlated results", async () => {
    const { registered, collaboration } = register();
    const invoke = registered.get(collaborationCommandChannel)!;
    const event = renderer();
    const command = {
      contractVersion: COLLABORATION_CONTRACT_VERSION,
      requestId,
      command: "collaboration.load",
      input: {}
    };

    await expect(invoke(event, command)).resolves.toMatchObject({
      requestId,
      command: "collaboration.load",
      ok: false
    });
    expect(collaboration).toHaveBeenCalledOnce();
    await expect(
      invoke(event, { ...command, unexpected: true })
    ).rejects.toThrow();

    collaboration.mockReturnValueOnce({
      contractVersion: COLLABORATION_CONTRACT_VERSION,
      requestId: "5a1f3c7c-72f2-49c1-9c83-d8e81e5c57ec",
      command: "collaboration.load",
      ok: false,
      error: {
        code: "offline",
        userMessage: collaborationSafeErrorMessages.offline,
        retryable: true,
        retryAfterMs: null
      }
    } as never);
    await expect(invoke(event, command)).rejects.toThrow(
      "Invalid collaboration command correlation"
    );
  });

  it("aborts the sender-scoped collaboration context on teardown", async () => {
    const { registered, collaboration } = register();
    const invoke = registered.get(collaborationCommandChannel)!;
    const event = renderer();
    await invoke(event, {
      contractVersion: COLLABORATION_CONTRACT_VERSION,
      requestId,
      command: "collaboration.load",
      input: {}
    });
    const context = collaboration.mock.calls[0]?.[1] as {
      signal: AbortSignal;
    };
    expect(context.signal.aborted).toBe(false);
    event.sender.emit("destroyed");
    expect(context.signal.aborted).toBe(true);
  });
});
