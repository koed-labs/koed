// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccelerationValidation } from "../../acceleration-validation.js";
import { HardwareStep } from "./onboarding/HardwareStep.js";
import { AccelerationSettings } from "./AccelerationSettings.js";

describe.each(["onboarding", "settings"])("%s runtime review", (screen) => {
  let container: HTMLDivElement, root: Root;
  const previous = Object.getOwnPropertyDescriptor(window, "koedDesktop");
  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    if (previous) Object.defineProperty(window, "koedDesktop", previous);
    else Reflect.deleteProperty(window, "koedDesktop");
  });
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === label
    );
  const click = async (label: string) =>
    act(async () => button(label)!.click());
  const radio = (target: string) =>
    container.querySelector<HTMLInputElement>(`input[value="${target}"]`)!;
  async function render(query: string) {
    const fixture = createAccelerationValidation(
      new URLSearchParams("device=mlx&scenario=" + query),
      () => {}
    );
    const api = fixture.api;
    const check = api.previewSwitch!;
    const preview = vi.spyOn(api, "previewSwitch");
    const apply = vi.spyOn(api, "apply");
    Object.defineProperty(window, "koedDesktop", {
      value: { acceleration: api },
      configurable: true
    });
    const proceed = vi.fn();
    await act(async () =>
      root.render(
        screen === "onboarding" ? (
          <HardwareStep
            onBack={() => {}}
            onContinue={proceed}
            onChoice={() => {}}
          />
        ) : (
          <AccelerationSettings api={api} teamCollaborationEnabled={false} />
        )
      )
    );
    expect(preview).not.toHaveBeenCalled();
    return {
      preview,
      check,
      submit: screen === "onboarding" ? proceed : apply,
      api
    };
  }
  async function selectProcessing(name: string) {
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[role="combobox"]')!.click()
    );
    const option = [
      ...container.querySelectorAll<HTMLElement>('[role="option"]')
    ].find((item) => item.textContent?.trim() === name);
    await act(async () => option!.click());
  }
  async function review(target: string, name: string) {
    if (screen === "onboarding") {
      await act(async () => radio(target).click());
      await click("Review");
    } else {
      await selectProcessing(name);
      await click("Check");
    }
  }
  it.each([
    ["from-gguf", "mlx-metal", "MLX on Metal", "MLX"],
    ["from-mlx", "gguf-metal", "GGUF on Metal", "GGUF"],
    ["from-mlx", "gguf-cpu", "GGUF on CPU", "GGUF"]
  ])(
    "reviews %s to %s before submitting",
    async (scenario, target, name, engine) => {
      const { preview, submit } = await render(scenario);
      const current = scenario === "from-gguf" ? "gguf-metal" : "mlx-metal";
      if (screen === "onboarding") expect(radio(current).checked).toBe(true);
      if (screen === "settings") {
        expect(container.querySelector(".acceleration-switch")).toBeNull();
        expect(button("Apply")?.disabled).toBe(true);
        await selectProcessing(name);
        expect(preview).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
        expect(
          container.querySelector(".acceleration-model")?.textContent
        ).toContain(engine === "MLX" ? "MLX 8-bit" : "GGUF Q8_0");
        if (engine === "MLX")
          expect(container.textContent).toContain(
            "MLX is the recommended way to process memories on your Mac."
          );
        expect(container.textContent).toContain("Check compatibility");
        expect(button("Apply")).toBeUndefined();
        await click("Check");
        expect(button("Check")).toBeUndefined();
        expect(container.textContent).toContain(`Switch to ${name}?`);
      } else await review(target, name);
      expect(submit).not.toHaveBeenCalled();
      expect(preview).toHaveBeenCalledWith(target, "a".repeat(64), "stopped");
      expect(container.textContent).toContain(
        "You’ll keep all your stored memories."
      );
      expect(container.textContent).not.toContain("verified source");
      if (screen === "settings") {
        const model = container.querySelector(".acceleration-model")!;
        if (engine === "MLX") {
          expect(model.textContent).toContain("Download · 720 MiB");
          expect(model.querySelector("small")?.textContent).toBe(
            "Requires 1,188 MiB free"
          );
        } else {
          expect(model.textContent).toContain("Ready to switch");
          expect(model.textContent).not.toMatch(/download|MiB free/i);
        }
        expect(
          container.querySelector(".acceleration-switch")?.textContent
        ).not.toMatch(/download|MiB free/i);
      } else {
        expect(container.textContent).toContain(
          engine === "MLX" ? "755 MB to download" : "Model cached"
        );
        expect(container.textContent).toContain("free space required");
      }
      expect(container.textContent).not.toContain("won’t be able");
      await click("Cancel");
      expect(submit).not.toHaveBeenCalled();
      if (screen === "onboarding") expect(radio(current).checked).toBe(true);
      else {
        expect(button("Apply")?.disabled).toBe(true);
        expect(
          container.querySelector('[role="combobox"]')?.textContent
        ).toContain(
          scenario === "from-gguf" ? "GGUF on Metal" : "MLX on Metal"
        );
      }
      await review(target, name);
      expect(preview).toHaveBeenCalledTimes(2);
      await click("Switch to " + engine);
      expect(submit).toHaveBeenCalledWith({
        preference: target === "gguf-cpu" ? "cpu" : "auto",
        installCuda: false,
        expectedRevision: "a".repeat(64),
        confirmEmbeddingSwitch: { target, planId: "1".padStart(64, "0") }
      });
    }
  );
  if (screen === "settings") {
    it("offers one Check action to retry a failed engine switch", async () => {
      const { api, preview } = await render("from-mlx");
      const state = await api.inspect();
      vi.spyOn(api, "apply").mockResolvedValueOnce({
        ...state,
        operation: {
          id: "switch",
          sequence: 1,
          state: "failed",
          phase: "checking",
          cancellable: false,
          completedBytes: null,
          totalBytes: null,
          message: "Your setup changed. Check compatibility again."
        }
      });
      await review("gguf-metal", "GGUF on Metal");
      await click("Switch to GGUF");
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "setup changed"
      );
      expect(button("Check again")).toBeUndefined();
      await click("Check");
      expect(preview).toHaveBeenCalledTimes(2);
      expect(button("Switch to GGUF")?.disabled).toBe(false);
    });
    it.each([
      ["from-mlx", "gguf-metal", "GGUF on Metal", "GGUF"],
      ["from-gguf", "mlx-metal", "MLX on Metal", "MLX"]
    ])(
      "waits for the check before asking to switch from %s",
      async (scenario, target, name, engine) => {
        const { preview, check, submit } = await render(scenario);
        let resume!: () => void;
        const pending = new Promise<void>((resolve) => {
          resume = resolve;
        });
        preview.mockImplementationOnce(async (...args) => {
          await pending;
          return check(...args);
        });
        await review(target, name);
        expect(
          container.querySelector<HTMLButtonElement>('[role="combobox"]')
            ?.disabled
        ).toBe(true);
        expect(button("Check")).toBeUndefined();
        expect(button("Switch to " + engine)).toBeUndefined();
        expect(container.textContent).not.toContain(`Switch to ${name}?`);
        expect(container.textContent).toContain("Checking this Mac");
        await act(async () => resume());
        expect(preview).toHaveBeenCalledTimes(1);
        expect(submit).not.toHaveBeenCalled();
        expect(container.textContent).toContain(`Switch to ${name}?`);
        expect(button("Switch to " + engine)?.disabled).toBe(false);
      }
    );
    it("applies GGUF hardware changes directly even when MLX is available", async () => {
      const { preview, submit } = await render("from-gguf");
      await selectProcessing("GGUF on CPU");
      await click("Apply");
      expect(submit).toHaveBeenCalledWith({
        preference: "cpu",
        expectedRevision: "a".repeat(64),
        installCuda: false
      });
      await selectProcessing("GGUF on Metal");
      await click("Apply");
      expect(submit).toHaveBeenLastCalledWith({
        preference: "auto",
        expectedRevision: "1".padStart(64, "0"),
        installCuda: false
      });
      expect(preview).not.toHaveBeenCalled();
    });
  }
  it("keeps unverifiable historical sources on GGUF", async () => {
    const { submit } = await render("from-gguf&check=history");
    await review("mlx-metal", "MLX on Metal");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "1 source"
    );
    expect(button("Switch to MLX")).toBeUndefined();
    if (screen === "settings")
      expect(container.textContent).not.toContain("Switch to MLX on Metal?");
    expect(container.textContent).not.toContain("You’ll keep");
    await click("Go back");
    expect(submit).not.toHaveBeenCalled();
  });
  it("withdraws confirmation if eligibility changes during review", async () => {
    const { api, submit } = await render("from-mlx");
    const next = await api.inspect();
    next.snapshot!.switchTargets = ["gguf-cpu"];
    vi.spyOn(api, "inspect").mockResolvedValue(next);
    await review("gguf-metal", "GGUF on Metal");
    expect(container.textContent).toContain("setup changed");
    expect(button("Switch to GGUF")).toBeUndefined();
    expect(submit).not.toHaveBeenCalled();
  });
});
