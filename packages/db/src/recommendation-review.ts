import type pg from "pg";
import { countTokensForModel } from "@koed-labs/core";
import {
  reviewPrompt,
  type PreferenceDigest,
  type planPreferenceReview,
  type ReviewLead
} from "@koed-labs/core/recommendations";
import {
  recommendationReviewPolicy as policy,
  type RecommendationResult,
  type ReviewPacket,
  type RuntimeReviewInput
} from "@koed-labs/shared";

export async function settleReviewUsage(
  client: pg.PoolClient,
  owner: string,
  input: Extract<RuntimeReviewInput, { action: "settle" }>
) {
  const result = await client.query(
    `update recommendation_usage set settled=true,tokens=$3
 where owner_user_id=$1 and attempt=$2 and not settled returning started`,
    [owner, input.fence, input.tokens]
  );
  return result.rowCount === 1;
}

export async function handlePreferenceReview(
  client: pg.PoolClient,
  ctx: {
    ownerUserId: string;
    projectId: string;
    now: Date;
    run: string;
    generation: string;
    selection: string;
    plan: ReturnType<typeof planPreferenceReview>;
    digest: PreferenceDigest;
    revision: (x: ReviewLead) => string;
    inventory: string[];
    readText: (x: ReviewLead) => Promise<string | undefined>;
    persist: (rows: ReviewLead[]) => Promise<void>;
  },
  input: RuntimeReviewInput | { action: "previewReview" }
): Promise<RecommendationResult | ReviewPacket> {
  const { ownerUserId, projectId, now, plan, digest } = ctx;
  const scope = { ownerUserId, projectId };
  const stale = { ...scope, state: "stale" as const };
  const preview = input.action === "previewReview";
  const expiresAt = preview
    ? new Date(now.getTime() + 5 * 60000).toISOString()
    : input.expiresAt;
  if (Date.parse(expiresAt) <= now.getTime() && !preview) return stale;
  const texts = [];
  for (const row of plan.packet) {
    const body = await ctx.readText(row);
    if (!body) return stale;
    texts.push(body);
  }
  const prompt = texts.length ? reviewPrompt(plan.packet, texts) : "";
  const fence = digest(
    "review-confirm",
    JSON.stringify(policy),
    projectId,
    ctx.selection,
    ctx.run,
    ctx.generation,
    expiresAt,
    digest("inventory", JSON.stringify(ctx.inventory.sort())),
    prompt,
    ...plan.packet.map(ctx.revision)
  );
  if (!preview && input.fence !== fence) return stale;
  if (input.action === "settle") {
    if (
      !input.tokens ||
      !input.votes ||
      input.votes.length !== plan.packet.length
    )
      return stale;
    const scopeId = digest("project", projectId);
    for (const [i, x] of plan.packet.entries()) {
      (x.decisions ??= {})[scopeId] = {
        revision: ctx.revision(x),
        inventory: plan.inventories.get(x.rule)!,
        vote: input.votes[i]!
      };
    }
    await ctx.persist(plan.packet);
    return { ...scope, state: "receipt", tokens: input.tokens, accepted: true };
  }
  const usage = await client.query<{
    tokens: string | null;
    settled: boolean;
    started: Date;
  }>(
    "select tokens,settled,started from recommendation_usage where owner_user_id=$1 and started>now()-interval '30 days'",
    [ownerUserId]
  );
  const callsLeft = Math.max(0, policy.maxCalls - usage.rows.length);
  const tokensLeft = Math.max(
    0,
    policy.tokens -
      usage.rows.reduce(
        (s, x) =>
          s + (x.tokens === null ? policy.reservation : Number(x.tokens)),
        0
      )
  );
  const estimated = prompt
    ? countTokensForModel(prompt, { encoding: "o200k_base" })
    : null;
  // Conservative input estimate includes client context observed during calibration.
  // This is an admission reserve, not a provider-enforced output ceiling.
  const estimatedInput = estimated ? estimated.tokens + 9000 : 0;
  const reason = !prompt
    ? "empty"
    : usage.rows.some(
          (x) => !x.settled && now.getTime() - x.started.getTime() < 180000
        )
      ? "pending"
      : usage.rows.some(
            (x) => x.tokens === null || Number(x.tokens) > policy.reservation
          )
        ? "unknown"
        : !callsLeft || tokensLeft < policy.reservation
          ? "budget"
          : prompt.length > 32000 ||
              estimated?.tokenizer !== "js-tiktoken" ||
              estimatedInput > 14000
            ? "oversize"
            : "ready";
  if (preview)
    return {
      ...scope,
      state: "preview",
      groups: plan.groups,
      requests: texts.length,
      cached: plan.cached,
      estimatedInput,
      reason,
      expiresAt,
      fence,
      tokensLeft,
      callsLeft
    };
  if (reason !== "ready") return stale;
  await client.query(
    "delete from recommendation_usage where owner_user_id=$1 and started<=now()-interval '30 days'",
    [ownerUserId]
  );
  const claim = await client.query(
    "insert into recommendation_usage(owner_user_id,attempt) values($1,$2) on conflict do nothing",
    [ownerUserId, fence]
  );
  if (!claim.rowCount) return stale;
  return { ...scope, state: "packet", prompt, fence, count: texts.length };
}
