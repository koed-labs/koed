import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  readFile,
  rename,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { memoryAnswerMcpSchema } from "../src/memory-tool-schemas.js";
import { drainGrokBuildInbox } from "../src/grok-build-watcher.js";
import { grokBuildSignals } from "../src/grok-build-signals.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  observeGrokBuildEvent,
  grokBuildExternalSessionId,
  matchGrokBuildTurn
} from "../src/grok-build-events.js";
import {
  grokBuildDigest,
  grokBuildTranscriptPath,
  readGrokBuildTurn,
  type GrokBuildInstallation
} from "../src/grok-build-transcript.js";
import {
  deviceInstanceId,
  cliEvents,
  desktopEvents,
  exampleTurn,
  prompt,
  reply,
  session,
  first,
  second
} from "./grok-build-fixtures.js";

async function fixture(installation: GrokBuildInstallation) {
  const profile = await realpath(
    await mkdtemp(path.join(tmpdir(), "koed-grok-"))
  );
  onTestFinished(() => rm(profile, { force: true, recursive: true }));
  const folder = path.join(profile, "demo");
  await mkdir(folder);
  const registration = { profile, installation, deviceInstanceId, revision: 2 };
  const cli = installation === "cli";
  const source = { ...registration, folder, sessionId: session };
  const target = grokBuildTranscriptPath(source)!;
  await mkdir(path.dirname(target), { recursive: true });
  const meta = path.join(
    profile,
    "agent-host",
    "sessions",
    session,
    "meta.json"
  );
  const metadata = {
    schemaVersion: 1,
    origin: "host-native",
    sessionId: session,
    workspacePaths: [folder]
  };
  if (cli) {
    await mkdir(path.dirname(meta), { recursive: true });
    await writeFile(meta, JSON.stringify(metadata));
  }
  const events = (resumed = false) => {
    const base = cli ? cliEvents("", resumed) : desktopEvents("", resumed);
    const scope = cli
      ? { cwd: folder, workspaceRoot: folder }
      : { workspace_roots: [folder] };
    const file = cli
      ? { transcript_path: target, transcriptPath: target }
      : { transcript_path: target };
    return {
      request: {
        ...base.request,
        ...scope,
        ...(resumed ? file : {}),
        user_email: "discard",
        extra: "not a signal"
      },
      complete: { ...base.complete, ...scope, ...file },
      failure: { ...base.failure, ...scope, ...file }
    };
  };
  const observe = (event: unknown) =>
    observeGrokBuildEvent(registration, event);
  const append = () => appendFile(target, exampleTurn(!cli));
  return {
    registration,
    observe,
    events,
    append,
    target,
    folder,
    meta,
    metadata
  };
}

