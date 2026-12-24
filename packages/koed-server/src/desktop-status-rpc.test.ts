import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isAiClientConnected,
  readAiClientConnections,
  readAntigravityHistoricalImportConsent,
  readAntigravityLiveCaptureConsent
} from "@koed-labs/shared/ai-client-connections";
const setup = vi.hoisted(() => ({
  home: "",
  verified: true,
  doctorOk: true,
  grokBuild: vi.fn(async () => ({ ok: true, client: "grok-build" })),
  claude: vi.fn(async () => ({ ok: true, koedHome: setup.home })),
  pi: vi.fn(async () => ({ ok: true, koedHome: setup.home })),
  antigravity: vi.fn(async () => ({ ok: true, koedHome: setup.home }))
}));
vi.mock("./claude-setup.js", () => ({ setupClaude: setup.claude }));
vi.mock("./pi-setup.js", () => ({ setupPi: setup.pi }));
vi.mock("./grok-build-product.js", () => ({
  manageGrokBuild: setup.grokBuild
}));
vi.mock("./antigravity-integration.js", () => ({
  setupAntigravityProduct: setup.antigravity,
  configureAntigravityMemoryProfile: (_home: string, enabled: boolean) =>
    enabled ? { loginCommand: "agy acp --login" } : null,
  detectAntigravityCli: () => true,
  checkAntigravityIntegration: () => ({ ok: setup.verified }),
  checkAntigravityProductIntegration: () => ({ ok: setup.verified })
}));
vi.mock("./status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./status.js")>()),
  collectKoedServerDoctor: async () => ({
    ok: setup.doctorOk,
    generatedAt: "2026-11-09T12:00:00.000Z",
    summary: setup.doctorOk
      ? "Core setup verified."
      : "Core setup needs attention.",
    checks: []
  }),
  collectKoedServerStatus: async () => ({
    koedHome: setup.home,
    claudeCode: { configured: setup.verified },
    pi: { configured: setup.verified }
  })
}));
import { createDesktopStatusRpcHandler } from "./desktop-status-rpc.js";

afterEach(() => {
  if (setup.home) rmSync(setup.home, { recursive: true, force: true });
  setup.home = "";
  setup.verified = true;
  setup.doctorOk = true;
});

const runSetup = async (
  action: string,
  deferHistory = false,
  replaceMcpEntryNamed?: string
) => {
  setup.home ||= mkdtempSync(join(tmpdir(), "koed-desktop-rpc-"));
  const capability = {} as never;
  const environment = {
    KOED_HOME: setup.home,
    KOED_TEAM_COLLABORATION_ENABLED: "true"
  };
  const send = vi.fn();
  const handler = createDesktopStatusRpcHandler({
    nonce: "a".repeat(64),
    capability,
    environment,
    send
  });
  const request = {
    type: "koed.desktop.status.request",
    nonce: "a".repeat(64),
    requestId: "11111111-1111-4111-8111-111111111111",
    action,
    ...(replaceMcpEntryNamed ? { replaceMcpEntryNamed } : {}),
    ...(deferHistory ? { deferHistory: true } : {}),
    startup: false
  };
  expect(handler({ ...request, nonce: "foreign" })).toBe(false);
  if (replaceMcpEntryNamed) {
    expect(handler({ ...request, action: "setup-claude" })).toBe(false);
    expect(handler({ ...request, replaceMcpEntryNamed: true })).toBe(false);
  }
  expect(handler(request)).toBe(true);
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  return { send, capability, environment };
};

