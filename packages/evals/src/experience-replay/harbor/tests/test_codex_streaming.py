from __future__ import annotations

import asyncio
from contextvars import ContextVar
import logging
import os
from pathlib import Path
import signal
import sys
from types import SimpleNamespace

import pytest
import runner
from harbor.environments.base import BaseEnvironment


class SyntheticCredentials:
    def __init__(self) -> None:
        self.captures = 0
        self.failed = False

    def capture(self) -> None:
        self.captures += 1


async def child(script: str, *args: str, stdin=False):
    return await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        script,
        *args,
        stdin=asyncio.subprocess.PIPE if stdin else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )


async def release_child(process) -> None:
    if process.returncode is None:
        process.kill()
    await asyncio.wait_for(process.communicate(), timeout=5)


def test_native_claude_launch_streams_large_json_and_split_utf8(tmp_path, monkeypatch):
    binary = tmp_path / "claude"
    binary.write_bytes(b"synthetic-native-binary")
    monkeypatch.setenv("KOED_HARBOR_CLAUDE_BINARY", str(binary))
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", "synthetic-token")
    request = {
        "claude_binary_sha256": runner._sha256_file(binary),
        "job_config": {"agents": [{"kwargs": {"effort": "max"}}]},
    }
    agent = runner.ClaudeCode(
        logs_dir=tmp_path / "logs",
        model_name="anthropic/claude-haiku-5-5",
        reasoning_effort="max",
        env={"CLAUDE_FORCE_OAUTH": "1"},
    )
    expected = '"' + "a" * 65534 + "\U0001f680" + "b" * 70000 + '"\n'
    seen = []
    results = []

    async def callback(text, stream):
        assert stream == "stdout"
        seen.append(text)

    async def native_exec(agent, environment, **kwargs):
        if not any(
            key.startswith("HARBOR_CLAUDE_CODE_INSTRUCTION_") for key in kwargs["env"]
        ):
            return SimpleNamespace(return_code=0)
        assert (
            "/usr/local/bin/claude --verbose --output-format=stream-json"
            in kwargs["command"]
        )
        process = await child(
            "import os,time; os.write(1,b'\"'+b'a'*65534+bytes([240])); "
            "time.sleep(0.02); os.write(1,bytes([159,154,128])+b'b'*70000+b'\"\\n')"
        )
        try:
            result = await runner.DockerEnvironment._collect_streamed_output(
                process, timeout_sec=5, on_output=callback
            )
            results.append(result)
            return result
        finally:
            await release_child(process)

    monkeypatch.setattr(runner.ClaudeCode, "exec_as_agent", native_exec)
    descriptor = runner.DockerEnvironment.__dict__["_collect_streamed_output"]
    with runner._pinned_claude_binary(request, None):
        asyncio.run(agent.run("unchanged synthetic instruction", None, None))
    assert len(results) == 1
    assert results[0].stdout == expected
    assert "".join(seen) == expected
    assert results[0].return_code == 0
    assert results[0].stderr is None
    assert runner.DockerEnvironment.__dict__["_collect_streamed_output"] is descriptor


def test_nested_native_stream_scopes_restore_outer_collector():
    descriptor = runner.DockerEnvironment.__dict__["_collect_streamed_output"]
    with runner._chunked_native_output():
        outer = runner.DockerEnvironment.__dict__["_collect_streamed_output"]
        with pytest.raises(ValueError, match="synthetic"):
            with runner._chunked_codex_output(SyntheticCredentials()):
                raise ValueError("synthetic")
        assert runner.DockerEnvironment.__dict__["_collect_streamed_output"] is outer
    assert runner.DockerEnvironment.__dict__["_collect_streamed_output"] is descriptor


