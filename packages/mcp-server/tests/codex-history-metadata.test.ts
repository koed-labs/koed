import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createCodexHistoryMetadataReader } from "../src/codex-history-metadata.js";
import { CodexAppServerClient } from "../src/codex-app-server-runner.js";

const fixture = (
  options: {
    wrongHome?: boolean;
    wrongIdentity?: boolean;
    hydrated?: boolean;
    invalidPage?: "missing-id" | "empty-cursor" | "oversized";
    failingThread?: string;
    largeRead?: { threadId: string; bytes: number };
    largePage?: {
      threadId: string;
      bytes: number;
      shape: "response" | "notification" | "error";
      interrupt?: "exit" | "stall";
    };
    idleMs?: number;
    requestTimeoutMs?: number;
  } = {}
) => {
  const root = mkdtempSync(path.join(tmpdir(), "koed-history-metadata-"));
  const home = path.join(root, "codex");
  mkdirSync(home, { mode: 0o700 });
  const binary = path.join(root, "metadata-fixture.mjs");
  const log = path.join(root, "requests.jsonl");
  writeFileSync(
    binary,
    `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const rollout = join(process.env.CODEX_HOME, "sessions", "rollout-current.jsonl");
if (!process.argv.includes("features.background_paginated_rollout_migration=false")) process.exit(42);
const options = ${JSON.stringify(options)};
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  appendFileSync(${JSON.stringify(log)}, JSON.stringify(message) + "\\n");
  if (message.method === "initialized") return;
  if (message.method === "initialize") return send({ id: message.id, result: { codexHome: options.wrongHome ? "/wrong/home" : process.env.CODEX_HOME } });
  const large = options.largePage;
  if (message.method === "thread/turns/list" && large?.threadId === message.params.threadId) {
    const blob = "A".repeat(large.bytes);
    // Real app-server error responses serialize id after error.
    if (large.shape === "error") return process.stdout.write('{"error":{"code":-32000,"message":"' + blob + '"},"id":' + message.id + "}\\n");
    if (large.shape === "notification") send({ method: "thread/status/changed", params: { blob } });
    else {
      const response = { id: message.id, result: { data: [{ id: "turn-1", items: [{ type: "userMessage", content: [{ type: "image", url: "data:image/png;base64," + blob }] }] }], nextCursor: null } };
      if (large.interrupt) {
        return process.stdout.write(JSON.stringify(response).slice(0, -50), () => {
          if (large.interrupt === "exit") process.exit(0);
        });
      }
      return send(response);
    }
  }
  if (message.method === "thread/turns/list" && message.params.limit === 1 && message.params.itemsView === "summary") return send({ id: message.id, result: { data: options.invalidPage === "missing-id" ? [{}] : options.invalidPage === "oversized" ? [{id: "one"}, {id: "two"}] : [], nextCursor: options.invalidPage === "empty-cursor" ? "" : null } });
  if (message.method !== "thread/read" || message.params.includeTurns !== false) return send({ id: message.id, error: { message: "Unexpected operation" } });
  if (message.params.threadId === options.failingThread) return send({ id: message.id, error: { message: "Thread lineage unavailable" } });
  if (message.params.threadId === options.largeRead?.threadId) return send({ id: message.id, result: { thread: { id: message.params.threadId, path: rollout, name: "A".repeat(options.largeRead.bytes), turns: [] } } });
  send({ id: message.id, result: { thread: { id: options.wrongIdentity ? "another-thread" : message.params.threadId, path: rollout, turns: options.hydrated ? [{ id: "unexpected-turn" }] : [] } } });
});
`
  );
  const reader = createCodexHistoryMetadataReader({
    binary,
    codexHome: home,
    env: { ...process.env, CODEX_HOME: "/unused/status-check-home" },
    requestTimeoutMs: options.requestTimeoutMs ?? 5000,
    ...(options.idleMs ? { idleMs: options.idleMs } : {})
  });
  return {
    root,
    home,
    binary,
    reader,
    requests: () =>
      readFileSync(log, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as { method: string })
  };
};