describe.each(["cli", "desktop"] as const)(
  "Grok Build %s event pairs",
  (installation) => {
    it("recovers one completed range across restarts and discards stale consent", async () => {
      const { registration, events, append } = await fixture(installation);
      const home = path.join(registration.profile, "koed");
      let current: typeof registration | null = registration;
      const open = () => grokBuildSignals(home, registration, () => current);
      const { request, complete } = events();
      expect(await open().observe(request)).toBe(true);
      expect(await open().observe(request)).toBe(false);
      expect(open().active(session)?.turnId).toBe(first);
      await append();
      expect(await open().observe(complete)).toBe(true);
      expect(await open().observe(complete)).toBe(false);
      expect(open().active(session)).toBeNull();
      const saved = await readFile(
        path.join(home, "state", "grok-build", installation + "-signals.json"),
        "utf8"
      );
      for (const value of [
        prompt,
        reply,
        "discard",
        "not a signal",
        "tool only"
      ])
        expect(saved).not.toContain(value);
      expect(open().completed()).toHaveLength(1);
      const resumed = events(true);
      await open().observe(resumed.request);
      await append();
      await open().observe(resumed.complete);
      open().acknowledge(first);
      await open().observe(complete);
      expect(
        open()
          .completed()
          .map((turn) => turn.turnId)
      ).toEqual([second]);
      current = null;
      expect(() => open().completed()).toThrow();
      expect(await open().observe(complete)).toBe(false);
      current = { ...registration, revision: 3 };
      expect(
        grokBuildSignals(home, current, () => current).completed()
      ).toEqual([]);
    });
    it.each(["failed", "cancelled", "reordered"])(
      "discards %s requests even if a successful Stop follows",
      async (reason) => {
        const { registration, events, append } = await fixture(installation);
        const inbox = grokBuildSignals(
          registration.profile,
          registration,
          () => registration
        );
        const { request, complete, failure } = events();
        if (reason === "reordered") await inbox.observe(complete);
        await inbox.observe(request);
        if (reason !== "reordered") {
          const event =
            reason === "failed"
              ? failure
              : { ...complete, reason: "cancelled", status: "cancelled" };
          await inbox.observe(event);
          await inbox.observe(event);
        }
        const reopened = grokBuildSignals(
          registration.profile,
          registration,
          () => registration
        );
        expect(reopened.skipped()).toEqual({
          failed: reason === "failed" ? 1 : 0,
          cancelled: reason === "cancelled" ? 1 : 0,
          incomplete: 0
        });
        await append();
        await inbox.observe(complete);
        expect(inbox.completed()).toEqual([]);
        expect(inbox.active(session)).toBeNull();
      }
    );
    it("checks local authority and keeps an interrupted upload for the next scan", async () => {
      const { registration, events, append } = await fixture(installation);
      const inbox = grokBuildSignals(
        registration.profile,
        registration,
        () => registration
      );
      const { request, complete } = events();
      await inbox.observe(request);
      await append();
      await inbox.observe(complete);
      let attempts = 0;
      let failures = 0;
      const client = {
        config: { apiUrl: "https://example.test", apiToken: "synthetic" },
        accessCheck: async () => ({
          ok: true,
          auth: "bearer_api_token" as const,
          user: { id: second, email: "test@example.test", displayName: null },
          canWritePersonal: true
        }),
        captureGrokBuildTurn: async (input: { bytesBase64?: string }) => {
          if (!input.bytesBase64) return { status: "ready" };
          expect(Buffer.from(input.bytesBase64, "base64")).toEqual(
            exampleTurn(installation === "desktop")
          );
          attempts++;
          if (attempts === 1) throw new Error("lost response");
          return { status: "done" };
        }
      };
      const scan = () =>
        drainGrokBuildInbox(
          client,
          inbox,
          () => false,
          () => {
            failures++;
          }
        );
      await scan();
      expect(inbox.completed()[0]?.ownerId).toBeUndefined();
      client.config.apiUrl = "http://127.0.0.1:3300";
      await scan();
      expect(failures).toBe(1);
      expect(inbox.completed()[0]).toMatchObject({
        ownerId: second,
        rangeDigest: grokBuildDigest(exampleTurn(installation === "desktop"))
      });
      expect(() => inbox.claim(first, first)).toThrow();
      await scan();
      await scan();
      expect(attempts).toBe(2);
      expect(inbox.completed()).toEqual([]);
    });
    it("redeems the exact arguments once across separate hook and MCP adapters", async () => {
      const { registration, events, folder } = await fixture(installation);
      const open = () =>
        grokBuildSignals(
          registration.profile,
          registration,
          () => registration
        );
      await open().observe(events().request);
      const options = {
        query: "  Synthetic question  ",
        delivery_mode: "non_blocking",
        response_detail: "with_citations"
      };
      const desktop = desktopEvents("");
      const event =
        installation === "cli"
          ? {
              ...cliEvents("").tool("koed"),
              tool_name: "koed__memory_answer",
              tool_use_id: "test",
              toolInputTruncated: false,
              cwd: folder,
              workspaceRoot: folder,
              toolInput: {
                tool_name: "koed__memory_answer",
                tool_input: options
              }
            }
          : {
              ...desktop.tool,
              workspace_roots: [folder],
              tool_name: "MCP:memory_answer",
              tool_input: { ...options, bind_call: "current" }
            };
      const change = open().tool(event);
      const wire =
        installation === "cli"
          ? (
              change.hookSpecificOutput as {
                updatedInput: { tool_input: unknown };
              }
            ).updatedInput.tool_input
          : change.updated_input;
      if (installation === "desktop")
        open().tool({
          ...desktop.execution("koed"),
          workspace_roots: [folder],
          tool_name: "memory_answer",
          tool_input: JSON.stringify(wire)
        });
      const schema = memoryAnswerMcpSchema(false, {
        installation,
        consume: (input) => open().consume(input)
      })["~standard"];
      const externalSessionId = grokBuildExternalSessionId(
        open().active(session)!
      );
      expect(open().caller(externalSessionId, first, true)).toBeNull();
      const result = await schema.validate(wire);
      expect(
        open().caller(externalSessionId, first, true)?.request.turnId
      ).toBe(first);
      expect(open().caller(externalSessionId, second, true)).toBeNull();
      expect(result).toMatchObject({
        value: {
          ...options,
          query: options.query.trim(),
          conversation_source: "grok-build-" + installation,
          conversation_cwd: folder,
          conversation_id: grokBuildExternalSessionId(open().active(session)!)
        }
      });
      expect((await schema.validate(wire)).issues).toBeDefined();
      expect((await schema.validate(options)).issues).toBeDefined();
      expect(
        (
          await memoryAnswerMcpSchema(false)["~standard"].validate({
            ...options,
            conversation_source: "grok-build-" + installation,
            conversation_id: first
          })
        ).issues
      ).toBeDefined();
    });
    it("bounds a first and resumed turn without retaining hook content", async () => {
      const { events, observe, append } = await fixture(installation);
      let offset = 0;
      for (const resumed of [false, true]) {
        const { request, complete, failure } = events(resumed);
        const start = await observe(request);
        if (start?.kind !== "request") throw new Error("missing request");
        expect(start.turnId).toBe(resumed ? second : first);
        expect(start.start?.offset ?? 0).toBe(offset);
        await append();
        expect(await observe(failure)).toBeNull();
        const stop = await observe(complete);
        if (stop?.kind !== "completion") throw new Error("missing completion");
        for (const value of [prompt, reply, "discard", "not a signal"])
          expect(JSON.stringify([start, stop])).not.toContain(value);
        const turn = matchGrokBuildTurn(start, stop)!;
        expect(
          await readGrokBuildTurn(turn, turn.start, turn.end, turn)
        ).toMatchObject({ prompt, answer: reply, startOffset: offset });
        offset = stop.end.offset;
        for (const changes of [
          { profile: "/other" },
          { revision: 3 },
          { deviceInstanceId: second },
          { sessionId: second },
          { turnId: session },
          { folder: "/other" },
          {
            installation:
              installation === "cli" ? ("desktop" as const) : ("cli" as const)
          }
        ])
          expect(matchGrokBuildTurn(start, { ...stop, ...changes })).toBeNull();
      }
    });
    it("does not recover unobserved history or accept ambiguous scope", async () => {
      const { events, observe, append, folder } = await fixture(installation);
      const { request, complete } = events();
      expect(await observe({ ...request, session_id: first })).toBeNull();
      for (const dirs of [[], [folder, "/other"], ["/other"]]) {
        expect(
          await observe({
            ...request,
            workspaceRoot: "/other",
            workspace_roots: dirs
          })
        ).toBeNull();
      }
      await append();
      expect(await observe(request)).toBeNull();
      expect(await observe({ ...complete, transcript_path: null })).toBeNull();
      expect(
        await observe({ ...complete, transcript_path: "/elsewhere" })
      ).toBeNull();
      expect(
        await observe({ ...complete, status: "cancelled", reason: "shutdown" })
      ).toBeNull();
    });
    it("cannot authorize a gap when a later completion arrives", async () => {
      const { events, observe, append } = await fixture(installation);
      const start = await observe(events().request);
      await append();
      await append();
      const stop = await observe(events().complete);
      if (start?.kind !== "request" || stop?.kind !== "completion")
        throw new Error("missing events");
      const pair = matchGrokBuildTurn(start, stop)!;
      expect(
        await readGrokBuildTurn(pair, pair.start, pair.end, pair)
      ).toBeNull();
    });
  }
);

