import { randomInt } from "node:crypto";
import { reviewText } from "../../packages/core/dist/recommendations/review.js";

const normal = (text) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\d+/g, "0")
    .trim();
const distinct = (rows, key) => new Set(rows.map((x) => x[key])).size;
export function qualifies(rows) {
  return (
    distinct(rows, "conversation") >= 4 &&
    distinct(rows, "day") >= 3 &&
    new Set(rows.map((x) => normal(x.text))).size >= 3
  );
}
// Group by recurring pairs of content words, independent of the pilot vocabulary.
// One representative per Conversation per pair before filling from another pair.
const common = new Set(
  "please could would should make want your this that with have from when what where into then about these those also just doing each work they there will some using only before after more take like need than does done thanks okay continue next approved item".split(
    " "
  )
);
export function broadSample(rows, limit = 72) {
  const buckets = new Map();
  for (const row of rows) {
    if (row.text.length < 36 || row.text.length > 480) continue;
    const words = [
      ...new Set(
        normal(row.text)
          .split(" ")
          .filter((w) => w.length >= 4 && !common.has(w))
      )
    ].slice(0, 18);
    for (const [i, a] of words.entries())
      for (const b of words.slice(i + 1, i + 4)) {
        const key = [a, b].sort().join(" ");
        if (!buckets.has(key)) buckets.set(key, new Map());
        buckets.get(key).set(row.conversation, row);
      }
  }
  const groups = [...buckets.entries()]
    .filter(([, v]) => v.size >= 4 && qualifies([...v.values()]))
    .sort(([a, x], [b, y]) => y.size - x.size || a.localeCompare(b));
  const out = new Map();
  let size = 0;
  for (const [, bucket] of groups) {
    const examples = [...bucket.values()]
      .sort((a, b) => b.day - a.day || a.occurrence.localeCompare(b.occurrence))
      .slice(0, 7);
    const fresh = examples.filter((x) => !out.has(x.occurrence));
    const chars = fresh.reduce((s, x) => s + x.text.length, 0);
    if (
      fresh.length < 2 ||
      out.size + fresh.length > limit ||
      size + chars > 14500
    )
      continue;
    for (const x of fresh) out.set(x.occurrence, x);
    size += chars;
  }
  return [...out.values()];
}
export function broadCandidates(result, sample) {
  if (!Array.isArray(result?.candidates) || result.candidates.length > 10)
    throw Error("Invalid discovery result");
  const cards = [];
  for (const item of result.candidates) {
    if (
      !Array.isArray(item?.support) ||
      item.opposed !== false ||
      typeof item.proposal !== "string"
    )
      continue;
    const proposal = item.proposal.trim();
    const title = item.title?.trim();
    if (!title || !/^[\p{L}][\p{L} -]{1,54}$/u.test(title)) continue;
    if (
      !/^[\p{L}][\p{L} ,.’'()-]{17,199}$/u.test(proposal) ||
      reviewText(proposal) !== proposal
    )
      continue;
    if (
      item.support.some(
        (n) => !Number.isSafeInteger(n) || n < 1 || n > sample.length
      )
    )
      continue;
    const evidence = [...new Set(item.support)].map((n) => sample[n - 1]);
    if (!qualifies(evidence)) continue;
    cards.push({
      title,
      proposal,
      conversations: distinct(evidence, "conversation"),
      support: evidence.map((x) => x.occurrence)
    });
  }
  return cards;
}
export function shuffle(items) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
export function deduplicate(items) {
  const combined = [];
  for (const item of items) {
    const same = combined.find((x) => {
      if (
        normal(x.proposal) === normal(item.proposal) &&
        normal(x.title) === normal(item.title)
      )
        return true;
      if (
        x.methods.some((m) => item.methods.includes(m)) ||
        x.project !== item.project ||
        !x.support?.length ||
        !item.support?.length
      )
        return false;
      const shared = item.support.filter((id) => x.support.includes(id)).length;
      return (
        shared >= 3 &&
        shared / Math.min(x.support.length, item.support.length) >= 0.75
      );
    });
    if (same) {
      same.methods = [...new Set([...same.methods, ...item.methods])];
    } else combined.push({ ...item });
  }
  return shuffle(
    combined.map(({ title, proposal, methods, conversations }) => ({
      title,
      proposal,
      methods,
      conversations
    }))
  );
}
export const ratings = [
  "Very useful",
  "Useful with minor changes",
  "Already covered",
  "Irrelevant",
  "Incorrect"
];
export function aggregate(cards, usage) {
  const methods = {};
  const statuses = new Set([
    "not run",
    "complete",
    "declined",
    "ready",
    "insufficient evidence",
    "withheld",
    "pending",
    "budget",
    "oversize",
    "unknown",
    "rejected",
    "unavailable"
  ]);
  for (const key of ["local", "hybrid", "discovery"]) {
    const selected = cards.filter((x) => x.methods.includes(key));
    const { calls, tokens, status } = usage[key];
    if (
      ![0, 1].includes(calls) ||
      !(tokens === null || (Number.isSafeInteger(tokens) && tokens >= 0)) ||
      !statuses.has(status)
    )
      throw Error("Invalid aggregate metrics");
    const rated = selected.filter(
      (x) => Number.isInteger(x.rating) && ratings[x.rating]
    );
    methods[key] = {
      candidates: selected.length,
      rated: rated.length,
      ratings: Object.fromEntries(
        ratings.map((label, i) => [
          label,
          rated.filter((x) => x.rating === i).length
        ])
      ),
      comfortable: rated.filter((x) => x.comfortable === true).length,
      uncomfortable: rated.filter((x) => x.comfortable === false).length,
      matchedBaseline: rated.filter((x) => x.baseline === true).length,
      calls,
      tokens,
      status
    };
  }
  return { version: 1, uniqueCards: cards.length, methods };
}
