import fs from "node:fs";
import { Readable } from "node:stream";
import { cliEvents, desktopEvents } from "./grok-build-fixtures.js";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  captureHookEnvironment,
  readRoutingMetadata,
  recallHookOutput,
  restoreGrokDesktopGitConfig,
  signalCaptureHook
} from "../src/capture-hook.js";
import {
  readCodexTranscriptTurnBoundary,
  signalCodexTranscriptWatcher,
  watcherWakePath
} from "../src/codex-transcript-watcher-signal.js";
import { claudeWatcherSignalDirectory } from "../src/claude-transcript-watcher-signal.js";

const temporaryDirectories: string[] = [];

describe("Grok Build Desktop Git configuration", () => {
  const key = "credential.https://example.invalid.helper";
  it("restores only the dropped empty reset before a matching helper", () => {
    const input = {
      GIT_CONFIG_COUNT: "6",
      GIT_CONFIG_KEY_0: key,
      GIT_CONFIG_KEY_1: key,
      GIT_CONFIG_VALUE_1: "example",
      GIT_CONFIG_KEY_2: "core.ignorecase",
      GIT_CONFIG_KEY_3: key,
      GIT_CONFIG_VALUE_3: "existing",
      GIT_CONFIG_KEY_4: key,
      GIT_CONFIG_VALUE_4: "another",
      GIT_CONFIG_KEY_5: key
    };
    const env = { ...input };
    restoreGrokDesktopGitConfig(env);
    expect(env).toEqual({ ...input, GIT_CONFIG_VALUE_0: "" });
  });

  it("leaves missing values for different credential scopes unresolved", () => {
    const input = {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: key,
      GIT_CONFIG_KEY_1: "credential.https://other.invalid.helper",
      GIT_CONFIG_VALUE_1: "example"
    };
    const env = { ...input };
    restoreGrokDesktopGitConfig(env);
    expect(env).toEqual(input);
  });
});

