from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
import runner


URL = "http://172.30.1.2:4567"
IMAGE = "sha256:" + "a" * 64
SECRET = "private-token /home/private task reasoning"


def environment() -> SimpleNamespace:
    return SimpleNamespace(
        task_env_config=SimpleNamespace(docker_image="fixture/image@" + IMAGE),
        network_policy=SimpleNamespace(network_mode=SimpleNamespace(value="public")),
        cwd="/home/private",
        token=SECRET,
    )


def diagnostics(tmp_path: Path) -> runner.RunDiagnostics:
    tmp_path.chmod(0o700)
    return runner.RunDiagnostics(
        tmp_path / "failure.json",
        tmp_path / "attempt.native-metadata.json",
        "terminal-bench/fixture",
    )


def observe(
    diagnostic: runner.RunDiagnostics,
    *,
    stdout: str = '{"status":"ready","bash":true,"timeout":true}',
    return_code: int = 0,
    error: BaseException | None = None,
) -> None:
    async def execute(_environment: object, *, command: str) -> SimpleNamespace:
        assert "/dev/tcp/172.30.1.2/4567" in command
        assert "SECONDS + 30" in command
        assert "timeout 2 bash" in command
        assert "sleep 0.25" in command
        if error is not None:
            raise error
        return SimpleNamespace(return_code=return_code, stdout=stdout, stderr=SECRET)

    async def run() -> None:
        token = runner._MCP_READINESS_OBSERVER.set(diagnostic.capture_readiness)
        try:
            await runner._await_mcp_bridge(
                SimpleNamespace(exec_as_agent=execute), environment(), URL
            )
        finally:
            runner._MCP_READINESS_OBSERVER.reset(token)

    asyncio.run(run())


