// Read-only, in-task subscription status. Never print account or credential data.
import { spawn } from "node:child_process";
import process from "node:process";
import { setTimeout, clearTimeout } from "node:timers";
import { Buffer } from "node:buffer";
import console from "node:console";

const env = { ...process.env };
delete env.OPENAI_API_KEY;
const child = spawn(
  "/usr/local/bin/codex",
  ["app-server", "--listen", "stdio://"],
  {
    env,
    stdio: ["pipe", "pipe", "ignore"]
  }
);
let pending = "";
let finished = false;
let outcome = { quotaAvailable: false, reason: "unavailable" };
let escalation;
const timer = setTimeout(
  () => finish({ quotaAvailable: false, reason: "timeout" }),
  10000
);
function finish(result) {
  if (finished) return;
  finished = true;
  outcome = result;
  clearTimeout(timer);
  child.stdin.end();
  child.kill("SIGTERM");
  escalation = setTimeout(() => child.kill("SIGKILL"), 250);
}
function send(id, method, params) {
  child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
}
function snapshot(value) {
  if (!value || typeof value !== "object") return null;
  const result = {};
  if (
    typeof value.limitId === "string" &&
    /^[a-zA-Z0-9_.-]{1,80}$/.test(value.limitId)
  )
    result.limitId = value.limitId;
  if (value.spendControlReached === true) result.spendControlReached = true;
  if (
    [
      "rate_limit_reached",
      "workspace_owner_credits_depleted",
      "workspace_member_credits_depleted",
      "workspace_owner_usage_limit_reached",
      "workspace_member_usage_limit_reached"
    ].includes(value.rateLimitReachedType)
  )
    result.rateLimitReachedType = value.rateLimitReachedType;
  for (const key of ["primary", "secondary"]) {
    const window = value[key];
    if (!window || typeof window !== "object") continue;
    result[key] = Object.fromEntries(
      ["usedPercent", "resetsAt", "windowDurationMins"].map((name) => [
        name,
        typeof window[name] === "number" &&
        Number.isFinite(window[name]) &&
        window[name] >= 0
          ? window[name]
          : null
      ])
    );
  }
  return result;
}
child.stdin.on("error", () =>
  finish({ quotaAvailable: false, reason: "unavailable" })
);
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  if (finished) return;
  pending += chunk;
  if (Buffer.byteLength(pending) > 262144)
    return finish({ quotaAvailable: false, reason: "oversized" });
  let end;
  while ((end = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return finish({ quotaAvailable: false, reason: "invalid" });
    }
    if (!event || typeof event !== "object" || event.error)
      return finish({ quotaAvailable: false, reason: "unavailable" });
    if (event.id === 1) {
      child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
      send(2, "account/read", { refreshToken: false });
    } else if (event.id === 2) {
      if (event.result?.account?.type !== "chatgpt")
        return finish({ quotaAvailable: false, reason: "not_subscription" });
      send(3, "account/rateLimits/read", {});
    } else if (event.id === 3) {
      const result = event.result ?? {};
      const snapshots = result.rateLimitsByLimitId;
      const rateLimitsByLimitId = {};
      if (snapshots && typeof snapshots === "object") {
        let index = 0;
        for (const value of Object.values(snapshots)) {
          if (index >= 100) break;
          const sanitized = snapshot(value);
          if (sanitized) rateLimitsByLimitId[String(index++)] = sanitized;
        }
      }
      return finish({
        quotaAvailable: true,
        rateLimits: snapshot(result.rateLimits),
        rateLimitsByLimitId
      });
    }
  }
});
let published = false;
function closed() {
  if (published) return;
  published = true;
  clearTimeout(timer);
  clearTimeout(escalation);
  console.log(JSON.stringify(outcome));
}
child.once("error", closed);
child.once("close", closed);
send(1, "initialize", {
  clientInfo: { name: "koed-benchmark-quota-status", version: "0.1.0" },
  capabilities: {}
});
