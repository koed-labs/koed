import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readGrokBuildRegistration, withFileLock } from "@koed-labs/server";
import { inspectDeviceIdentityAtKoedHome } from "@koed-labs/shared";
import {
  grokBuildExternalSessionId,
  matchGrokBuildTurn,
  observeGrokBuildEvent,
  type GrokBuildRegistration
} from "./grok-build-events.js";
import type { GrokBuildInstallation } from "./grok-build-transcript.js";

import {
  GrokBuildRecallBindings,
  pendingGrokBuildCall
} from "./grok-build-recall.js";

const id = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const boundary = z.strictObject({
  offset: z.int().nonnegative(),
  fileId: z.string().regex(/^\d+:\d+:\d+$/)
});
const identity = {
  installation: z.enum(["cli", "desktop"]),
  profile: z.string().max(4096),
  revision: z.int().positive(),
  deviceInstanceId: id,
  sessionId: id,
  turnId: id,
  folder: z.string().max(4096)
};
const request = z.strictObject({
  ...identity,
  kind: z.literal("request"),
  promptDigest: digest,
  start: boundary.nullable()
});
const completion = z.strictObject({
  ...identity,
  kind: z.literal("completion"),
  answerDigest: digest.optional(),
  end: boundary
});
const record = z.strictObject({
  request,
  calls: z.array(pendingGrokBuildCall).max(256).optional(),
  requestedAt: z.int().positive(),
  recalledAt: z.int().positive().optional(),
  ownerId: id.optional(),
  rangeDigest: digest.optional(),
  completion: completion.optional(),
  completedAt: z.int().positive().optional()
});
const queue = z.strictObject({
  version: z.literal(1),
  records: z.array(record).max(128),
  closed: z.array(id).max(512),
  // Installation-local diagnostics. No request, path, ID or error text.
  skipped: z
    .strictObject({
      failed: z.int().nonnegative(),
      cancelled: z.int().nonnegative(),
      incomplete: z.int().nonnegative()
    })
    .optional()
});
type Queue = z.infer<typeof queue>;
const maxBytes = 2 * 1024 * 1024;
const day = 86400000;

export function activeGrokBuildRegistration(
  home: string,
  installation: GrokBuildInstallation
): GrokBuildRegistration | null {
  const registration = readGrokBuildRegistration(home, installation);
  if (!registration) return null;
  const device = inspectDeviceIdentityAtKoedHome({ koedHome: home });
  if (device.health !== "healthy" || !device.deviceInstanceId) return null;
  const { profile, revision } = registration;
  return {
    installation,
    profile,
    revision,
    deviceInstanceId: device.deviceInstanceId
  };
}

const same = (a: GrokBuildRegistration, b: GrokBuildRegistration) =>
  a.profile === b.profile &&
  a.revision === b.revision &&
  a.installation === b.installation &&
  a.deviceInstanceId === b.deviceInstanceId;

function read(file: string): Queue {
  if (!lstatSync(file, { throwIfNoEntry: false }))
    return { version: 1, records: [], closed: [] };
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > maxBytes ||
      stat.mode & 0o077
    )
      throw new Error("Unsafe Grok Build signal file");
    return queue.parse(JSON.parse(readFileSync(fd, "utf8")));
  } finally {
    closeSync(fd);
  }
}

function close(
  state: Queue,
  turnId: string,
  reason?: "failed" | "cancelled" | "incomplete"
) {
  if (reason && state.records.some((row) => row.request.turnId === turnId)) {
    const skipped = (state.skipped ??= {
      failed: 0,
      cancelled: 0,
      incomplete: 0
    });
    skipped[reason]++;
  }
  state.records = state.records.filter((row) => row.request.turnId !== turnId);
  if (!state.closed.includes(turnId))
    state.closed = [...state.closed.slice(-511), turnId];
}

