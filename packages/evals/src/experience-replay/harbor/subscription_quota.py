"""Positive, credential-free quota evidence from supported native CLI events."""

from __future__ import annotations

import json
import math
import re
from datetime import UTC, datetime
from typing import Any


def _number(value: Any) -> int | float | None:
    try:
        return (
            value
            if type(value) in (int, float) and math.isfinite(value) and value >= 0
            else None
        )
    except OverflowError:
        return None


def _reset(value: Any) -> int | None:
    return value if type(value) is int and 0 < value <= 8640000000000 else None


def parse_quota_event(
    provider: str, event: Any, observed_at: str | None = None
) -> list[dict[str, Any]]:
    if not isinstance(event, dict):
        return []
    base = dict(
        provider=provider,
        scope=None,
        usedPercent=None,
        resetsAt=None,
        windowMinutes=None,
        observedAt=observed_at or datetime.now(UTC).isoformat(),
    )
    if provider == "claude" and event.get("type") == "rate_limit_event":
        info = event.get("rate_limit_info")
        if not isinstance(info, dict) or info.get("status") not in (
            "allowed",
            "allowed_warning",
            "rejected",
        ):
            return []
        scope = info.get("rateLimitType")
        if scope not in (
            "five_hour",
            "seven_day",
            "seven_day_opus",
            "seven_day_sonnet",
            "seven_day_overage_included",
            "overage",
        ):
            scope = None
        used = _number(info.get("utilization"))
        return [
            {
                **base,
                "source": "claude_rate_limit_event",
                "kind": "subscription_exhausted"
                if info["status"] == "rejected"
                else "subscription_window",
                "scope": scope,
                "status": {
                    "allowed": "available",
                    "allowed_warning": "warning",
                    "rejected": "exhausted",
                }[info["status"]],
                "usedPercent": _number(used * 100) if used is not None else None,
                "resetsAt": _reset(info.get("resetsAt")),
                "windowMinutes": 300
                if scope == "five_hour"
                else 10080
                if scope and scope.startswith("seven_day")
                else None,
            }
        ]
    if provider == "codex":
        payload = (
            event.get("params")
            if event.get("method") == "account/rateLimits/updated"
            else event.get("result", event)
        )
        payload = payload if isinstance(payload, dict) else {}
        snapshots = payload.get("rateLimitsByLimitId")
        entries = (
            list(snapshots.values())
            if isinstance(snapshots, dict) and snapshots
            else [payload.get("rateLimits")]
        )
        signals = []
        for snapshot in entries:
            if not isinstance(snapshot, dict):
                continue
            snapshot_start = len(signals)
            alias = snapshot.get("limitId")
            alias = (
                alias
                if isinstance(alias, str)
                and re.fullmatch(r"[a-zA-Z0-9_.-]{1,80}", alias)
                else None
            )
            for name in ("primary", "secondary"):
                window = snapshot.get(name)
                if (
                    not isinstance(window, dict)
                    or (used := _number(window.get("usedPercent"))) is None
                ):
                    continue
                signals.append(
                    {
                        **base,
                        "source": "codex_account_rate_limits",
                        "kind": "subscription_window",
                        "scope": f"{alias}:{name}" if alias else name,
                        "status": "exhausted" if used >= 100 else "available",
                        "usedPercent": used,
                        "resetsAt": _reset(window.get("resetsAt")),
                        "windowMinutes": _number(window.get("windowDurationMins")),
                    }
                )
            if (
                snapshot.get("spendControlReached") is True
                or snapshot.get("rateLimitReachedType")
                in (
                    "rate_limit_reached",
                    "workspace_owner_credits_depleted",
                    "workspace_member_credits_depleted",
                    "workspace_owner_usage_limit_reached",
                    "workspace_member_usage_limit_reached",
                )
                and (
                    snapshot.get("rateLimitReachedType") != "rate_limit_reached"
                    or not any(
                        item["status"] == "exhausted"
                        for item in signals[snapshot_start:]
                    )
                )
            ):
                signals.append(
                    {
                        **base,
                        "source": "codex_account_rate_limits",
                        "kind": "subscription_exhausted",
                        "scope": alias,
                        "status": "exhausted",
                    }
                )
        if signals:
            return signals
    if (
        event.get("type") not in ("error", "turn.failed", "result", "assistant")
        and event.get("method") != "error"
    ):
        return []
    params = event.get("params")
    error = event.get(
        "error", params.get("error") if isinstance(params, dict) else None
    )
    details = error if isinstance(error, dict) else {}
    typed = (
        error
        if isinstance(error, str)
        else details.get("codexErrorInfo", details.get("type"))
    )
    texts = [event.get("message"), details.get("message")]
    if event.get("type") == "result" and event.get("is_error"):
        texts.append(event.get("result"))
        if isinstance(event.get("errors"), list):
            texts.extend(event["errors"])
    text = "\n".join(value for value in texts if isinstance(value, str))
    kind = None
    if typed in ("authentication_failed", "oauth_org_not_allowed") or re.search(
        r"authentication failed|unauthorized|invalid (?:api key|authentication)|token (?:expired|revoked)",
        text,
        re.I,
    ):
        kind = "authentication_error"
    elif typed == "billing_error":
        kind = "billing_error"
    elif (
        typed == "usageLimitExceeded"
        or "CODEX_SUBSCRIPTION_EXHAUSTED" in text
        or re.search(
            r"you(?:'|’)ve hit your usage limit|usage limit (?:has been )?(?:reached|exceeded)|weekly (?:usage )?limit (?:reached|exceeded)",
            text,
            re.I,
        )
    ):
        kind = "subscription_exhausted"
    elif typed == "rate_limit" or re.search(
        r"\b429\b|rate limit|too many requests", text, re.I
    ):
        kind = "transient_rate_limit"
    return (
        [
            {
                **base,
                "source": "native_error",
                "kind": kind,
                "status": "exhausted"
                if kind == "subscription_exhausted"
                else "unknown",
            }
        ]
        if kind
        else []
    )


class QuotaStream:
    """Bounded JSONL decoder; publish each sanitized signal before native failure."""

    def __init__(self, provider: str, publish: Any):
        self.provider = provider
        self.publish = publish
        self.pending = ""
        self.dropping = False

    def feed(self, text: str) -> None:
        for index, chunk in enumerate(text.split("\n")):
            if index:
                if not self.dropping:
                    try:
                        for signal in parse_quota_event(
                            self.provider, json.loads(self.pending)
                        ):
                            self.publish(signal)
                    except (json.JSONDecodeError, ValueError):
                        pass
                self.pending = ""
                self.dropping = False
            if not self.dropping:
                self.pending += chunk
                if len(self.pending) > 262144:
                    self.pending = ""
                    self.dropping = True