def test_native_codex_exec_streams_long_unicode_output_and_restores_descriptor():
    expected = "a" * 65535 + "\U0001f680" + "b" * (1024 * 1024) + "\n"
    descriptor = runner.DockerEnvironment.__dict__["_collect_streamed_output"]
    credentials = SyntheticCredentials()

    class Environment:
        scoped_output_callback = BaseEnvironment.scoped_output_callback
        _output_callback = BaseEnvironment._output_callback

        def __init__(self):
            self._output_callbacks = ContextVar("synthetic-native-output", default=())

        async def exec(self, **kwargs):
            assert kwargs["command"].startswith(
                "set -o pipefail; if [ -s ~/.nvm/nvm.sh ]; then . ~/.nvm/nvm.sh; fi; codex exec "
            )
            assert kwargs["env"] == {
                "NATIVE_TEST": "1",
                "CODEX_CA_CERTIFICATE": runner.CODEX_CA_BUNDLE["container_path"],
            }
            process = await child(
                "import os,time; os.write(1,b'a'*65535 + bytes([240])); "
                "time.sleep(0.02); os.write(1,bytes([159,154,128]) + b'b'*(1024*1024) + b'\\n')"
            )
            try:
                return await runner.DockerEnvironment._collect_streamed_output(
                    process,
                    timeout_sec=kwargs["timeout_sec"],
                    on_output=self._output_callback(),
                )
            finally:
                await release_child(process)

    async def exercise():
        agent = object.__new__(runner.Codex)
        agent.logger = logging.getLogger("synthetic-native-codex")
        with runner._codex_ca_invocation(credentials):
            return await agent.exec_as_agent(
                Environment(),
                "if [ -s ~/.nvm/nvm.sh ]; then . ~/.nvm/nvm.sh; fi; codex exec --json",
                env={"NATIVE_TEST": "1"},
                timeout_sec=10,
            )

    result = asyncio.run(exercise())
    assert result.stdout == expected
    assert result.stderr is None
    assert result.return_code == 0
    assert credentials.captures > 3
    assert runner.DockerEnvironment.__dict__["_collect_streamed_output"] is descriptor


@pytest.mark.parametrize("harness", ["codex", "claude"])
def test_chunked_stream_preserves_concurrent_stdin_and_nonzero_exit(harness):
    data = b"synthetic stdin\n" * 20000
    credentials = SyntheticCredentials()
    seen = []

    async def callback(text, stream):
        assert stream == "stdout"
        seen.append(text)

    async def exercise():
        process = await child(
            "import sys; data=sys.stdin.buffer.read(); "
            "sys.stdout.buffer.write(b'x'*(1024*1024+1)+b'\\n'+data); sys.exit(7)",
            stdin=True,
        )
        try:
            with runner._chunked_native_output(
                credentials if harness == "codex" else None
            ):
                return await runner.DockerEnvironment._collect_streamed_output(
                    process, timeout_sec=10, stdin_data=data, on_output=callback
                )
        finally:
            await release_child(process)

    result = asyncio.run(exercise())
    assert result.stdout == (b"x" * (1024 * 1024 + 1) + b"\n" + data).decode()
    assert "".join(seen) == result.stdout
    assert result.stderr is None
    assert result.return_code == 7


@pytest.mark.parametrize("data", [b"", b"tail\xe2\x82"])
@pytest.mark.parametrize("harness", ["codex", "claude"])
def test_stream_preserves_empty_and_incomplete_utf8_results(data, harness):
    async def callback(text, stream):
        pass

    async def exercise():
        process = await child(f"import os; os.write(1, {data!r})")
        try:
            with runner._chunked_native_output(
                SyntheticCredentials() if harness == "codex" else None
            ):
                return await runner.DockerEnvironment._collect_streamed_output(
                    process, timeout_sec=5, on_output=callback
                )
        finally:
            await release_child(process)

    result = asyncio.run(exercise())
    assert result.stdout == (data.decode(errors="replace") or None)
    assert result.stderr is None
    assert result.return_code == 0


def test_snapshot_failure_never_becomes_a_successful_stream():
    class FailingCredentials(SyntheticCredentials):
        def capture(self):
            super().capture()
            if self.captures > 1:
                self.failed = True
                raise runner.ContractError("CODEX_CREDENTIAL_SNAPSHOT_UNAVAILABLE")

    credentials = FailingCredentials()
    witness = runner.CodexStreamCleanupWitness()

    async def callback(text, stream):
        pass

    async def exercise():
        process = await child("import os; os.write(1,b'x'*(1024*1024+1))")
        token = runner._CODEX_STREAM_WITNESS.set(witness)
        try:
            with runner._chunked_codex_output(credentials):
                with pytest.raises(runner.ContractError):
                    await asyncio.wait_for(
                        runner.DockerEnvironment._collect_streamed_output(
                            process, timeout_sec=5, on_output=callback
                        ),
                        timeout=15,
                    )
            assert credentials.failed
            assert witness.uncertain
        finally:
            runner._CODEX_STREAM_WITNESS.reset(token)
            await release_child(process)

    asyncio.run(exercise())