it.each(["queued", "writing", "changed", "unobserved", "reused"] as const)(
  "drains only verified CLI ranges across a rewrite (%s)",
  async (scenario) => {
    const { registration, events, target, append } = await fixture("cli");
    const open = () =>
      grokBuildSignals(registration.profile, registration, () => registration);
    const uploads: Buffer[] = [];
    const failure = vi.fn();
    const original = exampleTurn(false);
    const next = exampleTurn(false, "Another request", "Another reply");
    const scan = () =>
      drainGrokBuildInbox(
        {
          config: { apiUrl: "http://127.0.0.1:3300", apiToken: "synthetic" },
          accessCheck: async () => ({
            ok: true,
            auth: "bearer_api_token" as const,
            user: { id: second, email: "test@example.test", displayName: null },
            canWritePersonal: true
          }),
          captureGrokBuildTurn: async ({ turnId, bytesBase64 }) => {
            if (bytesBase64) {
              uploads.push(Buffer.from(bytesBase64, "base64"));
              return { status: "done" };
            }
            if (turnId === first) return { status: "ready" };
            if (!uploads.length)
              return { status: "ready", initialOffset: original.length };
            return {
              status: "ready",
              prefix: {
                startOffset: 0,
                endOffset: original.length,
                digest: grokBuildDigest(original)
              }
            };
          }
        },
        open(),
        () => false,
        failure
      );
    await open().observe(events().request);
    await append();
    await open().observe(events().complete);
    const resumed = events(true);
    await open().observe({ ...resumed.request, prompt: "Another request" });
    const prior =
      scenario === "changed"
        ? exampleTurn(false, prompt, reply.replace("Saved", "Other"))
        : original;
    const replace = async () => {
      await writeFile(target + ".new", Buffer.concat([prior, next]));
      await rename(target + ".new", target);
    };
    // Recreate a recycled file identity without relying on inode allocation
    // or the filesystem's timestamp resolution.
    if (scenario === "reused") await rename(target, target + ".first");
    await replace();
    if (scenario === "writing") {
      await scan();
      expect(
        open()
          .completed()
          .map((t) => t.turnId)
      ).toEqual([first]);
      expect(uploads).toEqual([]);
    }
    await open().observe({
      ...resumed.complete,
      lastAssistantMessage: "Another reply"
    });
    if (scenario === "unobserved") await replace();
    if (scenario === "reused") {
      await appendFile(target + ".first", next);
      await rename(target + ".first", target);
    }
    await scan();
    await scan();
    expect(open().completed()).toEqual([]);
    if (scenario === "unobserved" || scenario === "reused") {
      expect(uploads).toEqual([]);
      expect(failure).toHaveBeenCalledTimes(2);
    } else if (scenario === "changed") {
      expect(uploads).toEqual([next]);
      expect(failure).toHaveBeenCalledOnce();
    } else {
      expect(uploads).toEqual([original, next]);
      expect(failure).not.toHaveBeenCalled();
    }
  }
);

