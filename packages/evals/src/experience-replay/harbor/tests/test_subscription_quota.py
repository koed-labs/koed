from __future__ import annotations

import asyncio
import contextlib
import json
from types import SimpleNamespace

import pytest
import runner
from harbor.agents.installed.base import NonZeroAgentExitCodeError
from subscription_quota import QuotaStream, parse_quota_event


def test_claude_weekly_rejection_is_sanitized_and_preserves_unknown_reset():
    signals = parse_quota_event(
        "claude",
        {
            "type": "rate_limit_event",
            "session_id": "private",
            "rate_limit_info": {
                "status": "rejected",
                "rateLimitType": "seven_day_sonnet",
                "utilization": 1,
                "oauth_token": "private",
            },
        },
        "2026-10-26T12:00:00Z",
    )
    assert signals[0]["status"] == "exhausted"
    assert signals[0]["kind"] == "subscription_exhausted"
    assert signals[0]["scope"] == "seven_day_sonnet"
    assert signals[0]["usedPercent"] == 100
    assert signals[0]["windowMinutes"] == 10080
    assert signals[0]["resetsAt"] is None
    assert "private" not in json.dumps(signals)


@pytest.mark.parametrize("provider", ["codex", "claude"])
def test_auth_throttling_and_exhaustion_are_distinct(provider):
    assert (
        parse_quota_event(
            provider, {"type": "error", "message": "429 too many requests"}
        )[0]["kind"]
        == "transient_rate_limit"
    )
    assert (
        parse_quota_event(
            provider, {"type": "error", "message": "token expired, usage limit reached"}
        )[0]["kind"]
        == "authentication_error"
    )
    signal = parse_quota_event(
        provider,
        {"type": "error", "message": "You've hit your usage limit. Try tomorrow."},
    )[0]
    assert signal["kind"] == "subscription_exhausted"
    assert signal["resetsAt"] is None
    assert (
        parse_quota_event(
            provider,
            {
                "type": "assistant",
                "message": {"content": [{"text": "usage limit reached"}]},
            },
        )
        == []
    )


def test_codex_structured_windows_and_sparse_updates():
    signals = parse_quota_event(
        "codex",
        {
            "method": "account/rateLimits/updated",
            "params": {
                "rateLimits": {
                    "limitId": "codex",
                    "primary": {
                        "usedPercent": 50,
                        "resetsAt": 1793000000,
                        "windowDurationMins": 300,
                    },
                    "secondary": {
                        "usedPercent": 100,
                        "resetsAt": 1793500000,
                        "windowDurationMins": 10080,
                    },
                    "credentials": "private",
                }
            },
        },
    )
    assert len(signals) == 2
    assert signals[1]["scope"] == "codex:secondary"
    assert signals[1]["resetsAt"] == 1793500000
    assert "private" not in json.dumps(signals)
    assert (
        parse_quota_event("codex", {"result": {"rateLimits": {"primary": None}}}) == []
    )


def test_stream_handles_split_json_and_recovers_after_oversized_non_evidence():
    signals = []
    stream = QuotaStream("claude", signals.append)
    event = json.dumps(
        {
            "type": "rate_limit_event",
            "rate_limit_info": {"status": "rejected", "resetsAt": 1793500000},
        }
    )
    stream.feed("x" * 262145 + "\ninvalid\n" + event[:15])
    assert signals == []
    stream.feed(event[15:] + "\n")
    assert len(signals) == 1
    assert signals[0]["resetsAt"] == 1793500000


def test_native_failure_publishes_quota_before_exception(monkeypatch):
    callbacks = []
    evidence = []

    @contextlib.contextmanager
    def scope(callback):
        callbacks.append(callback)
        try:
            yield
        finally:
            callbacks.pop()

    async def execute(agent, environment, command, **kwargs):
        await callbacks[-1](
            json.dumps(
                {
                    "type": "rate_limit_event",
                    "rate_limit_info": {"status": "rejected", "resetsAt": 1793500000},
                }
            )
            + "\n",
            "stdout",
        )
        assert evidence[0]["status"] == "exhausted"
        raise RuntimeError("native exited")

    monkeypatch.setattr(runner.ClaudeCode, "exec_as_agent", execute)
    environment = SimpleNamespace(scoped_output_callback=scope)
    with runner._capture_subscription_quota("claude", evidence.append):
        with pytest.raises(RuntimeError, match="native exited"):
            asyncio.run(
                runner.ClaudeCode.exec_as_agent(
                    object(),
                    environment,
                    "claude --verbose --output-format=stream-json --print",
                )
            )
    assert len(evidence) == 1


