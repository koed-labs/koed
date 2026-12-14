import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { grantAiClientConnection } from "@koed-labs/shared/ai-client-connections";
import { resolveKoedServerConfig } from "./config.js";
import { migrateHistoryRange } from "./history-upgrade.js";
import {
  createDesktopHistoryRpcHandler,
  createHistoryManagement
} from "./history-management.js";
import { resolveKoedServerPaths } from "./paths.js";
import * as runtimeLifecycle from "./runtime-lifecycle.js";
import { resolveKoedRuntimeOwner } from "./app-runtime.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it("requires the running policy to agree with a changed source environment file", async () => {
  const { manager, environment, root } = fixture();
  const envPath = resolve(root, "koed.env");
  environment.KOED_ENV_PATH = envPath;
  const current: runtimeLifecycle.RuntimeLifecycleObservation = {
    state: "running",
    epoch: "first",
    message: "Koed is running.",
    owner: resolveKoedRuntimeOwner(),
    historyPolicy: { lookbackDays: 14, enabled: true }
  };
  vi.spyOn(runtimeLifecycle, "observeRuntimeLifecycle").mockImplementation(
    () => current
  );
  writeFileSync(envPath, "MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS=14\n");
  await expect(manager.inspect()).resolves.toMatchObject({
    lookbackDays: 14,
    runtimePolicyMatches: true
  });
  writeFileSync(envPath, "MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS=none\n");
  await expect(manager.inspect()).resolves.toMatchObject({
    lookbackDays: "none",
    runtimeEpoch: "first",
    runtimePolicyMatches: false
  });
  current.historyPolicy = { lookbackDays: "none", enabled: true };
  current.epoch = "restarted";
  await expect(manager.inspect()).resolves.toMatchObject({
    lookbackDays: "none",
    runtimeEpoch: "restarted",
    runtimePolicyMatches: true
  });
});
function fixture() {
  const scratch = resolve("../../scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(resolve(scratch, "history-settings-"));
  roots.push(root);
  const environment: NodeJS.ProcessEnv = {
    KOED_HOME: root,
    KOED_REPO_ROOT: root
  };
  const paths = resolveKoedServerPaths(environment);
  mkdirSync(paths.configDir, { recursive: true });
  const manager = createHistoryManagement({
    paths,
    environment: () => environment
  });
  const migrate = () =>
    migrateHistoryRange(paths, resolveKoedServerConfig(paths, environment));
  return {
    manager,
    environment,
    root,
    paths,
    migrate,
    file: paths.serverConfigPath
  };
}
describe("shared history range on upgrade", () => {
  it("covers clients without a checkpoint and clients connected later, even under an override", async () => {
    const { manager, environment, root, migrate, file } = fixture();
    expect(grantAiClientConnection(root, "codex", 0)).toBe(true);
    environment.MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS = "none";
    migrate();
    expect(await manager.inspect()).toMatchObject({
      lookbackDays: "none",
      managedBy: "environment"
    });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      historicalImportLookbackDays: 30
    });
    delete environment.MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS;
    expect(grantAiClientConnection(root, "pi", 0)).toBe(true);
    migrate();
    expect((await manager.inspect()).lookbackDays).toBe(30);
  });

  it.each(["all", "none", 7] as const)(
    "keeps the saved choice %s",
    async (lookbackDays) => {
      const { manager, root, migrate, file } = fixture();
      grantAiClientConnection(root, "claude", 0);
      const original = JSON.stringify({
        historicalImportLookbackDays: lookbackDays
      });
      writeFileSync(file, original);
      migrate();
      expect(readFileSync(file, "utf8")).toBe(original);
      expect((await manager.inspect()).lookbackDays).toBe(lookbackDays);
    }
  );

  it("keeps fresh setup unset across restarts, even after verification and connection", async () => {
    const { manager, root, paths, migrate, file } = fixture();
    mkdirSync(paths.runDir);
    writeFileSync(paths.lastVerificationPath, '{"ok":false}');
    writeFileSync(file, '{"hardwareAcceleration":"cpu"}');
    migrate();
    writeFileSync(paths.lastVerificationPath, '{"ok":true}');
    grantAiClientConnection(root, "codex", 0, undefined, {
      deferHistory: true
    });
    migrate();
    expect((await manager.inspect()).lookbackDays).toBeNull();
    expect(readFileSync(file, "utf8")).toBe('{"hardwareAcceleration":"cpu"}');
  });

  it("leaves an external runtime alone and upgrades a verified profile on local start", async () => {
    const { manager, environment, paths, migrate, file } = fixture();
    mkdirSync(paths.runDir);
    writeFileSync(paths.lastVerificationPath, '{"ok":true}');
    environment.KOED_RUNTIME_MODE = "external";
    migrate();
    expect((await manager.inspect()).lookbackDays).toBeNull();
    expect(existsSync(file)).toBe(false);
    delete environment.KOED_RUNTIME_MODE;
    migrate();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      historicalImportLookbackDays: 30
    });
  });

  it("retries after a failed migration without replacing malformed settings", () => {
    const { root, migrate, file } = fixture();
    grantAiClientConnection(root, "pi", 0);
    writeFileSync(file, "{broken");
    expect(migrate).toThrow("Cannot read");
    expect(readFileSync(file, "utf8")).toBe("{broken");
    writeFileSync(file, "{}");
    migrate();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      historicalImportLookbackDays: 30
    });
  });
});

