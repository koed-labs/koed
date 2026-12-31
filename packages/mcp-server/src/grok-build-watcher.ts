import { isLoopbackHostname, watchKoedLocalWork } from "@koed-labs/shared";
import { z } from "zod";
import {
  activeGrokBuildRegistration,
  grokBuildSignals
} from "./grok-build-signals.js";
import type { MemoryApiClient } from "./index.js";
import {
  readGrokBuildTurn,
  type GrokBuildInstallation
} from "./grok-build-transcript.js";

const result = z.strictObject({
  status: z.enum(["ready", "excluded", "done"]),
  initialOffset: z.int().nonnegative().optional(),
  prefix: z
    .strictObject({
      startOffset: z.int().nonnegative(),
      endOffset: z.int().positive(),
      digest: z.string().regex(/^[a-f0-9]{64}$/)
    })
    .optional()
});

type Inbox = ReturnType<typeof grokBuildSignals>;
type CompletedTurn = ReturnType<Inbox["completed"]>[number];

// A resumed CLI turn replaces the file. Follow only adjacent request/Stop
// pairs from this registration, without extending the range we may read.
function latestCliBoundary(
  turn: CompletedTurn,
  pending: CompletedTurn[],
  ownerId: string
) {
  let end = turn.end;
  const index = pending.findIndex((t) => t.turnId === turn.turnId);
  if (index < 0) return end;
  for (const next of pending.slice(index + 1)) {
    if (next.sessionId !== turn.sessionId) continue;
    if (
      next.externalSessionId !== turn.externalSessionId ||
      next.folder !== turn.folder ||
      (next.ownerId && next.ownerId !== ownerId) ||
      next.start?.fileId !== end.fileId ||
      next.start.offset !== end.offset
    )
      break;
    end = next.end;
  }
  return end;
}

type Client = Pick<
  MemoryApiClient,
  "accessCheck" | "captureGrokBuildTurn" | "config"
>;

export async function drainGrokBuildInbox(
  client: Client,
  inbox: Inbox,
  stopped: () => boolean,
  onError: () => void
) {
  const { apiUrl, apiToken, authorizationProvider } = client.config;
  const url = new URL(apiUrl);
  if (
    !apiToken ||
    authorizationProvider ||
    !isLoopbackHostname(url.hostname) ||
    !["http:", "https:"].includes(url.protocol)
  )
    return;
  const pending = inbox.completed();
  if (!pending.length) return;
  const owner = await client.accessCheck();
  if (!owner.ok || owner.auth !== "bearer_api_token" || !owner.canWritePersonal)
    return;
  const deferred = new Set<string>();
  for (const turn of pending) {
    if (stopped()) return;
    if (deferred.has(turn.sessionId)) continue;
    try {
      const { turnId, installation } = turn;
      inbox.claim(turnId, owner.user.id);
      const request = { turnId, installation };
      const check = result.parse(await client.captureGrokBuildTurn(request));
      if (stopped()) return;
      if (check.status === "ready") {
        // Claim again after the asynchronous policy lookup, before any native read.
        inbox.claim(turnId, owner.user.id);
        const prefix = check.prefix;
        const latest =
          installation === "cli"
            ? latestCliBoundary(turn, pending, owner.user.id)
            : undefined;
        const range = await readGrokBuildTurn(turn, turn.start, turn.end, {
          ...turn,
          cliContinuation: latest,
          initialOffset: check.initialOffset,
          ...(prefix && prefix.endOffset < (turn.start?.offset ?? 0)
            ? { previousGeneration: prefix }
            : { signedPrefix: prefix })
        });
        if (stopped()) return;
        if (!range) {
          // A replacement may have raced the scan. Wait for its Stop before
          // deciding whether the old range is still verifiable.
          if (latest) {
            const active = inbox.active(turn.sessionId);
            if (
              (active?.start?.fileId === latest.fileId &&
                active.start.offset === latest.offset) ||
              latestCliBoundary(turn, inbox.completed(), owner.user.id).offset >
                latest.offset
            ) {
              deferred.add(turn.sessionId);
              continue;
            }
          }
          inbox.acknowledge(turnId, "incomplete");
          onError();
          continue;
        }
        inbox.claim(turnId, owner.user.id, range.digest);
        const response = result.parse(
          await client.captureGrokBuildTurn({
            ...request,
            bytesBase64: range.bytes.toString("base64")
          })
        );
        if (response.status === "ready")
          throw new Error("Grok Build Capture has not finished");
      }
      inbox.acknowledge(turnId);
    } catch {
      deferred.add(turn.sessionId);
      onError();
    }
  }
}

export async function startGrokBuildWatcher(
  client: Client,
  home: string,
  installation: GrokBuildInstallation,
  onError: () => void
) {
  let stopped = false;
  let running: Promise<void> | undefined;
  let requested = false;
  const scan = () => {
    requested = true;
    running ??= (async () => {
      while (requested && !stopped) {
        requested = false;
        const registration = activeGrokBuildRegistration(home, installation);
        if (registration)
          await drainGrokBuildInbox(
            client,
            grokBuildSignals(home, registration),
            () => stopped,
            onError
          );
      }
    })()
      .catch(onError)
      .finally(() => {
        running = undefined;
      });
    return running;
  };
  const watcher = await watchKoedLocalWork(
    home,
    installation === "cli"
      ? "grok-build-cli-transcript"
      : "grok-build-desktop-transcript",
    scan,
    onError
  );
  const timer = setInterval(() => void scan(), 30000);
  timer.unref();
  void scan();
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      watcher.stop();
      await running;
    }
  };
}