def test_codex_status_precedes_task_and_blocks_known_exhaustion(monkeypatch):
    evidence = []
    calls = []

    async def execute(agent, environment, command, **kwargs):
        calls.append(command)
        assert "account/rateLimits/read" in command
        assert kwargs["env"] == {"CODEX_HOME": "/task/native-grant"}
        return SimpleNamespace(
            return_code=0,
            stdout=json.dumps(
                {
                    "quotaAvailable": True,
                    "rateLimits": {
                        "limitId": "codex",
                        "primary": {"usedPercent": 100, "resetsAt": 1793500000},
                    },
                }
            ),
        )

    monkeypatch.setattr(runner.Codex, "exec_as_agent", execute)
    with runner._capture_subscription_quota("codex", evidence.append):
        with pytest.raises(runner.ContractError, match="CODEX_SUBSCRIPTION_EXHAUSTED"):
            asyncio.run(
                runner.Codex.exec_as_agent(
                    object(),
                    object(),
                    "codex exec --json",
                    env={"CODEX_HOME": "/task/native-grant"},
                )
            )
    assert len(calls) == 1
    assert evidence[0]["resetsAt"] == 1793500000
    assert evidence[1]["kind"] == "subscription_exhausted"
    assert evidence[1]["resetsAt"] == 1793500000


@pytest.mark.parametrize("required", [True, False])
def test_unavailable_status_is_explicit_and_optionally_required(monkeypatch, required):
    calls = []
    visibility = []

    async def execute(agent, environment, command, **kwargs):
        calls.append(command)
        return SimpleNamespace(
            return_code=0, stdout='{"quotaAvailable":false}' if len(calls) == 1 else ""
        )

    monkeypatch.setattr(runner.Codex, "exec_as_agent", execute)
    with runner._capture_subscription_quota(
        "codex",
        lambda signal: None,
        require_visibility=required,
        publish_visibility=visibility.append,
    ):
        if required:
            with pytest.raises(
                runner.ContractError, match="CODEX_SUBSCRIPTION_STATUS_UNAVAILABLE"
            ):
                asyncio.run(
                    runner.Codex.exec_as_agent(object(), object(), "codex exec --json")
                )
        else:
            asyncio.run(
                runner.Codex.exec_as_agent(object(), object(), "codex exec --json")
            )
    assert visibility == ["unavailable"]
    assert len(calls) == (1 if required else 2)


@pytest.mark.parametrize("required", [False, True])
@pytest.mark.parametrize(
    "failure,category",
    [
        (NonZeroAgentExitCodeError("private grant; node missing"), "nonzero_exit"),
        (TimeoutError("private grant; status timed out"), "timeout"),
        (RuntimeError("private grant; unavailable runtime"), "internal"),
    ],
)
def test_optional_probe_exception_does_not_prevent_native_execution(
    monkeypatch, required, failure, category
):
    calls = []
    visibility = []
    diagnostics = []
    native_result = SimpleNamespace(return_code=0, stdout="")

    async def execute(agent, environment, command, **kwargs):
        calls.append(command)
        if "node --input-type=module" in command:
            raise failure
        assert command == "codex exec --json"
        return native_result

    monkeypatch.setattr(runner.Codex, "exec_as_agent", execute)
    with runner._capture_subscription_quota(
        "codex",
        lambda signal: None,
        require_visibility=required,
        publish_visibility=visibility.append,
        publish_probe_diagnostic=diagnostics.append,
    ):
        if required:
            with pytest.raises(
                runner.ContractError, match="CODEX_SUBSCRIPTION_STATUS_UNAVAILABLE"
            ):
                asyncio.run(
                    runner.Codex.exec_as_agent(object(), object(), "codex exec --json")
                )
        else:
            assert (
                asyncio.run(
                    runner.Codex.exec_as_agent(object(), object(), "codex exec --json")
                )
                is native_result
            )
    assert len(calls) == (1 if required else 2)
    assert calls.count("codex exec --json") == (0 if required else 1)
    assert visibility == ["unavailable"]
    assert diagnostics == [
        {"code": "CODEX_QUOTA_PROBE_UNAVAILABLE", "exception_kind": category}
    ]
    assert "private" not in json.dumps(diagnostics)


