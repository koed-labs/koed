import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDesktopHistoryRpcHandler,
  createHistoryManagement
} from "./history-management.js";
import { resolveKoedServerPaths } from "./paths.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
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
  return { manager, environment, root, file: paths.serverConfigPath };
}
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
    const { manager, root } = fixture();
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
    expect((await manager.inspect()).stoppedProgress?.codex).toMatchObject({
      lookbackDays: 30,
      selected: 1,
      completed: 1
    });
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
