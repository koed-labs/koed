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
  localTurn,
  jsonl,
  userRecord,
  toolRecord,
  ended,
  first,
  second,
  folder
} from "./grok-build-fixtures.js";

it.each([
  ["10:00 AM (UTC+1)", "2026-01-05T09:00:00.000Z"],
  ["12:10 AM (UTC+5:30)", "2026-01-04T18:40:00.000Z"],
  ["11:45 PM (UTC-3:30)", "2026-01-06T03:15:00.000Z"],
  ["12:00 PM (UTC-8)", "2026-01-05T20:00:00.000Z"],
  ["9:00 AM (UTC+05:45)", "2026-01-05T03:15:00.000Z"],
  ["9:00 AM (UTC+5.5)", "2026-01-05T03:30:00.000Z"],
  ["9:00 AM (UTC-3.5)", "2026-01-05T12:30:00.000Z"],
  ["9:00 AM (UTC+5.75)", "2026-01-05T03:15:00.000Z"],
  ["9:00 AM (UTC)", "2026-01-05T09:00:00.000Z"]
])("uses the recorded offset for %s", (local, expected) => {
  const bytes = localTurn("Monday, Jan 5, 2026, " + local);
  const { items } = buildGrokBuildHistory("cli", bytes, {
    sessionId: first,
    sourceSessionId: session,
    sourceFingerprint: "abc"
  });
  expect(items.map((item) => item.eventTime)).toEqual([
    expected,
    expected,
    expected
  ]);
});

it("compares absolute instants across offset changes", () => {
  const before = localTurn("Sunday, Oct 25, 2026, 2:55 AM (UTC+2)");
  const after = localTurn("Sunday, Oct 25, 2026, 2:05 AM (UTC+1)");
  expect(
    parseGrokBuildHistory("cli", Buffer.concat([before, after]))?.turns.map(
      (t) => t.time
    )
  ).toEqual([Date.parse("2026-10-25T00:55Z"), Date.parse("2026-10-25T01:05Z")]);
  expect(
    parseGrokBuildHistory("cli", Buffer.concat([after, before]))
  ).toBeNull();
});

it.each([
  "UTC+",
  "UTC+14:01",
  "UTC-15",
  "UTC+1:60",
  "UTC+1:5",
  "UTC+1.99",
  "UTC+01:30:00",
  "UTC+1x",
  "CET"
])("rejects the entire snapshot for %s", (zone) => {
  const bad = localTurn("Monday, Jan 5, 2026, 10:00 AM (" + zone + ")");
  expect(
    parseGrokBuildHistory("cli", Buffer.concat([exampleTurn(false), bad]))
  ).toBeNull();
});

