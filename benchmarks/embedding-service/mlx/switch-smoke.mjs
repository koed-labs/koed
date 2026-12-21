// Untimed local integration test. No fixture permissions enter a shipped build.
import { prepareReplica } from "./switch-replica.mjs";
import { prepareHistory } from "./switch-history.mjs";
import assert from "node:assert/strict";
import { realpathSync, lstatSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { resolve } from "node:path";
import process from "node:process";
import console from "node:console";
import { pathToFileURL } from "node:url";
import {
  localGgufEpoch,
  localMlxEpoch,
  mlxModelKey
} from "../../../packages/shared/dist/index.js";
import {
  createSmokeApiToken,
  waitForBundledLocalHealthy
} from "../../../scripts/bundled-local-smoke-lib.mjs";

export async function runSwitchSmoke({
  deps,
  context,
  cli,
  preload,
  invoke,
  withDatabase
}) {
  const { env, root } = context;
  const history = process.env.KOED_LEGACY_RELEASE
    ? prepareHistory(context, process.env.KOED_LEGACY_RELEASE)
    : null;
  const confirmCli = process.env.MLX_SWITCH_CLI === "1";
  if (process.env.MLX_SWITCH_UI === "1") {
    assert(!confirmCli, "Choose either Desktop or CLI confirmation");
    env.MLX_SWITCH_UI = "1";
  }
  const peer = process.env.MLX_SWITCH_PEER === "1";
  if (peer) {
    assert(!history);
    env.MLX_SWITCH_PEER = "1";
  }
  let replica;
  const initial = env.MLX_SWITCH_TEST;
  const withdrawal = process.env.MLX_SWITCH_WITHDRAWAL === "1";
  if (withdrawal)
    assert(
      confirmCli && peer && initial === "gguf-metal",
      "Withdrawal requires the GGUF-first CLI and peer fixture"
    );
  const other = initial === "mlx-metal" ? "gguf-cpu" : "mlx-metal";
  const runtime = [
    "runtime",
    "install",
    "--provider",
    "release",
    "--dependency-mode",
    "bundled-local"
  ];
  const isolated = { ...context, env: { ...env } };
  const previous = new Map();
  const events = new Map();
  const memories = [
    "The garden plan includes planting rosemary by the kitchen door.",
    "The garden plan includes building a cedar greenhouse for tomatoes.",
    "The garden plan includes collecting rainwater in a blue barrel."
  ];
  let token;
  async function post(route, body, credential = token) {
    const response = await globalThis.fetch(
      env.MEMORY_API_URL + "/v1/memory/" + route,
      {
        method: "POST",
        redirect: "error",
        signal: globalThis.AbortSignal.timeout(30000),
        headers: {
          authorization: "Bearer " + credential,
          "content-type": "application/json"
        },
        body: JSON.stringify(body)
      }
    );
    assert.equal(response.status, 200);
    return response.json();
  }
  async function capture(index) {
    const content = memories[index];
    const result = await post("capture-personal-event", {
      actor: "user",
      eventType: "user_prompt",
      content,
      captureMethod: "api",
      idempotencyKey: "switch-smoke-" + index
    });
    assert(result.processing.embedding.queued);
    const id = result.event.id;
    events.set(id, content);
    await withDatabase(isolated.env.DATABASE_URL, async (client) => {
      const until = Date.now() + 45000;
      do {
        const { rows } = await client.query(
          "select status from local_work_queue where job_name='embed-source' and data->>'sourceId'=$1",
          [id]
        );
        if (rows[0]?.status === "completed") return;
        await delay(250);
      } while (Date.now() < until);
      assert.fail("Embedding work did not finish");
    });
  }
  async function verifyRecall(model) {
    if (replica) await replica.checkRecall(post, model);
    const recall = await post("search", {
      query: "What is in the garden plan?",
      retrieval_scope: "personal",
      limit: 5
    });
    assert.equal(recall.embeddingModel, model);
    // A source may participate in both fresh and raw fallback stages.
    assert(recall.vectorHitsCount >= events.size);
    assert.equal(recall.hits.length, events.size);
    assert.deepEqual(
      new Set(recall.hits.map((hit) => hit.sourceId)),
      new Set(events.keys())
    );
    for (const hit of recall.hits)
      assert(JSON.stringify(hit).includes(events.get(hit.sourceId)));
    for (const [sourceId, query] of events) {
      const direct = await post("search", {
        query,
        retrieval_scope: "personal",
        limit: 1
      });
      assert.equal(direct.hits[0]?.sourceId, sourceId);
    }
  }
  async function verifyRows(expected) {
    if (replica) await replica.checkRows();
    const rows = await withDatabase(
      isolated.env.DATABASE_URL,
      async (client) =>
        (
          await client.query(`
      select m.id,m.embedding_model,m.local_processing_contract,
        q.id as job_id, q.status, q.attempt_count,
        md5(m::text || m.xmin::text || v.xmin::text || encode(vector_send(v.embedding),'hex')) as fingerprint
      from memory_embeddings m join memory_embeddings_1024 v on v.memory_embedding_id=m.id
      left join local_work_queue q on q.job_name='embed-source' and q.data->>'sourceId'=m.memory_event_id::text
      where m.pds_embedding_receipt is null`)
        ).rows
    );
    assert.equal(
      rows.length,
      previous.size + (expected ? 1 : 0),
      "Unexpected new or missing embedding"
    );
    for (const row of rows) {
      assert.equal(row.status, "completed");
      assert(row.job_id);
      if (previous.has(row.id))
        assert.deepEqual(
          row,
          previous.get(row.id),
          "Prior embedding or completed work changed"
        );
      else {
        assert(expected);
        assert.equal(row.embedding_model, expected);
        assert.equal(
          row.local_processing_contract,
          history && !previous.size
            ? null
            : expected === mlxModelKey
              ? localMlxEpoch
              : localGgufEpoch
        );
        previous.set(row.id, row);
      }
    }
  }
  for (const [pass, target] of [initial, other, initial, initial].entries()) {
    const swift = target === "mlx-metal";
    const model = swift ? mlxModelKey : "qwen3-0.6b";
    if (pass === 0) {
      assert.equal(invoke(...runtime).ok, true);
      assert.equal(
        invoke("models", "install", "--kind", "embedding").state,
        "installed"
      );
      if (peer) replica = await prepareReplica({ context, deps, withDatabase });
    } else if (pass < 3) {
      const review = () =>
        invoke(
          "runtime",
          "status",
          "--provider",
          "release",
          "--check-embedding-switch",
          target
        );
      if (history && pass === 1) {
        const blocked = review();
        assert.equal(blocked.allowed, false);
        assert.equal(blocked.coverage?.historical, 1, blocked.reason);
        history.publish();
        console.log(
          "Unobserved historical write blocked before supplying the original test observation"
        );
      }
      if (withdrawal && pass === 2) {
        const prior = review();
        assert(prior.allowed, prior.reason);
        const original = realpathSync(
          resolve(context.koedHome, "runtime/native/current")
        );
        env.MLX_TEST_POLICY = "withdraw";
        assert.throws(
          () => invoke("runtime", "status", "--provider", "release"),
          /--check-embedding-switch gguf-metal/
        );
        assert.throws(() => invoke(...runtime), /mixed Recall/);
        assert.throws(
          () =>
            invoke(
              ...runtime,
              "--confirm-embedding-switch",
              target + ":" + prior.planId
            ),
          /plan changed/
        );
        assert.equal(
          realpathSync(resolve(context.koedHome, "runtime/native/current")),
          original
        );
        console.log(
          "Withdrawn pairing blocked ordinary admission, repair and stale consent"
        );
      }
      const plan = review();
      assert(plan.allowed, plan.reason);
      assert.equal(plan.coverage.verified, previous.size + Number(peer));
      assert.equal(
        plan.currentPolicy,
        pass === 2 && other === "gguf-cpu" ? "cpu" : "auto"
      );
      assert(plan.availableFreeBytes >= plan.requiredFreeBytes);
      if (pass === 2) assert.equal(plan.downloadBytes, 0);
      if (confirmCli) {
        const installed = invoke(
          ...runtime,
          "--confirm-embedding-switch",
          target + ":" + plan.planId
        );
        assert.equal(installed.ok, true);
        assert.equal(installed.changed, true);
        const replay = review();
        assert.equal(
          replay.allowed,
          false,
          "Destination still offered after activation"
        );
        console.log(
          "Confirmed through CLI",
          target,
          plan.coverage.verified,
          "verified"
        );
        if (withdrawal && pass === 1) env.MLX_TEST_POLICY = "unrelated";
      } else {
        const desktop = spawnSync(
          process.execPath,
          [
            ...preload,
            resolve(import.meta.dirname, "switch-desktop.mjs"),
            target,
            plan.planId,
            String(plan.coverage.verified),
            pass === 2 ? "race" : "normal"
          ],
          { cwd: root, env, encoding: "utf8", timeout: 180000 }
        );
        assert.ifError(desktop.error);
        assert.equal(desktop.status, 0, desktop.stderr.slice(-1200));
        if (pass === 2)
          console.log(
            "Active claim, expired claim and policy revision rejected stale approval"
          );
        console.log(
          "CLI and Desktop reviews agreed before activation",
          target,
          plan.coverage.verified,
          "verified"
        );
      }
    } else {
      if (swift) {
        const selected = () =>
          invoke("runtime", "status", "--provider", "release").selectionId;
        const original = selected();
        const modelStatus = () =>
          invoke("models", "status", "--kind", "embedding");
        const generation = realpathSync(modelStatus().modelPath);
        assert(
          generation.startsWith(
            realpathSync(context.koedHome) + "/models/.mlx-"
          )
        );
        const file = resolve(generation, "tokenizer.json");
        const info = lstatSync(file);
        assert(info.isFile() && info.nlink === 1);
        writeFileSync(file, "broken fixture");
        assert.equal(modelStatus().state, "checksum_mismatch");
        assert.throws(() => invoke("runtime", "validate"), /models install/);
        delete env.MLX_OFFLINE;
        assert.equal(
          invoke("models", "install", "--kind", "embedding").state,
          "installed"
        );
        env.MLX_OFFLINE = "1";
        assert.equal(selected(), original);
        console.log(
          "Repaired the checkpoint without changing the runtime selection"
        );
      }
      assert.equal(
        invoke(...runtime).changed,
        false,
        "Repair changed the active runtime"
      );
    }
    env.MLX_OFFLINE = "1";
    const status = invoke("runtime", "status", "--provider", "release");
    assert.equal(status.embeddingRuntime, swift ? "swift-mlx" : "llama-server");
    assert.equal(
      status.executionPolicy,
      target === "gguf-cpu" ? "cpu" : "auto"
    );
    const child = spawn(process.execPath, [cli, "start"], {
      cwd: root,
      env: {
        ...env,
        ...(pass === 0 && history?.initialEnv),
        NODE_OPTIONS: "--import=" + pathToFileURL(preload[1]).href
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const logs = [];
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        logs.push(chunk.toString());
        if (logs.length > 30) logs.shift();
      });
    try {
      await waitForBundledLocalHealthy({
        deps,
        context,
        child,
        logs,
        timeoutMs: 90000,
        pollIntervalMs: 1500
      });
      const health = await (
        await globalThis.fetch(env.EMBEDDING_SERVICE_URL + "/health")
      ).json();
      assert.equal(health.runtimeKind, status.embeddingRuntime);
      assert.equal(
        health.acceleration.split(";")[0],
        target === "gguf-cpu" ? "cpu" : "metal"
      );
      if (!pass) token = await createSmokeApiToken({ deps, context: isolated });
      else {
        await verifyRows();
        await verifyRecall(model);
      }
      if (pass < 3) {
        await capture(pass);
        await verifyRows(model);
        if (!pass && history)
          await withDatabase(isolated.env.DATABASE_URL, history.observe);
        await verifyRecall(model);
      }
      await verifyRows();
      console.log(
        "Offline Recall and unchanged prior vectors",
        target,
        events.size
      );
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit", {
          signal: globalThis.AbortSignal.timeout(90000)
        });
        const stop = spawn(
          process.execPath,
          [...preload, cli, "stop", "--json"],
          { cwd: root, env, stdio: "ignore", timeout: 90000 }
        );
        const [[code]] = await Promise.all([once(stop, "exit"), exited]);
        assert.equal(code, 0, "koed stop failed");
      }
    }
    if (pass === 0) delete env.MLX_OFFLINE;
  }
}
