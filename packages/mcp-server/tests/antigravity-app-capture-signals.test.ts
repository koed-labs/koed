import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  listAntigravityCaptureSignals,
  readAntigravityCaptureSignal,
  recordAntigravityCapture
} from "../src/antigravity-capture-signals.js";

const recordAppCapture = (
  koedHome: string,
  home: string,
  revision: number,
  payload: unknown
) => recordAntigravityCapture(koedHome, home, revision, payload, "app");

const sessionId = "39bdf04f-2008-4129-a62b-256e1a05ac52";
const transcript = `${JSON.stringify({
  step_index: 0,
  type: "USER_INPUT",
  source: "USER_EXPLICIT",
  status: "DONE",
  created_at: "2026-12-01T10:02:33.000Z",
  content: "<USER_REQUEST>\nSynthetic user turn\n</USER_REQUEST>"
})}\n`;
const turn = {
  startOffset: 0,
  endOffset: Buffer.byteLength(transcript),
  digest: createHash("sha256").update(transcript).digest("hex")
};
const withApp = async (
  run: (input: {
    home: string;
    koedHome: string;
    cwd: string;
    logs: string;
    payload: Record<string, unknown>;
  }) => Promise<void>
) => {
  const home = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "koed-antigravity-app-"))
  );
  const cwd = path.join(home, "workspace");
  const koedHome = path.join(home, "koed");
  const logs = path.join(
    home,
    ".gemini",
    "antigravity",
    "brain",
    sessionId,
    ".system_generated",
    "logs"
  );
  try {
    await mkdir(logs, { recursive: true });
    await mkdir(cwd);
    await run({
      home,
      koedHome,
      cwd,
      logs,
      payload: {
        hookEventName: "Stop",
        fullyIdle: true,
        cwd,
        conversationId: sessionId,
        workspacePaths: [cwd],
        transcriptPath: path.join(logs, "transcript_full.jsonl"),
        lastUserInput: "Not capture routing metadata"
      }
    });
  } finally {
    await rm(home, { recursive: true });
  }
};

describe.skipIf(process.platform === "win32")(
  "Antigravity App Capture observation",
  () => {
    it("records the native identity, Folder, consent revision and byte proof without prompt text", () =>
      withApp(async ({ home, koedHome, cwd, logs, payload }) => {
        await writeFile(path.join(logs, "transcript.jsonl"), transcript);
        expect(await recordAppCapture(koedHome, home, 3, payload)).toBe(true);
        const signals = await listAntigravityCaptureSignals(koedHome, "app");
        expect(signals).toHaveLength(1);
        expect(await readAntigravityCaptureSignal(signals[0]!)).toEqual({
          sessionId,
          cwd,
          revision: 3,
          turn
        });
      }));

    it("preserves the empty scope and the complete canonical multi-Folder scope", () =>
      withApp(async ({ home, koedHome, cwd, logs, payload }) => {
        const other = path.join(home, "secondary");
        await mkdir(other);
        await writeFile(path.join(logs, "transcript.jsonl"), transcript);
        expect(
          await recordAppCapture(koedHome, home, 3, {
            ...payload,
            cwd: "",
            workspacePaths: []
          })
        ).toBe(true);
        expect(
          await recordAppCapture(koedHome, home, 3, {
            ...payload,
            workspacePaths: [cwd, other, cwd]
          })
        ).toBe(true);
        const observations = await Promise.all(
          (await listAntigravityCaptureSignals(koedHome, "app")).map(
            readAntigravityCaptureSignal
          )
        );
        expect(observations).toEqual(
          expect.arrayContaining([
            { sessionId, revision: 3, turn },
            {
              sessionId,
              cwd,
              workspacePaths: [other, cwd],
              revision: 3,
              turn
            }
          ])
        );
        expect(observations).toHaveLength(2);
      }));

    it("does not route unbound, non-App, or unverified sources", () =>
      withApp(async ({ home, koedHome, cwd, logs, payload }) => {
        const source = path.join(logs, "transcript.jsonl");
        const unrelated = path.join(home, "unrelated");
        await writeFile(unrelated, transcript);
        await symlink(unrelated, source);
        expect(await recordAppCapture(koedHome, home, 3, payload)).toBe(false);
        await rm(source);
        await writeFile(source, transcript);
        for (const changed of [
          { workspacePaths: [] },
          { cwd: "", workspacePaths: [cwd] },
          { cwd: home },
          { fullyIdle: false },
          { hookEventName: "PreInvocation" },
          { transcriptPath: unrelated },
          {
            transcriptPath: String(payload.transcriptPath).replace(
              "/antigravity/",
              "/antigravity-cli/"
            )
          }
        ]) {
          expect(
            await recordAppCapture(koedHome, home, 3, {
              ...payload,
              ...changed
            })
          ).toBe(false);
        }
        expect(await listAntigravityCaptureSignals(koedHome, "app")).toEqual(
          []
        );
      }));
  }
);