describe("Conversation recall context hook", () => {
  it.each(["codex", "claude"] as const)(
    "binds %s recall to each hook invocation without changing explicit search targets",
    (source) => {
      for (const search_domain of [undefined, "project", "global", "session"]) {
        const toolInput = {
          query: "decision",
          ...(search_domain ? { search_domain } : {}),
          project_id: "explicit-project",
          conversation_cwd: "/stale/process"
        };
        for (const cwd of ["/work/project-a", "/work/project-b/package"]) {
          expect(
            recallHookOutput(
              {
                hookEventName: "PreToolUse",
                toolName: "mcp__koed__memory_answer",
                cwd,
                sourceSessionId: `conversation-${cwd}`,
                toolInput
              },
              undefined,
              source
            )
          ).toMatchObject({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              ...(source === "codex" ? { permissionDecision: "allow" } : {}),
              updatedInput: {
                ...toolInput,
                conversation_cwd: cwd,
                conversation_id: `conversation-${cwd}`,
                conversation_source:
                  source === "codex" ? "codex-cli" : "claude-code"
              }
            }
          });
          if (source === "claude")
            expect(
              recallHookOutput(
                {
                  hookEventName: "PreToolUse",
                  toolName: "mcp__koed__memory_answer",
                  cwd,
                  sourceSessionId: `conversation-${cwd}`,
                  toolInput
                },
                undefined,
                source
              ).hookSpecificOutput
            ).not.toHaveProperty("permissionDecision");
        }
        expect(toolInput.conversation_cwd).toBe("/stale/process");
      }
    }
  );

  it("matches only the configured recall tool and leaves capture signals alone", () => {
    const metadata = {
      hookEventName: "PreToolUse",
      toolName: "mcp__memory-local__memory_answer",
      cwd: "/work/repo",
      sourceSessionId: "current-conversation",
      toolInput: { query: "decision" }
    };
    expect(recallHookOutput(metadata)).toEqual({});
    expect(
      recallHookOutput(metadata, "mcp__memory-local__memory_answer")
    ).toMatchObject({
      hookSpecificOutput: {
        updatedInput: { conversation_cwd: "/work/repo" }
      }
    });
    expect(
      recallHookOutput({ ...metadata, hookEventName: "PostToolUse" })
    ).toEqual({});
    // A PreToolUse call does not wake ingestion, even with an unwritable home.
    expect(() =>
      signalCaptureHook({ KOED_HOME: "/unavailable" }, metadata)
    ).not.toThrow();
  });

  it.each([undefined, "", "relative/folder", "/nul\0path"])(
    "rejects missing or invalid conversation context (%s)",
    (cwd) => {
      expect(
        recallHookOutput({
          hookEventName: "PreToolUse",
          toolName: "mcp__koed__memory_answer",
          cwd,
          toolInput: { query: "decision" }
        })
      ).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" }
      });
    }
  );

  it.each([undefined, "", "\0"])(
    "rejects invalid native identity %j",
    (sourceSessionId) => {
      expect(
        recallHookOutput({
          hookEventName: "PreToolUse",
          toolName: "mcp__koed__memory_answer",
          cwd: "/work/repo",
          sourceSessionId,
          toolInput: { query: "decision" }
        })
      ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    }
  );
});

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("Codex Capture Hook signal", () => {
  it("routes isolated installations to their explicit Koed home", () => {
    const koedHome = path.join(os.tmpdir(), "koed home");

    expect(
      captureHookEnvironment({ KOED_HOME: "/wrong/home" }, [
        "--koed-home",
        koedHome
      ])
    ).toMatchObject({ KOED_HOME: path.resolve(koedHome) });
  });

  it("writes only a private wake signal under KOED_HOME", () => {
    const koedHome = fs.mkdtempSync(path.join(os.tmpdir(), "koed-hook-"));
    temporaryDirectories.push(koedHome);
    const environment = {
      KOED_HOME: koedHome,
      MEMORY_API_TOKEN: "must-not-be-written",
      WORKOS_API_KEY: "must-not-be-written"
    };

    signalCaptureHook(environment);

    const wakePath = watcherWakePath(environment);
    expect(fs.readFileSync(wakePath, "utf8")).toMatch(/^\d+\n$/);
    expect(fs.readFileSync(wakePath, "utf8")).not.toContain("must-not");
    expect(fs.statSync(wakePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(wakePath)).mode & 0o777).toBe(0o700);
  });

  it("records only hashed routing identities for a transcript turn boundary", () => {
    const koedHome = fs.mkdtempSync(path.join(os.tmpdir(), "koed-hook-"));
    temporaryDirectories.push(koedHome);
    const environment = { KOED_HOME: koedHome };
    const transcriptPath = path.join(koedHome, "private", "rollout.jsonl");
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: "event_msg" })}\n`
    );

    signalCaptureHook(environment, {
      hookEventName: "Stop",
      sourceSessionId: "session-sensitive",
      transcriptPath
    });

    const boundary = readCodexTranscriptTurnBoundary(environment, {
      sourceSessionId: "session-sensitive",
      transcriptPath
    });
    expect(typeof boundary?.observedAt).toBe("number");
    expect(boundary?.sourceOffset).toBe(fs.statSync(transcriptPath).size);
    const directory = path.join(koedHome, "run", "codex-transcript-boundaries");
    const stored = fs
      .readdirSync(directory)
      .map((name) => `${name}\n${fs.readFileSync(path.join(directory, name))}`)
      .join("\n");
    expect(stored).not.toContain("session-sensitive");
    expect(stored).not.toContain("rollout.jsonl");
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
  });

  it("publishes a transcript turn boundary before its watcher wake", () => {
    const koedHome = fs.mkdtempSync(path.join(os.tmpdir(), "koed-hook-"));
    temporaryDirectories.push(koedHome);
    const environment = { KOED_HOME: koedHome };
    const transcriptPath = path.join(koedHome, "private", "rollout.jsonl");
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: "event_msg" })}\n`
    );
    const writes: Array<{ target: string; content: string }> = [];

    signalCodexTranscriptWatcher(
      environment,
      {
        sourceSessionId: "session-sensitive",
        transcriptPath,
        turnBoundary: true
      },
      (target, content) => writes.push({ target, content })
    );

    expect(writes).toHaveLength(3);
    expect(
      writes
        .slice(0, -1)
        .every(({ content }) => content.includes('"version":2'))
    ).toBe(true);
    expect(writes.at(-1)?.target).toBe(watcherWakePath(environment));
  });

  it("does not block the AI Client when wake delivery fails", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "koed-hook-"));
    temporaryDirectories.push(root);
    const notADirectory = path.join(root, "not-a-directory");
    fs.writeFileSync(notADirectory, "occupied");

    expect(() => signalCaptureHook({ KOED_HOME: notADirectory })).not.toThrow();
  });

  it("routes Claude hooks to the Claude watcher without creating a Codex wake", () => {
    const koedHome = fs.mkdtempSync(path.join(os.tmpdir(), "koed-hook-"));
    temporaryDirectories.push(koedHome);
    const environment = { KOED_HOME: koedHome };

    signalCaptureHook(
      environment,
      {
        hookEventName: "PostToolUse",
        sourceSessionId: "claude-session",
        transcriptPath: path.join(
          os.homedir(),
          ".claude",
          "projects",
          "project",
          "claude-session.jsonl"
        ),
        cwd: "/tmp/project"
      },
      ["--source", "claude"]
    );

    const signalFiles = fs.readdirSync(
      claudeWatcherSignalDirectory(environment)
    );
    expect(signalFiles).toHaveLength(1);
    expect(fs.existsSync(watcherWakePath(environment))).toBe(false);
    const signal: unknown = JSON.parse(
      fs.readFileSync(
        path.join(claudeWatcherSignalDirectory(environment), signalFiles[0]!),
        "utf8"
      )
    );
    expect(signal).toMatchObject({
      sourceSessionId: "claude-session",
      hookEventName: "PostToolUse",
      cwd: "/tmp/project"
    });
  });

  it.each(["Stop", "StopFailure"])(
    "preserves Claude %s while later wakes are coalesced",
    (hookEventName) => {
      const koedHome = fs.mkdtempSync(path.join(os.tmpdir(), "koed-hook-"));
      temporaryDirectories.push(koedHome);
      const environment = { KOED_HOME: koedHome };
      const metadata = {
        sourceSessionId: "claude-session",
        transcriptPath: path.join(
          os.homedir(),
          ".claude",
          "projects",
          "project",
          "claude-session.jsonl"
        ),
        cwd: "/tmp/project"
      };

      signalCaptureHook(environment, { ...metadata, hookEventName }, [
        "--source",
        "claude"
      ]);
      signalCaptureHook(
        environment,
        { ...metadata, hookEventName: "PostToolUse" },
        ["--source", "claude"]
      );

      signalCaptureHook(
        environment,
        { ...metadata, hookEventName: "UserPromptSubmit" },
        ["--source", "claude"]
      );
      const directory = claudeWatcherSignalDirectory(environment);
      const signals = fs
        .readdirSync(directory)
        .map(
          (name) =>
            JSON.parse(
              fs.readFileSync(path.join(directory, name), "utf8")
            ) as unknown
        );
      expect(signals).toHaveLength(2);
      expect(signals).toContainEqual(
        expect.objectContaining({
          hookEventName: "UserPromptSubmit",
          turnBoundary: false
        })
      );
      expect(signals).toContainEqual(
        expect.objectContaining({
          hookEventName,
          boundaryHook: hookEventName,
          turnBoundary: true
        })
      );
    }
  );
});