describe("private Desktop AI Client setup", () => {
  it.each(["setup-pi", "repair-pi"])(
    "forwards onboarding mode for %s",
    async (action) => {
      const { environment, capability } = await runSetup(action, true);
      expect(setup.pi).toHaveBeenLastCalledWith(
        { ...environment, KOED_ONBOARDING_DEFER_HISTORY: "1" },
        undefined,
        { desktopRuntimeCapability: capability }
      );
    }
  );
  it.each([
    ["setup", "cli"],
    ["repair", "cli"],
    ["setup", "desktop"],
    ["repair", "desktop"],
    ["setup", "both"],
    ["repair", "both"]
  ])(
    "runs Grok Build %s only for %s with Desktop authority",
    async (operation, installation) => {
      const { send, capability, environment } = await runSetup(
        `${operation}-grok-build-${installation}`
      );
      expect(setup.grokBuild).toHaveBeenLastCalledWith(
        operation,
        installation === "both" ? ["cli", "desktop"] : [installation],
        environment,
        capability
      );
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        result: { ok: true, client: "grok-build" }
      });
    }
  );
  it("defers Grok Build history through the packaged onboarding path", async () => {
    const { capability, environment } = await runSetup(
      "setup-grok-build-desktop",
      true
    );
    expect(setup.grokBuild).toHaveBeenLastCalledWith(
      "setup",
      ["desktop"],
      { ...environment, KOED_ONBOARDING_DEFER_HISTORY: "1" },
      capability
    );
  });
  it("holds history when onboarding connects Antigravity, including after a repair", async () => {
    await runSetup("setup-antigravity", true);
    expect(
      readAiClientConnections(setup.home)?.clients.antigravity
    ).toMatchObject({ connected: true, historyPending: true });
    await runSetup("repair-antigravity");
    expect(
      readAiClientConnections(setup.home)?.clients.antigravity?.historyPending
    ).toBe(true);
  });
  it("defaults both Antigravity installations to history and preserves withdrawal during repair", async () => {
    const client = "antigravity";
    const other = "antigravity-app";
    const denied = await runSetup("enable-antigravity-history");
    expect(denied.send.mock.calls[0]?.[0]).toMatchObject({
      error: "Connect or repair Antigravity before changing this setting."
    });
    await runSetup("setup-antigravity");
    const live = readAntigravityLiveCaptureConsent(setup.home, client);
    expect(live).not.toBeNull();
    expect(
      readAntigravityHistoricalImportConsent(setup.home, client)
    ).not.toBeNull();
    expect(readAntigravityHistoricalImportConsent(setup.home, other)).toEqual(
      readAntigravityHistoricalImportConsent(setup.home, client)
    );
    const disabled = await runSetup("disable-antigravity-history");
    expect(disabled.send.mock.calls[0]?.[0]).toMatchObject({
      result: { ok: true, historyAuthorized: false }
    });
    expect(
      readAntigravityHistoricalImportConsent(setup.home, client)
    ).toBeNull();
    expect(
      readAntigravityHistoricalImportConsent(setup.home, other)
    ).toBeNull();
    await runSetup("repair-antigravity");
    expect(
      readAntigravityHistoricalImportConsent(setup.home, client)
    ).toBeNull();
    const enabled = await runSetup("enable-antigravity-history");
    expect(enabled.send.mock.calls[0]?.[0]).toMatchObject({
      result: { ok: true, historyAuthorized: true }
    });
    expect(
      readAntigravityHistoricalImportConsent(setup.home, other)
    ).not.toBeNull();
    expect(readAntigravityLiveCaptureConsent(setup.home, client)).toEqual(live);
  });

  it("issues the native sign-in command through the private Desktop authority", async () => {
    await runSetup("setup-antigravity");
    const profile = await runSetup("enable-antigravity-memory-profile");
    expect(profile.send.mock.calls[0]?.[0]).toMatchObject({
      result: {
        ok: true,
        privateMemoryProfileSelected: true,
        loginCommand: "agy acp --login"
      }
    });
    expect(
      readAntigravityHistoricalImportConsent(setup.home, "antigravity")
    ).not.toBeNull();
  });
  it("replaces another Koed installation during repair while onboarding holds history", async () => {
    const { send, capability, environment } = await runSetup(
      "repair-antigravity",
      true
    );
    expect(setup.antigravity).toHaveBeenLastCalledWith(
      environment,
      capability,
      { replaceKoedIntegration: true }
    );
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      result: { ok: true, koedHome: setup.home }
    });
    expect(
      readAiClientConnections(setup.home)?.clients.antigravity
    ).toMatchObject({
      connected: true,
      historyPending: true
    });
  });
  it.each([true, false])(
    "connects Antigravity with packaged authority and verified consent only (ok=%s)",
    async (verified) => {
      setup.verified = verified;
      const { send, capability, environment } =
        await runSetup("setup-antigravity");
      expect(setup.antigravity).toHaveBeenLastCalledWith(
        environment,
        capability
      );
      const [message] = send.mock.calls[0] as [{ result: { ok: boolean } }];
      expect(message.result.ok).toBe(verified);
      expect(
        isAiClientConnected(readAiClientConnections(setup.home), "antigravity")
      ).toBe(verified);
      expect(
        isAiClientConnected(
          readAiClientConnections(setup.home),
          "antigravity-app"
        )
      ).toBe(verified);
      expect(
        Boolean(
          readAntigravityHistoricalImportConsent(setup.home, "antigravity")
        )
      ).toBe(verified);
    }
  );
  it.each([true, false])(
    "persists the core doctor result for subsequent onboarding readiness checks (ok=%s)",
    async (ok) => {
      setup.doctorOk = ok;
      await runSetup("doctor");
      expect(
        JSON.parse(
          readFileSync(join(setup.home, "run/last-verification.json"), "utf8")
        )
      ).toEqual({
        ok,
        checkedAt: "2026-11-09T12:00:00.000Z",
        message: ok ? "Core setup verified." : "Core setup needs attention."
      });
    }
  );
  it("passes named replacement consent only for Claude repair", async () => {
    await runSetup("repair-claude", false, "custom-koed");
    expect(setup.claude).toHaveBeenLastCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({
        desktopConsent: { replaceMcpEntryNamed: "custom-koed" }
      })
    );
  });
  it.each(["setup-claude", "repair-claude", "setup-pi", "repair-pi"])(
    "passes supervisor environment and authority for %s and connects it",
    async (action) => {
      const { send, capability, environment } = await runSetup(action);
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          action,
          result: { ok: true, koedHome: setup.home }
        })
      );
      expect(
        action.endsWith("claude") ? setup.claude : setup.pi
      ).toHaveBeenLastCalledWith(environment, undefined, {
        ...(action.endsWith("claude") ? { desktopConsent: {} } : {}),
        desktopRuntimeCapability: capability
      });
      expect(
        isAiClientConnected(
          readAiClientConnections(setup.home),
          action.endsWith("claude") ? "claude" : "pi"
        )
      ).toBe(true);
    }
  );

  it.each(["setup-claude", "setup-pi"])(
    "leaves capture off when %s cannot be verified",
    async (action) => {
      setup.verified = false;
      const { send } = await runSetup(action);
      const [message] = send.mock.calls[0] as [
        { action: string; result: { ok: boolean } }
      ];
      expect(message.action).toBe(action);
      expect(message.result.ok).toBe(false);
      expect(
        isAiClientConnected(
          readAiClientConnections(setup.home),
          action.endsWith("claude") ? "claude" : "pi"
        )
      ).toBe(false);
    }
  );
});