it("starts CLI Capture after a paused first turn without uploading the excluded bytes", async () => {
  const { registration, events, target } = await fixture("cli");
  const inbox = grokBuildSignals(
    registration.profile,
    registration,
    () => registration
  );
  const excluded = exampleTurn(false, "private");
  const eligible = exampleTurn(false);
  const uploads: Buffer[] = [];
  const scan = () =>
    drainGrokBuildInbox(
      {
        config: { apiUrl: "http://127.0.0.1:3300", apiToken: "synthetic" },
        accessCheck: async () => ({
          ok: true,
          auth: "bearer_api_token" as const,
          user: { id: second, email: "test@example.test", displayName: null },
          canWritePersonal: true
        }),
        captureGrokBuildTurn: async ({ turnId, bytesBase64 }) => {
          if (turnId === first) return { status: "excluded" };
          if (!bytesBase64)
            return { status: "ready", initialOffset: excluded.length };
          uploads.push(Buffer.from(bytesBase64, "base64"));
          return { status: "done" };
        }
      },
      inbox,
      () => false,
      () => {
        throw new Error("unexpected scan failure");
      }
    );
  await inbox.observe({ ...events().request, prompt: "private" });
  await writeFile(target, excluded);
  await inbox.observe(events().complete);
  await scan();
  expect(uploads).toEqual([]);
  await inbox.observe(events(true).request);
  await writeFile(target + ".new", Buffer.concat([excluded, eligible]));
  await rename(target + ".new", target);
  await inbox.observe(events(true).complete);
  await scan();
  await scan();
  expect(uploads).toEqual([eligible]);
  expect(inbox.completed()).toEqual([]);
});

