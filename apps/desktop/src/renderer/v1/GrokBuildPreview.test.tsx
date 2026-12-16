// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { GrokBuildPreview } from "./GrokBuildPreview.js";

it("checks each installation on demand and confirms only the selected one", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  const installed = {
    client: "grok-build",
    ok: false,
    installations: [
      {
        installation: "cli",
        connected: true,
        configured: false,
        installed: false
      },
      {
        installation: "desktop",
        connected: false,
        configured: false,
        installed: true
      }
    ]
  };
  const invoke = vi
    .fn()
    .mockResolvedValueOnce(installed)
    .mockResolvedValueOnce({
      ...installed,
      error: "Check conflicting entries."
    })
    .mockRejectedValueOnce(new Error("unavailable"));
  vi.stubGlobal("koedDesktop", { invoke });

  act(() => root.render(<GrokBuildPreview />));
  expect(host.textContent).toBe("");
  vi.stubGlobal("koedDesktop", {
    invoke,
    featureFlags: { grokBuildPreview: true }
  });
  act(() => root.render(<GrokBuildPreview />));
  const click = async (button: HTMLButtonElement | null) => {
    expect(button).toBeTruthy();
    await act(async () => {
      button!.focus();
      button!.click();
      await Promise.resolve();
    });
  };
  const named = (name: string) =>
    document.querySelector<HTMLButtonElement>(
      'button[aria-label="' + name + '"]'
    );
  const byText = (name: string) =>
    Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent === name && !b.hasAttribute("aria-label")
    ) ?? null;
  await click(host.querySelector("button"));
  expect(invoke).toHaveBeenCalledWith("check_grok_build", undefined);
  expect(document.body.textContent).toContain("editor chat");
  expect(document.body.textContent).toContain("Agents Window");
  expect(document.body.textContent).toContain("Historical Import stays off");
  expect(named("Disconnect Grok Build CLI")).toBeTruthy();
  expect(named("Repair Grok Build CLI")).toBeNull();
  await click(named("Connect Grok Build Desktop"));
  expect(document.body.textContent).toContain(".cursor");
  expect(invoke).toHaveBeenCalledTimes(1);
  await click(byText("Connect"));
  expect(invoke).toHaveBeenLastCalledWith("setup_grok_build", {
    installation: "desktop",
    operatorConsented: true
  });
  expect(document.body.textContent).toContain("Check conflicting entries.");
  await click(byText("Check again"));
  expect(document.body.textContent).toContain("could not verify");
  expect(named("Disconnect Grok Build CLI")).toBeNull();
});
