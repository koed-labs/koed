import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyDisabledDesktopUpdateNotice } from "./desktop-update-notice-smoke.mjs";

test("private packaged smoke verifies disabled notice without network or updater authority", async () => {
  const result = await verifyDisabledDesktopUpdateNotice(async () => ({
    installedVersion: "0.10.0",
    status: "disabled",
    release: null,
    checkedAt: null
  }));
  assert.equal(result.status, "disabled");
});

test("private packaged smoke rejects a staged transfer", async () => {
  await assert.rejects(
    verifyDisabledDesktopUpdateNotice(async () => ({
      installedVersion: "1.0.0",
      status: "disabled",
      release: null,
      checkedAt: null,
      transfer: { phase: "ready", percent: 100 }
    })),
    /expected disabled update/
  );
});
