import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertSubscriptionPauseResumable,
  readSubscriptionPause,
  writeSubscriptionPause
} from "./subscription-pause.js";
import type { SubscriptionQuotaSignal } from "../benchmark/subscription-quota.js";

const signal: SubscriptionQuotaSignal = {
  provider: "codex",
  source: "native_error",
  kind: "subscription_exhausted",
  scope: null,
  status: "exhausted",
  usedPercent: null,
  resetsAt: null,
  windowMinutes: null,
  observedAt: "2026-10-26T00:00:00.000Z"
};

describe("native subscription pause", () => {
  it("requires acknowledgement for unknown reset and retains durable evidence", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "koed-quota-test-"));
    try {
      await writeSubscriptionPause(root, signal);
      await expect(assertSubscriptionPauseResumable(root)).rejects.toThrow(
        "Subscription quota exhausted"
      );
      await assertSubscriptionPauseResumable(root, {
        acknowledgeUnknownReset: true
      });
      expect((await readSubscriptionPause(root))?.signal).toEqual(signal);
      await writeSubscriptionPause(root, { ...signal, resetsAt: 100 });
      await expect(
        assertSubscriptionPauseResumable(root, { now: 99000 })
      ).rejects.toThrow();
      await assertSubscriptionPauseResumable(root, { now: 100000 });
      expect(await readSubscriptionPause(root)).not.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
