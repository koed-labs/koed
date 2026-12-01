import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";

const maxOutputBytes = 4 * 1024 * 1024;
const maxPages = 16;
const maxFolderLength = 4096;

const responseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number().int(),
  result: z.unknown().optional(),
  method: z.never().optional()
});
const initializeSchema = z.object({
  protocolVersion: z.literal(1),
  agentCapabilities: z.object({
    sessionCapabilities: z.object({ list: z.object({}) })
  })
});
const sessionPageSchema = z.object({
  sessions: z.array(z.unknown()).max(2048),
  nextCursor: z.string().min(1).max(4096).nullable().optional()
});
const sessionSchema = z.object({
  sessionId: z.uuid(),
  cwd: z
    .string()
    .max(maxFolderLength)
    .refine((value) => path.isAbsolute(value) && !value.includes("\0"))
});

const sessionListEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  HOME: env.HOME ?? homedir(),
  PATH: env.PATH,
  USER: env.USER,
  LOGNAME: env.LOGNAME,
  LANG: env.LANG,
  LC_ALL: env.LC_ALL,
  TMPDIR: env.TMPDIR,
  XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
  XDG_DATA_HOME: env.XDG_DATA_HOME,
  XDG_CACHE_HOME: env.XDG_CACHE_HOME,
  XDG_STATE_HOME: env.XDG_STATE_HOME,
  XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
  DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS
});

export interface AntigravitySessionListOptions {
  executablePath: string;
  // A neutral directory, not an Antigravity workspace selected by Koed.
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Read recorded Folder associations without loading or running a Conversation. */
export const listAntigravitySessionFolders = async ({
  executablePath,
  cwd,
  env = process.env,
  signal,
  timeoutMs = 15_000
}: AntigravitySessionListOptions): Promise<ReadonlyMap<string, string>> => {
  if (!path.isAbsolute(executablePath) || !path.isAbsolute(cwd)) {
    throw new Error("antigravity_session_list_requires_absolute_paths");
  }
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, ["acp"], {
      cwd,
      env: sessionListEnvironment(env),
      stdio: ["pipe", "pipe", "ignore"]
    });
    const folders = new Map<string, string>();
    const ambiguous = new Set<string>();
    const cursors = new Set<string>();
    let buffer = "";
    let bytes = 0;
    let expectedId = 1;
    let outcome: { error?: Error } | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const abort = () => finish(new Error("antigravity_session_list_canceled"));
    const timeout = setTimeout(
      () => finish(new Error("antigravity_session_list_timed_out")),
      timeoutMs
    );
    function finish(error?: Error) {
      if (outcome) return;
      outcome = { error };
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      child.stdin.end();
      killTimer = setTimeout(() => child.kill("SIGKILL"), 500);
      killTimer.unref();
    }
    const send = (method: string, params: Record<string, unknown>) => {
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: expectedId, method, params }) +
          "\n"
      );
    };
    const acceptLine = (line: string) => {
      const parsed = responseSchema.safeParse(JSON.parse(line));
      if (!parsed.success || parsed.data.id !== expectedId) return;
      if (expectedId === 1) {
        if (!initializeSchema.safeParse(parsed.data.result).success) {
          finish(new Error("antigravity_session_list_unsupported"));
          return;
        }
        expectedId++;
        send("session/list", {});
        return;
      }
      const page = sessionPageSchema.safeParse(parsed.data.result);
      if (!page.success) {
        finish(new Error("antigravity_session_list_invalid_response"));
        return;
      }
      for (const row of page.data.sessions) {
        const session = sessionSchema.safeParse(row);
        if (!session.success) continue;
        const { sessionId, cwd: folder } = session.data;
        if (ambiguous.has(sessionId)) continue;
        const existing = folders.get(sessionId);
        if (existing !== undefined && existing !== folder) {
          ambiguous.add(sessionId);
          folders.delete(sessionId);
        } else {
          folders.set(sessionId, folder);
        }
      }
      const cursor = page.data.nextCursor;
      if (!cursor) {
        finish();
      } else if (cursors.has(cursor) || expectedId >= maxPages + 1) {
        finish(new Error("antigravity_session_list_page_limit"));
      } else {
        cursors.add(cursor);
        expectedId++;
        send("session/list", { cursor });
      }
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (outcome) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxOutputBytes) {
        finish(new Error("antigravity_session_list_output_limit"));
        return;
      }
      buffer += chunk;
      let newline: number;
      while (!outcome && (newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        try {
          acceptLine(line);
        } catch {
          finish(new Error("antigravity_session_list_invalid_response"));
        }
      }
    });
    const unavailable = () =>
      finish(new Error("antigravity_session_list_unavailable"));
    child.on("error", unavailable);
    child.stdin.on("error", unavailable);
    child.stdout.on("error", unavailable);
    child.once("close", () => {
      clearTimeout(timeout);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", abort);
      if (!outcome || outcome.error) {
        reject(
          outcome?.error ?? new Error("antigravity_session_list_unavailable")
        );
      } else {
        resolve(folders);
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    send("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "Koed", version: "1" }
    });
  });
};
