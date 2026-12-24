// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopFeatureFlagsFromEnvironment } from "../../ipc/desktop-feature-flags.js";
import { defaultPresentationPreferences } from "../../ipc/presentation-preferences-protocol.js";
import {
  currentKinResolution,
  setKinResolution
} from "../state/kin-resolution.js";
import type {
  DesktopStatusStore,
  StatusSnapshot
} from "../services/desktop-commands.js";
import type { ThemeStore, ThemeSnapshot } from "../state/theme.js";
import { memoryModelFixture } from "./onboarding/memory-model.fixture.js";
import { V1Settings } from "./settings.js";
import { useSummaryRefresh } from "./project-page/use-summary-refresh.js";
import {
  conversationSummaryIngredients,
  conversationSummaryPrompt,
  projectSummaryIngredients,
  projectSummaryPrompt
} from "@koed-labs/shared/floating-kin";
import type {
  AccountDesktopApi,
  AccountState
} from "@koed-labs/shared/account";

describe("V1Settings", () => {
  const container = document.body;
  const expectModelDescription = (expected: string) => {
    const link = container.querySelector(
      '[aria-label="Open Memory Model settings"]'
    )!;
    const id = link.getAttribute("aria-describedby");
    const description = document.getElementById(id ?? "");
    expect(description?.textContent).toBe(expected);
    expect(link.contains(description)).toBe(true);
  };
  let mount: HTMLDivElement;
  let root: Root;
  let snapshot: StatusSnapshot;
  let theme: ThemeSnapshot;
  let statusStore: DesktopStatusStore;
  let themeStore: ThemeStore;
  let run: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    mount = document.createElement("div");
    document.body.append(mount);
    root = createRoot(mount);
    snapshot = { status: null, busyCommand: null, error: null, revision: 0 };
    theme = {
      preference: "system",
      resolved: "dark",
      loading: false,
      error: null
    };
    run = vi.fn(async () => ({ ok: true }));
    statusStore = {
      current: () => snapshot,
      subscribe: () => () => undefined,
      refresh: vi.fn(async () => null),
      run
    } as unknown as DesktopStatusStore;
    themeStore = {
      current: () => theme,
      subscribe: () => () => undefined,
      set: vi.fn(async (preference: "system" | "light" | "dark") => ({
        ...theme,
        preference
      }))
    } as unknown as ThemeStore;
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    mount.remove();
    delete window.koedDesktop;
    setKinResolution("max");
  });
  const render = async (
    initialTab: ComponentProps<typeof V1Settings>["initialTab"] = "general",
    overrides: Partial<ComponentProps<typeof V1Settings>> = {}
  ) => {
    await act(async () =>
      root.render(
        <V1Settings
          initialTab={initialTab}
          statusStore={statusStore}
          themeStore={themeStore}
          onClose={vi.fn()}
          {...overrides}
        />
      )
    );
  };
  it("describes the update dot on the About tab only while an update is available", async () => {
    const update = {
      state: {
        installedVersion: "0.10.0",
        status: "available" as const,
        release: { version: "0.11.0", summary: "New" },
        checkedAt: "2026-11-06T00:00:00.000Z"
      },
      error: null,
      busy: false,
      check: async () => undefined,
      open: async () => undefined,
      download: async () => undefined,
      install: async () => undefined
    };
    await render("general", { update });
    const about = container.querySelector<HTMLButtonElement>(
      "#v1-settings-tab-about"
    )!;
    expect(about.textContent?.trim()).toBe("About");
    expect(about.getAttribute("aria-description")).toBe(
      "Koed 0.11.0 update available"
    );
    expect(about.querySelector(".desktop-update-dot")).not.toBeNull();
    await act(async () => about.click());
    expect(about.getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).toContain("Koed 0.11.0 is available");
    await render("general", {
      update: {
        ...update,
        state: { ...update.state, status: "current", release: null }
      }
    });
    expect(about.hasAttribute("aria-description")).toBe(false);
    expect(about.querySelector(".desktop-update-dot")).toBeNull();
  });
  it("keeps account access outside Settings when sign-in is available", async () => {
    const state: AccountState = {
      status: "signed_out",
      profile: null,
      busy: false,
      stale: false,
      message: null,
      revision: 0
    };
    const accountApi = {
      getState: vi.fn(async () => state),
      onStateChanged: vi.fn(() => () => undefined)
    } as unknown as AccountDesktopApi;
    window.koedDesktop = { account: accountApi } as typeof window.koedDesktop;
    await render("general");
    expect(
      container.querySelector('[data-settings-page="profile"]')
    ).toBeNull();
    expect(container.textContent).not.toContain("Your profile");
    expect(container.querySelector('[aria-label="Theme"]')).not.toBeNull();
    expect(accountApi.getState).not.toHaveBeenCalled();
    expect(accountApi.onStateChanged).not.toHaveBeenCalled();
  });
  it("keeps summary generation manual and shows collapsed Project and Conversation details", async () => {
    const api = {
      ...memoryModelFixture(() => ["codex"]),
      set: vi.fn(),
      reset: vi.fn()
    };
    const scope = "settings-summary-test";
    const storageKey = `koed:summary-refresh:${scope}`;
    localStorage.setItem(
      storageKey,
      JSON.stringify({ conversation: 5, project: 60 })
    );
    function SettingsWithSummaryCadence() {
      const summaryRefresh = useSummaryRefresh(scope);
      return (
        <>
          <output aria-label="Effective summary cadence">
            {summaryRefresh.value.conversation}
          </output>
          <V1Settings
            initialTab="summaries"
            statusStore={statusStore}
            themeStore={themeStore}
            onClose={() => {}}
            summaryRefresh={summaryRefresh}
            localAiClients={api}
          />
        </>
      );
    }
    try {
      await render("summaries");
      expect(
        container.querySelector('[aria-label="Summaries auto-refresh"]')
      ).toBeNull();

      await act(async () => root.render(<SettingsWithSummaryCadence />));
      const panel = container.querySelector('[role="tabpanel"]')!;
      const groups = [...panel.querySelectorAll(".group-block")];
      for (const [title, expectedIngredients, expectedPrompt] of [
        [
          "Conversation summaries",
          conversationSummaryIngredients,
          conversationSummaryPrompt
        ],
        ["Project summaries", projectSummaryIngredients, projectSummaryPrompt]
      ] as const) {
        const group = groups.find(
          (node) => node.querySelector("h3")?.textContent === title
        );
        expect(group).toBeDefined();
        const [ingredients, prompt] =
          group!.querySelectorAll<HTMLDetailsElement>(".v1-summary-disclosure");
        expect(ingredients?.firstElementChild?.textContent).toBe("Ingredients");
        expect(prompt?.firstElementChild?.textContent).toBe("Prompt");
        expect(ingredients?.open).toBe(false);
        expect(prompt?.open).toBe(false);
        expect(prompt?.textContent).toContain(expectedPrompt);
        expect(
          Array.from(ingredients!.querySelectorAll("li")).map(
            (item) => item.textContent
          )
        ).toEqual(expectedIngredients);
      }
      expectModelDescription("Codex · GPT-5.6 Luna · Low reasoning");

      expect(
        panel.querySelector('[aria-label="Summaries auto-refresh"]')
      ).toBeNull();
      expect(
        container.querySelector('[aria-label="Effective summary cadence"]')
          ?.textContent
      ).toBe("0");
      expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual({
        conversation: 5,
        project: 60
      });

      await act(async () =>
        panel
          .querySelector<HTMLButtonElement>(
            '[aria-label="Open Memory Model settings"]'
          )!
          .click()
      );
      expect(
        container
          .querySelector("#v1-settings-tab-summaries")
          ?.getAttribute("aria-selected")
      ).toBe("true");
      expect(document.activeElement?.getAttribute("aria-label")).toBe(
        "Back to Summaries"
      );
      expect(panel.querySelector(".page-heading h2")?.textContent).toBe(
        "Memory Model"
      );
      expect(panel.querySelector(".client-row")).toBeNull();
      await backTo("Summaries");
    } finally {
      localStorage.removeItem(storageKey);
    }
  });
  it("writes theme through the existing ThemeStore", async () => {
    await render();
    await act(async () =>
      (
        container.querySelector(
          "[aria-label=Theme] button:nth-child(2)"
        ) as HTMLButtonElement
      ).click()
    );
    expect(themeStore.set).toHaveBeenCalledWith("light");
  });

  it("opens Graphics from General and saves independent window preferences", async () => {
    const launch = {
      get: vi.fn(async () => ({
        enabled: false,
        status: "disabled" as const,
        supported: true
      })),
      set: vi.fn(async (enabled: boolean) => ({
        enabled,
        status: enabled ? ("enabled" as const) : ("disabled" as const),
        supported: true
      }))
    };
    let preferences = { ...defaultPresentationPreferences, showMenuBar: false };
    const presentation = {
      get: vi.fn(async () => preferences),
      set: vi.fn(async (value: Partial<typeof preferences>) => {
        preferences = { ...preferences, ...value };
        return preferences;
      })
    };
    const restart = vi.fn(async () => undefined);
    await render("general", {
      launchAtStartup: launch,
      presentationPreferences: presentation,
      onRestartOnboarding: restart
    });
    const deviceSection = [...container.querySelectorAll("section")].find(
      (section) => section.querySelector("h3")?.textContent === "On this device"
    )!;
    for (const label of ["Open Koed at login", "Show Koed in the menu bar"]) {
      const controls = container.querySelectorAll(
        `[role="switch"][aria-label="${label}"]`
      );
      expect(controls).toHaveLength(1);
      expect(deviceSection.contains(controls[0]!)).toBe(true);
    }
    const setupButtons = [
      ...container.querySelectorAll<HTMLButtonElement>("button")
    ].filter((button) => button.textContent === "Run setup again");
    expect(setupButtons).toHaveLength(1);
    expect(deviceSection.contains(setupButtons[0]!)).toBe(true);
    expect(launch.get).toHaveBeenCalledOnce();
    expect(presentation.get).toHaveBeenCalledOnce();
    const login = container.querySelector(
      '[role="switch"][aria-label="Open Koed at login"]'
    ) as HTMLButtonElement;
    const gpuSelector = '[role="switch"][aria-label="Graphics acceleration"]';
    expect(container.querySelector(gpuSelector)).toBeNull();
    const menu = container.querySelector(
      '[role="switch"][aria-label="Show Koed in the menu bar"]'
    ) as HTMLButtonElement;
    expect(menu.getAttribute("aria-checked")).toBe("false");
    await act(async () => login.click());
    expect(launch.set).toHaveBeenCalledWith(true);
    await act(async () => menu.click());
    expect(presentation.set).toHaveBeenCalledWith({
      showMenuBar: true
    });
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "Run setup again")!
        .click()
    );
    expect(restart).toHaveBeenCalledOnce();
    const graphics = deviceSection.querySelector<HTMLButtonElement>(
      '[data-settings-page="graphics"]'
    )!;
    expect(graphics.querySelector(".link-icon")).toBeNull();
    await act(async () => graphics.click());
    expect(container.querySelector(".page-heading h2")?.textContent).toBe(
      "Graphics"
    );
    expect(
      container.querySelector('[aria-label="Back to General"]')
    ).toBeTruthy();
    const slider = container.querySelector<HTMLInputElement>(
      'input[aria-label="Kin resolution"]'
    )!;
    expect(slider.value).toBe("2");
    await act(async () =>
      slider.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowLeft",
          bubbles: true
        })
      )
    );
    expect(presentation.set).toHaveBeenLastCalledWith({
      kinResolution: "balanced"
    });
    expect(slider.value).toBe("1");
    expect(currentKinResolution()).toBe("balanced");
    const gpu = container.querySelector<HTMLButtonElement>(gpuSelector)!;
    expect(gpu.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain(
      "Takes effect after restarting Koed."
    );
    await act(async () => gpu.click());
    expect(presentation.set).toHaveBeenLastCalledWith({
      graphicsAcceleration: false
    });
    expect(preferences).toMatchObject({
      showMenuBar: true,
      kinResolution: "balanced"
    });
  });
  it.each([
    ["MacIntel", true],
    ["Linux x86_64", false]
  ] as const)(
    "only offers the Chief of Staff switch on macOS (%s)",
    async (platform, supported) => {
      const platformGetter = vi
        .spyOn(navigator, "platform", "get")
        .mockReturnValue(platform);
      const defaults = {
        ...defaultPresentationPreferences,
        showMenuBar: false
      };
      const presentation = {
        get: vi.fn(async () => defaults),
        set: vi.fn(async (value: Partial<typeof defaults>) => ({
          ...defaults,
          ...value
        }))
      };
      try {
        await render("general", { presentationPreferences: presentation });
        const toggle = container.querySelector<HTMLButtonElement>(
          '[role="switch"][aria-label="Chief of Staff"]'
        );
        if (!supported) {
          expect(toggle).toBeNull();
          return;
        }
        expect(
          container
            .querySelector('[data-settings-page="graphics"]')
            ?.previousElementSibling?.contains(toggle)
        ).toBe(true);
        expect(toggle?.getAttribute("aria-checked")).toBe("false");
        await act(async () => toggle?.click());
        expect(presentation.set).toHaveBeenCalledWith({
          floatingKin: true
        });
        expect(toggle?.getAttribute("aria-checked")).toBe("true");
        await act(async () => toggle?.click());
        expect(presentation.set).toHaveBeenLastCalledWith({
          floatingKin: false
        });
      } finally {
        platformGetter.mockRestore();
      }
    }
  );

  it("restores the saved graphics preferences when a write fails", async () => {
    const presentation = {
      get: vi.fn(async () => defaultPresentationPreferences),
      set: vi.fn(async () => {
        throw new Error("unavailable");
      })
    };
    await render("general", {
      initialPage: "graphics",
      presentationPreferences: presentation
    });
    const gpu = container.querySelector(
      '[role="switch"][aria-label="Graphics acceleration"]'
    ) as HTMLButtonElement;
    await act(async () => gpu.click());
    expect(gpu.getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "could not be changed"
    );
    const slider = container.querySelector<HTMLInputElement>(
      'input[aria-label="Kin resolution"]'
    )!;
    await act(async () =>
      slider.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowLeft",
          bubbles: true
        })
      )
    );
    expect(presentation.set).toHaveBeenLastCalledWith({
      kinResolution: "balanced"
    });
    expect(slider.value).toBe("2");
    expect(currentKinResolution()).toBe("max");
  });

  it("keeps the latest Kin selection while an earlier save is pending", async () => {
    let preferences = { ...defaultPresentationPreferences };
    let completeFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      completeFirst = resolve;
    });
    const save = (patch: Partial<typeof preferences>) => {
      preferences = { ...preferences, ...patch };
      return preferences;
    };
    const presentation = {
      get: vi.fn(async () => preferences),
      set: vi
        .fn(async (patch: Partial<typeof preferences>) => save(patch))
        .mockImplementationOnce(async (patch) => {
          await firstWrite;
          return save(patch);
        })
    };
    await render("general", {
      initialPage: "graphics",
      presentationPreferences: presentation
    });
    const slider = container.querySelector<HTMLInputElement>(
      'input[aria-label="Kin resolution"]'
    )!;
    const press = (key: string) =>
      act(async () => {
        slider.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true })
        );
      });
    await press("ArrowLeft");
    expect(slider.value).toBe("1");
    await press("ArrowRight");
    expect(slider.value).toBe("2");
    expect(presentation.set).toHaveBeenCalledExactlyOnceWith({
      kinResolution: "balanced"
    });
    await act(async () => completeFirst());
    expect(presentation.set).toHaveBeenLastCalledWith({ kinResolution: "max" });
    expect(slider.value).toBe("2");
    expect(currentKinResolution()).toBe("max");
  });
  it("describes mixed task assignments on the AI models button", async () => {
    await render("ai", {
      localAiClients: {
        ...memoryModelFixture(() => ["codex", "pi"]),
        set: vi.fn(),
        reset: vi.fn()
      }
    });
    expectModelDescription("Different models by task");
  });
  it.each([
    { levels: ["medium"], selected: null, expected: "none" },
    { levels: ["low", "high"], selected: "High", expected: "high" }
  ])(
    "shows Grok reasoning choices for $levels in Settings",
    async ({ levels, selected, expected }) => {
      const fixture = memoryModelFixture(
        () => ["grok-build"],
        undefined,
        levels
      );
      const save = vi.fn(fixture.setMemoryModel);
      await render("ai", {
        localAiClients: {
          ...fixture,
          set: vi.fn(),
          reset: vi.fn(),
          setMemoryModel: save
        }
      });
      await openModel();
      await chooseModelField("AI Client", "Grok Build");
      const trigger = container.querySelector<HTMLButtonElement>(
        '[role="combobox"][aria-label="Reasoning"]'
      )!;
      expect(trigger.textContent).toBe(selected ? "Default" : "Medium (fixed)");
      expect(trigger.disabled).toBe(!selected);
      if (selected) await chooseModelField("Reasoning", selected);
      await clickButton("Save");
      expect(save).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          provider: "grok-build",
          model: "grok-4.7",
          reasoning_effort: expected
        })
      );
    }
  );

  it("distinguishes Pi models with the same name by provider and saves the full model ID", async () => {
    const fixture = memoryModelFixture(() => ["pi"]);
    const { readModel } = await fixture.list();
    readModel.capabilitySnapshots[0]!.models = ["radius", "test-gateway"].map(
      (provider) => ({
        provider,
        id: `${provider}/cheap`,
        fullId: `${provider}/cheap`,
        model: "cheap",
        displayName: "cheap",
        reasoningEfforts: ["low"]
      })
    );
    const save = vi.fn(fixture.setMemoryModel);
    await render("ai", {
      localAiClients: {
        ...fixture,
        list: async () => ({ operation: "list", readModel }),
        refresh: async () => ({ operation: "refresh", readModel }),
        set: vi.fn(),
        reset: vi.fn(),
        setMemoryModel: save
      }
    });
    await openModel();
    const selected = () =>
      container.querySelector('[aria-label="Model"]')?.textContent;
    await chooseModelField("AI Client", "Pi");
    expect(selected()).toBe("cheap [radius]");
    await chooseModelField("Model", "cheap [test-gateway]");
    expect(selected()).toBe("cheap [test-gateway]");
    await clickButton("Save");
    expect(save).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        provider: "pi",
        model: "test-gateway/cheap",
        reasoning_effort: "low"
      })
    );
  });

  it("shows a single memory model for synthesis-capable clients and hides Conversation defaults", async () => {
    const assignment = {
      provider: "codex" as const,
      ai_client_instance_id: "codex-local",
      model: "model-a",
      reasoning_effort: "medium",
      timeout_ms: 120000,
      max_attempts: 2
    };
    const readModel = {
      instances: [
        {
          instanceId: "codex-local",
          driverId: "codex",
          displayName: "Codex",
          enabled: true
        }
      ],
      capabilitySnapshots: [
        {
          instanceId: "codex-local",
          authenticationState: "authenticated",
          healthState: "healthy",
          stale: false,
          expiresAt: "2099-01-01T00:00:00Z",
          localSynthesis: {
            support: "supported",
            readiness: "ready"
          },
          models: [
            {
              id: "model-a",
              fullId: "openai/model-a",
              model: "model-a",
              displayName: "Model A",
              reasoningEfforts: ["medium", "high"]
            }
          ]
        }
      ],
      settings: [],
      defaults: {
        ...Object.fromEntries(
          [
            "mcp_memory_answer",
            "lcm_summary",
            "session_title",
            "curated_memory_review"
          ].map((key) => [
            key,
            { available: true, persistable: true, assignment }
          ])
        )
      }
    } as never;
    const localAiClients = {
      list: vi.fn(async () => ({ operation: "list" as const, readModel })),
      refresh: vi.fn(async () => ({
        operation: "refresh" as const,
        readModel
      })),
      set: vi.fn(async () => ({ operation: "set" as const, readModel })),
      reset: vi.fn()
    };
    await render("ai", { localAiClients });
    expect(container.textContent).toContain("Memory Model");
    expect(container.querySelector('[aria-label="AI Client"]')).toBeNull();
    const modelLink = container.querySelector(
      '[data-settings-page="memory-model"]'
    );
    expect(
      modelLink?.closest("section")?.querySelector("h3")?.textContent
    ).toBe("Model settings");
    expectModelDescription("Codex · Model A · Medium reasoning");
    await openModel();
    expect(container.textContent).not.toContain("Model settings");
    expect(container.querySelector(".page-heading p")?.textContent).toContain(
      "The model and reasoning level you save here apply to all four tasks below."
    );
    expect(container.textContent).not.toContain("Where Koed uses this model");
    const usage = container.querySelector('ul[aria-label="Memory tasks"]')!;
    const selector = container
      .querySelector(".memory-model-row")!
      .closest("section")!;
    expect(selector.querySelector("h3")?.textContent).toBe("Choose a model");
    expect(
      usage.compareDocumentPosition(selector) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      [...usage.querySelectorAll("strong")].map((task) => task.textContent)
    ).toEqual([
      "Memory Answers",
      "LCM summaries",
      "Session titles",
      "Curated Memory reviews"
    ]);
    expect(container.querySelector("[data-toast]")).toBeNull();
    expect(container.textContent).not.toContain("New Conversations");
    expect(
      container.querySelector('[aria-label="AI Client"]')?.textContent
    ).toContain("Codex");
    expect(container.querySelector('[aria-label="Model"]')?.textContent).toBe(
      "Model A"
    );
    expect(localAiClients.set).not.toHaveBeenCalled();
  });
  it("can replace an incomplete Pi default with Codex and retain each task’s limits", async () => {
    const api = {
      ...memoryModelFixture(() => ["codex"]),
      set: vi.fn(),
      reset: vi.fn()
    };
    const save = vi.spyOn(api, "setMemoryModel");
    await render("ai", { localAiClients: api });
    await openModel();
    await chooseModelField("AI Client", "Codex");
    const button = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Save"
    )!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "codex",
        limits: {
          mcp_memory_answer: { timeout_ms: 1800000, max_attempts: 2 },
          lcm_summary: { timeout_ms: 240000, max_attempts: 4 },
          session_title: { timeout_ms: 240000, max_attempts: 4 },
          curated_memory_review: { timeout_ms: 90000, max_attempts: 2 }
        }
      })
    );
    expect(
      container.querySelector('[data-toast][data-tone="success"]')?.textContent
    ).toContain("Saved for all memory tasks.");
    expect(
      container.querySelector(".memory-model-settings")?.textContent
    ).not.toContain("Saved for all");
    await backTo("AI models");
    expect(document.activeElement?.textContent).toContain(
      "Codex · GPT-5.6 Luna"
    );
    await clickButton("Dismiss notification");
    await openModel();
    expect(container.querySelector("[data-toast]")).toBeNull();
  });
  it("restores navigation focus if the dialog takes it after a toast disappears", async () => {
    await render("summaries");
    await openModel();
    vi.useFakeTimers({
      toFake: ["requestAnimationFrame", "cancelAnimationFrame"]
    });
    await backTo("Summaries");
    const link = document.activeElement;
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    dialog.focus();
    expect(document.activeElement).toBe(dialog);
    await act(async () => {
      vi.advanceTimersToNextFrame();
    });
    expect(document.activeElement).toBe(link);

    await openModel();
    const close = container.querySelector<HTMLButtonElement>(
      '[aria-label="Close settings"]'
    )!;
    close.focus();
    await act(async () => {
      vi.advanceTimersToNextFrame();
    });
    expect(document.activeElement).toBe(close);
  });

  it("updates Summaries when a save finishes after navigating back", async () => {
    const fixture = memoryModelFixture(() => ["codex"]);
    const refresh = vi.fn(fixture.refresh);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await render("summaries", {
      localAiClients: {
        ...fixture,
        refresh,
        set: vi.fn(),
        reset: vi.fn(),
        setMemoryModel: async (input) => {
          await pending;
          return fixture.setMemoryModel(input);
        }
      }
    });
    expect(refresh).not.toHaveBeenCalled();
    await openModel();
    expect(refresh).toHaveBeenCalledOnce();
    await chooseModelField("AI Client", "Codex");
    await chooseModelField("Reasoning", "High");
    await clickButton("Save");
    await backTo("Summaries");
    expect(container.querySelector("[data-toast]")).toBeNull();
    await act(async () => finish());
    expect(document.activeElement?.textContent).toContain(
      "Codex · GPT-5.6 Luna · High reasoning"
    );
    expectModelDescription("Codex · GPT-5.6 Luna · High reasoning");
    expect(
      container.querySelectorAll('[data-toast][data-tone="success"]')
    ).toHaveLength(1);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("keeps a failed save editable without showing success", async () => {
    const fixture = memoryModelFixture(() => ["codex"]);
    await render("ai", {
      localAiClients: {
        ...fixture,
        set: vi.fn(),
        reset: vi.fn(),
        setMemoryModel: vi
          .fn()
          .mockRejectedValue(new Error("Could not write settings"))
      }
    });
    await openModel();
    await chooseModelField("AI Client", "Codex");
    await clickButton("Save");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not save the Memory Model."
    );
    expect(container.textContent).not.toContain("Could not write settings");
    await clickButton("View details");
    expect(container.textContent).toContain("Could not write settings");
    expect(container.querySelector("[data-toast]")).toBeNull();
    await clickButton("Revert");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("only shows a status refresh error from View details on either AI settings page", async () => {
    const diagnostic = "Status RPC failed with ECONNRESET.";
    snapshot = { ...snapshot, error: diagnostic };
    await render("ai");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not refresh Koed status."
    );
    expect(container.textContent).not.toContain(diagnostic);
    await clickButton("View details");
    expect(container.textContent).toContain(diagnostic);

    await openModel();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not refresh Koed status."
    );
    expect(container.textContent).not.toContain(diagnostic);
    await clickButton("View details");
    expect(container.textContent).toContain(diagnostic);
    await clickButton("Hide details");
    expect(container.textContent).not.toContain(diagnostic);
  });

  it("keeps model discovery errors behind View details", async () => {
    const diagnostic = "Model catalog request timed out.";
    const fixture = memoryModelFixture(() => ["codex"]);
    await render("ai", {
      localAiClients: {
        ...fixture,
        set: vi.fn(),
        reset: vi.fn(),
        refresh: vi.fn().mockRejectedValue(new Error(diagnostic))
      }
    });
    await openModel();
    expect(container.textContent).toContain(
      "Couldn’t check model availability."
    );
    expect(container.textContent).not.toContain(diagnostic);
    await clickButton("View details");
    expect(container.textContent).toContain(diagnostic);
  });

  it("keeps signed-out Claude connected without offering Repair for sign-in", async () => {
    const writeText = vi.fn(async () => undefined);
    window.koedDesktop = {
      clipboard: { writeText }
    } as unknown as typeof window.koedDesktop;
    snapshot = {
      ...snapshot,
      status: {
        claudeCode: {
          configured: true,
          state: "needs_attention",
          details: { captureConfigured: true, mcpConfigured: true }
        },
        aiClients: {
          claude: {
            installed: { state: "healthy" },
            authentication: "unauthenticated",
            capabilities: []
          }
        }
      } as never
    };
    run.mockResolvedValue({ ok: false });
    await render("ai");
    const row = container.querySelector('.client-row[data-client="claude"]')!;
    expect(row.querySelector('[data-slot="badge"]')?.textContent).toBe(
      "Connected"
    );
    expect(row.textContent).not.toContain("Sign in");
    expect(row.querySelector('[aria-label="Repair Claude Code"]')).toBeNull();
    await openModel();
    expect(container.textContent).toContain(
      "Run this command in your terminal to sign in to Claude Code."
    );
    await clickButton("Copy command");
    expect(writeText).toHaveBeenCalledWith("claude auth login");
    await clickButton("Check Claude Code again");
    expect(run).toHaveBeenCalledWith("check_claude");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  const clickButton = async (label: string) => {
    await act(async () => {
      const button = [
        ...container.querySelectorAll<HTMLButtonElement>("button")
      ].find(
        (item) =>
          item.textContent === label ||
          item.getAttribute("aria-label") === label
      );
      expect(button).toBeDefined();
      button!.click();
    });
  };

  const chooseModelField = async (label: string, value: string) => {
    const trigger = container.querySelector<HTMLButtonElement>(
      `[role="combobox"][aria-label="${label}"]`
    )!;
    await act(async () =>
      trigger.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })
      )
    );
    const option = [
      ...container.querySelectorAll<HTMLElement>('[role="option"]')
    ].find((item) => item.textContent === value);
    expect(option).toBeDefined();
    await act(async () => option!.click());
  };

  const openModel = () => clickButton("Open Memory Model settings");
  const backTo = async (section: string) => {
    await act(async () => {
      const returned = new Promise<void>((resolve) =>
        window.addEventListener("popstate", () => resolve(), { once: true })
      );
      container
        .querySelector<HTMLButtonElement>(`[aria-label="Back to ${section}"]`)!
        .click();
      await returned;
    });
    expect(document.activeElement?.getAttribute("data-settings-page")).toBe(
      "memory-model"
    );
    expect(
      container.querySelector('[role="tab"][aria-selected="true"]')?.textContent
    ).toBe(section);
  };

  const confirmClientChange = async (label: string) => {
    const dialog = container.querySelector(".v1-settings-confirm")!;
    const button = [...dialog.querySelectorAll("button")].find(
      (item) => item.textContent === label
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };

  const confirmRepair = async (id: string, label: string) => {
    await clickButton(`Repair ${label}`);
    expect(
      container.querySelector('.v1-settings-confirm[role="dialog"]')
        ?.textContent
    ).toContain(`Repair ${label}?`);
    expect(run).not.toHaveBeenCalled();
    await confirmClientChange("Repair");
    expect(run).toHaveBeenCalledWith(`repair_${id}`, {
      operatorConsented: true
    });
  };

  it.each([
    [
      "antigravity",
      "Antigravity",
      false,
      "Allow import",
      "Allow import",
      "enable_antigravity_history"
    ],
    [
      "antigravity",
      "Antigravity",
      true,
      "Stop import",
      "Withdraw access",
      "disable_antigravity_history"
    ],
    [
      "antigravityApp",
      "Antigravity",
      false,
      "Allow import",
      "Allow import",
      "enable_antigravity_history"
    ],
    [
      "antigravityApp",
      "Antigravity",
      true,
      "Stop import",
      "Withdraw access",
      "disable_antigravity_history"
    ]
  ])(
    "changes %s History only after confirmation (%s, previously authorized=%s)",
    async (key, clientLabel, authorized, label, confirm, command) => {
      snapshot = {
        ...snapshot,
        status: {
          [String(key)]: {
            configured: true,
            detected: true,
            state: "healthy",
            details: { captureConnected: true, historyAuthorized: authorized }
          }
        } as never
      };
      await render("ai");
      const choose = async () => {
        await clickButton(`${clientLabel} actions`);
        await act(async () =>
          [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')]
            .find((item) => item.textContent === label)!
            .click()
        );
      };
      await choose();
      await clickButton("Cancel");
      expect(run).not.toHaveBeenCalled();
      await choose();
      expect(run).not.toHaveBeenCalled();
      await clickButton(confirm);
      expect(run).toHaveBeenCalledExactlyOnceWith(command, {
        operatorConsented: true
      });
    }
  );

  it.each(["antigravity", "antigravityApp"])(
    "keeps Disconnect and Repair available when the %s hook breaks",
    async (key) => {
      snapshot = {
        ...snapshot,
        status: {
          [key]: {
            configured: false,
            detected: true,
            state: "not_configured",
            details: {
              captureConnected: true,
              historyAuthorized: true,
              version: "1.5.24"
            }
          }
        } as never
      };
      await render("ai");
      expect(
        container.querySelector('[data-client="antigravity"]')?.textContent
      ).toContain("1.5.24");
      await clickButton("Antigravity actions");
      const items = [
        ...container.querySelectorAll<HTMLElement>('[role="menuitem"]')
      ];
      expect(items.map((item) => item.textContent)).toEqual(
        expect.arrayContaining(["Stop import", "Disconnect"])
      );
      expect(
        container.querySelector('[aria-label="Repair Antigravity"]')
      ).not.toBeNull();
      await act(async () =>
        items.find((item) => item.textContent === "Disconnect")!.click()
      );
      expect(run).not.toHaveBeenCalled();
      await clickButton("Disconnect");
      expect(run).toHaveBeenCalledExactlyOnceWith("remove_antigravity", {
        operatorConsented: true
      });
    }
  );

  it.each([true, false])(
    "keeps the Antigravity connection status separate from model setup (%s)",
    async (connected) => {
      snapshot = {
        ...snapshot,
        status: {
          antigravity: {
            configured: connected,
            detected: true,
            state: connected ? "healthy" : "not_configured",
            details: { captureConnected: connected }
          }
        } as never
      };
      const fixture = memoryModelFixture(
        () => ["antigravity"],
        () => true
      );
      const { readModel } = await fixture.list();
      readModel.instances[0]!.enabled = connected;
      await render("ai", {
        localAiClients: {
          ...fixture,
          list: async () => ({ operation: "list", readModel }),
          refresh: async () => ({ operation: "refresh", readModel }),
          set: vi.fn(),
          reset: vi.fn()
        }
      });
      const row = container.querySelector('[data-client="antigravity"]')!;
      expect(!!row.querySelector('[aria-label="Connect Antigravity"]')).toBe(
        !connected
      );
      expect(row.textContent).not.toContain("Memory Model");
    }
  );

  it.each([true, "signed_out"] as const)(
    "starts private profile setup only when saving an Antigravity model (%s)",
    async (profileRequirement) => {
      let authenticated = false;
      const writeText = vi.fn(async () => {});
      window.koedDesktop = { clipboard: { writeText } } as never;
      const fixture = memoryModelFixture(
        () => ["codex", "antigravity"],
        () => !authenticated && profileRequirement
      );
      const save = vi.spyOn(fixture, "setMemoryModel");
      const check = vi.fn(async () => ({
        result: { capabilityRefresh: { refreshed: true } },
        status: snapshot.status
      }));
      Object.assign(statusStore, { runWithStatus: check });
      run.mockResolvedValueOnce({ ok: true, loginCommand: "agy acp --login" });
      snapshot = {
        ...snapshot,
        status: {
          antigravity: {
            configured: true,
            detected: true,
            state: "healthy",
            details: { captureConnected: true }
          }
        } as never
      };
      await render("ai", {
        localAiClients: { ...fixture, set: vi.fn(), reset: vi.fn() }
      });
      expect(
        container.querySelector('[data-client="antigravity"]')?.textContent
      ).not.toContain("Memory Model");
      await openModel();
      await chooseModelField("AI Client", "Antigravity");
      await chooseModelField("Model", "Gemini 4 Hydrogen");
      await chooseModelField("Reasoning", "High");
      expect(container.querySelector(".lp-profile-dialog")).toBeNull();
      await clickButton("Save");
      expect(container.querySelector("[data-toast]")).toBeNull();
      expect(
        container.querySelector(".lp-profile-dialog")?.textContent
      ).toContain("Sign in to use your Antigravity model");
      expect(run).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      await clickButton("Set up private profile");
      expect(run).toHaveBeenCalledExactlyOnceWith(
        "enable_antigravity_memory_profile",
        { operatorConsented: true }
      );
      await clickButton("Copy sign-in command");
      expect(writeText).toHaveBeenCalledExactlyOnceWith("agy acp --login");
      check.mockRejectedValueOnce(new Error("Antigravity transport failed"));
      await clickButton("Check Antigravity");
      expect(
        container.querySelector(".lp-profile-dialog")?.textContent
      ).toContain("Could not check Antigravity sign-in.");
      expect(container.textContent).not.toContain(
        "Antigravity transport failed"
      );
      await clickButton("View details");
      expect(
        container.querySelector(".lp-profile-dialog")?.textContent
      ).toContain("Antigravity transport failed");
      await clickButton("Check Antigravity");
      expect(save).not.toHaveBeenCalled();
      expect(
        container.querySelector(".lp-profile-dialog")?.textContent
      ).toContain("Sign in from your terminal.");

      await clickButton("Cancel");
      expect(container.querySelector(".lp-profile-dialog")).toBeNull();
      expect(container.querySelector('[aria-label="Model"]')?.textContent).toBe(
        "Gemini 4 Hydrogen"
      );
      expect(
        container.querySelector('[aria-label="Reasoning"]')?.textContent
      ).toBe("High");
      expect(save).not.toHaveBeenCalled();
      await clickButton("Save");
      expect(
        container.querySelector(".lp-profile-dialog")?.textContent
      ).toContain("agy acp --login");
      authenticated = true;
      await clickButton("Check Antigravity");
      expect(check).toHaveBeenLastCalledWith("check_antigravity");
      const [input] = save.mock.calls[0]!;
      expect(save).toHaveBeenCalledTimes(1);
      expect(input).toMatchObject({
        provider: "antigravity",
        model: "gemini-4-hydrogen-high",
        reasoning_effort: "none"
      });
      expect(container.querySelector(".lp-profile-dialog")).toBeNull();
      expect(
        container.querySelector('[aria-label="Reasoning"]')?.textContent
      ).toBe("High");
      expect(
        container.querySelectorAll('[data-toast][data-tone="success"]')
      ).toHaveLength(1);
      await backTo("AI models");
      expect(document.activeElement?.textContent).toContain(
        "Antigravity · Gemini 4 Hydrogen · High reasoning"
      );
    }
  );

  it("offers Repair for a stale Antigravity connection and asks before replacing it", async () => {
    snapshot = {
      ...snapshot,
      status: {
        antigravity: {
          configured: false,
          detected: true,
          state: "needs_attention",
          details: { captureConnected: false }
        }
      } as never
    };
    await render("ai");
    expect(
      container.querySelector('[aria-label="Connect Antigravity"]')
    ).toBeNull();
    await clickButton("Repair Antigravity");
    const confirmation = container.querySelector(".v1-settings-confirm");
    expect(
      confirmation?.querySelector('[data-slot="dialog-description"]')
        ?.textContent
    ).toBe(
      "Koed can replace another Koed installation’s hooks and MCP Server entry."
    );
    expect(run).not.toHaveBeenCalled();
    await act(async () =>
      [...confirmation!.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "Repair")!
        .click()
    );
    expect(run).toHaveBeenCalledExactlyOnceWith("repair_antigravity", {
      operatorConsented: true
    });
  });

  it.each([undefined, "selected"])(
    "only shows Antigravity profile management for an existing profile (%s)",
    async (privateMemoryProfile) => {
      snapshot = {
        ...snapshot,
        status: {
          antigravity: {
            configured: true,
            detected: true,
            state: "healthy",
            details: {
              captureConnected: true,
              historyAuthorized: true,
              privateMemoryProfile
            }
          },
          aiClients: {
            antigravity: { installed: { state: "healthy" }, version: "1.5.23" }
          }
        } as never
      };
      await render("ai");
      expect(
        container.querySelector('[data-client="antigravity"] .row-copy small')
          ?.textContent
      ).toBe("1.5.23");
      await openModel();
      expect(container.textContent).not.toContain("Sign in to Antigravity");
      expect(
        container.textContent?.includes("Private Antigravity profile")
      ).toBe(!!privateMemoryProfile);
      expect(
        [...container.querySelectorAll("button")].some(
          (item) => item.textContent === "Deselect profile"
        )
      ).toBe(!!privateMemoryProfile);
      expect(container.querySelector(".lp-profile-dialog")).toBeNull();
      expect(run).not.toHaveBeenCalled();
      if (privateMemoryProfile) {
        await clickButton("Deselect profile");
        await confirmClientChange("Deselect profile");
        expect(run).toHaveBeenCalledExactlyOnceWith(
          "disable_antigravity_memory_profile",
          { operatorConsented: true }
        );
      }
    }
  );

  it.each([
    ["claude", "claudeCode", "Claude Code", "consent"],
    ["pi", "pi", "Pi", "consent"],
    ["antigravity", "antigravity", "Antigravity", "consent"],
    ["codex", "codex", "Codex", "hook"],
    ["codex", "codex", "Codex", "unknown"],
    ["codex", "codex", "Codex", "signed out"]
  ] as const)(
    "distinguishes %s capture state %s (%s, %s)",
    async (id, key, label, fault) => {
      snapshot = {
        ...snapshot,
        status: {
          [key]: {
            configured: true,
            state: "healthy",
            details: {
              captureConfigured: true,
              mcpConfigured: true,
              packageRegistered: true,
              captureConnected: fault !== "consent",
              authenticated: false
            }
          },
          captureHook:
            fault === "hook"
              ? {
                  state: "needs_attention",
                  message: "Hook ownership invalid",
                  details: { missingEvents: [] }
                }
              : fault === "unknown"
                ? {
                    state: "needs_attention",
                    details: { kind: "inspection_error" }
                  }
                : { state: "healthy" },
          aiClients: {
            [id]: {
              installed: { state: "healthy" },
              capabilities: [
                {
                  id: "automatic_capture",
                  support: "supported",
                  readiness: "ready",
                  diagnostics: []
                }
              ]
            }
          }
        } as never
      };
      await render("ai");
      const badges = {
        consent: "Not connected",
        hook: "Needs attention",
        unknown: "Status unavailable",
        "signed out": "Connected"
      };
      const row = container.querySelector(`[data-client="${id}"]`)!;
      const badge = row.querySelector('[data-slot="badge"]');
      const nextControl = {
        consent: `Connect ${label}`,
        hook: `Repair ${label}`,
        unknown: `Check ${label} connection again`,
        "signed out": `${label} actions`
      };
      expect(badge?.textContent).toBe(badges[fault]);
      expect(badge?.nextElementSibling?.getAttribute("aria-label")).toBe(
        nextControl[fault]
      );
      if (fault === "hook") await confirmRepair(id, label);
      else
        expect(row.querySelector(`[aria-label="Repair ${label}"]`)).toBeNull();
      if (fault === "consent") {
        expect(row.textContent).toContain("Capture permission needed");
        await clickButton(`Connect ${label}`);
        if (id === "antigravity") {
          expect(
            container.querySelector(
              '.v1-settings-confirm [data-slot="dialog-description"]'
            )?.textContent
          ).toBe("Koed will capture Conversations from your regular profile.");
        }
        expect(run).not.toHaveBeenCalled();
        await confirmClientChange("Connect");
        expect(run).toHaveBeenCalledWith(`setup_${id}`, {
          operatorConsented: true
        });
      }
    }
  );

  it.each([true, undefined, false])(
    "shows Check failure and rereads unless discovery failed (%s)",
    async (refreshed) => {
      snapshot = {
        ...snapshot,
        status: {
          claudeCode: {
            configured: true,
            state: "healthy",
            details: { authenticated: false }
          }
        } as never
      };
      const fixture = memoryModelFixture(() => ["claude"]);
      const list = vi.fn(fixture.list);
      run.mockResolvedValueOnce({
        ok: false,
        message: "Required AI Client capabilities are not ready: mcp_recall.",
        ...(refreshed === undefined ? {} : { capabilityRefresh: { refreshed } })
      });
      await render("ai", {
        localAiClients: { ...fixture, list, set: vi.fn(), reset: vi.fn() }
      });
      await openModel();
      const reads = list.mock.calls.length;
      await clickButton("Check Claude Code again");
      if (refreshed !== true) {
        expect(
          container.querySelector('[role="status"]')?.textContent
        ).toContain("Couldn’t check model availability.");
      }
      expect(container.textContent).not.toContain("mcp_recall");
      if (refreshed !== true) {
        await clickButton("View details");
        expect(container.textContent).toContain("mcp_recall");
      }
      expect(list).toHaveBeenCalledTimes(reads + (refreshed === false ? 0 : 1));
      await clickButton("Check Claude Code again");
      expect(container.textContent).not.toContain("mcp_recall");
    }
  );

  it.each([
    [
      "missing default",
      "claude.default",
      "claude",
      "local_registration_missing",
      true,
      true
    ],
    [
      "missing Pi default with catalog pending",
      "pi.default",
      "pi",
      "local_registration_missing",
      true,
      true
    ],
    [
      "missing custom",
      "claude.custom",
      "claude",
      "local_registration_missing",
      true,
      false
    ],
    [
      "disabled",
      "claude.default",
      "claude",
      "local_registration_disabled",
      true,
      false
    ],
    [
      "unreadable",
      "claude.default",
      "claude",
      "local_registry_unreadable",
      true,
      false
    ],
    [
      "conflicting",
      "claude.default",
      "claude",
      "local_registration_conflict",
      true,
      false
    ],
    [
      "legacy ambiguous",
      "claude.default",
      "claude",
      "instance_not_registered",
      true,
      false
    ],
    [
      "different instance",
      "claude.other",
      "claude",
      "local_registration_missing",
      false,
      false
    ],
    [
      "different provider",
      "claude.default",
      "codex",
      "local_registration_missing",
      false,
      false
    ]
  ] as const)(
    "handles a fresh saved model with %s registration",
    async (scenario, instanceId, driverId, code, warning, repair) => {
      const provider = driverId === "pi" ? "pi" : "claude";
      const label = provider === "pi" ? "Pi" : "Claude Code";
      const savedId =
        scenario === "missing custom" ? "claude.custom" : `${provider}.default`;
      const profile = {
        configured: true,
        ...(provider === "pi"
          ? { state: "starting", details: { packageRegistered: true } }
          : { state: "healthy" })
      };
      const instance = {
        driverId,
        instanceId,
        installed: { state: "healthy" },
        profile,
        authentication: "authenticated",
        snapshotState: "current",
        capabilities: [
          {
            id: "local_synthesis",
            diagnostics: [
              { code, severity: "warning", message: "Local registration issue" }
            ]
          }
        ]
      };
      snapshot = {
        ...snapshot,
        status: {
          [provider === "pi" ? "pi" : "claudeCode"]: profile,
          aiClients: {
            [provider]:
              scenario === "missing default"
                ? { ...instance, instanceId: "claude.other" }
                : instance
          },
          ...(scenario === "missing default"
            ? { aiClientInstances: { [instanceId]: instance } }
            : {})
        } as never
      };
      const fixture = memoryModelFixture(() => [provider]);
      const { readModel } = await fixture.list();
      readModel.instances[0]!.instanceId = savedId;
      readModel.capabilitySnapshots[0]!.instanceId = savedId;
      readModel.settings = [
        {
          flowKey: "mcp_memory_answer",
          provider,
          aiClientInstanceId: savedId,
          model: readModel.capabilitySnapshots[0]!.models[0]!.id,
          reasoningEffort: "medium",
          timeoutMs: 120000,
          maxAttempts: 2,
          createdAt: "",
          updatedAt: ""
        }
      ];
      await render("ai", {
        localAiClients: {
          ...fixture,
          list: async () => ({ operation: "list", readModel }),
          refresh: async () => ({ operation: "refresh", readModel }),
          set: vi.fn(),
          reset: vi.fn()
        }
      });
      const row = container.querySelector(`[data-client="${provider}"]`)!;
      expect(row.querySelector('[data-slot="badge"]')?.textContent).toBe(
        "Connected"
      );
      expect(row.textContent).not.toContain("registration");
      expect(row.querySelector(`[aria-label="Repair ${label}"]`)).toBeNull();
      if (warning)
        expect(
          container.querySelector('[aria-label="Open Memory Model settings"]')
            ?.textContent
        ).toContain("needs attention");
      await openModel();
      expect(
        !!container.querySelector('[aria-label="Memory Model"] [role="alert"]')
      ).toBe(warning);
      if (repair) await confirmRepair(provider, label);
      else expect(container.textContent).not.toContain(`Repair ${label}`);
    }
  );

  it("shows a fault for partial Claude integration even if not fully configured", async () => {
    snapshot = {
      ...snapshot,
      status: {
        claudeCode: {
          configured: false,
          detected: true,
          state: "not_configured",
          message:
            "Claude Code's Koed MCP or Capture Hook configuration is incomplete.",
          details: { captureConfigured: false, mcpConfigured: true }
        }
      } as never
    };
    await render("ai");
    const row = container.querySelector('.client-row[data-client="claude"]')!;
    expect(row.querySelector('[data-slot="badge"]')?.textContent).toBe(
      "Needs attention"
    );
    expect(row.textContent).toContain("Integration issue");
    await clickButton("Claude Code actions");
    const details = [
      ...container.querySelectorAll<HTMLElement>('[role="menuitem"]')
    ].find((item) => item.textContent === "View details");
    await act(async () => details!.click());
    expect(
      container.querySelector(".v1-settings-confirm")?.textContent
    ).toContain("configuration is incomplete");
  });

  it.each([
    ["codex", "Connect", "Codex"],
    ["claude", "Repair", "Claude Code"],
    ["antigravity", "Connect", "Antigravity"]
  ] as const)(
    "opens the requested %s confirmation only once",
    async (id, action, name) => {
      snapshot = {
        ...snapshot,
        status: {
          codex: { configured: false, detected: true, state: "not_configured" },
          antigravity: {
            configured: false,
            detected: true,
            state: "not_configured"
          },
          claudeCode: {
            configured: false,
            detected: true,
            state: "needs_attention",
            details: { mcpEntryConflict: true, mcpName: "custom-koed" }
          }
        } as never
      };
      const clientTarget = {
        id,
        action,
        opener: document.createElement("button")
      };
      await render("ai", { clientTarget });
      await vi.waitFor(() =>
        expect(
          container.querySelector(".v1-settings-confirm")?.textContent
        ).toContain(`${action} ${name}?`)
      );
      if (action === "Repair") {
        expect(
          container.querySelector(".v1-settings-confirm")?.textContent
        ).toContain("custom-koed");
      }
      expect(run).not.toHaveBeenCalled();
      await confirmClientChange("Cancel");
      await clickButton("General");
      await clickButton("AI models");
      expect(container.querySelector(".v1-settings-confirm")).toBeNull();
      expect(run).not.toHaveBeenCalled();
    }
  );

  it.each(["busy", "changed"] as const)(
    "leaves a %s client action alone when opening Settings",
    async (scenario) => {
      snapshot = {
        ...snapshot,
        busyCommand: scenario === "busy" ? "check_codex" : null,
        status: {
          codex: { configured: false, detected: true, state: "not_configured" }
        } as never
      };
      await render("ai", {
        clientTarget: {
          id: "codex",
          action: scenario === "busy" ? "Connect" : "Repair",
          opener: document.createElement("button")
        }
      });
      expect(
        container.querySelector('.client-row[data-client="codex"]')
      ).not.toBeNull();
      expect(container.querySelector(".v1-settings-confirm")).toBeNull();
      expect(run).not.toHaveBeenCalled();
    }
  );

  it("explains which entry Repair will replace when Claude Code has an MCP conflict", async () => {
    snapshot = {
      ...snapshot,
      status: {
        claudeCode: {
          configured: false,
          detected: true,
          state: "needs_attention",
          message:
            "Claude Code has an unrelated user-scoped MCP server named custom-koed.",
          details: { mcpEntryConflict: true, mcpName: "custom-koed" }
        }
      } as never
    };
    await render("ai");
    const row = container.querySelector('[data-client="claude"]')!;
    expect(row.textContent).toContain("MCP name in use");
    expect(row.textContent).not.toContain("custom-koed");
    await clickButton("Repair Claude Code");
    expect(
      container.querySelector(".v1-settings-confirm")?.textContent
    ).toContain("replace the MCP Server entry named “custom-koed”");
    expect(run).not.toHaveBeenCalled();
    expect(
      container.querySelector(".v1-settings-confirm")?.textContent
    ).toContain(
      "Claude Code will no longer connect to that server through this entry"
    );
    await confirmClientChange("Replace and repair");
    expect(run).toHaveBeenCalledExactlyOnceWith("repair_claude", {
      replaceMcpEntryNamed: "custom-koed",
      operatorConsented: true
    });
  });

  it("checks connection status without running a Memory Model capability check", async () => {
    snapshot = {
      ...snapshot,
      status: {
        lifecycle: { state: "unavailable" },
        codex: { configured: true, detected: true, state: "healthy" }
      } as never
    };
    await render("ai");
    const refresh = vi.mocked(statusStore.refresh);
    refresh.mockClear();
    refresh.mockResolvedValue({
      codex: { configured: true, detected: true, state: "healthy" }
    } as never);
    await clickButton("Check Codex connection again");
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ fresh: true });
    expect(run).not.toHaveBeenCalled();
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Codex · Connected"
    );
  });

  it("keeps a failed Connect command behind View details", async () => {
    snapshot = {
      ...snapshot,
      status: {
        codex: { configured: false, detected: true, state: "not_configured" }
      } as never
    };
    const diagnostic = "Could not open the local Codex configuration.";
    run.mockResolvedValueOnce({ ok: false, message: diagnostic });
    await render("ai");
    await clickButton("Connect Codex");
    await confirmClientChange("Connect");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not connect Codex."
    );
    expect(container.textContent).not.toContain(diagnostic);
    await clickButton("View details");
    expect(container.textContent).toContain(diagnostic);
  });

  it("shows a required client update as a manual fix", async () => {
    const diagnostic =
      "Pi 1.0.0 is unsupported.\nThe installed version is too old.";
    snapshot = {
      ...snapshot,
      status: {
        pi: {
          configured: false,
          detected: true,
          state: "needs_attention",
          message: diagnostic,
          action: "Install a supported version of Pi, then connect again.",
          details: { repairBlocker: "update_required", version: "1.0.0" }
        }
      } as never
    };
    await render("ai");
    const row = container.querySelector('[data-client="pi"]')!;
    expect(row.textContent).toContain("Update required");
    expect(row.querySelector('[aria-label="Repair Pi"]')).toBeNull();
    await clickButton("View Pi connection details");
    const dialog = container.querySelector(".v1-settings-confirm");
    expect(dialog?.querySelector("pre > code")?.textContent).toBe(diagnostic);
    expect(dialog?.querySelector("p")?.textContent).toBe(
      "Install a supported version of Pi, then connect again."
    );
    expect(
      dialog?.querySelector('header button[aria-label="Close"]')
    ).not.toBeNull();
    await clickButton("Close");
    expect(container.querySelector(".v1-settings-confirm")).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it.each(["missing model", "stale", "not ready", "partial catalog"])(
    "retains a saved model (%s)",
    async (state) => {
      const fixture = memoryModelFixture(() => ["codex", "claude"]);
      const initial = (await fixture.list()).readModel;
      const readModel = {
        ...initial,
        settings: [
          {
            flowKey: "mcp_memory_answer" as const,
            provider: "claude" as const,
            aiClientInstanceId: "claude.default",
            model: state === "not ready" ? "haiku" : "retired-model",
            reasoningEffort: "medium",
            timeoutMs: 120000,
            maxAttempts: 2,
            createdAt: "",
            updatedAt: ""
          }
        ],
        capabilitySnapshots: initial.capabilitySnapshots.map((capability) => ({
          ...capability,
          stale: state === "stale",
          ...(state === "partial catalog" ? { modelCatalogPartial: true } : {}),
          ...(state === "not ready" &&
          capability.instanceId === "claude.default"
            ? {
                localSynthesis: {
                  support: "supported" as const,
                  readiness: "not_ready" as const
                }
              }
            : {})
        }))
      };
      const api = {
        ...fixture,
        set: vi.fn(),
        reset: vi.fn(),
        list: vi.fn(async () => ({ operation: "list" as const, readModel })),
        refresh: vi.fn(async () => ({
          operation: "refresh" as const,
          readModel
        })),
        setMemoryModel: vi.fn(fixture.setMemoryModel)
      };
      await render("ai", { localAiClients: api });
      await openModel();
      const model = container.querySelector('[aria-label="Memory Model"]')!;
      const savedModel = readModel.settings[0]!.model;
      expect(model.textContent).toContain(
        `Claude Code · ${state === "not ready" ? "Haiku 5.5" : savedModel} · Medium reasoning`
      );
      if (state === "stale" || state === "partial catalog")
        expect(model.querySelector('[role="alert"]')).toBeNull();
      else
        expect(model.querySelector('[role="alert"]')?.textContent).toContain(
          savedModel
        );
      expect(api.setMemoryModel).not.toHaveBeenCalled();
    }
  );

  it("opens General for an old Your agent navigation entry", async () => {
    await render("agent");
    const selected = container.querySelector(
      '[role="tab"][aria-selected="true"]'
    );
    expect(selected?.textContent).toBe("General");
    expect(container.textContent).not.toContain("Your agent");
    expect(container.querySelector(".v1-look-picker")).toBeNull();
  });
  it("requires explicit consent before changing an AI Client profile", async () => {
    snapshot = {
      ...snapshot,
      status: {
        generatedAt: "2026-01-01T00:00:00Z",
        codex: { configured: false, state: "not_configured" },
        aiClients: {
          codex: { installed: { state: "healthy" }, authentication: "unknown" }
        }
      } as never
    };
    await render("ai");
    await act(async () => {
      const connect = [
        ...container.querySelectorAll(".client-row:first-child button")
      ].find((b) => b.textContent?.includes("Connect")) as HTMLButtonElement;
      connect.click();
    });
    expect(run).not.toHaveBeenCalled();
    expect(
      container.querySelector('.v1-settings-confirm[role="dialog"]')
    ).not.toBeNull();
    await act(async () =>
      (
        container.querySelector(
          ".v1-settings-confirm [data-slot=dialog-footer] button:last-child"
        ) as HTMLButtonElement
      ).click()
    );
    expect(run).toHaveBeenCalledWith("setup_codex", {
      operatorConsented: true
    });
  });
  it("shows real service states without a fake running state", async () => {
    snapshot = {
      ...snapshot,
      status: {
        generatedAt: "2026-01-01T00:00:00Z",
        api: { state: "healthy", message: "API ready" },
        database: { state: "needs_attention", message: "Database unavailable" }
      } as never
    };
    await render("services", { initialPage: "health" });
    expect(container.querySelector(".group-card")?.textContent).toContain(
      "APIHealthy"
    );
    expect(container.querySelector("details")).toBeNull();
    expect(container.textContent).toContain("Database unavailable");
    expect(container.textContent).toContain("Needs attention");
    expect(
      [...container.querySelectorAll(".service-footer [role=status]")].filter(
        (paragraph) => paragraph.textContent?.startsWith("Updated ")
      )
    ).toHaveLength(1);
  });
  it.each(["health", "embedding"] as const)(
    "keeps service actions on the overview when navigating into %s and back",
    async (page) => {
      snapshot = {
        ...snapshot,
        status: { embeddingState: null } as never
      };
      await render("services");
      expect(container.textContent).toContain("Service actions");
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(`[data-settings-page="${page}"]`)!
          .click()
      );
      expect(container.textContent).not.toContain("Service actions");
      expect(container.textContent).not.toContain("Run diagnostics");
      expect(
        container.querySelector('[aria-label="Refresh status"]')
      ).not.toBeNull();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[aria-label="Back to Services"]')!
          .click()
      );
      await vi.waitFor(() =>
        expect(container.textContent).toContain("Service actions")
      );
    }
  );
  it("bounds startup refreshes and lets manual refresh start another window", async () => {
    vi.useFakeTimers();
    snapshot = {
      ...snapshot,
      status: {
        generatedAt: "2026-01-01T00:00:00Z",
        api: { state: "starting" }
      } as never
    };
    const listeners = new Set<() => void>();
    statusStore.subscribe = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const refresh = vi.fn(async () => {
      snapshot = { ...snapshot, revision: snapshot.revision + 1 };
      for (const listener of listeners) listener();
      return snapshot.status;
    });
    statusStore.refresh = refresh;
    await render("services");
    const initialRequests = refresh.mock.calls.length;
    for (let tick = 0; tick < 40; tick++)
      await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(refresh).toHaveBeenCalledTimes(initialRequests + 40);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(refresh).toHaveBeenCalledTimes(initialRequests + 40);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Refresh status"]')!
        .click()
    );
    expect(refresh).toHaveBeenCalledTimes(initialRequests + 41);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(refresh).toHaveBeenCalledTimes(initialRequests + 42);
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find((button) => button.textContent === "General")!
        .click()
    );
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(refresh).toHaveBeenCalledTimes(initialRequests + 42);
  });
  it.each(["healthy", "needs_attention"])(
    "locks service actions only during installation when API is %s",
    async (state) => {
      snapshot = {
        ...snapshot,
        status: { api: { state }, lifecycle: { desktopDaemon: false } } as never
      };
      const show = (phase: "installing" | "blocked") =>
        render("services", {
          update: {
            state: {
              installedVersion: "1.0.0",
              status: "available",
              checkedAt: null,
              release: { version: "1.1.0", summary: "", inApp: true },
              transfer: { phase, percent: 100 }
            },
            error: null,
            busy: false,
            check: vi.fn(),
            open: vi.fn(),
            download: vi.fn(),
            install: vi.fn()
          }
        });
      const buttons = () =>
        [...container.querySelectorAll("button")].filter((button) =>
          ["Start Koed", "Restart Koed", "Enable daemon mode"].includes(
            button.textContent ?? ""
          )
        );
      await show("installing");
      expect(buttons().map((button) => button.disabled)).toEqual([true, true]);
      await show("blocked");
      expect(buttons().map((button) => button.disabled)).toEqual([
        false,
        false
      ]);
    }
  );
  it("starts stopped services and opens logs through existing commands", async () => {
    snapshot = {
      ...snapshot,
      status: {
        generatedAt: "2026-01-01T00:00:00Z",
        api: { state: "needs_attention" }
      } as never
    };
    await render("services");
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Start Koed")!
        .click()
    );
    expect(run).toHaveBeenCalledWith("start");
    await act(async () =>
      (
        [...container.querySelectorAll(".group-card button")].find(
          (button) => button.textContent === "Open logs"
        ) as HTMLButtonElement
      ).click()
    );
    expect(run).toHaveBeenCalledWith("open_logs");
  });
  it("enables daemon mode in one verified service action", async () => {
    snapshot = {
      ...snapshot,
      status: {
        api: { state: "healthy" },
        lifecycle: { state: "running", desktopDaemon: false }
      } as never
    };
    const invoke = vi.fn(async () => ({ ok: true, mode: "daemon" }));
    window.koedDesktop = { invoke } as never;
    await render("services");
    expect(container.textContent).toContain("Services briefly restart");
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Enable daemon mode")!
        .click()
    );
    expect(invoke).toHaveBeenCalledExactlyOnceWith("enable_daemon");
    expect(container.textContent).toContain(
      "Local services are running in daemon mode."
    );
  });
  it("copies only allowlisted service states in diagnostics", async () => {
    snapshot = {
      ...snapshot,
      status: {
        generatedAt: "2026-01-01T00:00:00Z",
        api: { state: "healthy", message: "token=secret" },
        token: "secret"
      } as never
    };
    const writeText = vi.fn(async (value: string) => value.length);
    window.koedDesktop = { invoke: vi.fn(), clipboard: { writeText } } as never;
    await render("services");
    await act(async () =>
      (
        [...container.querySelectorAll(".group-card button")].find(
          (button) => button.textContent === "Copy diagnostics"
        ) as HTMLButtonElement
      ).click()
    );
    expect(writeText).toHaveBeenCalledOnce();
    const copied = writeText.mock.calls[0]?.[0] as string;
    expect(copied).toContain('"healthy"');
    expect(copied).not.toContain("secret");
    expect(container.textContent).toContain("Diagnostics copied.");
  });
  it("reports a restart stop failure without starting or claiming success", async () => {
    snapshot = {
      ...snapshot,
      status: {
        generatedAt: "2026-01-01T00:00:00Z",
        api: { state: "healthy" }
      } as never
    };
    const invoke = vi.fn(async () => ({ ok: false, message: "Stop failed" }));
    window.koedDesktop = { invoke } as never;
    await render("services");
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Restart Koed")!
        .click()
    );
    expect(invoke).toHaveBeenCalledWith("stop");
    expect(run).not.toHaveBeenCalledWith("start");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Stop failed"
    );
  });
  it.each([undefined, false])(
    "hides Privacy Filter when the Team collaboration flag is %s",
    async (teamCollaborationEnabled) => {
      if (teamCollaborationEnabled !== undefined) {
        window.koedDesktop = {
          invoke: vi.fn(),
          featureFlags: {
            teamCollaborationEnabled,
            personalDeviceSyncEnabled: false
          }
        };
      }
      await render("general", { initialPage: "privacy" });
      expect(container.textContent).not.toContain("Privacy Filter");
      expect(container.querySelector(".page-heading h2")?.textContent).toBe(
        "General"
      );
      expect(
        container.querySelector('[data-settings-page="cli"]')
      ).toBeTruthy();
    }
  );

  it.each(["true", " true "])(
    "opens Privacy Filter from Optional tools when the launch flag is %j",
    async (value) => {
      window.koedDesktop = {
        invoke: vi.fn(),
        featureFlags: desktopFeatureFlagsFromEnvironment({
          KOED_TEAM_COLLABORATION_ENABLED: value
        })
      };
      await render();
      const card = container.querySelector<HTMLButtonElement>(
        '[data-settings-page="privacy"]'
      );
      expect(card).not.toBeNull();
      expect(
        container.querySelector('[data-settings-page="cli"]')
      ).toBeTruthy();
      await act(async () => card?.click());
      expect(container.querySelector(".page-heading h2")?.textContent).toBe(
        "Privacy Filter"
      );
    }
  );

  it("opens command line as a nested page and returns to General on Escape", async () => {
    await render("general", { initialPage: "cli" });
    expect(container.querySelector(".page-heading .back")?.textContent).toBe(
      "General"
    );
    expect(container.querySelector(".page-heading h2")?.textContent).toBe(
      "Command line"
    );
    expect(container.querySelector(".koed-setup-dialog")).toBeNull();
    expect(container.textContent).toContain(
      "Desktop installer bridge unavailable"
    );
    await act(async () =>
      document
        .querySelector(".v1-settings-popup")!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
        )
    );
    expect(container.querySelector(".page-heading h2")?.textContent).toBe(
      "General"
    );
    const sections = [
      ...container.querySelectorAll(".settings-scroll > section > h3")
    ].map((element) => element.textContent);
    expect(sections).toEqual([
      "Appearance",
      "On this device",
      "Optional tools"
    ]);
  });

  it("keeps command-line installation alive while navigating away and shows verified completion", async () => {
    let finishInstall!: () => void;
    let installed = false;
    const api: NonNullable<ComponentProps<typeof V1Settings>["cliInstall"]> = {
      getStatus: async () => ({
        available: true,
        state: "not_installed",
        message: "Optional"
      }),
      subscribe: () => () => {},
      cancel: async () => {},
      selectOffline: async () => null,
      installPrivacy: vi.fn(),
      launcher: vi.fn<
        NonNullable<ComponentProps<typeof V1Settings>["cliInstall"]>["launcher"]
      >(async (operation) => {
        if (operation === "install") {
          await new Promise<void>((resolve) => {
            finishInstall = resolve;
          });
          installed = true;
        }
        return {
          ownership: installed ? "koed" : "absent",
          target: installed ? "valid" : "missing",
          template: installed ? "current" : null,
          helper: "supported",
          version: null,
          pathVisible: false,
          pathConfigured: installed,
          fingerprint: null
        };
      }),
      updatePath: vi.fn()
    };
    await render("general", { cliInstall: api, initialPage: "cli" });
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "Install command line")!
        .click()
    );
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>(".settings-nav button")]
        .find((button) => button.textContent === "Services")!
        .click()
    );
    await act(async () => finishInstall());
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>(".settings-nav button")]
        .find((button) => button.textContent === "General")!
        .click()
    );
    expect(
      container.querySelector('[data-settings-page="cli"]')?.textContent
    ).toContain("Installed");
    await act(async () =>
      (
        container.querySelector(
          '[data-settings-page="cli"]'
        ) as HTMLButtonElement
      ).click()
    );
    expect(container.textContent).toContain("Command line is ready");
    expect(api.launcher).toHaveBeenCalledWith("install", { consent: true });
    expect(api.updatePath).not.toHaveBeenCalled();
    expect(container.querySelector(".koed-setup-dialog")).toBeNull();
  });
  it("runs diagnostics through the desktop command and reports an unsuccessful result", async () => {
    run.mockResolvedValueOnce({ ok: false, error: "Database probe failed" });
    await render("services");
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>(".group-card button")]
        .find((button) => button.textContent === "Run diagnostics")!
        .click()
    );
    expect(run).toHaveBeenCalledWith("doctor");
    expect(container.textContent).toContain("Database probe failed");
    expect(container.textContent).not.toContain("Diagnostics completed.");
  });
  it("does not present an old healthy snapshot as current after a refresh failure", async () => {
    snapshot = {
      ...snapshot,
      error: "Status refresh failed",
      status: {
        generatedAt: "2026-11-03T10:00:00Z",
        api: { state: "healthy" },
        embeddingState: null
      } as never
    };
    await render("services");
    expect(container.textContent).toContain("Status refresh failed");
    expect(container.textContent).toContain("Service status unavailable");
    expect(container.textContent).not.toContain("All services are healthy");
    expect(
      container.querySelector('[data-settings-page="embedding"]')
    ).not.toBeNull();
  });
  it("selects and focuses the next sidebar tab using an arrow key", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    await render();
    const general = container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-selected="true"]'
    )!;
    await act(async () =>
      general.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
          cancelable: true
        })
      )
    );
    expect(document.activeElement?.textContent).toBe("AI models");
    expect(
      container.querySelector('[role="tab"][aria-selected="true"]')?.textContent
    ).toBe("AI models");
    await act(async () => root.render(null));
    opener.remove();
  });
});