// One bounded inbox per installation. Commit observation and invalidation
// together so an older Stop can never claim the next request's bytes.
export function grokBuildSignals(
  home: string,
  registration: GrokBuildRegistration,
  current = () => activeGrokBuildRegistration(home, registration.installation)
) {
  const file = path.join(
    home,
    "state",
    "grok-build",
    registration.installation + "-signals.json"
  );
  const verified = () => {
    const value = current();
    return !!value && same(value, registration);
  };
  function update<T>(change: (state: Queue) => T): T {
    return withFileLock(file, () => {
      if (
        realpathSync(path.dirname(file)) !== path.dirname(file) ||
        !verified()
      )
        throw new Error("Grok Build registration changed");
      const state = read(file);
      const before = JSON.stringify(state);
      const now = Date.now();
      for (const row of state.records)
        if (
          !same(row.request, registration) ||
          row.requestedAt > now ||
          now - row.requestedAt > (row.completion ? 7 * day : day)
        )
          close(state, row.request.turnId);
      const result = change(state);
      const next = JSON.stringify(queue.parse(state));
      if (next === before) return result;
      if (Buffer.byteLength(next) > maxBytes)
        throw new Error("Grok Build signal limit exceeded");
      const temp = file + "." + randomUUID() + ".tmp";
      try {
        writeFileSync(temp, next, { flag: "wx", mode: 0o600 });
        renameSync(temp, file);
      } finally {
        rmSync(temp, { force: true });
      }
      return result;
    });
  }
  function withCalls<T>(
    operation: (
      bindings: GrokBuildRecallBindings,
      active: (sessionId: string) => z.infer<typeof request> | null,
      live: Queue["records"]
    ) => T
  ) {
    return update((state) => {
      const bindings = new GrokBuildRecallBindings(registration, "koed");
      const live = state.records.filter((row) => !row.completion);
      for (const row of live) bindings.restore(row.request, row.calls ?? []);
      const result = operation(
        bindings,
        (id) =>
          live.find((row) => row.request.sessionId === id)?.request ?? null,
        live
      );
      for (const row of live) {
        const calls = bindings.snapshot(row.request);
        if (calls.length) row.calls = calls;
        else delete row.calls;
      }
      return result;
    });
  }
  return {
    tool(payload: unknown): Record<string, unknown> {
      const event = z
        .object({
          hook_event_name: z.enum([
            "PreToolUse",
            "preToolUse",
            "beforeMCPExecution",
            "afterMCPExecution"
          ]),
          session_id: id,
          tool_use_id: z.string().min(1)
        })
        .safeParse(payload);
      if (!event.success) return {};
      return withCalls((bindings, active) => {
        const req = active(event.data.session_id);
        if (!req) return {};
        if (event.data.hook_event_name === "beforeMCPExecution")
          bindings.confirmDesktop(req, payload);
        else if (event.data.hook_event_name === "afterMCPExecution")
          bindings.cancel(req, event.data.tool_use_id);
        else return bindings.prepare(req, payload);
        return {};
      });
    },
    consume(input: Record<string, unknown>) {
      return withCalls((bindings, active, live) => {
        const bound = bindings.consume(input, active);
        if (bound) {
          const row = live.find(
            (item) =>
              grokBuildExternalSessionId(item.request) === bound.conversation_id
          );
          if (!row) return null;
          row.recalledAt = Date.now();
        }
        return bound;
      });
    },
    caller(externalSessionId: string, ownerId: string, claim = false) {
      return update((state) => {
        const row = state.records.find(
          (item) =>
            !item.completion &&
            grokBuildExternalSessionId(item.request) === externalSessionId
        );
        if (
          !row?.recalledAt ||
          Date.now() - row.recalledAt > 120000 ||
          (row.ownerId !== ownerId && (row.ownerId || !claim))
        )
          return null;
        row.ownerId = ownerId;
        return { request: row.request, requestedAt: row.requestedAt };
      });
    },
    async observe(payload: unknown) {
      if (!verified()) return false;
      const now = Date.now();
      const signal = await observeGrokBuildEvent(registration, payload);
      if (!signal) {
        const event = z
          .object({
            hook_event_name: z.string(),
            reason: z.string().optional(),
            status: z.unknown().optional(),
            session_id: id,
            promptId: id.optional(),
            generation_id: id.optional()
          })
          .safeParse(payload);
        if (!event.success) return false;
        const {
          hook_event_name: name,
          session_id: sessionId,
          promptId,
          generation_id
        } = event.data;
        const cli = registration.installation === "cli";
        if (cli && name === "Stop" && event.data.reason === "shutdown")
          return false;
        const turnId = cli ? promptId : generation_id;
        if (
          !(
            cli
              ? ["Stop", "StopFailure", "SessionEnd", "UserPromptSubmit"]
              : ["stop", "sessionEnd", "beforeSubmitPrompt"]
          ).includes(name)
        )
          return false;
        update((state) => {
          if (turnId) {
            const pending = state.records.some(
              (row) =>
                !row.completion &&
                row.request.turnId === turnId &&
                row.request.sessionId === sessionId
            );
            const status = cli ? event.data.reason : event.data.status;
            const reason =
              name === "StopFailure" ||
              status === "error" ||
              status === "failed"
                ? "failed"
                : status === "cancelled" || status === "canceled"
                  ? "cancelled"
                  : "incomplete";
            close(state, turnId, pending ? reason : undefined);
          }
          if (
            name === "SessionEnd" ||
            name === "sessionEnd" ||
            name === "UserPromptSubmit" ||
            name === "beforeSubmitPrompt"
          )
            for (const row of state.records)
              if (row.request.sessionId === sessionId && !row.completion)
                close(state, row.request.turnId, "incomplete");
        });
        return false;
      }
      return update((state) => {
        if (state.closed.includes(signal.turnId)) return false;
        const prior = state.records.find(
          (row) => row.request.turnId === signal.turnId
        );
        if (signal.kind === "request") {
          if (prior) {
            if (!isDeepStrictEqual(prior.request, signal))
              close(state, signal.turnId);
            return false;
          }
          for (const row of state.records)
            if (!row.completion && row.request.sessionId === signal.sessionId)
              close(state, row.request.turnId, "incomplete");
          if (state.records.length === 128) {
            close(state, signal.turnId);
            return false;
          }
          state.records.push({ request: signal, requestedAt: now });
          return true;
        }
        if (
          !prior ||
          prior.requestedAt > now ||
          !matchGrokBuildTurn(prior.request, signal) ||
          (prior.completion && !isDeepStrictEqual(prior.completion, signal))
        ) {
          close(state, signal.turnId);
          return false;
        }
        if (prior.completion) return false;
        delete prior.calls;
        prior.completion = signal;
        prior.completedAt = now;
        return true;
      });
    },
    active(sessionId: string) {
      return update(
        (state) =>
          state.records.find(
            (row) => row.request.sessionId === sessionId && !row.completion
          )?.request ?? null
      );
    },
    claim(turnId: string, ownerId: string, rangeDigest?: string) {
      update((state) => {
        const row = state.records.find(
          (item) => item.request.turnId === turnId
        );
        if (
          !row?.completion ||
          (row.ownerId && row.ownerId !== ownerId) ||
          (rangeDigest && row.rangeDigest && row.rangeDigest !== rangeDigest)
        )
          throw new Error("Grok Build turn changed");
        row.ownerId = ownerId;
        if (rangeDigest) row.rangeDigest = rangeDigest;
      });
    },
    completed() {
      return update((state) =>
        state.records.flatMap((row) => {
          if (
            !row.completion ||
            !row.completedAt ||
            row.completedAt < row.requestedAt
          )
            return [];
          const turn = matchGrokBuildTurn(row.request, row.completion);
          return turn
            ? [
                {
                  ...turn,
                  ownerId: row.ownerId,
                  rangeDigest: row.rangeDigest,
                  requestedAt: row.requestedAt,
                  completedAt: row.completedAt
                }
              ]
            : [];
        })
      );
    },
    skipped() {
      return update(
        (state) => state.skipped ?? { failed: 0, cancelled: 0, incomplete: 0 }
      );
    },
    acknowledge(turnId: string, reason?: "incomplete") {
      update((state) => close(state, turnId, reason));
    }
  };
}
