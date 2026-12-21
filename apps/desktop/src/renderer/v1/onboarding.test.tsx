// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopSetupSnapshot, KoedServerStatus } from "../../types.js";
import { DesktopStatusStore } from "../services/desktop-commands.js";
import { V1Onboarding } from "./onboarding.js";
import { DEFAULT_AGENT_LOOK } from "./visual.js";
import { memoryModelFixture } from "./onboarding/memory-model.fixture.js";
import { stageIds } from "./onboarding/model.js";
import {
  accelerationApiFixture,
  accelerationSnapshot
} from "./acceleration.fixture.js";

vi.mock("./onboarding/LoadingKin.js", () => ({
  LoadingKin: (props: { sad: boolean }) => (
    <span data-testid="kin" data-sad={props.sad} />
  )
}));
vi.mock("./onboarding/OnboardingConfetti.js", () => ({
  OnboardingConfetti: () => <span data-testid="confetti" />
}));

function setupSnapshot(
  state: DesktopSetupSnapshot["state"] = "complete",
  runId = "inspect"
): DesktopSetupSnapshot {
  return {
    state,
    runId,
    sequence: 1,
    activeStage: null,
    error: null,
    stages: stageIds.map((id) => ({
      id,
      state: state === "complete" ? "complete" : "pending",
      message: "Needs setup",
      completedBytes: null,
      totalBytes: null
    }))
  };
}
function serverStatus(
  installed = ["codex", "claude", "pi"],
  ready: string[] = []
): KoedServerStatus {
  return {
    ok: true,
    generatedAt: "2026-11-02T12:00:00Z",
    api: { state: "healthy", url: "http://local" },
    lifecycle: { state: "running", message: "Running" },
    codex: { configured: ready.includes("codex") },
    claudeCode: { configured: ready.includes("claude") },
    pi: { configured: ready.includes("pi") },
    antigravity: {
      configured: ready.includes("antigravity"),
      detected: installed.includes("antigravity"),
      details: { version: installed.includes("antigravity") ? "1.5.23" : null }
    },
    antigravityApp: {
      configured: ready.includes("antigravity-app"),
      detected: installed.includes("antigravity-app"),
      state: ready.includes("antigravity-app") ? "healthy" : "not_configured",
      details: {
        captureConnected: ready.includes("antigravity-app"),
        version: installed.includes("antigravity-app") ? "2.28.0" : null
      }
    },
    aiClients: Object.fromEntries(
      ["codex", "claude", "pi", "antigravity"].map((id) => [
        id,
        {
          installed: {
            state: installed.includes(id) ? "healthy" : "not_configured"
          },
          version: installed.includes(id) ? "1.2.3" : null,
          profile: { state: ready.includes(id) ? "healthy" : "not_configured" },
          authentication: ready.includes(id) ? "authenticated" : "unknown",
          capabilities: [],
          snapshotState: "current"
        }
      ])
    )
  } as unknown as KoedServerStatus;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("desktop onboarding", () => {
  it.each(["services", "verification"] as const)(
    "offers explicit CPU recovery after GPU setup fails at %s",
    async (stage) => {
      const failed = setupSnapshot("failed");
      failed.activeStage = stage;
      failed.error = "GPU services did not become ready.";
      const f = await render({
        snapshot: failed,
        draft: {
          version: 2,
          step: "setup",
          processing: {
            preference: "auto",
            installCuda: true,
            expectedRevision: "a".repeat(64)
          }
        }
      });
      await f.click("Continue with CPU");
      expect(f.setup.run).toHaveBeenCalledWith({
        preference: "cpu",
        installCuda: false,
        expectedRevision: "a".repeat(64)
      });
    }
  );
  let container: HTMLDivElement;
  let root: Root;
  afterEach(async () => {
    if (root) await act(async () => root.unmount());
    container?.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  async function render(
    options: {
      snapshot?: DesktopSetupSnapshot;
      status?: KoedServerStatus;
      draft?: unknown;
      savedName?: string;
      strict?: boolean;
      memoryApi?: ReturnType<typeof memoryModelFixture>;
      antigravityProfileLoginCommand?: string;
      onAntigravityProfileCheck?: () => void;
      inspect?: () => Promise<DesktopSetupSnapshot>;
    } = {}
  ) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    let currentStatus = options.status ?? serverStatus();
    const listeners = new Set<(s: DesktopSetupSnapshot) => void>();
    const setup = {
      inspect: vi.fn(
        options.inspect ?? (async () => options.snapshot ?? setupSnapshot())
      ),
      run: vi.fn(async () => {
        const done = { ...setupSnapshot("complete", "run"), sequence: 10 };
        for (const listener of listeners) listener(done);
        return done;
      }),
      subscribe: vi.fn((listener: (s: DesktopSetupSnapshot) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      })
    };
    const invoke = vi.fn(
      async (
        command: string,
        args?: { installation?: string }
      ): Promise<unknown> => {
        if (command === "setup_grok_build" && currentStatus.grokBuild) {
          for (const entry of currentStatus.grokBuild.installations)
            if (
              args?.installation === "both" ||
              entry.installation === args?.installation
            ) {
              entry.configured = true;
              entry.connected = true;
            }
          return { ok: true };
        }
        if (command === "status") return currentStatus;
        if (command === "enable_antigravity_memory_profile")
          return {
            ok: true,
            loginCommand: options.antigravityProfileLoginCommand
          };
        if (command === "check_antigravity")
          options.onAntigravityProfileCheck?.();
        const id = command.split("_")[1]!;
        if (
          id === "antigravity" &&
          currentStatus.antigravityApp?.detected &&
          !currentStatus.antigravity?.detected
        ) {
          currentStatus = {
            ...currentStatus,
            antigravityApp: {
              detected: true,
              configured: true,
              state: "healthy",
              details: { captureConnected: true }
            }
          };
          return { ok: true };
        }
        if (id === "antigravity")
          currentStatus = {
            ...currentStatus,
            antigravity: {
              configured: true,
              detected: true,
              state: "healthy",
              details: { captureConnected: true }
            }
          };
        currentStatus = {
          ...currentStatus,
          aiClients: {
            ...currentStatus.aiClients,
            [id]: {
              ...currentStatus.aiClients![id]!,
              profile: { state: "healthy" },
              authentication: "authenticated"
            }
          }
        };
        return { ok: true };
      }
    );
    const themeSet = vi.fn(async (preference: string) => ({
      resolvedDark: preference === "dark"
    }));
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(window, "koedDesktop", {
      configurable: true,
      value: {
        setup,
        history: {
          confirm: vi.fn(async () => {}),
          inspect: vi.fn(async () => ({
            snapshot: {
              lookbackDays: "all",
              enabled: true,
              revision: "a".repeat(64),
              runtimeState: "running",
              runtimeEpoch: "one",
              readOnlyReason: null
            },
            operation: null
          })),
          apply: vi.fn()
        },
        acceleration: accelerationApiFixture(),
        localAiClients: options.memoryApi,
        invoke,
        clipboard: { writeText },
        theme: { get: async () => "light", set: themeSet }
      }
    });
    const statusStore = new DesktopStatusStore();
    const saveAgent = vi.fn(async () => {});
    const saveDraft = vi.fn(async () => {});
    const complete = vi.fn(async () => {});
    const view = (
      <V1Onboarding
        statusStore={statusStore}
        savedAgent={{ name: options.savedName ?? "", look: DEFAULT_AGENT_LOOK }}
        savedDraft={options.draft}
        onSaveAgent={saveAgent}
        onSaveDraft={saveDraft}
        onComplete={complete}
      />
    );
    await act(async () =>
      root.render(options.strict ? <StrictMode>{view}</StrictMode> : view)
    );
    const click = async (text: string, scope: ParentNode = container) => {
      const button = [...scope.querySelectorAll("button")].find(
        (b) =>
          b.textContent?.trim() === text ||
          b.getAttribute("aria-label") === text
      );
      expect(button, text).toBeTruthy();
      await act(async () => button!.click());
    };
    const select = async (field: string, label: string) => {
      await click(field);
      const option = [
        ...container.querySelectorAll<HTMLElement>('[role="option"]')
      ].find((option) => option.textContent === label);
      expect(option, label).toBeDefined();
      await act(async () => option!.click());
    };
    const emit = async (snapshot: DesktopSetupSnapshot) => {
      await act(async () => {
        for (const listener of listeners) listener(snapshot);
      });
    };
    return {
      setup,
      invoke,
      writeText,
      statusStore,
      click,
      select,
      emit,
      saveAgent,
      saveDraft,
      complete,
      themeSet,
      listeners,
      setStatus: (next: KoedServerStatus) => {
        currentStatus = next;
      }
    };
  }
  const text = () => container.textContent ?? "";
  async function chooseHistory(index: number) {
    const radio = container.querySelectorAll<HTMLInputElement>(
      'input[name="history-scope"]'
    )[index];
    expect(radio).toBeDefined();
    await act(async () => radio!.click());
  }
  async function importAll(click: (name: string) => Promise<void>) {
    await click("Continue");
    await chooseHistory(0);
    await click("Import history");
  }
  const historySnapshot = {
    lookbackDays: null,
    enabled: true,
    revision: "a".repeat(64),
    runtimeState: "running" as const,
    runtimeEpoch: "one",
    readOnlyReason: null
  };
  const historyApi = () => window.koedDesktop!.history!;
  const setupCalls = (invoke: ReturnType<typeof vi.fn>) =>
    invoke.mock.calls.filter(([name]) => String(name).startsWith("setup_"));
  it("requires a choice, preserves the client selection on Back and validates the exact range", async () => {
    const { click, invoke } = await render({
      status: serverStatus(["antigravity-app"])
    });
    await click("Next");
    await click("Connect");
    await click("Continue");
    expect(text()).toContain("Where shall we start?");
    expect(text()).toContain("your connected clients");
    expect(container.querySelector("input[type=radio]:checked")).toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>(
        ".lp-history .lp-primary-button"
      )?.disabled
    ).toBe(true);
    await chooseHistory(1);
    await click("90 days");
    expect(container.querySelector(".lp-history-note")?.textContent).toBe(
      "You can change the range in Settings → History."
    );
    expect(text()).not.toContain("restart local services");
    const field =
      container.querySelector<HTMLInputElement>("input[type=number]")!;
    expect(field.value).toBe("90");
    const type = async (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value"
        )!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    for (const invalid of ["", "0", "1.5"]) {
      await type(invalid);
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(text()).toContain("Enter a valid number of days");
      expect(
        container.querySelector<HTMLButtonElement>(
          ".lp-history .lp-primary-button"
        )?.disabled
      ).toBe(true);
    }
    await type("65");
    expect(text()).toContain("older messages");
    await click("Back");
    expect(
      container.querySelector<HTMLInputElement>(
        '[aria-label="Enable Antigravity"]'
      )?.checked
    ).toBe(true);
    expect(setupCalls(invoke)).toHaveLength(1);
    expect(historyApi().confirm).not.toHaveBeenCalled();
    expect(historyApi().apply).not.toHaveBeenCalled();
  });
  it("waits for its own restart and the saved range before releasing Antigravity history", async () => {
    vi.useFakeTimers();
    const { click, invoke } = await render({
      status: serverStatus(["antigravity"])
    });
    const api = historyApi();
    vi.mocked(api.inspect).mockResolvedValue({
      snapshot: historySnapshot,
      operation: null
    });
    vi.mocked(api.apply).mockResolvedValue({
      snapshot: historySnapshot,
      operation: {
        id: "mine",
        state: "running",
        message: "Restarting local services…"
      }
    });
    await click("Next");
    await click("Connect");
    await click("Continue");
    await chooseHistory(1);
    await click("7 days");
    await click("Import history");
    expect(text()).toContain("Saving your choice…");
    expect(text()).not.toContain("Restarting local services");
    expect(api.apply).toHaveBeenCalledWith({
      lookbackDays: 7,
      expectedRevision: historySnapshot.revision,
      expectedRuntimeEpoch: "one"
    });
    expect(setupCalls(invoke)).toHaveLength(1);
    expect(historyApi().confirm).not.toHaveBeenCalled();
    vi.mocked(api.inspect).mockResolvedValue({
      snapshot: { ...historySnapshot, lookbackDays: 7, runtimeEpoch: "two" },
      operation: { id: "mine", state: "complete", message: "Ready" }
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(api.confirm).toHaveBeenCalledWith({
      expectedRevision: historySnapshot.revision,
      expectedRuntimeEpoch: "two"
    });
    expect(setupCalls(invoke)).toEqual([
      ["setup_antigravity", { operatorConsented: true, deferHistory: true }]
    ]);
  });
  it.each([
    "failed",
    "interrupted",
    "superseded",
    "wrong range",
    "stopped",
    "complete"
  ] as const)("checks the result of a new-only save (%s)", async (result) => {
    const { click, invoke } = await render({ status: serverStatus(["codex"]) });
    const api = historyApi();
    vi.mocked(api.apply).mockResolvedValue({
      snapshot: {
        ...historySnapshot,
        runtimeState: result === "stopped" ? "stopped" : "running",
        lookbackDays: result === "wrong range" ? 30 : "none"
      },
      operation: {
        id: "mine",
        state:
          result === "failed" || result === "interrupted" ? result : "complete",
        message: "Check services."
      }
    });
    if (result === "superseded") {
      vi.useFakeTimers();
      vi.mocked(api.apply).mockResolvedValue({
        snapshot: historySnapshot,
        operation: { id: "mine", state: "running", message: "Saving" }
      });
      vi.mocked(api.inspect)
        .mockResolvedValueOnce({ snapshot: historySnapshot, operation: null })
        .mockResolvedValue({
          snapshot: { ...historySnapshot, lookbackDays: "none" },
          operation: { id: "other", state: "complete", message: "Ready" }
        });
    }
    await click("Next");
    await click("Connect");
    await click("Continue");
    await chooseHistory(2);
    await click("Continue");
    expect(api.apply).toHaveBeenCalledWith(
      expect.objectContaining({ lookbackDays: "none" })
    );
    if (result === "superseded")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
    expect(setupCalls(invoke)).toHaveLength(1);
    expect(api.confirm).toHaveBeenCalledTimes(result === "complete" ? 1 : 0);
    if (result !== "complete")
      expect(container.querySelector("[role=alert]")).toBeTruthy();
  });
  it.each(["external", "unverified"] as const)(
    "handles %s ownership without writing settings",
    async (owner) => {
      const { click, invoke } = await render({
        status: serverStatus(["codex"])
      });
      const api = historyApi();
      vi.mocked(api.inspect).mockResolvedValue({
        snapshot: {
          ...historySnapshot,
          managedBy: owner === "external" ? "external" : null,
          readOnlyReason: "Managed elsewhere"
        },
        operation: null
      });
      await click("Next");
      await click("Connect");
      await click("Continue");
      if (owner === "external") {
        expect(text()).toContain("may import all available history");
        await click("Continue");
      } else {
        expect(
          container.querySelector<HTMLButtonElement>(
            ".lp-history .lp-primary-button"
          )?.disabled
        ).toBe(true);
      }
      expect(api.apply).not.toHaveBeenCalled();
      expect(setupCalls(invoke)).toHaveLength(1);
      expect(api.confirm).toHaveBeenCalledTimes(owner === "external" ? 1 : 0);
    }
  );
  it("explains an environment override and waits for confirmation without rewriting it", async () => {
    const { click, invoke } = await render({ status: serverStatus(["codex"]) });
    const api = historyApi();
    vi.mocked(api.inspect).mockResolvedValue({
      snapshot: {
        ...historySnapshot,
        managedBy: "environment",
        lookbackDays: 14,
        readOnlyReason: "Managed"
      },
      operation: null
    });
    await click("Next");
    await click("Connect");
    await click("Continue");
    expect(text()).toContain("last 14 days");
    expect(setupCalls(invoke)).toHaveLength(1);
    expect(historyApi().confirm).not.toHaveBeenCalled();
    await click("Import history");
    expect(api.apply).not.toHaveBeenCalled();
    expect(api.confirm).toHaveBeenCalledOnce();
    expect(setupCalls(invoke)).toHaveLength(1);
  });

  it("resumes at history without releasing imports or reconnecting clients", async () => {
    const { click, invoke } = await render({
      draft: {
        version: 2,
        step: "history",
        selected: ["codex"],
        selectionInitialized: true
      },
      status: serverStatus(["codex"], ["codex"])
    });
    expect(text()).toContain("What can Koed remember?");
    expect(setupCalls(invoke)).toHaveLength(0);
    expect(historyApi().confirm).not.toHaveBeenCalled();
    vi.mocked(historyApi().confirm).mockRejectedValueOnce(
      new Error("History settings changed.")
    );
    await chooseHistory(0);
    await click("Import history");
    expect(text()).toContain("History settings changed.");
    expect(text()).toContain("What can Koed remember?");
    await click("Import history");
    expect(text()).toContain("Set up later");
    expect(historyApi().confirm).toHaveBeenCalledTimes(2);
  });
  const progress = () => {
    const value = container
      .querySelector('[role="progressbar"]')
      ?.getAttribute("aria-valuenow");
    return value == null ? undefined : String(Math.floor(Number(value)));
  };

  it("inspects hardware before setup and requires an explicit processing choice", async () => {
    const { click, setup, invoke } = await render({
      snapshot: setupSnapshot("ready"),
      strict: true
    });
    const start = container.querySelector<HTMLButtonElement>(".lp-next-button");
    expect(start?.textContent).toBe("Get Started");
    expect(start?.disabled).toBe(false);
    expect(container.querySelector("h1, [role=progressbar]")).toBeNull();
    expect(container.querySelector("textarea")).toBeNull();
    expect(setup.run).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    await click("Get Started");
    expect(text()).toContain("A little help fromyour hardware.");
    expect(setup.run).not.toHaveBeenCalled();
    await click("Continue");
    expect(setup.run).toHaveBeenCalledOnce();
    expect(setup.run).toHaveBeenCalledWith({
      preference: "cpu",
      installCuda: false,
      expectedRevision: "a".repeat(64)
    });
    expect(text()).toContain("Your Koed is ready.");
    expect(progress()).toBe("100");
  });
  it.each(["auto", "cpu"] as const)(
    "hands the reviewed Mac %s choice to setup once",
    async (preference) => {
      const { click, setup } = await render({
        snapshot: setupSnapshot("ready")
      });
      const mac = accelerationSnapshot();
      mac.hardware.backend = "metal";
      mac.recommendedPreference = "auto";
      mac.freshMacSetup = { mlxDownloadBytes: 755e6, cpuDownloadBytes: 673e6 };
      window.koedDesktop!.acceleration = accelerationApiFixture(mac);
      await click("Get Started");
      expect(text()).toContain("MLX 8-bit");
      expect(text()).toContain("Recommended");
      expect(text()).toContain("755 MB");
      expect(text()).toContain("673 MB");
      const inputs = container.querySelectorAll<HTMLInputElement>(
        'input[type="radio"]'
      );
      expect(inputs[0]!.value).toBe("auto");
      expect(inputs[0]!.checked).toBe(true);
      if (preference === "cpu") {
        await act(async () => inputs[1]!.click());
        expect(text()).toContain("GGUF Q8_0");
        expect(text()).not.toContain("Indexing pauses");
      }
      expect(setup.run).not.toHaveBeenCalled();
      await click("Continue");
      expect(setup.run).toHaveBeenCalledOnce();
      expect(setup.run).toHaveBeenCalledWith({
        preference,
        installCuda: false,
        expectedRevision: mac.revision
      });
      expect(text()).toContain("Your Koed is ready.");
    }
  );
  it("returns a failed MLX verification to the switch page and lets the user keep GGUF", async () => {
    const { click, setup } = await render({ snapshot: setupSnapshot("ready") });
    const mac = accelerationSnapshot();
    mac.hardware.backend = "metal";
    mac.model.runtimeKind = "llama-server";
    mac.model.present = true;
    mac.mlxTransition = {
      allowed: true,
      planId: "c".repeat(64),
      downloadBytes: 755e6,
      requiredFreeBytes: 1e9
    };
    window.koedDesktop!.acceleration = accelerationApiFixture(mac);
    await click("Get Started");
    const radio = (name: string) =>
      container.querySelector<HTMLInputElement>(`input[value="${name}"]`)!;
    await act(async () => radio("mlx").click());
    await click("Review");
    setup.run.mockRejectedValueOnce(
      new Error("Koed couldn’t run MLX on this Mac.")
    );
    await click("Switch to MLX");
    expect(text()).toContain("Switch to MLX?");
    expect(text()).toContain("Koed couldn’t run MLX on this Mac.");
    await click("Go back");
    expect(radio("gguf").checked).toBe(true);
    await click("Continue");
    expect(setup.run).toHaveBeenLastCalledWith({
      preference: "auto",
      installCuda: false,
      expectedRevision: mac.revision
    });
    expect(text()).toContain("Your Koed is ready.");
  });
  it("shows already prepared setup without reinstalling", async () => {
    const { setup } = await render();
    expect(text()).toContain("Your Koed is ready.");
    expect(setup.run).not.toHaveBeenCalled();
  });
  it("passes an explicitly selected CUDA download into setup without downloading during detection", async () => {
    const { click, setup } = await render({ snapshot: setupSnapshot("ready") });
    await click("Get Started");
    expect(setup.run).not.toHaveBeenCalled();
    await act(async () =>
      container.querySelector<HTMLInputElement>('input[value="auto"]')!.click()
    );
    await click("Continue");
    expect(setup.run).toHaveBeenCalledWith({
      preference: "auto",
      installCuda: true,
      expectedRevision: "a".repeat(64)
    });
  });
  it.each(["codex", "claude", "pi"])(
    "allows final completion with another ready client after %s fails",
    async (failedClient) => {
      const { click, invoke, complete } = await render();
      const original = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command) =>
        command === `setup_${failedClient}`
          ? { ok: false, message: `${failedClient} setup failed.` }
          : original(command)
      );
      await click("Next");
      await click("Connect");
      expect(text()).toContain("Some introductions need another try.");
      await importAll(click);
      await click("Set up later");
      await click("Let’s go");
      expect(complete).toHaveBeenCalledOnce();
      expect(text()).not.toContain("Local setup needs another check");
    }
  );
  function grokStatus(installed: string[]) {
    const status = serverStatus([]);
    status.grokBuild = {
      client: "grok-build",
      ok: false,
      permissions: "",
      installations: (["cli", "desktop"] as const).map((installation) => ({
        installation,
        version: "2.0.21",
        connected: false,
        configured: false,
        installed: installed.includes(installation),
        historyEnabled: false,
        historyAllowed: true,
        historyLookbackDays: "all",
        historyBefore: undefined,
        historyProgress: undefined,
        historyPending: false,
        profileKind: "default"
      }))
    };
    return status;
  }
  async function connectWithGrokConflict(failed: string) {
    const status = grokStatus(["cli", "desktop"]);
    const { click, invoke } = await render({ status });
    await click("Next");
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command, args) => {
      if (command === "setup_grok_build" && args?.installation === "both") {
        await original(command, {
          installation: failed === "cli" ? "desktop" : "cli"
        });
        return { ok: false, error: "Conflicting entry." };
      }
      return original(command, args);
    });
    await click("Connect");
    expect(text()).toContain(
      failed === "cli"
        ? "Desktop connected. CLI needs attention."
        : "CLI connected. Desktop needs attention."
    );
    return { click, invoke };
  }
  it.each(["cli", "desktop"])(
    "continues to history without retrying the failed Grok Build %s",
    async (failed) => {
      const { click, invoke } = await connectWithGrokConflict(failed);
      await click("Continue");
      expect(text()).toContain("Where shall we start?");
      expect(setupCalls(invoke)).toHaveLength(1);
    }
  );
  it.each(["cli", "desktop"])(
    "retries only the failed Grok Build %s",
    async (failed) => {
      const { click, invoke } = await connectWithGrokConflict(failed);
      await click("Retry failed");
      expect(setupCalls(invoke).map(([, args]) => args)).toEqual(
        ["both", failed].map((installation) => ({
          installation,
          operatorConsented: true,
          deferHistory: true
        }))
      );
      expect(text()).toContain("Everyone’s connected.");
    }
  );
  it.each([
    { installed: ["cli", "desktop"] },
    { installed: ["cli"] },
    { installed: ["desktop"] }
  ])("uses one Grok Build checkbox for $installed", async ({ installed }) => {
    const status = grokStatus(installed);
    const { click, invoke } = await render({ status });
    await click("Next");
    const cards = container.querySelectorAll('[data-provider="grok-build"]');
    expect(cards).toHaveLength(1);
    expect(container.textContent).not.toContain("Cursor");
    if (installed.length === 2)
      expect(cards[0]?.textContent).toContain("CLI 2.0.21 · Desktop 2.0.21");
    const boxes = cards[0]!.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]'
    );
    expect(boxes).toHaveLength(1);
    expect(boxes[0]!.checked).toBe(true);
    await act(async () => boxes[0]!.click());
    expect(container.textContent).not.toContain("Cursor");
    expect(setupCalls(invoke)).toEqual([]);
    await act(async () => boxes[0]!.click());
    expect(container.textContent).not.toContain("Cursor");
    await click("Connect");
    expect(setupCalls(invoke)).toEqual([
      [
        "setup_grok_build",
        {
          installation: installed.length === 2 ? "both" : installed[0],
          operatorConsented: true,
          deferHistory: true
        }
      ]
    ]);
    expect(text()).toContain("Everyone’s connected.");
  });

  it.each([
    {
      levels: ["medium"],
      initial: "Medium (fixed)",
      picked: null,
      saved: "none"
    },
    {
      levels: ["low", "medium", "high", "xhigh"],
      initial: "Default",
      picked: "Extra high",
      saved: "xhigh"
    }
  ])(
    "uses the Grok account levels $levels in the Memory Model selector",
    async ({ levels, initial, picked, saved }) => {
      const memoryApi = memoryModelFixture(
        () => ["grok-build"],
        undefined,
        levels
      );
      const save = vi.spyOn(memoryApi, "setMemoryModel");
      const { click, select } = await render({
        draft: { version: 2, step: "memory-model", selected: ["grok-build"] },
        memoryApi
      });
      const reasoning = container.querySelector<HTMLButtonElement>(
        '[aria-label="Reasoning"]'
      )!;
      expect(reasoning.textContent).toBe(initial);
      expect(reasoning.disabled).toBe(!picked);
      if (picked) await select("Reasoning", picked);
      await click("Save and continue");
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "grok-build",
          model: "grok-4.7",
          reasoning_effort: saved
        })
      );
    }
  );

  it("offers the connected Grok Build CLI and saves its native Memory Model", async () => {
    const memoryApi = memoryModelFixture(() => ["codex", "grok-build"]);
    const save = vi.spyOn(memoryApi, "setMemoryModel");
    const { click, select } = await render({
      draft: {
        version: 2,
        step: "memory-model",
        selected: ["codex", "grok-build"]
      },
      memoryApi
    });
    await select("AI Client", "Grok Build");
    expect(text()).toContain("grok-4.7");
    expect(
      container.querySelector('[aria-label="Reasoning"]')?.textContent
    ).toBe("Default");
    await click("Save and continue");
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "grok-build",
        model: "grok-4.7",
        reasoning_effort: "none"
      })
    );
  });

  it("connects an installed Antigravity App without requiring the CLI", async () => {
    const { click, invoke } = await render({
      status: serverStatus(["antigravity-app"])
    });
    await click("Next");
    expect(
      container.querySelector('[data-provider="antigravity"] small')
        ?.textContent
    ).toBe("v2.28.0");
    expect(
      container.querySelector<HTMLInputElement>(
        '[aria-label="Enable Antigravity"]'
      )?.checked
    ).toBe(true);
    await click("Connect");
    expect(
      container.querySelectorAll('[data-provider="antigravity"]')
    ).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith("setup_antigravity", {
      operatorConsented: true,
      deferHistory: true
    });
    expect(text()).toContain("Everyone’s connected.");
  });

  it("shows one current Antigravity version when both installations are detected", async () => {
    const { click } = await render({
      status: serverStatus(["antigravity", "antigravity-app"])
    });
    await click("Next");
    const labels = container.querySelectorAll(
      '[data-provider="antigravity"] small'
    );
    expect(Array.from(labels, (label) => label.textContent)).toEqual([
      "v1.5.23"
    ]);
  });

  it("uses Repair during onboarding when an existing Antigravity integration needs attention", async () => {
    const status = serverStatus(["antigravity"]);
    status.antigravity = {
      configured: false,
      detected: true,
      state: "needs_attention",
      details: { captureConnected: false, version: "1.5.23" }
    };
    const { click, invoke } = await render({ status });
    await click("Next");
    expect(text()).not.toContain(
      "Koed can replace another Koed installation’s hooks and MCP Server entry."
    );
    await click("Connect");
    expect(invoke).toHaveBeenCalledWith("repair_antigravity", {
      operatorConsented: true,
      deferHistory: true
    });
    expect(text()).toContain("Everyone’s connected.");
  });

  it("connects an independently installed Antigravity CLI only on confirmation", async () => {
    const memory = memoryModelFixture(() => ["antigravity"]);
    const { click, invoke } = await render({
      status: serverStatus(["antigravity"]),
      memoryApi: memory
    });
    await click("Next");
    expect(
      container.querySelector('[data-provider="antigravity"] small')
        ?.textContent
    ).toBe("v1.5.23");
    expect(
      container.querySelector(
        '[data-provider="antigravity"] svg[viewBox="0 0 16 16"] path[d]'
      )
    ).not.toBeNull();
    expect(
      container.querySelector<HTMLInputElement>(
        '[aria-label="Enable Antigravity"]'
      )?.checked
    ).toBe(true);
    expect(
      invoke.mock.calls.some(([command]) => command === "setup_antigravity")
    ).toBe(false);
    await click("Connect");
    expect(invoke).toHaveBeenCalledWith("setup_antigravity", {
      operatorConsented: true,
      deferHistory: true
    });
    await importAll(click);
    expect(text()).toContain("Gemini 4 Hydrogen");
    expect(
      container.querySelector('[aria-label="Reasoning"]')?.textContent
    ).toBe("Low");
    await click("Save and continue");
    expect(text()).toContain("You’re all set.");
    expect(document.body.textContent).not.toContain(
      "Sign in to use your Antigravity model"
    );
  });
  it("uses byte progress and ignores out-of-order and retired run events", async () => {
    const { emit } = await render({ snapshot: setupSnapshot("ready") });
    const running = setupSnapshot("running", "active");
    running.sequence = 5;
    running.activeStage = "model";
    running.stages[0]!.state = "complete";
    running.stages[1]!.state = "complete";
    Object.assign(running.stages[2]!, {
      state: "running",
      completedBytes: 50 * 1_048_576,
      totalBytes: 100 * 1_048_576
    });
    await emit(running);
    expect(progress()).toBe("41");
    const indicator = container.querySelector<HTMLElement>(
      '[data-slot="progress-indicator"]'
    )!;
    expect(parseFloat(indicator.style.width)).toBeCloseTo((100 * 2.5) / 6, 6);
    expect(text()).toContain("50 MB of 100 MB");
    await emit({ ...running, sequence: 4, stages: [] });
    expect(progress()).toBe("41");
    await emit(setupSnapshot());
    expect(progress()).toBe("41");
  });
  it("retains confirmed progress during verification and resets for a new run", async () => {
    const { emit } = await render({ snapshot: setupSnapshot("ready") });
    const downloading = setupSnapshot("running", "download");
    downloading.sequence = 2;
    downloading.activeStage = "model";
    downloading.stages[0]!.state = "complete";
    downloading.stages[1]!.state = "complete";
    Object.assign(downloading.stages[2]!, {
      state: "running",
      progressPhase: "downloading",
      completedBytes: 100,
      totalBytes: 100
    });
    await emit(downloading);
    expect(progress()).toBe("50");
    const verifying = structuredClone(downloading);
    verifying.sequence++;
    Object.assign(verifying.stages[2]!, {
      progressPhase: "verifying",
      completedBytes: null,
      totalBytes: null
    });
    await emit(verifying);
    expect(progress()).toBe("50");
    expect(
      container
        .querySelector('[role="progressbar"]')
        ?.getAttribute("aria-valuetext")
    ).toContain("50% confirmed");
    expect(container.querySelector(".is-indeterminate")).toBeNull();
    await emit(setupSnapshot("running", "retry"));
    expect(progress()).toBe("0");
  });
  it("does not count stale verification as readiness or full progress", async () => {
    const snapshot = setupSnapshot();
    snapshot.stages[2]!.state = "pending";
    await render({ snapshot });
    expect(progress()).not.toBe("100");
    expect(text()).not.toContain("Your Koed is ready.");
  });
  it("announces the initial check until Get Started is actionable", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const inspection = deferred<DesktopSetupSnapshot>();
    const { click, setup, saveDraft } = await render({
      inspect: () => inspection.promise,
      draft: { version: 2, step: "clients", selected: ["codex"] }
    });
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toBe("Checking this Mac…");
    expect(text()).not.toContain("Get Started");
    expect(
      container.querySelector('[aria-label="Connect AI Clients"]')
    ).toBeNull();
    expect(saveDraft).toHaveBeenLastCalledWith(
      expect.objectContaining({ step: "clients", selected: ["codex"] })
    );
    await act(async () => inspection.resolve(setupSnapshot("ready")));
    expect(container.querySelector('[role="status"]')).toBe(status);
    expect(status?.textContent).toBe(
      "Choose Get Started to prepare this device."
    );
    await click("Get Started");
    expect(text()).toContain("Choose how Koed processes memories");
    expect(setup.run).not.toHaveBeenCalled();
  });
  it("does not let a late inspection overwrite live run progress", async () => {
    const inspection = deferred<DesktopSetupSnapshot>();
    const { emit } = await render({ inspect: () => inspection.promise });
    const running = setupSnapshot("running", "new-run");
    running.sequence = 3;
    await emit(running);
    await act(async () => inspection.resolve(setupSnapshot()));
    expect(progress()).toBe("0");
    expect(text()).not.toContain("Your Koed is ready.");
  });
  it.each(["complete", "ready", "failed"] as const)(
    "observes a reopened setup until it becomes %s without progress events",
    async (state) => {
      vi.useFakeTimers();
      const running = setupSnapshot("running", "existing-run");
      running.activeStage = "model";
      const { setup } = await render({ snapshot: running });
      const terminal = {
        ...setupSnapshot(state),
        error: state === "failed" ? "Setup was interrupted." : null
      };
      setup.inspect
        .mockResolvedValueOnce(running)
        .mockResolvedValueOnce(terminal);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(setup.inspect).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(text()).toContain(
        state === "complete"
          ? "Your Koed is ready."
          : state === "failed"
            ? "Retry step"
            : "Get Started"
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(setup.inspect).toHaveBeenCalledTimes(3);
      expect(setup.run).not.toHaveBeenCalled();
    }
  );
  it("stops observing a reopened setup after an inspection failure or unmount", async () => {
    vi.useFakeTimers();
    const { setup, click } = await render({
      snapshot: setupSnapshot("running")
    });
    setup.inspect.mockRejectedValueOnce(new Error("Inspection disconnected"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(text()).toContain("Check again");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(setup.inspect).toHaveBeenCalledTimes(2);
    setup.inspect.mockResolvedValueOnce(setupSnapshot("running", "resumed"));
    await click("Check again");
    expect(setup.inspect).toHaveBeenCalledTimes(3);
    await act(async () => root.unmount());
    root = undefined as unknown as Root;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(setup.inspect).toHaveBeenCalledTimes(3);
  });
  it("recovers inspection failure without treating clients as absent", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const inspection = deferred<DesktopSetupSnapshot>();
    const { setup, click } = await render({
      inspect: () => inspection.promise
    });
    await act(async () =>
      inspection.reject(new Error("Transient inspection failure"))
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Transient inspection failure"
    );
    const status = container.querySelector('[role="status"]');
    expect(text()).not.toContain("Get Started");
    const retry = deferred<DesktopSetupSnapshot>();
    setup.inspect.mockImplementationOnce(() => retry.promise);
    await click("Check again");
    expect(container.querySelector('[role="status"]')).toBe(status);
    expect(status?.textContent).toBe("Checking this device…");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => retry.resolve(setupSnapshot()));
    expect(text()).toContain("Your Koed is ready.");
    expect(text()).not.toContain("Checking this device…");
    expect(setup.run).not.toHaveBeenCalled();
  });
  it("shows real setup failure and suppresses it while retry is pending", async () => {
    const failed = setupSnapshot("failed");
    failed.error = "Checksum failed";
    failed.activeStage = "model";
    const { setup, click, emit } = await render({ snapshot: failed });
    expect(text()).toContain("Checksum failed");
    expect(container.querySelector('[data-sad="true"]')).toBeTruthy();
    const retry = deferred<DesktopSetupSnapshot>();
    setup.run.mockImplementationOnce(() => retry.promise);
    await click("Retry step");
    expect(text()).not.toContain("Checksum failed");
    await emit({ ...setupSnapshot("complete", "retry"), sequence: 10 });
    await act(async () =>
      retry.resolve({ ...setupSnapshot("complete", "retry"), sequence: 10 })
    );
    expect(progress()).toBe("100");
  });
  it("asks for the processing choice again after an interrupted CUDA setup instead of retrying without it", async () => {
    const interrupted = setupSnapshot("failed");
    interrupted.error = "Setup was interrupted.";
    interrupted.reviewProcessing = true;
    const { setup, click } = await render({ snapshot: interrupted });
    expect(text()).not.toContain("Retry step");
    await click("Review processing choice");
    expect(setup.run).not.toHaveBeenCalled();
    expect(text()).toContain("Choose how Koed processes memories");
  });
  it("acknowledges Operator-managed processing when continuing a reviewed setup", async () => {
    const interrupted = setupSnapshot("failed");
    interrupted.error = "Setup was interrupted.";
    interrupted.reviewProcessing = true;
    const { setup, click } = await render({ snapshot: interrupted });
    const managed = accelerationSnapshot();
    managed.source = "environment";
    managed.readOnlyReason =
      "The Operator environment controls local acceleration.";
    window.koedDesktop!.acceleration = accelerationApiFixture(managed);
    await click("Review processing choice");
    await click("Continue");
    expect(setup.run).toHaveBeenCalledWith(undefined, {
      acknowledgeOperatorProcessing: true
    });
  });
  it("cleans subscriptions on unmount including Strict Mode", async () => {
    const { listeners } = await render({ strict: true });
    expect(listeners.size).toBe(1);
    await act(async () => root.unmount());
    root = undefined as unknown as Root;
    expect(listeners.size).toBe(0);
  });
  it("detects actual clients, versions and configures only the selected client", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const { click, invoke } = await render({ status: serverStatus(["codex"]) });
    await click("Next");
    expect(text()).toContain("v1.2.3");
    expect(text()).toContain("Not found on this device");
    expect(
      (
        container.querySelector(
          '[aria-label="Enable Codex (available in ChatGPT)"]'
        ) as HTMLInputElement
      ).checked
    ).toBe(true);
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(["status"]);
    await click("Connect");
    expect(
      invoke.mock.calls.filter(([command]) => command !== "status")
    ).toEqual([
      ["setup_codex", { operatorConsented: true, deferHistory: true }]
    ]);
    expect(text()).toContain("Continue");
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "status",
      "setup_codex",
      "status"
    ]);
  });
  it("preserves an explicit deselection on rescan", async () => {
    const { click } = await render();
    await click("Next");
    await act(async () =>
      (
        container.querySelector(
          '[aria-label="Enable Claude Code"]'
        ) as HTMLInputElement
      ).click()
    );
    await click("Scan again");
    expect(
      (
        container.querySelector(
          '[aria-label="Enable Claude Code"]'
        ) as HTMLInputElement
      ).checked
    ).toBe(false);
  });
  it("lets a freshly detected install connect before capability discovery", async () => {
    const status = serverStatus(["claude"]);
    status.aiClients!.claude!.snapshotState = "unknown";
    const { click, invoke } = await render({ status });
    await click("Next");
    const checkbox = container.querySelector(
      '[aria-label="Enable Claude Code"]'
    ) as HTMLInputElement;
    expect(checkbox.disabled).toBe(false);
    expect(checkbox.checked).toBe(true);
    await click("Connect");
    expect(invoke.mock.calls.map(([command]) => command)).toContain(
      "setup_claude"
    );
    // Installation evidence must not make unknown capabilities ready.
    expect(text()).not.toContain("Continue");
  });
  const replacementNotice =
    "This will replace any existing koed MCP installations";
  it.each(["codex", "claude", "pi", "antigravity", "antigravity-app"])(
    "shows one notice above the buttons for an existing %s integration",
    async (id) => {
      const { click } = await render({ status: serverStatus([id], [id]) });
      await click("Next");
      expect(
        container.querySelector(".lp-client-actions")?.previousElementSibling
          ?.textContent
      ).toBe(replacementNotice);
      expect(text().split(replacementNotice)).toHaveLength(2);
    }
  );
  it.each(["codex", "pi"] as const)(
    "repairs stale %s registrations even with healthy credentials",
    async (id) => {
      const status = serverStatus([id], [id]);
      status[id]!.configured = id === "pi";
      status[id]!.details = {
        ...status[id]!.details,
        existingIntegration: true
      };
      const { click, invoke } = await render({ status });
      await click("Next");
      expect(text()).toContain(replacementNotice);
      await click("Connect");
      expect(invoke).toHaveBeenCalledWith(`repair_${id}`, {
        operatorConsented: true,
        deferHistory: true
      });
    }
  );
  it("shows the replacement notice for a previous Grok Build installation without a local grant", async () => {
    const status = grokStatus(["cli", "desktop"]);
    for (const entry of status.grokBuild!.installations) {
      entry.connected = false;
      entry.configured = false;
      entry.existingIntegration = true;
    }
    const { click } = await render({ status });
    await click("Next");
    expect(text()).toContain(replacementNotice);
  });
  it("shows one replacement notice for both Grok Build installations", async () => {
    const status = grokStatus(["cli", "desktop"]);
    for (const entry of status.grokBuild!.installations) {
      entry.connected = true;
      entry.configured = true;
    }
    const { click } = await render({ status });
    await click("Next");
    expect(text().split(replacementNotice)).toHaveLength(2);
  });
  it("does not warn for installed clients without Koed or after first-time setup", async () => {
    const { click } = await render();
    await click("Next");
    expect(text()).not.toContain(replacementNotice);
    await click("Connect");
    expect(text()).not.toContain(replacementNotice);
  });
  it("shows a single notice for multiple installations including partial Claude setup", async () => {
    const status = serverStatus(["codex", "claude"], ["codex"]);
    status.claudeCode!.details = {
      mcpConfigured: true,
      captureConfigured: false
    };
    const { click } = await render({ status });
    await click("Next");
    expect(text().split(replacementNotice)).toHaveLength(2);
    expect(
      container.querySelector(".lp-client-list")?.textContent
    ).not.toContain(replacementNotice);
  });
  it.each([
    ["koed", "needs_attention"],
    ["custom-koed", "not_configured"]
  ] as const)(
    "connects Claude Code over an existing %s entry in one click",
    async (mcpName, profileState) => {
      const status = serverStatus(["claude"]);
      status.claudeCode = {
        configured: false,
        state: "needs_attention",
        details: { mcpEntryConflict: true, mcpName }
      };
      status.aiClients!.claude!.profile.state = profileState;
      const { click, invoke } = await render({ status });
      await click("Next");
      expect(text()).toContain(replacementNotice);
      expect(
        container.querySelector('[data-provider="claude"]')?.textContent
      ).not.toContain("MCP Server entry");
      await click("Connect");
      expect(
        invoke.mock.calls.filter(([command]) => command !== "status")
      ).toEqual([
        [
          "repair_claude",
          {
            operatorConsented: true,
            deferHistory: true,
            replaceMcpEntryNamed: mcpName
          }
        ]
      ]);
      expect(text()).toContain("Continue");
    }
  );
  it("keeps Claude replacement tied to the name detected before Codex refreshes status", async () => {
    const conflict = (mcpName: string) => {
      const status = serverStatus(["codex", "claude"]);
      status.claudeCode = {
        configured: false,
        state: "needs_attention",
        details: { mcpEntryConflict: true, mcpName }
      };
      return status;
    };
    const { click, invoke, setStatus } = await render({
      status: conflict("koed")
    });
    await click("Next");
    setStatus(conflict("changed"));
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command) => {
      if (command === "repair_claude") throw new Error("Entry changed");
      return original(command);
    });
    await click("Connect");
    expect(invoke).toHaveBeenCalledWith(
      "repair_claude",
      expect.objectContaining({ replaceMcpEntryNamed: "koed" })
    );
    expect(text()).toContain(replacementNotice);
    expect(text()).not.toContain("“changed”");
    await click("Retry failed");
    expect(invoke).toHaveBeenCalledWith(
      "repair_claude",
      expect.objectContaining({ replaceMcpEntryNamed: "changed" })
    );
  });
  it("repairs a configured Codex profile that points at another runtime", async () => {
    const status = serverStatus(["codex"], ["codex"]);
    status.aiClients!.codex!.profile.state = "needs_attention";
    const { click, invoke } = await render({ status });
    await click("Next");
    await click("Connect");
    expect(invoke.mock.calls.map(([command]) => command)).toContain(
      "repair_codex"
    );
    expect(invoke.mock.calls.map(([command]) => command)).not.toContain(
      "setup_codex"
    );
  });
  it("uses the status returned by a client check without another scan", async () => {
    const ready = serverStatus(["codex"], ["codex"]);
    const { click, invoke } = await render({ status: ready });
    await click("Next");
    invoke.mockResolvedValueOnce({ ok: true, status: ready });
    await click("Connect");
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "status",
      "check_codex"
    ]);
    expect(text()).toContain("Continue");
  });
  it("does not continue on cached readiness when the operation status refresh fails", async () => {
    const { click, invoke } = await render({
      status: serverStatus(["codex"], ["codex"])
    });
    await click("Next");
    invoke
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error("Status unavailable"));
    await click("Connect");
    expect(text()).not.toContain("Continue");
    expect(text()).toContain("Status unavailable");
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "status",
      "check_codex",
      "status"
    ]);
  });
  it("provides recovery when no clients are installed", async () => {
    const { click } = await render({ status: serverStatus([]) });
    await click("Next");
    expect(text()).toContain("No AI Clients found.");
    expect(
      (container.querySelector(".lp-connect-button") as HTMLButtonElement)
        .disabled
    ).toBe(true);
  });
  it("does not present a failed scan as no clients installed", async () => {
    const { invoke, click } = await render();
    invoke.mockRejectedValueOnce(new Error("Scan unavailable"));
    await click("Next");
    expect(text()).toContain("Scan unavailable");
    expect(text()).toContain("Availability unknown");
    expect(text()).not.toContain("No AI Clients found.");
  });
  it("does not invent absence when a successful scan lacks observations", async () => {
    const status = serverStatus();
    delete status.aiClients;
    const { click } = await render({ status });
    await click("Next");
    expect(text()).toContain("Availability unknown");
    expect(text()).not.toContain("No AI Clients found.");
  });
  it("runs selected clients in order, permits partial success, and retries only failures", async () => {
    const { invoke, click } = await render();
    const original = invoke.getMockImplementation()!;
    let failClaude = true;
    invoke.mockImplementation(async (command) => {
      if (command === "setup_claude" && failClaude) {
        failClaude = false;
        throw new Error("Claude connection failed");
      }
      return original(command);
    });
    await click("Next");
    await click("Connect");
    expect(
      invoke.mock.calls
        .filter(([cmd]) => cmd.startsWith("setup_"))
        .map(([cmd]) => cmd)
    ).toEqual(["setup_codex", "setup_claude", "setup_pi"]);
    expect(text()).toContain("Some introductions need another try.");
    expect(text()).toContain("Claude connection failed");
    const failedCard = container.querySelector('[data-provider="claude"]')!;
    expect(failedCard.querySelector("small")?.textContent).toBe(
      "Couldn’t connect. Try again."
    );
    const details = failedCard.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")?.textContent).toBe("Details");
    await act(async () => details.querySelector("summary")!.click());
    expect(details.open).toBe(true);
    expect(details.querySelector("p")?.textContent).toBe(
      "Claude connection failed"
    );
    await click("Retry failed");
    expect(
      invoke.mock.calls.filter(([cmd]) => cmd === "setup_codex")
    ).toHaveLength(1);
    expect(text()).toContain("Everyone’s connected.");
  });
  it("never retries or reports a client deselected after it failed", async () => {
    const { invoke, click } = await render();
    const original = invoke.getMockImplementation()!;
    let failPi = true;
    invoke.mockImplementation(async (command) => {
      if (command === "setup_claude") throw new Error("Claude failed");
      if (command === "setup_pi" && failPi) {
        failPi = false;
        throw new Error("Pi failed");
      }
      return original(command);
    });
    const toggle = (label: string) =>
      act(async () =>
        (
          container.querySelector(
            `[aria-label="Enable ${label}"]`
          ) as HTMLInputElement
        ).click()
      );
    await click("Next");
    await toggle("Pi");
    await click("Connect");
    expect(text()).toContain("Claude failed");
    await click("Change selection");
    await toggle("Claude Code");
    await toggle("Pi");
    await click("Connect");
    expect(text()).not.toContain("Claude failed");
    await click("Retry failed");
    expect(
      invoke.mock.calls.filter(([cmd]) => cmd === "setup_claude")
    ).toHaveLength(1);
    expect(
      invoke.mock.calls.filter(([cmd]) => cmd === "setup_pi")
    ).toHaveLength(2);
    expect(text()).toContain("Everyone’s connected.");
  });
  it("blocks full failure and preserves an actionable command error", async () => {
    const { invoke, click } = await render();
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (command) =>
      command === "status"
        ? original(command)
        : { ok: false, message: "Integration rejected" }
    );
    await click("Next");
    await click("Connect");
    expect(text()).toContain("Integration rejected");
    expect(text()).not.toContain("Continue");
    expect(text()).toContain("Retry connections");
  });
  it("shows sign-in guidance when authentication makes the profile need attention", async () => {
    const status = serverStatus(["claude"], ["claude"]);
    status.aiClients!.claude!.authentication = "unauthenticated";
    status.aiClients!.claude!.profile.state = "needs_attention";
    const { invoke, click } = await render({ status });
    invoke.mockImplementation(async (command) =>
      command === "status" ? status : { ok: true }
    );
    await click("Next");
    await click("Connect");
    expect(text()).toContain("claude auth login");
    expect(text()).not.toContain("The Koed profile is not confirmed ready");
    expect(text()).not.toContain("Continue");
  });
  it.each(["unauthenticated", "unknown"] as const)(
    "does not call a configured client ready when authentication is %s",
    async (authentication) => {
      const status = serverStatus(["claude"], ["claude"]);
      status.aiClients!.claude!.authentication = authentication;
      const { invoke, click, setStatus } = await render({ status });
      const original = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (command) =>
        command === "status" ? original(command) : { ok: true }
      );
      await click("Next");
      await click("Connect");
      expect(text()).toContain(
        authentication === "unauthenticated"
          ? "claude auth login"
          : "claude auth status"
      );
      expect(text()).not.toContain("Continue");
      setStatus(serverStatus(["claude"], ["claude"]));
      await click("Retry connections");
      expect(text()).toContain("Continue");
      expect(
        invoke.mock.calls
          .filter(([cmd]) => cmd !== "status")
          .map(([cmd]) => cmd)
      ).toEqual(["check_claude", "check_claude"]);
    }
  );
  it("blocks stale or stopped runtime readiness", async () => {
    const { click, setStatus, statusStore } = await render({
      status: serverStatus(["codex"])
    });
    await click("Next");
    await click("Connect");
    const stopped = serverStatus(["codex"], ["codex"]);
    stopped.lifecycle = { state: "stopped", message: "Stopped" };
    setStatus(stopped);
    await act(async () => {
      await statusStore.refresh();
    });
    expect(text()).not.toContain("Continue");
    expect(text()).toContain("Retry connections");
  });
  it("migrates legacy drafts without replaying chat and preserves saved identity", async () => {
    const { click, saveAgent, saveDraft, complete } = await render({
      savedName: "Mika",
      draft: {
        step: "memory",
        agent: { name: "Old", look: DEFAULT_AGENT_LOOK },
        composerText: "old chat"
      }
    });
    expect(text()).not.toContain("old chat");
    await click("Next");
    await click("Connect");
    await importAll(click);
    await click("Set up later");
    await click("Let’s go");
    expect(saveAgent).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledOnce();
    expect(saveDraft).toHaveBeenLastCalledWith(
      expect.objectContaining({ version: 2, step: "complete" })
    );
  });
  it("saves a valid default agent and retries failed completion", async () => {
    const { click, saveAgent, complete } = await render();
    await click("Next");
    await click("Connect");
    await importAll(click);
    await click("Set up later");
    complete.mockRejectedValueOnce(new Error("Completion could not be saved"));
    await click("Let’s go");
    expect(text()).toContain("Completion could not be saved");
    await click("Let’s go");
    expect(complete).toHaveBeenCalledTimes(2);
    expect(saveAgent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Koed" })
    );
  });
  it.each([true, "signed_out"] as const)(
    "asks for Antigravity sign-in when the initial private profile requirement is %s",
    async (profileRequirement) => {
      let authenticated = false;
      const nativeLogin = "agy auth login";
      const memoryApi = memoryModelFixture(
        () => ["antigravity"],
        () => !authenticated && profileRequirement
      );
      const save = vi.spyOn(memoryApi, "setMemoryModel");
      const { click, select, invoke, writeText } = await render({
        draft: { version: 2, step: "memory-model", selected: ["antigravity"] },
        status: serverStatus(["antigravity"], ["antigravity"]),
        memoryApi,
        antigravityProfileLoginCommand: nativeLogin
      });
      expect(text()).toContain("Gemini 4 Hydrogen");
      expect(text()).not.toContain("Set up private Antigravity profile");
      await select("Model", "Orchestrator (Carbon)");
      expect(
        container.querySelector('[aria-label="Reasoning"]')?.textContent
      ).toBe("Default");
      await select("Model", "Gemini 4 Hydrogen");
      await select("Reasoning", "High");
      await click("Save and continue");
      expect(document.body.textContent).toContain(
        "Sign in to use your Antigravity model"
      );
      await click("Cancel", document.body);
      expect(invoke.mock.calls.map(([name]) => name)).not.toContain(
        "enable_antigravity_memory_profile"
      );
      expect(save).not.toHaveBeenCalled();
      await click("Save and continue");
      const dialog = document.body.querySelector('[role="dialog"]')!;
      await click("Set up private profile", document.body);
      expect(invoke).toHaveBeenCalledWith("enable_antigravity_memory_profile", {
        operatorConsented: true
      });
      expect(document.body.querySelector('[role="dialog"]')).toBe(dialog);
      expect(dialog.textContent).toContain(nativeLogin);
      expect(dialog.textContent).not.toContain("Terminal command");
      await click("Copy sign-in command", dialog);
      expect(writeText).toHaveBeenCalledWith(nativeLogin);
      expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
        "Sign-in command copied."
      );
      await click("Check Antigravity", dialog);
      expect(dialog.textContent).toContain("Sign in from your terminal.");
      expect(document.body.querySelector('[role="dialog"]')).toBe(dialog);
      expect(save).not.toHaveBeenCalled();
      expect(
        container.querySelector('[aria-label="Reasoning"]')?.textContent
      ).toBe("High");
      await click("Cancel", dialog);
      await click("Save and continue");
      const resumed = document.body.querySelector('[role="dialog"]')!;
      expect(resumed.textContent).toContain(nativeLogin);
      expect(
        invoke.mock.calls.filter(
          ([name]) => name === "enable_antigravity_memory_profile"
        )
      ).toHaveLength(1);
      authenticated = true;
      await click("Check Antigravity", resumed);
      expect(save).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          provider: "antigravity",
          model: "gemini-4-hydrogen-high",
          reasoning_effort: "none"
        })
      );
      expect(text()).toContain("You’re all set.");
    }
  );

  it("can select Antigravity then save a different AI Client without setting up a profile", async () => {
    const memoryApi = memoryModelFixture(
      () => ["codex", "antigravity"],
      () => true
    );
    const save = vi.spyOn(memoryApi, "setMemoryModel");
    const { click, select, invoke } = await render({
      draft: {
        version: 2,
        step: "memory-model",
        selected: ["codex", "antigravity"]
      },
      status: serverStatus(["codex", "antigravity"], ["codex", "antigravity"]),
      memoryApi
    });
    await select("AI Client", "Antigravity");
    expect(text()).toContain("Gemini 4 Hydrogen");
    await select("AI Client", "Codex");
    await click("Save and continue");
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "codex" })
    );
    expect(invoke.mock.calls.map(([name]) => name)).not.toContain(
      "enable_antigravity_memory_profile"
    );
    expect(text()).toContain("You’re all set.");
  });

  it("saves a connected client for all four memory tasks before advancing, even with an incomplete Pi default", async () => {
    const memoryApi = memoryModelFixture(() => ["codex", "pi"]);
    const save = vi
      .spyOn(memoryApi, "setMemoryModel")
      .mockRejectedValueOnce(new Error("Save failed"));
    const { click, complete } = await render({
      status: serverStatus(["codex"]),
      memoryApi
    });
    await click("Next");
    await click("Connect");
    await importAll(click);
    expect(text()).toContain("Choose a Memory Model.");
    expect(
      container.querySelector('[aria-label="AI Client"]')?.textContent
    ).toBe("Codex");
    expect(container.querySelector('[aria-label="Model"]')?.textContent).toBe(
      "GPT-6 Luna"
    );
    expect(
      container.querySelector('[aria-label="Reasoning"]')?.textContent
    ).toBe("Medium");
    expect(save).not.toHaveBeenCalled();
    await click("Save and continue");
    expect(text()).toContain("Save failed");
    expect(text()).not.toContain("You’re all set.");
    await click("Save and continue");
    expect(text()).toContain("You’re all set.");
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        model: "gpt-6-luna",
        reasoning_effort: "medium"
      })
    );
    const { readModel } = await memoryApi.list();
    expect(
      readModel.settings.map((s) => [
        s.flowKey,
        s.provider,
        s.timeoutMs,
        s.maxAttempts
      ])
    ).toEqual([
      ["mcp_memory_answer", "codex", 1800000, 2],
      ["lcm_summary", "codex", 240000, 4],
      ["session_title", "codex", 240000, 4],
      ["curated_memory_review", "codex", 90000, 2]
    ]);
    await click("Let’s go");
    expect(complete).toHaveBeenCalledOnce();
  });
  it.each([
    {
      label: "Haiku 5.5",
      efforts: ["high", "medium"],
      expected: "Haiku 5.5",
      id: "haiku",
      effort: "medium"
    },
    {
      label: "Haiku 5.5",
      efforts: ["none"],
      expected: "Haiku 5.5",
      id: "haiku",
      effort: "none"
    },
    {
      label: "Haiku 4.5",
      efforts: ["none"],
      expected: "Sonnet",
      id: "sonnet",
      effort: "medium"
    }
  ])(
    "uses an available Claude model and effort for $label ($efforts)",
    async ({ label, efforts, expected, id, effort }) => {
      const memoryApi = memoryModelFixture(() => ["claude"]);
      const result = await memoryApi.refresh();
      const haiku = result.readModel.capabilitySnapshots[0]!.models.find(
        (m) => m.id === "haiku"
      )!;
      haiku.displayName = label;
      haiku.reasoningEfforts = efforts;
      result.readModel.capabilitySnapshots[0]!.models.unshift({
        ...haiku,
        id: "default",
        model: "default",
        fullId: "anthropic/default",
        displayName: "Default (recommended)",
        reasoningEfforts: ["high", "medium"]
      });
      vi.spyOn(memoryApi, "refresh").mockResolvedValue(result);
      const save = vi.spyOn(memoryApi, "setMemoryModel");
      const { click } = await render({
        draft: { version: 2, step: "memory-model", selected: ["claude"] },
        memoryApi
      });
      expect(container.querySelector('[aria-label="Model"]')?.textContent).toBe(
        expected
      );
      await click("Save and continue");
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "claude",
          model: id,
          reasoning_effort: effort
        })
      );
    }
  );

  it("shows Default for Haiku 4.5 and saves without an effort override", async () => {
    const memoryApi = memoryModelFixture(() => ["claude"]);
    const result = await memoryApi.refresh();
    const haiku = result.readModel.capabilitySnapshots[0]!.models.find(
      (model) => model.id === "haiku"
    )!;
    haiku.displayName = "Haiku 4.5";
    haiku.reasoningEfforts = ["none"];
    vi.spyOn(memoryApi, "refresh").mockResolvedValue(result);
    const save = vi.spyOn(memoryApi, "setMemoryModel");
    const { click, select } = await render({
      draft: { version: 2, step: "memory-model", selected: ["claude"] },
      memoryApi
    });
    await select("Model", "Haiku 4.5");
    expect(
      container.querySelector('[aria-label="Reasoning"]')?.textContent
    ).toBe("Default");
    await select("Reasoning", "Default");
    await click("Save and continue");
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ model: "haiku", reasoning_effort: "none" })
    );
  });

  it("selects the first connected client after a retry even if discovery lists it last", async () => {
    const memoryApi = memoryModelFixture(() => ["codex", "pi"]);
    const refreshed = await memoryApi.refresh();
    refreshed.readModel.instances.reverse();
    vi.spyOn(memoryApi, "refresh").mockResolvedValue(refreshed);
    vi.spyOn(memoryApi, "list").mockRejectedValueOnce(
      new Error("Client discovery failed")
    );
    const save = vi.spyOn(memoryApi, "setMemoryModel");
    const { click } = await render({
      draft: { version: 2, step: "memory-model", selected: ["codex", "pi"] },
      memoryApi
    });
    expect(text()).toContain("Client discovery failed");
    expect(text()).not.toContain("Set up later");
    await click("Try again");
    expect(
      container.querySelector('[aria-label="AI Client"]')?.textContent
    ).toBe("Codex");
    expect(
      container.querySelector('[aria-label="Reasoning"]')?.textContent
    ).toBe("Medium");
    await click("Save and continue");
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "codex",
        model: "gpt-6-luna",
        reasoning_effort: "medium"
      })
    );
  });

  it("shows progress while checking saved models and allows a retry if that check fails", async () => {
    const memoryApi = memoryModelFixture(() => ["codex"]);
    const ready = await memoryApi.refresh();
    const pending = deferred<typeof ready>();
    const refresh = vi
      .spyOn(memoryApi, "refresh")
      .mockImplementationOnce(() => pending.promise);
    const { click } = await render({
      draft: { version: 2, step: "memory-model", selected: ["codex"] },
      memoryApi
    });
    expect(text()).toContain("Checking models…");
    expect(text()).not.toContain("Try again");
    const message = "Koed couldn’t check which models are available.";
    const failed = { ...ready, refreshed: false, refreshError: message };
    await act(async () => pending.resolve(failed));
    expect(text()).toContain(message);
    expect(text()).toContain("Codex");
    await click("Try again");
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(text()).not.toContain(message);
    expect(text()).not.toContain("Try again");
    await click("Save and continue");
    expect(text()).toContain("You’re all set.");
  });

  it("shows the provider on Pi model options and the selected value", async () => {
    const memoryApi = memoryModelFixture(() => ["pi"]);
    const save = vi.spyOn(memoryApi, "setMemoryModel");
    const { click, select } = await render({
      draft: { version: 2, step: "memory-model", selected: ["pi"] },
      memoryApi
    });
    const selected = () =>
      container.querySelector('[aria-label="Model"]')?.textContent;
    expect(selected()).toBe("GPT-5.6 Luna [openai]");
    await select("Model", "Sonnet [anthropic]");
    expect(selected()).toBe("Sonnet [anthropic]");
    await click("Save and continue");
    expect(save).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ provider: "pi", model: "anthropic/sonnet" })
    );
  });

  it("offers Back and Set up later when connected clients have no usable model", async () => {
    const memoryApi = memoryModelFixture(() => []);
    const save = vi.spyOn(memoryApi, "setMemoryModel");
    const { click } = await render({
      draft: { version: 2, step: "memory-model", selected: ["pi"] },
      memoryApi
    });
    expect(text()).toContain("No models available");
    await click("Back to history");
    await click("Back");
    await click("Connect");
    await importAll(click);
    await click("Set up later");
    expect(text()).toContain("You’re all set.");
    expect(save).not.toHaveBeenCalled();
  });
  it("starts final setup and client checks together", async () => {
    const { click, setup, invoke, complete } = await render();
    await click("Next");
    await click("Connect");
    await importAll(click);
    await click("Set up later");
    const inspection = deferred<DesktopSetupSnapshot>();
    setup.inspect.mockImplementationOnce(() => inspection.promise);
    invoke.mockClear();
    await click("Let’s go");
    expect(invoke).toHaveBeenCalledWith("status", undefined);
    expect(complete).not.toHaveBeenCalled();
    await act(async () => inspection.resolve(setupSnapshot()));
    expect(complete).toHaveBeenCalledOnce();
  });
  it("revalidates setup and clients at the Let’s go boundary", async () => {
    const { click, setStatus, complete } = await render();
    await click("Next");
    await click("Connect");
    await importAll(click);
    await click("Set up later");
    setStatus(serverStatus());
    await click("Let’s go");
    expect(complete).not.toHaveBeenCalled();
    expect(text()).toContain("Connect at least one ready, signed-in AI Client");
  });
  it("resumes a new draft with selection but fresh client checks", async () => {
    const { click } = await render({
      draft: {
        version: 2,
        step: "complete",
        selected: ["pi"],
        selectionInitialized: true
      }
    });
    expect(text()).toContain("Choose your AI Clients.");
    expect(text()).not.toContain("You’re all set.");
    expect(
      (
        container.querySelector(
          '[data-provider="codex"] input'
        ) as HTMLInputElement
      ).checked
    ).toBe(false);
    await click("Connect");
    expect(text()).toContain("Continue");
  });
  it("leaves theme preferences unchanged and offers no onboarding toggle", async () => {
    const { themeSet } = await render();
    expect(container.querySelector('[aria-label="Color theme"]')).toBeNull();
    expect(themeSet).not.toHaveBeenCalled();
  });
  it("retries saving the completion draft before permitting Let’s go", async () => {
    const { click, saveDraft, complete } = await render();
    await click("Next");
    await click("Connect");
    await importAll(click);
    saveDraft.mockRejectedValueOnce(new Error("Disk temporarily unavailable"));
    await click("Set up later");
    expect(text()).toContain("Disk temporarily unavailable");
    await click("Let’s go");
    expect(complete).not.toHaveBeenCalled();
    await click("Retry saving progress");
    await click("Let’s go");
    expect(complete).toHaveBeenCalledOnce();
  });
  it("retains legacy draft customization in the new resumable draft", async () => {
    const { saveDraft } = await render({
      draft: {
        step: "maker",
        agent: { name: "Mika", look: DEFAULT_AGENT_LOOK }
      }
    });
    expect(saveDraft).toHaveBeenLastCalledWith(
      expect.objectContaining({
        version: 2,
        agent: expect.objectContaining({ name: "Mika" })
      })
    );
  });
  it("blocks Let’s go when local setup changed after connection", async () => {
    const { click, setup, complete } = await render();
    await click("Next");
    await click("Connect");
    await importAll(click);
    await click("Set up later");
    setup.inspect.mockResolvedValueOnce(setupSnapshot("ready", "changed"));
    await click("Let’s go");
    expect(complete).not.toHaveBeenCalled();
    expect(text()).toContain("Local setup needs another check");
    expect(text()).toContain("Get Started");
  });
  it("does not allow double connection or completion while an operation is pending", async () => {
    const { click, invoke, complete } = await render({
      status: serverStatus(["codex"])
    });
    await click("Next");
    const original = invoke.getMockImplementation()!;
    const pending = deferred<{ ok: boolean }>();
    invoke.mockImplementationOnce(() => pending.promise);
    await click("Connect");
    expect(text()).not.toContain("Continue");
    expect(
      invoke.mock.calls.filter(([cmd]) => cmd === "setup_codex")
    ).toHaveLength(1);
    await act(async () => {
      await original("setup_codex");
      pending.resolve({ ok: true });
    });
    await importAll(click);
    await click("Set up later");
    const finishing = deferred<void>();
    complete.mockImplementationOnce(() => finishing.promise);
    await click("Let’s go");
    expect(text()).toContain("Opening Koed…");
    expect(complete).toHaveBeenCalledOnce();
    await act(async () => finishing.resolve());
  });
  it("allows a starting runtime with a healthy API and fresh authenticated profile", async () => {
    const status = serverStatus(["codex"], ["codex"]);
    status.lifecycle = { state: "starting", message: "Starting" };
    const { click } = await render({ status });
    await click("Next");
    await click("Connect");
    expect(text()).toContain("Continue");
  });
  it("recovers a rejected setup run instead of remaining stuck in progress", async () => {
    const { click, setup, emit } = await render({
      snapshot: setupSnapshot("ready")
    });
    const run = deferred<DesktopSetupSnapshot>();
    setup.run.mockImplementationOnce(() => run.promise);
    await click("Get Started");
    await click("Continue");
    await emit({ ...setupSnapshot("running", "run"), sequence: 2 });
    await act(async () => run.reject(new Error("Setup bridge disconnected")));
    expect(text()).toContain("Setup bridge disconnected");
    expect(text()).toContain("Check again");
    setup.inspect.mockResolvedValueOnce(setupSnapshot("ready", "recovered"));
    await click("Check again");
    expect(text()).toContain("Get Started");
  });
  it("does not let an inspection error preserve an old ready screen", async () => {
    const { click, setup, complete } = await render();
    await click("Next");
    await click("Connect");
    await importAll(click);
    await click("Set up later");
    setup.inspect.mockRejectedValueOnce(new Error("Inspection unavailable"));
    await click("Let’s go");
    expect(complete).not.toHaveBeenCalled();
    expect(text()).toContain("Check again");
    expect(text()).not.toContain("Your Koed is ready.");
  });
});
