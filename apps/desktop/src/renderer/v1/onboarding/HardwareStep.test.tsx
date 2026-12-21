// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AccelerationChoice,
  AccelerationSnapshot
} from "@koed-labs/server";
import {
  accelerationApiFixture,
  accelerationSnapshot
} from "../acceleration.fixture.js";
import { HardwareStep } from "./HardwareStep.js";
import { restoreOnboarding } from "./model.js";

describe("hardware onboarding", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const render = async (
    value = accelerationSnapshot(),
    draft?: AccelerationChoice
  ) => {
    const api = accelerationApiFixture(value);
    const apply = vi.spyOn(api, "apply");
    const inspect = vi.spyOn(api, "inspect");
    Object.defineProperty(window, "koedDesktop", {
      configurable: true,
      value: { acceleration: api }
    });
    const onContinue = vi.fn(),
      onChoice = vi.fn();
    await act(async () =>
      root.render(
        <HardwareStep
          draft={draft}
          onChoice={onChoice}
          onContinue={onContinue}
          onBack={() => {}}
        />
      )
    );
    return { apply, inspect, onContinue, onChoice };
  };
  const radio = (value: string) =>
    container.querySelector<HTMLInputElement>(`input[value="${value}"]`)!;
  const next = () =>
    [...container.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === "Continue"
    )!;
  it("keeps GGUF by default and submits a reviewed plan only after explicit confirmation", async () => {
    const value = accelerationSnapshot();
    value.hardware = {
      ...value.hardware,
      backend: "metal",
      name: "Apple Silicon"
    };
    value.model.runtimeKind = "llama-server";
    value.model.present = true;
    value.mlxTransition = {
      allowed: true,
      planId: "c".repeat(64),
      downloadBytes: 755_000_000,
      requiredFreeBytes: 1_245_000_000
    };
    const result = await render(value);
    const click = async (selector: string) =>
      act(async () =>
        container.querySelector<HTMLButtonElement>(selector)!.click()
      );
    const review = async () => {
      expect(radio("gguf").checked).toBe(true);
      await act(async () => radio("mlx").click());
      await click(".lp-primary-button");
      expect(result.inspect).toHaveBeenLastCalledWith(true);
      expect(container.querySelector(".lp-client-intro")?.textContent).toBe(
        "You’ll keep all your stored memories. MLX can process new memories faster. You won’t be able to switch back to GGUF from Settings."
      );
      expect(container.querySelector(".lp-hardware-note")).toBeNull();
      expect(container.textContent).not.toContain("1,245 MB");
      expect(container.textContent).toContain("755 MB");
      expect(result.onContinue).not.toHaveBeenCalled();
    };
    await review();
    await click(".lp-client-actions .lp-text-button");
    await review();
    await click(".lp-primary-button");
    expect(result.onContinue).toHaveBeenCalledWith({
      preference: "auto",
      installCuda: false,
      expectedRevision: value.revision,
      confirmMlxSwitch: value.mlxTransition.planId
    });
    expect(result.apply).not.toHaveBeenCalled();
  });
  it("withholds confirmation until the fresh MLX check finishes", async () => {
    const value = accelerationSnapshot();
    value.hardware.backend = "metal";
    value.model.runtimeKind = "llama-server";
    value.model.present = true;
    value.mlxTransition = {
      allowed: true,
      planId: "c".repeat(64),
      downloadBytes: 755e6,
      requiredFreeBytes: 1e9
    };
    const result = await render(value);
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    result.inspect.mockImplementationOnce(async () => {
      await wait;
      return { snapshot: value, operation: null };
    });
    await act(async () => radio("mlx").click());
    await act(async () =>
      container.querySelector<HTMLButtonElement>(".lp-primary-button")!.click()
    );
    expect(container.textContent).toContain("Checking this Mac");
    expect(container.querySelector(".lp-primary-button")).toBeNull();
    await act(async () => finish());
    expect(
      container.querySelector(".lp-primary-button")?.textContent
    ).toContain("Switch to MLX");
    expect(result.onContinue).not.toHaveBeenCalled();
  });
  it.each(["space", "stale", "unavailable"])(
    "only offers Go back if the MLX review fails (%s)",
    async (failure) => {
      const value = accelerationSnapshot();
      value.hardware.backend = "metal";
      value.model.runtimeKind = "llama-server";
      value.model.present = true;
      value.mlxTransition =
        failure === "space"
          ? { allowed: false, reason: "Free up 240 MB.", downloadBytes: 755e6 }
          : {
              allowed: true,
              planId: "c".repeat(64),
              downloadBytes: 755e6,
              requiredFreeBytes: 1e9
            };
      const result = await render(value);
      await act(async () => radio("mlx").click());
      if (failure === "unavailable")
        result.inspect.mockRejectedValueOnce(new Error("Offline"));
      if (failure === "stale")
        result.inspect.mockResolvedValueOnce({
          operation: null,
          snapshot: { ...value, revision: "b".repeat(64) }
        });
      const primary = () =>
        container.querySelector<HTMLButtonElement>(".lp-primary-button")!;
      await act(async () => primary().click());
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        failure === "space"
          ? "Free up 240 MB"
          : failure === "stale"
            ? "setup changed"
            : "couldn’t check"
      );
      expect(primary().textContent).toBe("Go back");
      expect(container.querySelectorAll("button")).toHaveLength(1);
      await act(async () => primary().click());
      expect(radio("gguf").checked).toBe(true);
      expect(result.onContinue).not.toHaveBeenCalled();
      expect(result.apply).not.toHaveBeenCalled();
    }
  );
  it("defaults fresh Linux to CPU, shows reviewed bytes, and only hands off on Continue", async () => {
    const result = await render();
    expect(radio("cpu").checked).toBe(true);
    expect(container.textContent).toContain("300 MiB");
    expect(container.textContent).not.toContain("682 MB");
    expect(container.textContent).not.toContain(
      "Your embedding model runs on this device"
    );
    expect(result.apply).not.toHaveBeenCalled();
    expect(result.onContinue).not.toHaveBeenCalled();
    await act(async () => next().click());
    expect(result.onContinue).toHaveBeenCalledWith({
      preference: "cpu",
      installCuda: false,
      expectedRevision: "a".repeat(64)
    });
  });
  it("defaults a supported Mac to Metal without a CUDA download or an active-execution claim", async () => {
    const value = accelerationSnapshot();
    value.hardware = {
      ...value.hardware,
      backend: "metal",
      name: "Apple Silicon"
    };
    value.recommendedPreference = "auto";
    const result = await render(value);
    expect(radio("auto").checked).toBe(true);
    expect(container.textContent).toContain("Metal acceleration");
    expect(container.textContent).not.toContain("Currently using");
    expect(container.textContent).not.toContain("Additional download");
    await act(async () => next().click());
    expect(result.onContinue).toHaveBeenCalledWith({
      preference: "auto",
      installCuda: false,
      expectedRevision: "a".repeat(64)
    });
  });
  it("keeps an existing GGUF home on GGUF even with Metal available", async () => {
    const value = accelerationSnapshot();
    value.hardware.backend = "metal";
    value.model.runtimeKind = "llama-server";
    value.model.present = true;
    value.recommendedPreference = "auto";
    await render(value);
    expect(container.textContent).toContain("Keep GGUF");
    expect(container.textContent).toContain("GGUF Q8_0");
    expect(container.textContent).not.toContain("MLX");
    expect(radio("auto").checked).toBe(true);
  });
  it("explains a blocked migration without restoring consent from a draft", async () => {
    const value = accelerationSnapshot();
    value.hardware.backend = "metal";
    value.model.runtimeKind = "llama-server";
    value.model.present = true;
    value.recommendedPreference = "auto";
    value.mlxTransition = {
      allowed: false,
      reason: "Could not verify stored memories."
    };
    const result = await render(value, {
      preference: "auto",
      installCuda: false,
      expectedRevision: value.revision,
      confirmMlxSwitch: "a".repeat(64)
    });
    expect(container.textContent).toContain(value.mlxTransition.reason);
    expect(radio("mlx")).toBeNull();
    await act(async () => next().click());
    expect(result.onContinue.mock.calls[0]?.[0]).not.toHaveProperty(
      "confirmMlxSwitch"
    );
  });
  it("respects the effective managed Mac policy instead of a draft", async () => {
    const value = accelerationSnapshot();
    value.hardware.backend = "metal";
    value.freshMacSetup = { mlxDownloadBytes: 761e6, cpuDownloadBytes: 680e6 };
    value.effectivePolicy = "cpu";
    value.source = "environment";
    value.readOnlyReason = "Managed by your Operator.";
    const result = await render(value, {
      preference: "auto",
      installCuda: false,
      expectedRevision: value.revision
    });
    expect(radio("cpu").checked).toBe(true);
    expect(container.textContent).toContain("680 MB");
    expect(container.textContent).not.toContain("Recommended");
    expect(container.querySelector("fieldset")?.disabled).toBe(true);
    await act(async () => next().click());
    expect(result.onContinue).toHaveBeenCalledWith(undefined);
  });
  it.each([true, false])(
    "requires explicit consent for an installed MLX CPU change when allowed=%s",
    async (allowed) => {
      const value = accelerationSnapshot();
      value.hardware.backend = "metal";
      value.model.runtimeKind = "swift-mlx";
      value.model.present = true;
      value.recommendedPreference = "auto";
      value.cpuTransition = {
        allowed,
        reason: "Keep the existing installation.",
        downloadBytes: 680e6,
        requiredFreeBytes: 940e6
      };
      const result = await render(value, {
        preference: "cpu",
        installCuda: false,
        expectedRevision: value.revision
      });
      expect(radio("cpu").disabled).toBe(!allowed);
      expect(radio("auto").checked).toBe(!allowed);
      if (!allowed) {
        expect(container.textContent).toContain(value.cpuTransition.reason);
        expect(container.textContent).not.toContain("680 MB");
        return;
      }
      expect(container.textContent).toContain("940 MB");
      expect(container.textContent).toContain("680 MB");
      expect(result.onContinue).not.toHaveBeenCalled();
      const primary =
        container.querySelector<HTMLButtonElement>(".lp-primary-button")!;
      expect(primary.textContent).toContain("Switch to CPU");
      await act(async () => primary.click());
      expect(result.onContinue).toHaveBeenCalledWith({
        preference: "cpu",
        installCuda: false,
        expectedRevision: value.revision,
        confirmCpuSwitch: true
      });
    }
  );
  it("captures CUDA opt-in only when the User selects that option", async () => {
    const result = await render();
    expect(result.onChoice).not.toHaveBeenCalled();
    await act(async () => radio("auto").click());
    expect(result.onChoice).toHaveBeenCalledWith({
      preference: "auto",
      installCuda: true,
      expectedRevision: "a".repeat(64)
    });
    expect(result.apply).not.toHaveBeenCalled();
  });
  it("requires a new CUDA choice after partial setup invalidates an unsaved draft", async () => {
    const value = accelerationSnapshot();
    value.recommendedPreference = "auto";
    value.cuda.downloadBytes = 0;
    const result = await render(value, {
      preference: "auto",
      installCuda: true,
      expectedRevision: "b".repeat(64)
    });
    expect(radio("cpu").checked).toBe(true);
    await act(async () => next().click());
    expect(result.onContinue).toHaveBeenCalledWith({
      preference: "cpu",
      installCuda: false,
      expectedRevision: value.revision
    });
    await act(async () => radio("auto").click());
    expect(result.onChoice).toHaveBeenCalledWith({
      preference: "auto",
      installCuda: true,
      expectedRevision: value.revision
    });
  });
  it.each(["installed", "saved"] as const)(
    "retains an existing %s automatic choice",
    async (existing) => {
      const value = accelerationSnapshot();
      value.recommendedPreference = "auto";
      value.preference = "auto";
      if (existing === "installed") value.cuda.state = "installed";
      else value.source = "saved";
      await render(value);
      expect(radio("auto").checked).toBe(true);
    }
  );
  it.each(["unknown", "unavailable", "unsupported"] as const)(
    "keeps CPU available when detection is %s",
    async (state) => {
      const value = accelerationSnapshot();
      value.hardware = {
        ...value.hardware,
        state,
        backend: null,
        reason: "Detection could not finish."
      };
      await render(value);
      expect(radio("cpu").disabled).toBe(false);
      expect(next().disabled).toBe(false);
      expect(container.textContent).toContain("Detection could not finish.");
    }
  );
  it("does not replay a stale draft and preserves client progress in draft restoration", async () => {
    const draft = restoreOnboarding({
      version: 2,
      step: "hardware",
      selected: ["codex"],
      selectionInitialized: true,
      processing: {
        preference: "auto",
        installCuda: true,
        expectedRevision: "b".repeat(64)
      }
    });
    expect(draft.selected).toEqual(["codex"]);
    expect(draft.step).toBe("hardware");
    const result = await render(accelerationSnapshot(), draft.processing);
    expect(radio("cpu").checked).toBe(true);
    expect(result.apply).not.toHaveBeenCalled();
    expect(result.onContinue).not.toHaveBeenCalled();
    expect(container.textContent).toContain("configuration changed");
  });
  it.each(["environment", "external"] as const)(
    "preserves %s-managed processing when continuing",
    async (source) => {
      const value: AccelerationSnapshot = {
        ...accelerationSnapshot(),
        source,
        readOnlyReason: "The Operator manages processing."
      };
      const result = await render(value);
      expect(container.querySelector("fieldset")?.disabled).toBe(true);
      await act(async () => next().click());
      expect(result.onContinue).toHaveBeenCalledWith(undefined);
      expect(result.apply).not.toHaveBeenCalled();
    }
  );
});