it.each([
  "Monday, Feb 30, 2026, 9:00 AM (UTC+1)",
  "Monday, Jan 5, 2026, 0:00 AM (UTC+1)",
  "Monday, Jan 5, 2026, 13:00 PM (UTC+1)",
  "Monday, Jan 5, 2026, 9:60 AM (UTC+1)"
])("rejects an invalid local date or time in %s", (timestamp) => {
  expect(parseGrokBuildHistory("cli", localTurn(timestamp))).toBeNull();
});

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
    const local = localTurn("Monday, Jan 5, 2026, 10:00 AM (UTC+1)", desktop);
    const bytes = Buffer.concat([exampleTurn(desktop), local]);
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
    expect(await readGrokBuildHistory(grant, item, check)).toMatchObject({
      bytes
    });
    const range = buildGrokBuildHistory(installation, bytes, {
      sessionId: first,
      sourceSessionId: item.sourceSessionId,
      sourceFingerprint: "abc"
    });
    expect(new Set(range.items.map((i) => i.canonicalItemKey)).size).toBe(6);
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
    const incomplete = jsonl(
      userRecord(desktop, "excluded"),
      toolRecord,
      ...(desktop ? [{ ...ended, status: "error" }] : [])
    );
    async function inspect(snapshot: Buffer) {
      writeFileSync(transcript, snapshot);
      utimesSync(transcript, updated / 1000, updated / 1000);
      const [selected] = await discoverGrokBuildHistory(grant, check);
      return readGrokBuildHistory(grant, selected!, check);
    }
    // A zero-length prefix cannot produce an artifact. Never splice
    // across the gap or treat the suffix as authority for earlier bytes.
    expect(await inspect(incomplete)).toEqual({
      status: "skipped",
      diagnosticCode: "grok_history_incomplete_turn"
    });
    for (const tail of [
      incomplete,
      Buffer.concat([incomplete, local]),
      jsonl(userRecord(desktop))
    ]) {
      const mixed = Buffer.concat([bytes, tail]);
      expect(await inspect(mixed)).toEqual({
        bytes,
        lines: range.sourceLine,
        snapshotLines: mixed.toString().split("\n").length - 1
      });
      expect(parseGrokBuildHistory(installation, mixed)).toBeNull();
    }
    expect(
      await inspect(
        Buffer.concat([bytes, jsonl(userRecord(desktop), { type: "bad" })])
      )
    ).toBeNull();
    // Each replacement keeps valid metadata and a fresh snapshot. The
    // recorded offsets put the given times outside the session window.
    for (const zone of ["UTC+1", "UTC-1", "UTC+1:99"]) {
      writeFileSync(
        transcript,
        localTurn("Monday, Jan 5, 2026, 9:00 AM (" + zone + ")", desktop)
      );
      utimesSync(transcript, updated / 1000, updated / 1000);
      const [changed] = await discoverGrokBuildHistory(grant, check);
      expect(await readGrokBuildHistory(grant, changed!, check)).toEqual({
        status: "skipped",
        diagnosticCode: "grok_history_invalid_timestamp"
      });
    }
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

it.each(["cli", "desktop"] as const)(
  "projects %s tool results only for a matching request in the same turn",
  (installation) => {
    const desktop = installation === "desktop";
    const call = {
      role: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "a", name: "test", input: { cmd: "run" } },
          { type: "tool_use", id: "b", name: "test", input: { cmd: "check" } }
        ]
      }
    };
    const result = {
      role: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "b",
            is_error: true,
            content: "denied"
          }
        ]
      }
    };
    const turn = (...records: unknown[]) =>
      jsonl(
        userRecord(desktop),
        ...records,
        {
          role: "assistant",
          message: { content: [{ type: "text", text: "done" }] }
        },
        ...(desktop ? [ended] : [])
      );
    for (const bytes of [
      turn(result),
      turn(call, result, result),
      turn(call, call, result),
      turn(call, {
        ...result,
        message: {
          content: [
            ...result.message.content,
            { type: "text", text: "another prompt" }
          ]
        }
      })
    ]) {
      expect(parseGrokBuildHistory(installation, bytes)).toBeNull();
    }
    expect(
      parseGrokBuildHistory(installation, turn(call, call))?.turns[0]?.turn
    ).toMatchObject({ answer: "done", tools: [] });
    const bytes = turn(call, result);
    const history = buildGrokBuildHistory(
      installation,
      Buffer.concat([bytes, bytes]),
      { sessionId: first, sourceSessionId: session, sourceFingerprint: "abc" }
    );
    const items = history.items;
    expect(items.slice(0, 5).map((i) => i.sourceEventType)).toEqual([
      "user_message",
      "tool_call",
      "tool_call",
      "tool_result",
      "agent_message"
    ]);
    expect(new Set(items.map((i) => i.canonicalItemKey)).size).toBe(10);
    expect(items[3]?.metadata).toMatchObject({
      status: "failed",
      toolCallId: items[2]?.metadata.toolCallId
    });
    expect(items[3]?.metadata.toolCallId).not.toBe(
      items[8]?.metadata.toolCallId
    );
    expect(items[3]?.rawText).toContain("denied");
  }
);

it("reserves room for all messages when historical tools exceed the item limit", () => {
  const bytes = Buffer.concat(Array<Buffer>(500).fill(exampleTurn(false)));
  const { items } = buildGrokBuildHistory("cli", bytes, {
    sessionId: first,
    sourceSessionId: session,
    sourceFingerprint: "abc"
  });
  expect(items).toHaveLength(1000);
  expect(items.at(-1)).toMatchObject({
    sourceEventType: "agent_message",
    metadata: { omittedToolItems: 1 }
  });
});
