// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  HomeSidebarTour,
  type HomeSidebarTourStep
} from "./HomeSidebarTour.js";

let root: Root;
let host: HTMLDivElement;
let anchor: HTMLButtonElement;

beforeEach(() => {
  host = document.createElement("div");
  anchor = document.createElement("button");
  document.body.append(anchor, host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  anchor.remove();
});

async function renderTour(
  onDismiss: () => Promise<void>,
  populated: boolean,
  inline = true,
  initialStep: HomeSidebarTourStep = 1
) {
  function Harness() {
    const [open, setOpen] = useState(true);
    const [step, setStep] = useState<HomeSidebarTourStep>(initialStep);
    return (
      open && (
        <HomeSidebarTour
          tour={{
            step,
            onStep: setStep,
            onDismiss: async () => {
              await onDismiss();
              setOpen(false);
            }
          }}
          anchor={anchor}
          focusFallback={anchor}
          sidebarVisible={populated}
          sidebarWidth={280}
          inline={inline}
          hasConversations={populated}
          hasProject={populated}
          canCreate={populated}
        />
      )
    );
  }
  await act(async () => root.render(<Harness />));
}

const button = (name: string) =>
  [...host.querySelectorAll("button")].find(
    (control) => control.textContent === name
  )!;
const click = (name: string) => act(async () => button(name).click());

it("steps through the tour, moves keyboard focus and supports Escape", async () => {
  const dismiss = vi.fn(async () => {});
  await renderTour(dismiss, true);
  expect(host.querySelector(".v1-home-tour-corner")?.textContent).toContain(
    "Koed makes conversations from your connected AI clients searchable."
  );
  expect(button("Skip tour")).toBeDefined();
  expect(button("Back")).toBeUndefined();
  await click("Next");
  expect(host.textContent).toContain("Git repository or folder");
  expect(host.textContent).toContain("No anchor");
  expect(host.querySelector("h2 + p + p")?.textContent).toBe(
    "Find the rest under No anchor."
  );
  await click("Next");
  expect(document.activeElement).toBe(host.querySelector("h2"));
  expect(host.querySelector("h2")?.textContent).toBe("Manage Projects");
  expect(host.textContent).toContain(
    "Use Projects to keep related conversations together."
  );
  expect(host.textContent).toContain("Step 3 of 11");
  await click("Next");
  expect(host.textContent).toContain(
    "Koed creates Projects when it finds past conversations."
  );
  expect(host.textContent).toContain(
    "You can create your own Project to group related conversations."
  );
  expect(host.querySelector("h2 + p + p")?.textContent).toBe(
    "Select the + button to create a new project"
  );
  expect(button("Next")).toBeUndefined();
  await click("Back");
  expect(host.textContent).toContain("Step 3 of 11");
  await click("Back");
  expect(host.textContent).toContain("Step 2 of 11");
  await click("Back");
  expect(host.textContent).toContain("Step 1 of 11");
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
  });
  expect(dismiss).toHaveBeenCalledOnce();
  expect(host.querySelector("[data-home-tour]")).toBeNull();
  expect(document.activeElement).toBe(anchor);
});

it("explains empty and closed states and lets the user retry a failed dismissal", async () => {
  const dismiss = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error("profile write failed"))
    .mockResolvedValueOnce(undefined);
  await renderTour(dismiss, false);
  await click("Next");
  expect(host.textContent).toContain("Open the sidebar");
  expect(host.textContent).toContain("when Koed captures a conversation");
  await click("Next");
  await click("Next");
  expect(host.textContent).toContain("Wait for Koed to start");
  await click("Skip tour");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "Koed did not save your choice"
  );
  await click("Skip tour");
  expect(dismiss).toHaveBeenCalledTimes(2);
  expect(host.querySelector("[data-home-tour]")).toBeNull();
});

it.each([4, 5, 6] as const)(
  "leaves step %i to its app control and shows only Back and Skip",
  async (step) => {
    await renderTour(async () => {}, true, true, step);
    expect(button("Back")).toBeDefined();
    expect(button("Skip tour")).toBeDefined();
    expect(button("Next")).toBeUndefined();
  }
);

it("moves from Add Anchor to individual membership and then points to Recall activity", async () => {
  const dismiss = vi.fn(async () => {});
  await renderTour(dismiss, true, true, 7);
  expect(host.textContent).toContain("existing and future conversations");
  expect(host.textContent).not.toContain("Save your changes");
  await click("Next");
  expect(host.textContent).toContain(
    "Only that conversation joins the Project"
  );
  expect(host.textContent).not.toContain("Project memberships");
  expect(button("Skip tour")).toBeUndefined();
  expect(button("Back")).toBeDefined();
  await click("Next");
  expect(host.textContent).toContain(
    "Click here to access the recall metrics page."
  );
  expect(button("Next")).toBeUndefined();
  expect(dismiss).not.toHaveBeenCalled();
});

it("uses corner cards for the recall walkthrough and shows Finish on the final step", async () => {
  const dismiss = vi.fn(async () => {});
  await renderTour(dismiss, false, false, 10);
  const corner = () => host.querySelector(".v1-home-tour-corner");
  expect(corner()?.textContent).toContain("Review recall requests");
  expect(corner()?.textContent).toContain(
    "Koed searches the Projects that contain your current conversation"
  );
  expect(button("Skip tour")).toBeDefined();
  await click("Next");
  expect(corner()?.textContent).toContain("🚀");
  expect(button("Skip tour")).toBeUndefined();
  await click("Back");
  expect(corner()?.textContent).toContain("Review recall requests");
  await click("Next");
  await click("Finish");
  expect(dismiss).toHaveBeenCalledOnce();
});

it("allows Escape outside the callout to reach the sidebar drag handler", async () => {
  const dismiss = vi.fn(async () => {});
  await renderTour(dismiss, true, false, 2);
  expect(document.querySelector("[data-home-tour]")).not.toBeNull();
  const onEscape = vi.fn();
  window.addEventListener("keydown", onEscape, { once: true });
  try {
    await act(async () => {
      anchor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      );
    });
    expect(onEscape).toHaveBeenCalledOnce();
    expect(dismiss).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("keydown", onEscape);
  }
});
