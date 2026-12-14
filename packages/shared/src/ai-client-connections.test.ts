import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  aiClientConnectionRevision,
  aiClientConnectionsPath,
  confirmPendingHistory,
  connectionForAiClient,
  grantAiClientConnection,
  isAiClientConnected,
  readAiClientConnections,
  readAntigravityHistoricalImportConsent,
  readAntigravityLiveCaptureConsent,
  revokeAntigravityHistoricalImportConsent,
  revokeAiClientConnection
} from "./ai-client-connections.js";

const homes: string[] = [];
const home = () => {
  const directory = mkdtempSync(path.join(tmpdir(), "koed-connections-"));
  homes.push(directory);
  return directory;
};
afterEach(() => {
  for (const directory of homes.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const connect = (koedHome: string, id: "codex" | "claude" | "pi") =>
  grantAiClientConnection(
    koedHome,
    id,
    aiClientConnectionRevision(koedHome, id)
  );

describe("AI Client connections", () => {
  it("persists onboarding holds through repair and releases them without changing live consent or a refusal", () => {
    const dir = home();
    connect(dir, "pi");
    const existing = readAiClientConnections(dir)!.clients.pi;
    grantAiClientConnection(dir, "pi", existing!.revision, undefined, {
      deferHistory: true
    });
    for (const id of ["codex", "antigravity"] as const) {
      grantAiClientConnection(dir, id, 0, undefined, {
        deferHistory: true,
        ...(id === "antigravity"
          ? { antigravityUnified: true, historicalImport: "default" as const }
          : {})
      });
    }
    connect(dir, "codex");
    const live = readAntigravityLiveCaptureConsent(dir, "antigravity-app");
    expect(live).not.toBeNull();
    revokeAntigravityHistoricalImportConsent(dir, "antigravity");
    const held = readAiClientConnections(dir)!;
    expect(held.clients.pi).toEqual(existing);
    expect(held.clients.codex?.historyPending).toBe(true);
    expect(connectionForAiClient(held, "antigravity-app")?.historyPending).toBe(
      true
    );
    confirmPendingHistory(dir);
    const released = readAiClientConnections(dir)!;
    expect(released.clients.pi).toEqual(existing);
    expect(released.clients.codex?.historyPending).toBeUndefined();
    expect(
      connectionForAiClient(released, "antigravity-app")?.historyPending
    ).toBeUndefined();
    expect(readAntigravityLiveCaptureConsent(dir, "antigravity-app")).toEqual(
      live
    );
    expect(
      readAntigravityHistoricalImportConsent(dir, "antigravity-app")
    ).toBeNull();
    confirmPendingHistory(dir);
    expect(readAiClientConnections(dir)).toEqual(released);
  });

  it("treats a client as not connected until setup connects it", () => {
    const koedHome = home();
    expect(readAiClientConnections(koedHome)).toBeNull();
    expect(isAiClientConnected(null, "codex")).toBe(false);
    expect(connect(koedHome, "codex")).toBe(true);
    const record = readAiClientConnections(koedHome);
    expect(isAiClientConnected(record, "codex")).toBe(true);
    expect(isAiClientConnected(record, "claude")).toBe(false);
    expect(isAiClientConnected(record, "pi")).toBe(false);
  });

  it("ignores records written by earlier status-derived connection checks", () => {
    const koedHome = home();
    mkdirSync(path.dirname(aiClientConnectionsPath(koedHome)), {
      recursive: true
    });
    writeFileSync(
      aiClientConnectionsPath(koedHome),
      JSON.stringify({
        version: 1,
        updatedAt: "2026-11-01T00:00:00.000Z",
        connected: { codex: true, claude: true }
      })
    );
    expect(readAiClientConnections(koedHome)).toBeNull();
    expect(() => aiClientConnectionRevision(koedHome, "codex")).toThrow();
    expect(() => grantAiClientConnection(koedHome, "codex", 0)).toThrow();
  });

  it("never lets a setup that started before removal connect the client", () => {
    const koedHome = home();
    connect(koedHome, "claude");
    const noted = aiClientConnectionRevision(koedHome, "claude");
    revokeAiClientConnection(koedHome, "claude");
    expect(grantAiClientConnection(koedHome, "claude", noted)).toBe(false);
    expect(
      isAiClientConnected(readAiClientConnections(koedHome), "claude")
    ).toBe(false);
  });

  it("fences a setup even when removal finds the client already disconnected", () => {
    const koedHome = home();
    const noted = aiClientConnectionRevision(koedHome, "pi");
    revokeAiClientConnection(koedHome, "pi");
    expect(grantAiClientConnection(koedHome, "pi", noted)).toBe(false);
  });

  it("keeps old Antigravity connections live-only and isolates each surface's history grant", () => {
    const koedHome = home();
    const first = new Date("2026-11-25T00:00:00Z");
    const second = new Date("2026-12-01T00:00:00Z");
    expect(grantAiClientConnection(koedHome, "antigravity", 0, first)).toBe(
      true
    );
    expect(grantAiClientConnection(koedHome, "antigravity-app", 0, first)).toBe(
      true
    );
    const live = readAntigravityLiveCaptureConsent(koedHome, "antigravity");
    expect(
      readAntigravityHistoricalImportConsent(koedHome, "antigravity")
    ).toBeNull();
    expect(
      grantAiClientConnection(koedHome, "antigravity", 1, second, {
        historicalImport: true
      })
    ).toBe(true);
    expect(
      readAntigravityHistoricalImportConsent(koedHome, "antigravity")
    ).toMatchObject({
      grantedAt: second.toISOString()
    });
    expect(
      readAntigravityHistoricalImportConsent(koedHome, "antigravity-app")
    ).toBeNull();
    expect(readAntigravityLiveCaptureConsent(koedHome, "antigravity")).toEqual(
      live
    );

    const setupRevision = aiClientConnectionRevision(koedHome, "antigravity");
    revokeAntigravityHistoricalImportConsent(koedHome, "antigravity");
    expect(
      readAntigravityHistoricalImportConsent(koedHome, "antigravity")
    ).toBeNull();
    expect(readAntigravityLiveCaptureConsent(koedHome, "antigravity")).toEqual(
      live
    );
    expect(
      grantAiClientConnection(koedHome, "antigravity", setupRevision, second, {
        historicalImport: true
      })
    ).toBe(false);

    const current = aiClientConnectionRevision(koedHome, "antigravity");
    expect(
      grantAiClientConnection(koedHome, "antigravity", current, second, {
        historicalImport: true
      })
    ).toBe(true);
    revokeAiClientConnection(koedHome, "antigravity");
    expect(
      readAntigravityHistoricalImportConsent(koedHome, "antigravity")
    ).toBeNull();
  });

  it("lets concurrent setups of a connected client both succeed", () => {
    const koedHome = home();
    const first = aiClientConnectionRevision(koedHome, "codex");
    const second = aiClientConnectionRevision(koedHome, "codex");
    expect(grantAiClientConnection(koedHome, "codex", first)).toBe(true);
    expect(grantAiClientConnection(koedHome, "codex", second)).toBe(true);
  });

  it("preserves opting out before setup and after disconnecting Antigravity", () => {
    const koedHome = home();
    const client = "antigravity";
    const connect = (historicalImport: true | "default" = "default") =>
      grantAiClientConnection(
        koedHome,
        client,
        aiClientConnectionRevision(koedHome, client),
        undefined,
        { historicalImport, antigravityUnified: true }
      );

    revokeAntigravityHistoricalImportConsent(koedHome, client);
    expect(connect()).toBe(true);
    expect(readAntigravityHistoricalImportConsent(koedHome, client)).toBeNull();
    revokeAiClientConnection(koedHome, client);
    expect(connect()).toBe(true);
    expect(readAntigravityHistoricalImportConsent(koedHome, client)).toBeNull();
    expect(connect(true)).toBe(true);
    expect(
      readAntigravityHistoricalImportConsent(koedHome, client)
    ).not.toBeNull();
    revokeAiClientConnection(koedHome, client);
    expect(connect()).toBe(true);
    expect(
      readAntigravityHistoricalImportConsent(koedHome, client)
    ).not.toBeNull();
  });

  it("keeps an existing live-only Antigravity connection live-only on repair", () => {
    const koedHome = home();
    const client = "antigravity";
    expect(
      grantAiClientConnection(koedHome, client, 0, undefined, {
        antigravityUnified: true
      })
    ).toBe(true);
    expect(
      grantAiClientConnection(koedHome, client, 1, undefined, {
        historicalImport: "default",
        antigravityUnified: true
      })
    ).toBe(true);
    expect(readAntigravityHistoricalImportConsent(koedHome, client)).toBeNull();
  });

  it("disconnects conditionally only when nothing changed since the check began", () => {
    const koedHome = home();
    connect(koedHome, "codex");
    const observed = aiClientConnectionRevision(koedHome, "codex");
    revokeAiClientConnection(koedHome, "codex");
    connect(koedHome, "codex");
    expect(
      revokeAiClientConnection(koedHome, "codex", { ifRevision: observed })
    ).toBe(false);
    expect(
      isAiClientConnected(readAiClientConnections(koedHome), "codex")
    ).toBe(true);
    const current = aiClientConnectionRevision(koedHome, "codex");
    expect(
      revokeAiClientConnection(koedHome, "codex", { ifRevision: current })
    ).toBe(true);
    expect(
      isAiClientConnected(readAiClientConnections(koedHome), "codex")
    ).toBe(false);
  });

  it("revokes over an unreadable record, disconnecting every client", () => {
    const koedHome = home();
    connect(koedHome, "codex");
    connect(koedHome, "claude");
    writeFileSync(aiClientConnectionsPath(koedHome), "{not json");
    expect(revokeAiClientConnection(koedHome, "pi")).toBe(true);
    const record = readAiClientConnections(koedHome);
    expect(isAiClientConnected(record, "codex")).toBe(false);
    expect(isAiClientConnected(record, "claude")).toBe(false);
    expect(record?.clients.pi?.connected).toBe(false);
  });

  it("keeps every change when separate processes write at once", async () => {
    const koedHome = home();
    const moduleUrl = new URL("./ai-client-connections.ts", import.meta.url);
    const script = path.join(koedHome, "writer.mts");
    writeFileSync(
      script,
      `import { aiClientConnectionRevision, grantAiClientConnection, revokeAiClientConnection } from ${JSON.stringify(moduleUrl.href)};
const [home, id, rounds] = process.argv.slice(2);
for (let index = 0; index < Number(rounds); index += 1) {
  revokeAiClientConnection(home, id);
  if (!grantAiClientConnection(home, id, aiClientConnectionRevision(home, id))) process.exit(2);
}
`
    );
    const rounds = 25;
    const run = (id: string) =>
      new Promise<number | null>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [script, koedHome, id, String(rounds)],
          {
            cwd: path.dirname(fileURLToPath(moduleUrl)),
            stdio: ["ignore", "ignore", "inherit"]
          }
        );
        child.on("error", reject);
        child.on("exit", resolve);
      });
    const codes = await Promise.all(["codex", "claude", "pi"].map(run));
    expect(codes).toEqual([0, 0, 0]);
    const record = readAiClientConnections(koedHome);
    for (const id of ["codex", "claude", "pi"] as const) {
      expect(record?.clients[id]).toMatchObject({
        connected: true,
        revision: rounds * 2
      });
    }
  }, 30_000);
});
