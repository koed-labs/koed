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
  listAntigravityAppCaptureSignals,
  readAntigravityAppCaptureSignal,
  recordAntigravityAppCapture
} from "../src/antigravity-app-capture-signals.js";

const sessionId = "39bdf04f-2008-4129-a62b-256e1a05ac52";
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
    it("records only the native session ID, single Folder and consent revision", () =>
      withApp(async ({ home, koedHome, cwd, logs, payload }) => {
        await writeFile(path.join(logs, "transcript.jsonl"), "");
        expect(
          await recordAntigravityAppCapture(koedHome, home, 3, payload)
        ).toBe(true);
        const signals = await listAntigravityAppCaptureSignals(koedHome);
        expect(signals).toHaveLength(1);
        expect(await readAntigravityAppCaptureSignal(signals[0]!)).toEqual({
          sessionId,
          cwd,
          revision: 3,
          sourceEndOffset: 0
        });
      }));

    it("does not route unbound, non-App, or unverified sources", () =>
      withApp(async ({ home, koedHome, cwd, logs, payload }) => {
        const source = path.join(logs, "transcript.jsonl");
        const unrelated = path.join(home, "unrelated");
        await writeFile(unrelated, "");
        await symlink(unrelated, source);
        expect(
          await recordAntigravityAppCapture(koedHome, home, 3, payload)
        ).toBe(false);
        await rm(source);
        await writeFile(source, "");
        for (const changed of [
          { workspacePaths: [] },
          { workspacePaths: [cwd, home] },
          { cwd: home },
          { fullyIdle: false },
          { hookEventName: "SessionStart" },
          { transcriptPath: unrelated },
          {
            transcriptPath: String(payload.transcriptPath).replace(
              "/antigravity/",
              "/antigravity-cli/"
            )
          }
        ]) {
          expect(
            await recordAntigravityAppCapture(koedHome, home, 3, {
              ...payload,
              ...changed
            })
          ).toBe(false);
        }
        expect(await listAntigravityAppCaptureSignals(koedHome)).toEqual([]);
      }));
  }
);
