// Only called from installer-smoke with its disposable database and services.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";

export function checkDiagnostics(invoke, identity, failed = false) {
  const status = invoke("status").embeddingService;
  const doctor = invoke("doctor").checks.find(
    (c) => c.id === "embeddingService"
  );
  for (const check of [status, doctor]) {
    assert.equal(
      check.details?.runtimeKind,
      identity.runtimeKind,
      "Missing runtime in diagnostics"
    );
    assert.equal(
      check.details.gpuIdleUnloadSeconds,
      identity.runtimeSettings.gpuIdleUnloadSeconds
    );
    assert(["auto", "cpu", "metal"].includes(check.details.requestedPolicy));
    if (failed) {
      assert.equal(check.state, "needs_attention");
      assert.equal(check.details.backend, undefined);
      assert.match(check.action, /runtime validate/);
    } else {
      assert.equal(check.state, "healthy");
      assert.equal(check.details.backend, identity.backendClass);
    }
  }
}

export async function captureDuringOutage(
  env,
  serviceToken,
  damage,
  runtimeStatePath
) {
  const state = JSON.parse(readFileSync(runtimeStatePath, "utf8"));
  const pid = state.processes.embeddingService;
  assert(Number.isSafeInteger(pid) && pid > 1);
  // Calibration can still be running after readiness. Wait until the
  // managed service is alive with no inference child. Check again after
  // injection in case a load was already verifying the old checkpoint.
  async function waitForUnload() {
    const deadline = Date.now() + 90000;
    let absentSince;
    while (Date.now() < deadline) {
      process.kill(pid, 0);
      const children = spawnSync("/usr/bin/pgrep", ["-P", String(pid)], {
        encoding: "utf8",
        timeout: 3000
      });
      assert.ifError(children.error);
      assert([0, 1].includes(children.status));
      if (children.status === 1) {
        absentSince ??= Date.now();
        if (Date.now() - absentSince >= 1500) return;
      } else absentSince = undefined;
      await delay(250);
    }
    assert.fail("The managed MLX child did not unload before the deadline");
  }
  await waitForUnload();
  damage();
  await waitForUnload();
  const marker = "koed-recovery-" + Date.now();
  const post = (url, headers, body) =>
    globalThis.fetch(url, {
      method: "POST",
      redirect: "error",
      signal: globalThis.AbortSignal.timeout(15000),
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await post(
      env.EMBEDDING_SERVICE_URL + "/embed",
      {
        "x-koed-embedding-token": serviceToken,
        "x-koed-embedding-priority": "interactive"
      },
      { texts: [marker] }
    );
    assert.equal(
      res.status,
      503,
      "An invalid checkpoint must fail closed on wake"
    );
    assert.equal((await res.json()).code, "embedding_unavailable");
  }
  const auth = { authorization: "Bearer " + env.MEMORY_API_TOKEN };
  const response = await post(
    env.MEMORY_API_URL + "/v1/memory/capture-personal-event",
    auth,
    {
      actor: "user",
      eventType: "user_prompt",
      content: "Synthetic recovery event " + marker,
      captureMethod: "api",
      idempotencyKey: marker
    }
  );
  assert.equal(
    response.status,
    200,
    "Capture must remain available during a failed wake"
  );
  const captured = await response.json();
  assert(captured.processing.embedding.queued);
  return { eventId: captured.event.id, marker };
}

export async function verifyRecoveryJob(client, eventId, previousId) {
  const expected = previousId ? "completed" : "pending";
  const until = Date.now() + (previousId ? 45000 : 20000);
  let state;
  do {
    const { rows } = await client.query(
      `
      SELECT q.id, q.status, q.attempt_count, q.last_error IS NOT NULL AS failed_attempt,
        q.completed_at IS NOT NULL AS completed,
        (SELECT count(*)::int FROM memory_embeddings m JOIN memory_embeddings_1024 v
         ON m.id=v.memory_embedding_id WHERE m.memory_event_id=$1::uuid) AS vectors
      FROM local_work_queue q WHERE q.job_name='embed-source' AND q.data->>'sourceId'=$1::text
    `,
      [eventId]
    );
    assert.equal(rows.length, 1, "Expected exactly one durable embedding job");
    state = rows[0];
    if (previousId)
      assert.equal(state.id, previousId, "Job replaced during restart");
    else {
      assert.equal(state.vectors, 0);
      assert(!state.completed);
    }
    if (state.status === expected && (previousId || state.failed_attempt)) {
      assert.equal(state.completed, !!previousId);
      assert.equal(state.vectors, previousId ? 1 : 0);
      return state.id;
    }
    await delay(200);
  } while (Date.now() < until);
  throw new Error(
    "Expected job state " + expected + ", observed " + state.status
  );
}