def test_ready_receipt_has_exact_allowlisted_private_fields(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(runner, "time", SimpleNamespace(monotonic=lambda: 1.0))
    diagnostic = diagnostics(tmp_path)
    observe(diagnostic)
    assert json.loads(diagnostic.readiness_path.read_text()) == {
        "schema_version": "koed-harbor-mcp-readiness-v1",
        "checks": [
            {
                "phase": "mcp_readiness",
                "code": "MCP_BRIDGE_READY",
                "elapsed_ms": 0,
                "execution_return_code": 0,
                "tools": {"bash": True, "timeout": True},
                "endpoint_sha256": hashlib.sha256(URL.encode()).hexdigest(),
                "image_sha256": IMAGE,
                "network_mode": "public",
            }
        ],
    }
    assert diagnostic.readiness_path.stat().st_mode & 0o777 == 0o600


@pytest.mark.parametrize(
    ("status", "bash", "timeout", "code"),
    [
        ("tools_unavailable", False, True, "MCP_BRIDGE_READINESS_TOOLS_UNAVAILABLE"),
        ("tools_unavailable", True, False, "MCP_BRIDGE_READINESS_TOOLS_UNAVAILABLE"),
        ("tcp_timeout", True, True, "MCP_BRIDGE_READINESS_TCP_TIMEOUT"),
    ],
)
def test_expected_readiness_failures_keep_specific_public_code(
    tmp_path: Path, status: str, bash: bool, timeout: bool, code: str
) -> None:
    diagnostic = diagnostics(tmp_path)
    with pytest.raises(runner.ContractError, match=f"^{code}$"):
        observe(
            diagnostic,
            stdout=json.dumps({"status": status, "bash": bash, "timeout": timeout}),
        )
    assert diagnostic.failure(RuntimeError(SECRET)) == code
    failure = json.loads(diagnostic.failure_path.read_text())
    assert failure["code"] == code
    assert failure["stage"] == "agent"
    serialized = (
        diagnostic.readiness_path.read_text() + diagnostic.failure_path.read_text()
    )
    assert SECRET not in serialized
    assert URL not in serialized


@pytest.mark.parametrize(
    ("error", "code", "expected_type"),
    [
        (
            runner.NonZeroAgentExitCodeError(SECRET),
            "MCP_BRIDGE_READINESS_SHELL_FAILED",
            runner.ContractError,
        ),
        (OSError(SECRET), "MCP_BRIDGE_READINESS_EXEC_FAILED", runner.ContractError),
        (TimeoutError(SECRET), "MCP_BRIDGE_READINESS_EXEC_TIMEOUT", TimeoutError),
        (
            asyncio.CancelledError(SECRET),
            "MCP_BRIDGE_READINESS_CANCELLED",
            asyncio.CancelledError,
        ),
    ],
)
def test_execution_failure_and_cancellation_keep_typed_receipts(
    tmp_path: Path, error: BaseException, code: str, expected_type: type[BaseException]
) -> None:
    diagnostic = diagnostics(tmp_path)
    with pytest.raises(expected_type):
        observe(diagnostic, error=error)
    record = json.loads(diagnostic.readiness_path.read_text())["checks"][0]
    assert record["code"] == code
    assert record["tools"] is None
    assert record["execution_return_code"] is None
    assert SECRET not in diagnostic.readiness_path.read_text()


def test_nonzero_execution_result_is_a_shell_failure(tmp_path: Path) -> None:
    diagnostic = diagnostics(tmp_path)
    with pytest.raises(runner.ContractError, match="MCP_BRIDGE_READINESS_SHELL_FAILED"):
        observe(diagnostic, return_code=17)
    assert diagnostic.readiness_checks[0]["execution_return_code"] == 17


@pytest.mark.parametrize(
    "stdout",
    [
        SECRET,
        "x" * 513,
        "[]",
        '{"status":[],"bash":true,"timeout":true}',
        '{"status":"ready","bash":1,"timeout":true}',
        '{"status":"ready","bash":false,"timeout":true}',
        '{"status":"tools_unavailable","bash":true,"timeout":true}',
        '{"status":"ready","bash":true,"timeout":true,"token":"private"}',
        '{"status":"ready","status":"tcp_timeout","bash":true,"timeout":true}',
    ],
)
def test_malformed_status_fails_closed_without_retaining_payload(
    tmp_path: Path, stdout: str
) -> None:
    diagnostic = diagnostics(tmp_path)
    with pytest.raises(
        runner.ContractError, match="^MCP_BRIDGE_READINESS_RESPONSE_INVALID$"
    ):
        observe(diagnostic, stdout=stdout)
    assert (
        diagnostic.readiness_checks[0]["code"]
        == "MCP_BRIDGE_READINESS_RESPONSE_INVALID"
    )
    assert diagnostic.readiness_checks[0]["tools"] is None


def test_primary_readiness_failure_survives_diagnostic_cleanup_io_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    diagnostic = diagnostics(tmp_path)

    def fail(*_args: object, **_kwargs: object) -> None:
        raise OSError(SECRET)

    monkeypatch.setattr(runner, "_atomic_json", fail)
    with pytest.raises(
        runner.ContractError, match="^MCP_BRIDGE_READINESS_TCP_TIMEOUT$"
    ):
        observe(
            diagnostic, stdout='{"status":"tcp_timeout","bash":true,"timeout":true}'
        )
    assert diagnostic.readiness_failure_code == "MCP_BRIDGE_READINESS_TCP_TIMEOUT"
    cancellation = asyncio.CancelledError(SECRET)
    with pytest.raises(asyncio.CancelledError) as observed:
        observe(diagnostic, error=cancellation)
    assert observed.value is cancellation


def test_success_without_durable_diagnostics_stops_before_coding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    diagnostic = diagnostics(tmp_path)

    def fail(*_args: object, **_kwargs: object) -> None:
        raise OSError(SECRET)

    monkeypatch.setattr(runner, "_atomic_json", fail)
    with pytest.raises(
        runner.ContractError, match="^MCP_BRIDGE_READINESS_DIAGNOSTIC_FAILED$"
    ):
        observe(diagnostic)


def test_per_attempt_receipt_retention_is_bounded(tmp_path: Path) -> None:
    diagnostic = diagnostics(tmp_path)
    for _ in range(12):
        observe(diagnostic)
    assert len(json.loads(diagnostic.readiness_path.read_text())["checks"]) == 8
    assert diagnostic.readiness_path.stat().st_size < 8192


def test_request_observer_resets_and_isolated_concurrent_attempts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        runner,
        "_capture_subscription_quota",
        lambda *_args, **_kwargs: contextlib.nullcontext(),
    )
    entered = 0
    both_entered = asyncio.Event()

    async def execute(request: dict, _private: object, _diagnostic: object) -> dict:
        nonlocal entered
        entered += 1
        if entered == 2:
            both_entered.set()
        await both_entered.wait()

        async def status(_environment: object, *, command: str) -> SimpleNamespace:
            return SimpleNamespace(
                return_code=0, stdout='{"status":"ready","bash":true,"timeout":true}'
            )

        await runner._await_mcp_bridge(
            SimpleNamespace(exec_as_agent=status), environment(), request["url"]
        )
        return {"ready": True}

    monkeypatch.setattr(runner, "_execute_request", execute)

    async def run() -> None:
        def sentinel(record: dict) -> None:
            pass

        token = runner._MCP_READINESS_OBSERVER.set(sentinel)
        try:
            requests = []
            for name, url in [("one", URL), ("two", "http://172.30.1.3:5678")]:
                directory = tmp_path / name
                directory.mkdir(mode=0o700)
                requests.append(
                    {
                        "run_root": str(directory),
                        "freeze_manifest_path": "attempt.json",
                        "task_name": "terminal-bench/fixture",
                        "url": url,
                    }
                )
            results = await asyncio.gather(
                *(runner._run_request(request) for request in requests)
            )
            assert all(result["ready"] for result in results)
            assert runner._MCP_READINESS_OBSERVER.get() is sentinel
        finally:
            runner._MCP_READINESS_OBSERVER.reset(token)

    asyncio.run(run())
    records = [
        json.loads((tmp_path / name / "attempt.json.mcp-readiness.json").read_text())[
            "checks"
        ]
        for name in ["one", "two"]
    ]
    assert [len(items) for items in records] == [1, 1]
    assert records[0][0]["endpoint_sha256"] != records[1][0]["endpoint_sha256"]