describe("inherited Claude hooks", () => {
  const cli = cliEvents("/projects");
  const desktop = desktopEvents("/projects");
  const read = (payload: unknown) =>
    readRoutingMetadata(Readable.from([Buffer.from(JSON.stringify(payload))]));
  it("ignores Grok requests before a transcript exists and on completion", async () => {
    for (const event of [
      cli.request,
      cli.complete,
      cli.tool("koed"),
      cli.shutdown,
      desktop.request,
      desktop.complete,
      desktop.tool
    ]) {
      expect(await read(event)).toBeNull();
    }
  });
  it("ignores a compatibility event that retained only the transcript path", async () => {
    expect(
      await read({
        hook_event_name: "Stop",
        session_id: cli.complete.session_id,
        transcript_path: cli.complete.transcript_path,
        cwd: cli.complete.cwd
      })
    ).toBeNull();
  });
  it("keeps the native Claude routing fields", async () => {
    const path = "/home/demo/.claude/projects/work/abc.jsonl";
    expect(
      await read({
        hook_event_name: "Stop",
        session_id: "abc",
        transcript_path: path,
        cwd: "/work"
      })
    ).toEqual({
      hookEventName: "Stop",
      sourceSessionId: "abc",
      transcriptPath: path,
      cwd: "/work"
    });
  });
});