@pytest.mark.parametrize(
    "failure",
    [
        asyncio.CancelledError(),
        runner.ContractError("CODEX_STREAM_CLEANUP_UNCONFIRMED"),
        ExceptionGroup(
            "private", [runner.ContractError("CODEX_CREDENTIAL_SNAPSHOT_UNAVAILABLE")]
        ),
    ],
)
def test_probe_cancellation_and_security_contracts_remain_fatal(monkeypatch, failure):
    calls = []
    diagnostics = []

    async def execute(agent, environment, command, **kwargs):
        calls.append(command)
        raise failure

    monkeypatch.setattr(runner.Codex, "exec_as_agent", execute)
    with runner._capture_subscription_quota(
        "codex", lambda signal: None, publish_probe_diagnostic=diagnostics.append
    ):
        with pytest.raises(type(failure)):
            asyncio.run(
                runner.Codex.exec_as_agent(object(), object(), "codex exec --json")
            )
    assert len(calls) == 1
    assert diagnostics == []


def test_probe_exception_retains_durable_positive_unavailability(monkeypatch, tmp_path):
    calls = []

    async def execute(agent, environment, command, **kwargs):
        calls.append(command)
        if "node --input-type=module" in command:
            raise NonZeroAgentExitCodeError("private authority: node missing")
        return SimpleNamespace(return_code=0, stdout="")

    async def execute_request(request, private_jobs_root, diagnostics):
        await runner.Codex.exec_as_agent(object(), object(), "codex exec --json")
        return {"completed": True}

    monkeypatch.setattr(runner.Codex, "exec_as_agent", execute)
    monkeypatch.setattr(runner, "_execute_request", execute_request)
    result = asyncio.run(
        runner._run_request(
            {
                "run_root": str(tmp_path),
                "freeze_manifest_path": "freeze.json",
                "task_name": "terminal-bench/fixture",
                "harness": "codex",
            }
        )
    )
    assert result["completed"] is True
    assert calls.count("codex exec --json") == 1
    evidence = json.loads((tmp_path / "freeze.json.quota.json").read_text())
    assert evidence["signals"] == []
    assert evidence["visibility"] == {"codex": "unavailable"}
    assert evidence["probe_diagnostics"] == {
        "codex": {
            "code": "CODEX_QUOTA_PROBE_UNAVAILABLE",
            "exception_kind": "nonzero_exit",
        }
    }
    assert "private" not in json.dumps(evidence)


@pytest.mark.parametrize(
    "image_user,supported",
    [
        ("", True),
        ("root", True),
        ("0", True),
        ("0:0", True),
        ("nobody", False),
        ("65534:65534", False),
        ("1000", False),
    ],
)
def test_authority_lane_checks_inherited_image_user_before_agent_setup(
    monkeypatch, tmp_path, image_user, supported
):
    image_id = "sha256:" + "a" * 64
    digest = "sha256:" + "b" * 64
    reference = "registry.example/task@" + digest
    container_id = "c" * 64
    authority = tmp_path / "private-authority.json"
    environment = SimpleNamespace(_koed_codex_auth_authority=authority)
    calls = []

    async def compose(command, **kwargs):
        return SimpleNamespace(return_code=0, stdout=container_id)

    monkeypatch.setattr(runner.shutil, "which", lambda name: "/usr/bin/docker")
    monkeypatch.setattr(
        runner,
        "_docker_inspect",
        lambda *args: {
            "Id": image_id,
            "RepoDigests": [reference],
            "Config": {"User": image_user},
        },
    )
    monkeypatch.setattr(
        runner.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(
            returncode=0,
            stdout=json.dumps(
                {
                    "image_id": image_id,
                    "running": True,
                    "mounts": [
                        {
                            "Type": "bind",
                            "Source": str(authority),
                            "Destination": "/run/koed-benchmark-auth/codex.json",
                            "RW": True,
                        }
                    ],
                }
            ),
        ),
    )

    async def start():
        await runner._attest_published_running_main(environment, compose, reference)
        calls.append("agent-setup")

    if supported:
        asyncio.run(start())
        assert calls == ["agent-setup"]
    else:
        with pytest.raises(
            runner.ContractError, match="CODEX_AUTH_AUTHORITY_IMAGE_USER_UNSUPPORTED"
        ):
            asyncio.run(start())
        assert calls == []
        diagnostics = runner.RunDiagnostics(
            tmp_path / "failure.json", tmp_path / "metadata.json", "task"
        )
        assert (
            diagnostics.failure(
                runner.ContractError("CODEX_AUTH_AUTHORITY_IMAGE_USER_UNSUPPORTED")
            )
            == "CODEX_AUTH_AUTHORITY_IMAGE_USER_UNSUPPORTED"
        )
