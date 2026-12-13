// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { CliInstallApi } from "../../cli-install/protocol.js";
import { SettingsTools, SettingsToolPage } from "./settings-tools.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("SettingsTools", () => {
  it.each(["absent", "managed", "external"] as const)(
    "offers only the appropriate Windows PATH action for a %s entry",
    async (windowsPath) => {
      let current: "absent" | "managed" | "external" = windowsPath;
      const api: CliInstallApi = {
        getStatus: async () => ({
          available: false,
          state: "unavailable",
          message: ""
        }),
        launcher: vi.fn(async () => ({
          ownership: "koed" as const,
          target: "valid" as const,
          template: "current" as const,
          helper: "supported" as const,
          version: "1.7.0",
          pathVisible: false,
          pathConfigured: current !== "absent",
          windowsPath: current,
          fingerprint: null
        })),
        updatePath: vi.fn(async (op) => {
          current = op === "add" ? "managed" : "absent";
        }),
        cancel: vi.fn(),
        installPrivacy: vi.fn(),
        selectOffline: vi.fn(),
        subscribe: () => () => {}
      };
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      const button = (text: string) =>
        [...document.querySelectorAll("button")].find(
          (el) => el.textContent === text
        );
      try {
        await act(async () =>
          root.render(
            <SettingsToolPage tool="cli" api={api} onBack={vi.fn()} />
          )
        );
        expect(api.updatePath).not.toHaveBeenCalled();
        if (windowsPath === "external") {
          expect(host.textContent).toContain("Koed does not manage");
          expect(button("Remove from PATH")).toBeUndefined();
          expect(button("Add to PATH")).toBeUndefined();
          return;
        }
        if (windowsPath === "absent") {
          expect(host.textContent).toContain("Windows user PATH");
          await act(async () => button("Add to PATH")!.click());
          expect(api.updatePath).toHaveBeenCalledWith("add", true);
        }
        await act(async () => button("Remove from PATH")!.click());
        expect(api.updatePath).not.toHaveBeenCalledWith("remove", true);
        await act(async () => button("Remove")!.click());
        expect(api.updatePath).toHaveBeenCalledWith("remove", true);
        expect(button("Add to PATH")).toBeDefined();
      } finally {
        await act(async () => root.unmount());
        host.remove();
      }
    }
  );
  it.each(["privacy", "cli"] as const)(
    "shows current inspection status instead of cached readiness for %s",
    async (tool) => {
      const inspect = vi.fn(async () => {});
      const api: CliInstallApi = {
        getStatus: async () => {
          if (tool === "privacy") await inspect();
          return { available: true, state: "ready", message: "Ready" };
        },
        launcher: async () => {
          if (tool === "cli") await inspect();
          return {
            ownership: "koed",
            target: "valid",
            template: "current",
            helper: "supported",
            version: null,
            pathVisible: true,
            fingerprint: null
          };
        },
        installPrivacy: vi.fn(),
        updatePath: vi.fn(),
        cancel: vi.fn(),
        selectOffline: vi.fn(),
        subscribe: () => () => {}
      };
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const open = () =>
        act(async () => {
          root.render(
            <SettingsTools
              api={api}
              onOpen={vi.fn()}
              teamCollaborationEnabled
            />
          );
        });
      const close = () => act(async () => root.render(null));
      const card = () =>
        container.querySelector(`[data-settings-page="${tool}"]`)!;
      const badge = () => card().querySelector("small")?.textContent;
      const otherBadge = () =>
        container.querySelector(
          `[data-settings-page="${tool === "privacy" ? "cli" : "privacy"}"] small`
        )?.textContent;
      try {
        await open();
        expect(badge()).toMatch(/^Installed · /);

        await close();
        const failedCheck = deferred();
        inspect.mockImplementationOnce(() => failedCheck.promise);
        await open();
        expect(badge()).toBe("Checking…");
        expect(card().textContent).not.toContain("Installed");

        await act(async () =>
          failedCheck.reject(new Error("Inspection failed"))
        );
        expect(badge()).toContain("Unavailable");
        expect(card().textContent).toContain("Review setup");
        expect(card().textContent).not.toContain("Installed");
        expect(otherBadge()).toMatch(/^Installed · /);

        await close();
        const recoveryCheck = deferred();
        inspect.mockImplementationOnce(() => recoveryCheck.promise);
        await open();
        expect(badge()).toBe("Checking…");
        expect(card().textContent).not.toContain("Installed");

        await act(async () => recoveryCheck.resolve());
        expect(badge()).toMatch(/^Installed · /);
        expect(card().querySelector("button") ?? card()).toHaveProperty(
          "disabled",
          false
        );
        expect(inspect).toHaveBeenCalledTimes(3);
        expect(api.installPrivacy).not.toHaveBeenCalled();
        expect(api.updatePath).not.toHaveBeenCalled();
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    }
  );
});
