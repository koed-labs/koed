import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import {
  beginRecommendationPilot,
  advanceRecommendationPilot,
  readRecommendationPilot,
  eraseRecommendationPilot
} from "../../packages/db/dist/recommendation-pilot-repository.js";
import { recommendationTokenHash } from "../../packages/db/dist/recommendation-snapshot-repository.js";
import { recommendationIndexKey } from "../../packages/db/dist/recommendation-preferences.js";
import {
  createEnvelopeEncryptionProviderFromEnvironment,
  decryptEnvelopeToUtf8
} from "../../packages/shared/dist/index.js";
import { activityRecommendations } from "../../packages/core/dist/recommendations/choices.js";
import { broadSample, deduplicate, qualifies } from "./comparison.mjs";
import { check } from "./snapshot.mjs";
import { discover, discoveryPrompt, hybrid } from "./model.mjs";

export function newUsage() {
  return Object.fromEntries(
    ["local", "hybrid", "discovery"].map((k) => [
      k,
      { calls: 0, tokens: 0, status: "not run" }
    ])
  );
}

async function scanBatch(pool, scan, guard) {
  // The caller verifies this is the private copy before any pilot mutation.
  await eraseRecommendationPilot(pool, scan);
  const run = await beginRecommendationPilot(pool, scan);
  const start = performance.now();
  for (let i = 0; i < 10000; i++) {
    guard();
    const state = await advanceRecommendationPilot(pool, scan, run);
    check(
      state.phase !== "partial",
      "The scan found a gap or exceeded a pilot limit. No partial study will be published."
    );
    if (state.phase === "complete") {
      const warm = await advanceRecommendationPilot(pool, scan, run);
      check(
        warm.phase === "complete" && warm.processed === 0,
        "Repeat scan detected changes. Retry with a consistent snapshot."
      );
      return Math.round(performance.now() - start);
    }
  }
  throw Error("Scan exceeded page limit");
}
async function supportIndex(pool, scan, project) {
  const digest = (domain, ...parts) =>
    createHmac("sha256", scan.indexKey)
      .update(
        JSON.stringify([
          "koed/recommendations",
          scan.ownerUserId,
          domain,
          ...parts
        ])
      )
      .digest("base64url");
  const scope = digest("project", project),
    signals = [],
    result = new Map();
  const { rows } = await pool.query(
    "select posting from recommendation_observations where owner_user_id=$1 and posting is not null",
    [scan.ownerUserId]
  );
  for (const { posting } of rows) {
    const item = JSON.parse(
      await decryptEnvelopeToUtf8(scan.provider, posting)
    );
    if (item.activity) signals.push(item.activity);
    for (const x of item.leads ?? []) {
      if (x.decisions?.[scope]?.vote !== "support") continue;
      const id = digest("semantic-card", scope, x.rule);
      if (!result.has(id)) result.set(id, []);
      result.get(id).push(x.occurrence);
    }
  }
  for (const { card, support } of activityRecommendations(
    signals,
    scope,
    digest
  ))
    result.set(
      card.id,
      support.map((x) => x.occurrence)
    );
  return result;
}
export async function study({
  source,
  pool,
  guard,
  dir,
  mode,
  until,
  projects,
  exclude,
  signal,
  ask,
  localOnly,
  journal
}) {
  const { keys, token } = source;
  const tokenHash = recommendationTokenHash(keys.API_TOKEN_PEPPER, token);
  const { rows: owners } = await pool.query(
    "select distinct owner_user_id from api_tokens where token_hash=$1 and revoked_at is null and (expires_at is null or expires_at>now())",
    [tokenHash]
  );
  check(
    owners.length === 1,
    "No active unambiguous Personal API Token. Start Koed to provision one."
  );
  const owner = owners[0].owner_user_id;
  const { rows: available } = await pool.query(
    "select project_id,name from personal_named_projects where owner_user_id=$1 and deleted_at is null order by project_id",
    [owner]
  );
  const ids = available.map((x) => x.project_id);
  const selected = projects.length ? [...new Set(projects)] : ids;
  check(
    selected.length > 0 && selected.every((x) => ids.includes(x)),
    "Select at least one available named Project."
  );
  if (exclude) {
    const excluded = await pool.query(
      "update sessions set metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object('recommendationReview',true) where owner_user_id=$1 and external_session_id=$2",
      [owner, exclude]
    );
    check(
      excluded.rowCount === 1,
      "The requested study Conversation was not uniquely identified."
    );
  }
  const {
    rows: [history]
  } = await pool.query(
    "select count(*)::int requests,count(distinct session_id)::int sessions, count(distinct (coalesce(source_event_time,captured_at) at time zone 'UTC')::date)::int days from memory_events where owner_user_id=$1 and visibility='personal' and source_hash like 'projection:%user_turn:%' and coalesce(source_event_time,captured_at)>=$2 and coalesce(source_event_time,captured_at)<$3",
    [owner, new Date(+until - 90 * 86400000), until]
  );
  console.log(
    "Owner history in window:",
    history.sessions,
    "sessions across",
    history.days,
    "active days.",
    selected.length,
    "named Projects selected."
  );
  check(
    history.requests > 0,
    "No projected Personal requests in this window. Choose a populated home or an earlier window end."
  );
  const indexKey = recommendationIndexKey(keys.API_DATA_ENCRYPTION_KEY);
  const base = {
    ownerUserId: owner,
    tokenHash,
    provider: createEnvelopeEncryptionProviderFromEnvironment({
      environment: { API_DATA_ENCRYPTION_KEY: keys.API_DATA_ENCRYPTION_KEY }
    }),
    indexKey
  };
  const cards = [],
    usage = newUsage();
  const stats = {
    mode,
    until: until.toISOString(),
    history,
    projects: selected.length,
    eligibleProjects: 0,
    coldAndRepeatMs: 0,
    repeatProcessed: 0
  };
  let best;
  const scope = (group, observe) => ({
    ...base,
    projectIds: group,
    study: { until, observe }
  });
  for (let i = 0; i < selected.length; i += 16) {
    const group = selected.slice(i, i + 16),
      examples = new Map();
    const scan = scope(group, (x) => {
      if (localOnly) return;
      check(
        examples.size < 50000,
        "Too many requests for one comparison. Select fewer Projects."
      );
      if (examples.has(x.occurrence)) examples.set(x.occurrence, null);
      else examples.set(x.occurrence, x);
    });
    stats.coldAndRepeatMs += await scanBatch(pool, scan, guard);
    for (const projectId of group) {
      guard();
      const read = (action) =>
        readRecommendationPilot(pool, scan, { action, projectId });
      const feed = await read("feed");
      check(
        feed.state === "ready",
        "Project access or evidence changed during scan."
      );
      cards.push(
        ...feed.cards.map((x) => ({
          project: projectId,
          id: x.id,
          title: x.title,
          proposal: x.proposal,
          conversations: x.conversations,
          methods: ["local"]
        }))
      );
      if (localOnly) continue;
      const p = await read("previewReview");
      check(p.state === "preview", "Could not verify review eligibility.");
      if (p.reason === "ready") stats.eligibleProjects++;
      const rows = [...examples.values()].filter((x) =>
        x?.projects.includes(projectId)
      );
      const score = (p.reason === "ready" ? 100000 : 0) + rows.length;
      if (!best || score > best.score) best = { group, projectId, score, rows };
    }
    console.log(
      "Scanned",
      Math.min(i + 16, selected.length),
      "of",
      selected.length,
      "Projects. Unchanged scan processed zero events."
    );
  }
  usage.local.status = "complete";
  if (best) {
    const { group, projectId, rows } = best;
    // Compare the three methods on one common Project. Keep other local
    // findings out of the denominator for this comparison.
    stats.otherLocalCards = cards.filter((x) => x.project !== projectId).length;
    cards.splice(
      0,
      cards.length,
      ...cards.filter((x) => x.project === projectId)
    );
    const scan = scope(group, () => {});
    await scanBatch(pool, scan, guard);
    const read = (request) =>
      readRecommendationPilot(pool, scan, { projectId, ...request });
    const p = await read({ action: "previewReview" });
    check(p.state === "preview", "Review is unavailable.");
    const packet = discoveryPrompt(broadSample(rows));
    stats.filteredRequests = rows.length;
    stats.hybridSample = p.requests;
    stats.discoverySample = packet?.rows.length ?? 0;
    const inScope = cards.filter((x) => x.project === projectId);
    const name = available.find((x) => x.project_id === projectId).name;
    if (process.stdin.isTTY)
      console.log(
        "Selected Project —",
        String(name)
          .replace(/[^\p{L}\p{N} _.-]/gu, " ")
          .slice(0, 80)
      );
    console.log(
      "Comparison Project",
      selected.indexOf(projectId) + 1,
      "of",
      selected.length,
      "with",
      rows.length,
      "filtered examples."
    );
    console.log(
      "Optional reviews use your Codex account to send filtered historical requests to OpenAI (GPT-6 Luna, medium). Personal details may remain. No action is applied. Decline to keep everything local."
    );
    const reserve = (key) => () => {
      guard();
      check(usage[key].calls === 0, "Duplicate call blocked.");
      usage[key] = { calls: 1, tokens: null, status: "unknown" };
      journal(usage);
    };
    usage.hybrid.status = p.reason === "empty" ? "complete" : p.reason;
    if (p.reason === "ready") {
      usage.hybrid.status = "declined";
      if (
        await ask("Production review", p.requests, p.estimatedInput, "REVIEW")
      ) {
        try {
          const result = await hybrid({
            dir,
            token,
            preview: p,
            read,
            signal,
            reserve: reserve("hybrid")
          });
          usage.hybrid.tokens = result.tokens;
          usage.hybrid.status = result.accepted ? "complete" : "rejected";
        } catch {
          usage.hybrid.status = usage.hybrid.calls ? "unknown" : "unavailable";
        }
        journal(usage);
      }
    }
    guard();
    const reviewed = await read({ action: "feed" });
    check(reviewed.state === "ready", "Review evidence changed.");
    const support = await supportIndex(pool, scan, projectId);
    for (const card of inScope) {
      card.support = support.get(card.id);
      if (usage.hybrid.status === "complete") card.methods.push("hybrid");
    }
    for (const x of reviewed.cards.filter((x) => x.reviewed))
      cards.push({
        project: projectId,
        title: x.title,
        proposal: x.proposal,
        conversations: x.conversations,
        methods: ["hybrid"],
        support: support.get(x.id)
      });
    const repeat = await read({ action: "previewReview" });
    stats.cached = repeat.cached;
    if (usage.hybrid.status === "complete")
      check(repeat.reason === "empty", "Unexpected repeat review.");
    const known = usage.hybrid.tokens !== null && usage.hybrid.tokens <= 20000;
    usage.discovery.status =
      !packet || !qualifies(packet.rows)
        ? "insufficient evidence"
        : !known ||
            repeat.tokensLeft < 20000 ||
            repeat.callsLeft < 1 ||
            ["pending", "unknown"].includes(repeat.reason)
          ? "withheld"
          : "declined";
    if (
      usage.discovery.status === "declined" &&
      (await ask(
        "Independent discovery",
        packet.rows.length,
        packet.estimatedInput,
        "DISCOVER"
      ))
    ) {
      try {
        mkdirSync(join(dir, "review"), { mode: 0o700 });
        const found = await discover({
          dir,
          packet,
          signal,
          reserve: reserve("discovery"),
          record: (n) => {
            usage.discovery.tokens = n;
            journal(usage);
          }
        });
        cards.push(
          ...found.map((x) => ({
            ...x,
            project: projectId,
            methods: ["discovery"]
          }))
        );
        usage.discovery.status = "complete";
      } catch {
        usage.discovery.status = usage.discovery.calls
          ? "rejected"
          : "unavailable";
      }
      journal(usage);
    }
    guard();
  }
  return { cards: deduplicate(cards), usage, stats };
}