describe("Desktop history management", () => {
  it("inherits until explicitly set, preserves unrelated configuration and rejects stale edits", async () => {
    const { manager, file, root } = fixture();
    writeFileSync(
      file,
      JSON.stringify({
        operatorExtension: { keep: true },
        resourceProfile: "low"
      })
    );
    writeFileSync(
      resolve(root, ".env"),
      "MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS=\nMEMORY_HISTORICAL_IMPORT_WINDOW_DAYS=2\n"
    );
    const initial = await manager.inspect();
    expect(initial).toMatchObject({
      lookbackDays: null,
      readOnlyReason: null,
      runtimeState: "stopped"
    });
    const next = await manager.save({
      lookbackDays: 45,
      expectedRevision: initial.revision
    });
    expect(next.lookbackDays).toBe(45);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      operatorExtension: { keep: true },
      resourceProfile: "low",
      historicalImportLookbackDays: 45
    });
    await expect(
      manager.save({ lookbackDays: "all", expectedRevision: initial.revision })
    ).rejects.toMatchObject({ rejected: true });
    expect(
      (
        await manager.save({
          lookbackDays: "all",
          expectedRevision: next.revision
        })
      ).lookbackDays
    ).toBe("all");
    expect(readFileSync(resolve(root, ".env"), "utf8")).toContain(
      "WINDOW_DAYS=2"
    );
  });
  it("persists new conversations only, allows widening later and honours a managed range", async () => {
    const { manager, environment } = fixture();
    const initial = await manager.inspect();
    await manager.save({
      lookbackDays: "none",
      expectedRevision: initial.revision
    });
    const live = await manager.inspect();
    expect(live).toMatchObject({
      enabled: true,
      lookbackDays: "none",
      managedBy: null
    });
    expect(
      await manager.save({ lookbackDays: 90, expectedRevision: live.revision })
    ).toMatchObject({ lookbackDays: 90 });
    environment.MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS = "none";
    expect(await manager.inspect()).toMatchObject({
      managedBy: "environment",
      lookbackDays: "none"
    });
  });
  it("respects environment precedence, disabled imports and external ownership", async () => {
    const { manager, environment, file, root } = fixture();
    writeFileSync(file, '{"historicalImportLookbackDays":7}');
    writeFileSync(
      resolve(root, ".env"),
      "MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS=60\n"
    );
    expect((await manager.inspect()).lookbackDays).toBe(60);
    environment.MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS = "all";
    const current = await manager.inspect();
    expect(current.lookbackDays).toBe("all");
    expect(current.readOnlyReason).toContain("environment");
    await expect(
      manager.save({ lookbackDays: 14, expectedRevision: current.revision })
    ).rejects.toThrow("environment");
    environment.MEMORY_HISTORICAL_IMPORT_ENABLED = "false";
    const disabled = await manager.inspect();
    expect(disabled.enabled).toBe(false);
    expect(disabled.readOnlyReason).toContain("disabled");
    environment.KOED_RUNTIME_MODE = "external";
    const external = await manager.inspect();
    expect(external.managedBy).toBe("external");
    expect(external.readOnlyReason).toContain("external");
    expect(readFileSync(file, "utf8")).toBe(
      '{"historicalImportLookbackDays":7}'
    );
  });
  it("reads saved progress without starting a verified stopped installation", async () => {
    const { manager, root, file } = fixture();
    mkdirSync(resolve(root, "state"), { recursive: true });
    writeFileSync(
      resolve(root, "state/codex-historical-ingestion.json"),
      JSON.stringify({
        version: 1,
        selectionFrozen: true,
        selections: [{ candidateId: "old", terminalState: "completed" }],
        runCompleted: true
      })
    );
    const beforeStart = await manager.inspect();
    expect(beforeStart.lookbackDays).toBe(30);
    expect(existsSync(file)).toBe(false);
    expect(beforeStart.stoppedProgress?.codex).toMatchObject({
      lookbackDays: 30,
      selected: 1,
      completed: 1
    });
    expect(
      await manager.save({
        lookbackDays: 90,
        expectedRevision: beforeStart.revision
      })
    ).toMatchObject({ lookbackDays: 90 });
  });
  it("rejects invalid settings and preserves malformed files", async () => {
    const { manager, file } = fixture();
    const { revision } = await manager.inspect();
    await expect(
      manager.save({ lookbackDays: 0, expectedRevision: revision })
    ).rejects.toThrow();
    writeFileSync(file, "{broken");
    await expect(
      manager.save({ lookbackDays: 7, expectedRevision: revision })
    ).rejects.toThrow("Cannot read");
    expect(readFileSync(file, "utf8")).toBe("{broken");
  });
  it("authenticates and deduplicates private supervisor saves", async () => {
    const { manager } = fixture();
    const send = vi.fn();
    const save = vi.spyOn(manager, "save");
    const handle = createDesktopHistoryRpcHandler({
      manager,
      nonce: "private",
      send
    });
    const request = {
      type: "koed.desktop.history.request",
      nonce: "private",
      requestId: randomUUID(),
      action: "save",
      lookbackDays: 91,
      expectedRevision: (await manager.inspect()).revision
    };
    expect(handle({ ...request, nonce: "wrong" })).toBe(false);
    expect(handle({ ...request, unexpected: true })).toBe(false);
    expect(handle(request)).toBe(true);
    expect(handle(request)).toBe(true);
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "koed.desktop.history.response",
          result: expect.objectContaining({ lookbackDays: 91 }) as unknown
        })
      )
    );
    expect(save).toHaveBeenCalledOnce();
    await handle.close();
  });
});
