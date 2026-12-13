import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  captureHookEnvironment,
  readRoutingMetadata,
  recallHookOutput,
  signalCaptureHook
} from "../src/capture-hook.js";
import {
  readCodexTranscriptTurnBoundary,
  signalCodexTranscriptWatcher,
  watcherWakePath
} from "../src/codex-transcript-watcher-signal.js";
import { claudeWatcherSignalDirectory } from "../src/claude-transcript-watcher-signal.js";

const temporaryDirectories: string[] = [];

function windowsSignalFixture(home: string, files?: string[]) {
  // Mirror the packaged runtime home's private, inheritable Windows ACL.
  const script = `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $root = $env:KOED_TEST_SIGNAL_HOME
    if ($env:KOED_TEST_SIGNAL_PATHS -eq 'null') {
      $acl = [Security.AccessControl.DirectorySecurity]::new()
      $acl.SetOwner($sid)
      $acl.SetAccessRuleProtection($true, $false)
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $sid, 'FullControl', 'ObjectInherit,ContainerInherit', 'None', 'Allow'))
      [IO.Directory]::SetAccessControl($root, $acl)
    } else {
      foreach ($name in ($env:KOED_TEST_SIGNAL_PATHS | ConvertFrom-Json)) {
        $acl = if ([IO.Directory]::Exists($name)) {
          [IO.Directory]::GetAccessControl($name)
        } else {
          [IO.File]::GetAccessControl($name)
        }
        $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
        if ($rules.Count -ne 1 -or !$rules[0].IsInherited -or
            $rules[0].IdentityReference -ne $sid -or $rules[0].AccessControlType -ne 'Allow' -or
            $rules[0].FileSystemRights -ne 'FullControl') {
          throw 'Signal did not inherit the private runtime home permissions.'
        }
      }
    }
  `;
  execFileSync(
    path.join(
      process.env.SystemRoot!,
      "System32/WindowsPowerShell/v1.0/powershell.exe"
    ),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: {
        ...process.env,
        KOED_TEST_SIGNAL_HOME: home,
        KOED_TEST_SIGNAL_PATHS: JSON.stringify(files ?? null)
      },
      windowsHide: true,
      timeout: 10000
    }
  );
}

function privateSignalHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "koed-hook-"));
  temporaryDirectories.push(home);
  if (process.platform === "win32") windowsSignalFixture(home);
  return home;
}

function expectPrivateSignals(
  home: string,
  directory: string,
  files: string[]
) {
  expect(files.length).toBeGreaterThan(0);
  if (process.platform === "win32") {
    windowsSignalFixture(home, [directory, ...files]);
    return;
  }
  expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
  for (const file of files) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
}

describe("Conversation recall context hook", () => {
  it("preserves UTF-8 routing and tool input across stdin chunk boundaries", async () => {
    const payload = {
      hook_event_name: "PreToolUse",
      tool_name: "mcp__koed__memory_answer",
      session_id: "conversation-雪",
      cwd: path.resolve("project", "雪"),
      tool_input: { query: "café 雪" }
    };
    const bytes = Buffer.from(JSON.stringify(payload));
    const chunks = Array.from(bytes, (byte) => Buffer.from([byte]));
    const metadata = await readRoutingMetadata(chunks);
    expect(metadata).toMatchObject({
      sourceSessionId: payload.session_id,
      cwd: payload.cwd,
      toolInput: payload.tool_input
    });
    expect(recallHookOutput(metadata)).toMatchObject({
      hookSpecificOutput: {
        updatedInput: {
          query: payload.tool_input.query,
          conversation_cwd: payload.cwd,
          conversation_id: payload.session_id
        }
      }
    });
  });

  it("uses the decoded string limit for multibyte routing input", async () => {
    const cwd = "é".repeat(8 * 1024 * 1024);
    expect(
      await readRoutingMetadata([Buffer.from(JSON.stringify({ cwd }))])
    ).toEqual({ cwd });
  });

  it("ignores routing input above the decoded string limit", async () => {
    const oversized = Buffer.from(`{"cwd":"${"é".repeat(16 * 1024 * 1024)}"}`);
    expect(await readRoutingMetadata([oversized])).toEqual({});
  });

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
    const koedHome = privateSignalHome();
    const environment = {
      KOED_HOME: koedHome,
      MEMORY_API_TOKEN: "must-not-be-written",
      WORKOS_API_KEY: "must-not-be-written"
    };

    signalCaptureHook(environment);

    const wakePath = watcherWakePath(environment);
    expect(fs.readFileSync(wakePath, "utf8")).toMatch(/^\d+\n$/);
    expect(fs.readFileSync(wakePath, "utf8")).not.toContain("must-not");
    expectPrivateSignals(koedHome, path.dirname(wakePath), [wakePath]);
  });

  it("records only hashed routing identities for a transcript turn boundary", () => {
    const koedHome = privateSignalHome();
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
    const entries = fs.readdirSync(directory);
    const stored = entries
      .map((name) => `${name}\n${fs.readFileSync(path.join(directory, name))}`)
      .join("\n");
    expect(stored).not.toContain("session-sensitive");
    expect(stored).not.toContain("rollout.jsonl");
    expectPrivateSignals(
      koedHome,
      directory,
      entries.map((name) => path.join(directory, name))
    );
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

  it("preserves a Claude turn boundary while later wakes are coalesced", () => {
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

    signalCaptureHook(environment, { ...metadata, hookEventName: "Stop" }, [
      "--source",
      "claude"
    ]);
    signalCaptureHook(
      environment,
      { ...metadata, hookEventName: "PostToolUse" },
      ["--source", "claude"]
    );

    const [name] = fs.readdirSync(claudeWatcherSignalDirectory(environment));
    const signal: unknown = JSON.parse(
      fs.readFileSync(
        path.join(claudeWatcherSignalDirectory(environment), name!),
        "utf8"
      )
    );
    expect(signal).toMatchObject({
      hookEventName: "PostToolUse",
      turnBoundary: true
    });
  });
});
