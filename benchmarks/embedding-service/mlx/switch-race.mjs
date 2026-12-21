// Only used on the cached return leg in the disposable source smoke home.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { getNativeRuntimeCatalog } from "../../../packages/koed-server/dist/native-runtime-catalog.js";
import { readNativeSelection } from "../../../packages/koed-server/dist/native-selection.js";
import { installReleaseRuntime } from "../../../packages/koed-server/dist/runtime-release.js";

const claim = `
  with identity as (
    insert into local_personal_identities(owner_user_id,opaque_identity_id)
    select owner_user_id,'switch-fixture' from memory_embeddings
    where owner_user_id is not null and pds_embedding_receipt is null limit 1
    on conflict(owner_user_id) do update set updated_at=now() returning id
  ), devices as (
    insert into personal_device_groups(local_personal_identity_id,group_id,authority_key_id,
      authority_public_key,recovery_signing_key_id,recovery_signing_public_key,recovery_kem_key_id,
      recovery_kem_public_key,recovery_kit_hash,current_epoch,head_sequence,head_hash)
    select id,'switch-fixture','test','test','test','test','test','test','test','1','1','test'
    from identity returning id
  )
  insert into pds_semantic_work_claims(group_id,work_identity,work_class,compatibility_contract_hash,
    claimant_device_id,claim_generation,claimed_at,expires_at)
  select id,'switch-fixture','memory_embedding','test','test','1',now()-interval '1 minute',now()+interval '5 minutes'
  from devices returning 'claimed' as result`;
const expire = `update pds_semantic_work_claims set expires_at=now()-interval '1 second'
  where work_identity='switch-fixture' and claim_generation='1' and state='active'
  returning 'expired' as result`;
const disable = `insert into personal_source_replication_policies(owner_user_id,enabled)
  select owner_user_id,false from memory_embeddings
  where owner_user_id is not null and pds_embedding_receipt is null limit 1
  on conflict(owner_user_id) do update set enabled=false,target_upstream_id=null,effective_from=null,updated_at=now()
  returning 'disabled' as result`;

export async function raceSwitch(paths, management, target, initial) {
  const home = realpathSync(paths.koedHome);
  assert.equal(
    dirname(home),
    realpathSync(resolve(import.meta.dirname, "../../../scratch"))
  );
  assert(realpathSync(paths.postgresDataDir).startsWith(home + "/"));
  const catalog = getNativeRuntimeCatalog();
  const selected = () => readNativeSelection(paths, catalog);
  const previous = selected();
  function mutate(sql, result) {
    assert(!existsSync(resolve(paths.postgresDataDir, "postmaster.pid")));
    const run = spawnSync(
      resolve(previous.root, "postgres/bin/postgres"),
      [
        "--single",
        "-D",
        paths.postgresDataDir,
        process.env.POSTGRES_DB || "koed"
      ],
      {
        input: sql.replace(/\s+/g, " ") + ";\n",
        encoding: "utf8",
        timeout: 10000,
        env: { PATH: "/usr/bin:/bin", LANG: "C" }
      }
    );
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /ERROR:|FATAL:|PANIC:/);
    assert(
      run.stdout.includes('result = "' + result + '"'),
      "Missing fixture row " + result
    );
  }
  const attempt = (planId, change) =>
    installReleaseRuntime(paths, {
      confirmEmbeddingSwitch: { target, planId },
      phase(stage) {
        if (stage === "activating") change();
      }
    });
  assert.equal(initial.downloadBytes, 0);
  await assert.rejects(
    attempt(initial.planId, () => mutate(claim, "claimed")),
    /active device work/
  );
  assert.equal(selected().id, previous.id);
  const blocked = await management.previewSwitch(target);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.coverage.claims, 1);
  mutate(expire, "expired");
  // Counts have recovered but the previous approval predates the claim.
  await assert.rejects(
    attempt(initial.planId, () =>
      assert.fail("Stale approval reached activation")
    ),
    /plan changed/
  );
  const retry = await management.previewSwitch(target);
  assert(retry.allowed, retry.reason);
  assert.deepEqual(retry.coverage, initial.coverage);
  assert.notEqual(retry.planId, initial.planId);
  assert.notEqual(retry.reviewKey, initial.reviewKey);
  await assert.rejects(
    attempt(retry.planId, () => mutate(disable, "disabled")),
    /plan changed/
  );
  assert.equal(selected().id, previous.id);
  const fresh = await management.previewSwitch(target);
  assert(fresh.allowed, fresh.reason);
  assert.deepEqual(fresh.coverage, initial.coverage);
  assert.notEqual(fresh.planId, retry.planId);
  assert.notEqual(fresh.reviewKey, retry.reviewKey);
  if (process.env.MLX_SWITCH_PEER !== "1") return fresh;

  // A changed producer key invalidates the receipt. Restoring the key
  // cannot revive old consent.
  const producer = `where device_id in (select pds_embedding_receipt->>'producerDeviceId'
    from memory_embeddings where pds_embedding_receipt is not null)`;
  await assert.rejects(
    attempt(fresh.planId, () =>
      mutate(
        `update personal_device_group_members set signing_key_id='test-'||signing_key_id
    ${producer} returning 'changed' as result`,
        "changed"
      )
    ),
    /can’t use 1 source/
  );
  assert.equal(selected().id, previous.id);
  const denied = await management.previewSwitch(target);
  assert.equal(denied.allowed, false);
  assert.equal(denied.coverage.unsupported, 1);
  mutate(
    `update personal_device_group_members set signing_key_id=substr(signing_key_id,6)
    ${producer} and signing_key_id like 'test-%' returning 'restored' as result`,
    "restored"
  );
  const restored = await management.previewSwitch(target);
  assert(restored.allowed, restored.reason);
  assert.deepEqual(restored.coverage, fresh.coverage);
  assert.notEqual(restored.planId, fresh.planId);
  assert.notEqual(restored.reviewKey, fresh.reviewKey);
  return restored;
}
