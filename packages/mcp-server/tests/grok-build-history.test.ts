import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync
} from "node:fs";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished } from "vitest";
import {
  readAiClientConnections,
  grantGrokBuildConsent,
  revokeGrokBuildConsent,
  setGrokBuildHistory
} from "@koed-labs/shared/ai-client-connections";
import {
  discoverGrokBuildHistory,
  readGrokBuildHistory,
  buildGrokBuildHistory,
  parseGrokBuildHistory
} from "../src/grok-build-history.js";
import { grokBuildTranscriptPath } from "../src/grok-build-transcript.js";
import {
  session,
  deviceInstanceId,
  exampleTurn,
  first,
  second,
  folder
} from "./grok-build-fixtures.js";

function temporary() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "grok-history-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
it("scopes history to an installation without changing live consent", () => {
  const home = temporary();
  const read = () => readAiClientConnections(home)!.clients["grok-build"]!;
  grantGrokBuildConsent(home, 0, {
    cli: "a".repeat(64),
    desktop: "b".repeat(64)
  });
  const original = read();
  expect(setGrokBuildHistory(home, "desktop", 1, true)).toBe(true);
  expect(read().desktop?.historyId).toBeTruthy();
  expect(read().cli?.historyId).toBeUndefined();
  expect(setGrokBuildHistory(home, "desktop", 1, false)).toBe(false);
  expect(setGrokBuildHistory(home, "desktop", 2, false)).toBe(true);
  expect(read().desktop).toEqual(original.desktop);
  setGrokBuildHistory(home, "cli", 3, true);
  revokeGrokBuildConsent(home, ["cli"]);
  expect(read().cli).toBeUndefined();
});
it.each(["cli", "desktop"] as const)(
  "reads only unchanged pre-connection %s Conversations with one recorded Folder",
  async (installation) => {
    const home = temporary();
    const profile = path.join(
      home,
      installation === "cli" ? ".grok" : ".cursor"
    );
    const grant = {
      installation,
      profile,
      deviceInstanceId,
      historyId: first,
      revision: 1,
      cutoff: Date.parse("2026-01-06T00:00Z")
    };
    const created = Date.parse("2026-01-05T09:00Z");
    const updated = created + 10000;
    const desktop = installation === "desktop";
    const transcript = grokBuildTranscriptPath({
      ...grant,
      folder,
      sessionId: session
    })!;
    const bytes = Buffer.concat([exampleTurn(desktop), exampleTurn(desktop)]);
    mkdirSync(path.dirname(transcript), { recursive: true });
    writeFileSync(transcript, bytes);
    utimesSync(transcript, updated / 1000, updated / 1000);
    if (desktop) {
      const directory = path.join(
        home,
        "Library/Application Support/Cursor/User/globalStorage"
      );
      mkdirSync(directory, { recursive: true });
      const db = new DatabaseSync(path.join(directory, "state.vscdb"));
      db.exec(
        "CREATE TABLE composerHeaders(composerId,workspaceId,createdAt,lastUpdatedAt,isSubagent,value)"
      );
      const id = "a".repeat(32);
      db.prepare("insert into composerHeaders values (?,?,?,?,0,?)").run(
        session,
        id,
        created,
        updated,
        JSON.stringify({
          composerId: session,
          isWorktree: false,
          workspaceIdentifier: { id, uri: { scheme: "file", path: folder } }
        })
      );
      db.close();
    } else {
      for (const sessionId of [first, second, session]) {
        const dir = path.join(profile, "agent-host/sessions", sessionId);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, "meta.json"),
          sessionId === first
            ? "{"
            : JSON.stringify({
                schemaVersion: 1,
                sessionId,
                origin: "host-native",
                createdAtMs: created,
                updatedAtMs: updated,
                workspacePaths:
                  sessionId === session ? [folder] : [folder, "/other"]
              })
        );
      }
    }
    const check = () => {};
    expect(
      await discoverGrokBuildHistory({ ...grant, cutoff: updated }, check)
    ).toEqual([]);
    const candidates = await discoverGrokBuildHistory(grant, check);
    expect(candidates).toHaveLength(1);
    const item = candidates[0]!;
    expect((await readGrokBuildHistory(grant, item, check))?.bytes).toEqual(
      bytes
    );
    const range = buildGrokBuildHistory(installation, bytes, {
      sessionId: first,
      sourceSessionId: item.sourceSessionId,
      sourceFingerprint: "abc"
    });
    expect(new Set(range.items.map((i) => i.canonicalItemKey)).size).toBe(4);
    expect(
      parseGrokBuildHistory(
        installation,
        Buffer.concat([bytes, Buffer.from("{}\n")])
      )
    ).toBeNull();
    await expect(
      readGrokBuildHistory(grant, item, () => {
        throw new Error("withdrawn");
      })
    ).rejects.toThrow("withdrawn");
    rmSync(transcript);
    expect(await readGrokBuildHistory(grant, item, check)).toBeNull();
    writeFileSync(transcript, bytes);
    utimesSync(transcript, updated / 1000, updated / 1000);
    let checks = 0;
    expect(
      await readGrokBuildHistory(grant, item, () => {
        checks++;
      })
    ).toBeNull();
    expect(checks).toBe(1);
    rmSync(transcript);
    symlinkSync(path.join(home, "other"), transcript);
    expect(await readGrokBuildHistory(grant, item, check)).toBeNull();
    expect(await discoverGrokBuildHistory(grant, check)).toEqual([]);
  }
);