@pytest.mark.parametrize("failure", ["callback", "cancel", "timeout"])
@pytest.mark.parametrize("harness", ["codex", "claude"])
def test_stream_failure_drains_saturated_pipe_and_reaps_owned_child(failure, harness):
    descriptor = runner.DockerEnvironment.__dict__["_collect_streamed_output"]
    credentials = SyntheticCredentials()

    async def exercise():
        first = asyncio.Event()
        process = await child(
            "import os; chunk=b'x'*65536; exec('while True: os.write(1,chunk)')"
        )

        async def callback(text, stream):
            first.set()
            if failure == "callback":
                raise ValueError("synthetic callback failure")

        try:
            with runner._chunked_native_output(
                credentials if harness == "codex" else None
            ):
                task = asyncio.create_task(
                    runner.DockerEnvironment._collect_streamed_output(
                        process,
                        timeout_sec=0.05 if failure == "timeout" else None,
                        on_output=callback,
                    )
                )
                if failure == "cancel":
                    await asyncio.wait_for(first.wait(), timeout=5)
                    task.cancel()
                expected = {
                    "callback": ValueError,
                    "cancel": asyncio.CancelledError,
                    "timeout": RuntimeError,
                }[failure]
                with pytest.raises(expected):
                    await asyncio.wait_for(task, timeout=15)
            assert process.returncode is not None
            assert (
                credentials.captures > 0
                if harness == "codex"
                else credentials.captures == 0
            )
        finally:
            await release_child(process)

    asyncio.run(exercise())
    assert runner.DockerEnvironment.__dict__["_collect_streamed_output"] is descriptor


def test_inherited_stdout_pipe_is_bounded_and_cleanup_is_unconfirmed(tmp_path: Path):
    credentials = SyntheticCredentials()
    witness = runner.CodexStreamCleanupWitness()
    pid_file = tmp_path / "synthetic-grandchild.pid"
    descriptor = runner.DockerEnvironment.__dict__["_collect_streamed_output"]

    async def exercise():
        process = await child(
            "import subprocess,sys,time; from pathlib import Path; "
            "p=subprocess.Popen([sys.executable,'-c',"
            "\"import os; chunk=b'x'*65536; exec('while True: os.write(1,chunk)')\"]); "
            "Path(sys.argv[1]).write_text(str(p.pid)); "
            "sys.stdout.buffer.write(b'y'*131072); sys.stdout.buffer.flush(); time.sleep(60)",
            str(pid_file),
        )

        async def callback(text, stream):
            raise ValueError("synthetic callback failure")

        token = runner._CODEX_STREAM_WITNESS.set(witness)
        try:
            with runner._chunked_codex_output(credentials):
                with pytest.raises(
                    runner.ContractError, match="^CODEX_STREAM_CLEANUP_UNCONFIRMED$"
                ):
                    await asyncio.wait_for(
                        runner.DockerEnvironment._collect_streamed_output(
                            process, timeout_sec=None, on_output=callback
                        ),
                        timeout=15,
                    )
            assert process.returncode is not None
            assert witness.uncertain
            assert credentials.failed
            # The collector must not signal an unknown inherited-pipe holder.
            os.kill(int(pid_file.read_text()), 0)
        finally:
            runner._CODEX_STREAM_WITNESS.reset(token)
            if pid_file.exists():
                try:
                    os.kill(int(pid_file.read_text()), signal.SIGKILL)
                except ProcessLookupError:
                    pass
            await release_child(process)

    asyncio.run(exercise())
    assert runner.DockerEnvironment.__dict__["_collect_streamed_output"] is descriptor


@pytest.mark.parametrize("harness", ["codex", "claude"])
def test_unrelated_async_context_uses_native_collector(monkeypatch, harness):
    calls = []

    async def native(process, **kwargs):
        calls.append(process)
        return "native-result"

    monkeypatch.setattr(
        runner.DockerEnvironment, "_collect_streamed_output", staticmethod(native)
    )
    descriptor = runner.DockerEnvironment.__dict__["_collect_streamed_output"]

    async def exercise():
        from contextvars import Context

        async def unrelated():
            return await runner.DockerEnvironment._collect_streamed_output(
                "unrelated", timeout_sec=None, on_output=None
            )

        with runner._chunked_native_output(
            SyntheticCredentials() if harness == "codex" else None
        ):
            assert (
                await asyncio.create_task(unrelated(), context=Context())
                == "native-result"
            )

    asyncio.run(exercise())
    assert calls == ["unrelated"]
    assert runner.DockerEnvironment.__dict__["_collect_streamed_output"] is descriptor
