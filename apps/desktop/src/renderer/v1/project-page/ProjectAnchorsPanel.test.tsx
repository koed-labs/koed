// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ProjectAnchorsPanel } from "./ProjectAnchorsPanel.js";

function TestMap() {
  const [selected, select] = useState(false);
  return (
    <button type="button" aria-pressed={selected} onClick={() => select(true)}>
      Select a Conversation
    </button>
  );
}

it("keeps Anchor chips usable while collapsed and retains the map after opening", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const openAnchor = vi.fn();
  const click = (button: HTMLButtonElement) => act(async () => button.click());
  try {
    await act(async () =>
      root.render(
        <ProjectAnchorsPanel
          anchorChips={
            <button type="button" onClick={openAnchor}>
              Git Anchor koed
            </button>
          }
        >
          <TestMap />
        </ProjectAnchorsPanel>
      )
    );
    const disclosure = host.querySelector<HTMLButtonElement>(
      "button[aria-controls]"
    )!;
    const body = document.getElementById(
      disclosure.getAttribute("aria-controls")!
    )!;
    const chip = host.querySelector<HTMLButtonElement>(
      ".v1-project-anchors-chips button"
    )!;
    expect(disclosure.textContent?.trim()).toBe("Anchors");
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(body.hidden).toBe(true);
    expect(body.childElementCount).toBe(0);

    await click(chip);
    expect(openAnchor).toHaveBeenCalledOnce();
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(body.childElementCount).toBe(0);

    await click(disclosure);
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    expect(body.hidden).toBe(false);
    await click(body.querySelector("button")!);
    await click(disclosure);
    expect(body.hidden).toBe(true);
    await click(disclosure);
    expect(body.hidden).toBe(false);
    expect(body.querySelector("button")?.getAttribute("aria-pressed")).toBe(
      "true"
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