const owners = vi.hoisted(() => ({
  desktop: { kind: "desktop" as const, installationId: "d".repeat(32) }
}));
vi.mock("./desktop-runtime-capability.js", () => ({
  resolveDesktopRuntimeOwner: () => owners.desktop
}));
vi.mock("./runtime-lifecycle.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./runtime-lifecycle.js")>();
  return {
    ...actual,
    observeRuntimeLifecycle: () => ({
      state: "running",
      epoch: "7:live",
      message: "Koed is running.",
      pid: 7,
      processIdentity: "live",
      owner: lifecycleOwner.value
    })
  };
});
const observedLifecycle = {
  state: "running",
  epoch: "7:live",
  message: "Koed is running.",
  pid: 7,
  processIdentity: "live"
};
const lifecycleOwner = vi.hoisted(() => ({
  value: null as { kind: string; installationId: string } | null
}));

describe("private Desktop lifecycle inspection", () => {
  it.each([
    ["the verified Desktop owner", "d".repeat(32), "desktop", true],
    ["another installation", "e".repeat(32), "desktop", false],
    ["a standalone owner", "d".repeat(32), "standalone", false]
  ])(
    "reports ownership for %s",
    async (_label, installationId, kind, owned) => {
      lifecycleOwner.value = { kind, installationId };
      const send = vi.fn();
      const handler = createDesktopStatusRpcHandler({
        nonce: "b".repeat(64),
        capability: {} as never,
        environment: { KOED_HOME: "/isolated" },
        send
      });
      expect(
        handler({
          type: "koed.desktop.status.request",
          nonce: "b".repeat(64),
          requestId: "22222222-2222-4222-8222-222222222222",
          action: "lifecycle",
          startup: false
        })
      ).toBe(true);
      await vi.waitFor(() => expect(send).toHaveBeenCalled());
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "lifecycle",
          result: {
            ...observedLifecycle,
            owner: lifecycleOwner.value,
            owned
          }
        })
      );
    }
  );
});