def test_request_preserves_readiness_cause_after_cleanup_and_resets_observer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tmp_path.chmod(0o700)
    monkeypatch.setattr(
        runner,
        "_capture_subscription_quota",
        lambda *_args, **_kwargs: contextlib.nullcontext(),
    )

    async def execute(*_args: object) -> dict:
        async def status(_environment: object, *, command: str) -> SimpleNamespace:
            return SimpleNamespace(
                return_code=0,
                stdout='{"status":"tcp_timeout","bash":true,"timeout":true}',
            )

        try:
            await runner._await_mcp_bridge(
                SimpleNamespace(exec_as_agent=status), environment(), URL
            )
        finally:
            raise RuntimeError(SECRET)

    monkeypatch.setattr(runner, "_execute_request", execute)

    async def run() -> None:
        before = runner._MCP_READINESS_OBSERVER.get()
        with pytest.raises(
            runner.ContractError, match="^MCP_BRIDGE_READINESS_TCP_TIMEOUT$"
        ):
            await runner._run_request(
                {
                    "run_root": str(tmp_path),
                    "freeze_manifest_path": "attempt.json",
                    "task_name": "terminal-bench/fixture",
                }
            )
        assert runner._MCP_READINESS_OBSERVER.get() is before

    asyncio.run(run())
    failure = json.loads((tmp_path / "attempt.json.failure.json").read_text())
    assert failure["stage"] == "agent"
    assert failure["code"] == "MCP_BRIDGE_READINESS_TCP_TIMEOUT"