describe("native history metadata connection", () => {
  it("uses the configured home and reuses one metadata-only connection", async () => {
    const f = fixture();
    try {
      expect((await f.reader.readThread("thread-1")).path).toBe(
        path.join(f.home, "sessions/rollout-current.jsonl")
      );
      await f.reader.readThread("thread-2");
      expect(f.requests().map((value) => value.method)).toEqual([
        "initialize",
        "initialized",
        "thread/read",
        "thread/turns/list",
        "thread/read",
        "thread/turns/list"
      ]);
    } finally {
      await f.reader.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it.each([
    { options: { wrongHome: true }, error: "codex_history_home_mismatch" },
    {
      options: { wrongIdentity: true },
      error: "codex_history_identity_mismatch"
    },
    {
      options: { hydrated: true },
      error: "codex_history_unexpected_hydration"
    },
    {
      options: { invalidPage: "missing-id" as const },
      error: "codex_history_page_invalid"
    },
    {
      options: { invalidPage: "empty-cursor" as const },
      error: "codex_history_page_invalid"
    },
    {
      options: { invalidPage: "oversized" as const },
      error: "codex_history_page_invalid"
    }
  ])(
    "rejects incorrect native metadata with $error",
    async ({ options, error }) => {
      const f = fixture(options);
      try {
        await expect(f.reader.readThread("thread-1")).rejects.toThrow(error);
      } finally {
        await f.reader.close();
        rmSync(f.root, { recursive: true, force: true });
      }
    }
  );
  it("reports a thread-specific failure without closing the shared connection", async () => {
    const f = fixture({ failingThread: "thread-broken" });
    try {
      await expect(f.reader.readThread("thread-broken")).rejects.toThrow(
        "codex_history_thread_unavailable"
      );
      await expect(
        f.reader.readThread("thread-healthy")
      ).resolves.toMatchObject({ id: "thread-healthy" });
      expect(
        f.requests().filter((value) => value.method === "initialize")
      ).toHaveLength(1);
    } finally {
      await f.reader.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it("accepts an image-bearing summary page above 256 KiB", async () => {
    const f = fixture({
      largePage: {
        threadId: "thread-images",
        bytes: 540_000,
        shape: "response"
      }
    });
    try {
      await expect(f.reader.readThread("thread-images")).resolves.toMatchObject(
        { id: "thread-images" }
      );
    } finally {
      await f.reader.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it("accepts a thread whose successful native page exceeds the line capacity", async () => {
    const f = fixture({
      largePage: {
        threadId: "thread-images",
        bytes: 2 * 1024 * 1024,
        shape: "response"
      }
    });
    try {
      const [images, healthy] = await Promise.allSettled([
        f.reader.readThread("thread-images"),
        f.reader.readThread("thread-healthy")
      ]);
      expect(images).toMatchObject({
        status: "fulfilled",
        value: {
          id: "thread-images",
          path: expect.stringContaining("rollout-current.jsonl") as unknown
        }
      });
      expect(healthy).toMatchObject({
        status: "fulfilled",
        value: { id: "thread-healthy" }
      });
      expect(
        f.requests().filter((value) => value.method === "initialize")
      ).toHaveLength(1);
    } finally {
      await f.reader.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it.each(["exit", "stall"] as const)(
    "rejects a thread when an oversized native page is incomplete after helper %s",
    async (interrupt) => {
      const f = fixture({
        largePage: {
          threadId: "thread-images",
          bytes: 2 * 1024 * 1024,
          shape: "response",
          interrupt
        },
        requestTimeoutMs: 1_500
      });
      try {
        await expect(f.reader.readThread("thread-images")).rejects.toThrow(
          "codex_history_metadata_unavailable"
        );
      } finally {
        await f.reader.close();
        rmSync(f.root, { recursive: true, force: true });
      }
    }
  );
  it("rejects only the thread whose thread read exceeds the line capacity", async () => {
    const f = fixture({
      largeRead: { threadId: "thread-oversized", bytes: 2 * 1024 * 1024 }
    });
    try {
      const [oversized, healthy] = await Promise.allSettled([
        f.reader.readThread("thread-oversized"),
        f.reader.readThread("thread-healthy")
      ]);
      expect(oversized).toMatchObject({
        status: "rejected",
        reason: { message: "codex_history_response_oversized" }
      });
      expect(healthy).toMatchObject({
        status: "fulfilled",
        value: { id: "thread-healthy" }
      });
      await expect(f.reader.readThread("thread-later")).resolves.toMatchObject({
        id: "thread-later"
      });
      expect(
        f.requests().filter((value) => value.method === "initialize")
      ).toHaveLength(1);
    } finally {
      await f.reader.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it.each(["notification", "error"] as const)(
    "fails the connection for an oversized %s line it cannot attribute",
    async (shape) => {
      const f = fixture({
        largePage: { threadId: "thread-1", bytes: 2 * 1024 * 1024, shape }
      });
      try {
        await expect(f.reader.readThread("thread-1")).rejects.toThrow(
          "codex_history_metadata_unavailable"
        );
      } finally {
        await f.reader.close();
        rmSync(f.root, { recursive: true, force: true });
      }
    }
  );
  it("bounds the bytes discarded from an oversized response", async () => {
    const f = fixture({
      largePage: { threadId: "thread-1", bytes: 1024 * 1024, shape: "response" }
    });
    const client = new CodexAppServerClient(
      f.binary,
      f.home,
      { ...process.env, CODEX_HOME: f.home },
      undefined,
      {
        configOverrides: [
          "features.background_paginated_rollout_migration=false"
        ],
        maxLineBytes: 1024,
        oversizedResponsePolicy: "reject_request",
        maxDiscardedLineBytes: 64 * 1024
      }
    );
    try {
      await client.initialize("fixture-owner");
      await expect(
        client.readThreadTurnsPage("thread-1", { limit: 1 })
      ).rejects.toThrow("discarded stdout line byte capacity exceeded");
      await vi.waitFor(() => expect(client.isClosed()).toBe(true));
      await expect(client.readThread("thread-2")).rejects.toThrow(
        "discarded stdout line byte capacity exceeded"
      );
    } finally {
      await client.closeAndWait().catch(() => undefined);
      await f.reader.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it("reconnects after an owned helper becomes idle and rejects reads after close", async () => {
    const f = fixture({ idleMs: 10 });
    try {
      await f.reader.readThread("thread-1");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await f.reader.readThread("thread-2");
      expect(
        f.requests().filter((value) => value.method === "initialize")
      ).toHaveLength(2);
      await f.reader.close();
      await expect(f.reader.readThread("thread-3")).rejects.toThrow(
        "codex_history_metadata_closed"
      );
    } finally {
      await f.reader.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it("reuses a borrowed initialized client without closing its owner's connection", async () => {
    const f = fixture();
    const client = new CodexAppServerClient(
      f.binary,
      f.home,
      { ...process.env, CODEX_HOME: f.home },
      undefined,
      {
        configOverrides: [
          "features.background_paginated_rollout_migration=false"
        ]
      }
    );
    const reader = createCodexHistoryMetadataReader({
      binary: f.binary,
      codexHome: f.home,
      env: {},
      client
    });
    try {
      await client.initialize("fixture-owner");
      await Promise.all([
        reader.readThread("thread-1"),
        reader.readThread("thread-2")
      ]);
      await reader.close();
      expect(client.isClosed()).toBe(false);
      await expect(client.readThread("thread-3")).resolves.toMatchObject({
        id: "thread-3"
      });
      expect(
        f.requests().filter((value) => value.method === "initialize")
      ).toHaveLength(1);
    } finally {
      await reader.close();
      await client.closeAndWait();
      await f.reader.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});