it("checks CLI session scope at both boundaries even when the hook reports only cwd", async () => {
  const { observe, events, append, folder, metadata, meta } =
    await fixture("cli");
  const { request, complete } = events();
  expect(await observe(request)).toMatchObject({ kind: "request" });
  await append();
  for (const changes of [
    { workspacePaths: [] },
    { workspacePaths: [folder, "/extra"] },
    { workspacePaths: ["/other"] },
    { origin: "imported" },
    { schemaVersion: 2 },
    { sessionId: second }
  ]) {
    await writeFile(meta, JSON.stringify({ ...metadata, ...changes }));
    expect(await observe(complete)).toBeNull();
    expect(await observe(events(true).request)).toBeNull();
  }
  await writeFile(meta, "{");
  expect(await observe(complete)).toBeNull();
  await writeFile(meta, JSON.stringify(metadata));
  await rename(meta, meta + ".old");
  expect(await observe(complete)).toBeNull();
  await symlink(meta + ".old", meta);
  expect(await observe(complete)).toBeNull();
});

it("isolates a reused native ID across devices, profiles and installations", () => {
  const base = {
    sessionId: session,
    deviceInstanceId,
    installation: "cli" as const,
    profile: "/home/test/.grok",
    revision: 1,
    folder: "/work/a"
  };
  const id = grokBuildExternalSessionId(base);
  const repair = { ...base, revision: 3, folder: "/work/b" };
  expect(grokBuildExternalSessionId(repair)).toBe(id);
  expect(id).toMatch(/^grok-build-cli:[0-9a-f]{64}:/);
  expect(id.endsWith(session)).toBe(true);
  expect(id).not.toContain(base.profile);
  expect(
    new Set([
      id,
      grokBuildExternalSessionId({ ...base, profile: "/home/test/.other" }),
      grokBuildExternalSessionId({ ...base, installation: "desktop" }),
      grokBuildExternalSessionId({ ...base, deviceInstanceId: second })
    ]).size
  ).toBe(4);
});

it("closes an Agents Window turn when the completed stop has no transcript", async () => {
  const { registration, events, append } = await fixture("desktop");
  const inbox = grokBuildSignals(
    registration.profile,
    registration,
    () => registration
  );
  const { request, complete } = events();
  const headless = { cursor_version: "headless", transcript_path: null };
  expect(await inbox.observe({ ...request, ...headless })).toBe(true);
  expect(await inbox.observe({ ...complete, ...headless })).toBe(false);
  expect(inbox.active(session)).toBeNull();
  await append();
  expect(await inbox.observe(complete)).toBe(false);
  expect(inbox.completed()).toEqual([]);
});

it("allows the CLI to replace an empty placeholder before reporting its first path", async () => {
  const { target, observe, events, append } = await fixture("cli");
  await writeFile(target, "");
  const { request, complete } = events();
  const start = await observe(request);
  if (start?.kind !== "request") throw new Error("missing first request");
  expect(start.start).toBeNull();
  await rename(target, target + ".empty");
  await append();
  const stop = await observe(complete);
  if (stop?.kind !== "completion") throw new Error("missing completion");
  expect(matchGrokBuildTurn(start, stop)).not.toBeNull();
  expect(await observe(request)).toBeNull();
  await rename(target, target + ".old");
  await append();
  expect(
    await readGrokBuildTurn(start, start.start, stop.end, {
      ...start,
      answerDigest: stop.answerDigest
    })
  ).toBeNull();
});

it.each(["cli", "desktop"] as const)(
  "restricts %s to current Personal Projects even on a Team-enabled runtime",
  async (installation) => {
    const consume = vi.fn((input: Record<string, unknown>) => input);
    const schema = memoryAnswerMcpSchema(true, { installation, consume })[
      "~standard"
    ];
    for (const selector of [
      { search_domain: "global" },
      { search_domain: "session", session_id: first },
      { project_id: first },
      { repository_context: null },
      { team_workspace_id: first },
      { team_backend_id: "test", team_workspace_id: first },
      {
        recall_target: {
          kind: "project",
          project: { ownerUserId: first, projectId: second }
        }
      }
    ]) {
      expect(
        (
          await schema.validate({
            query: "test",
            bind_call: first,
            ...selector
          })
        ).issues
      ).toBeDefined();
    }
    expect(consume).not.toHaveBeenCalled();
  }
);
