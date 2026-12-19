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
    return { preview, submit: screen === "onboarding" ? proceed : apply, api };
  }
  async function review(target: string, name: string) {
    if (screen === "onboarding") {
      await act(async () => radio(target).click());
      await click("Review");
    } else await click("Review " + name);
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
      await review(target, name);
      expect(preview).toHaveBeenCalledWith(target, "a".repeat(64), "stopped");
      expect(container.textContent).toContain("2 verified sources");
      expect(container.textContent).toContain(
        engine === "MLX" ? "755 MB to download" : "Model cached"
      );
      expect(container.textContent).toContain("free space required");
      expect(container.textContent).not.toContain("won’t be able");
      await click("Cancel");
      expect(submit).not.toHaveBeenCalled();
      if (screen === "onboarding") expect(radio(current).checked).toBe(true);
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
  it("keeps unverifiable historical sources on GGUF", async () => {
    const { submit } = await render("from-gguf&check=history");
    await review("mlx-metal", "MLX on Metal");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "1 source"
    );
    expect(button("Switch to MLX")).toBeUndefined();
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
