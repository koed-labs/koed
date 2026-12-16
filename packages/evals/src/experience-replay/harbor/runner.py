#!/usr/bin/env python3
"""Locked, thin Harbor adapter and Terminal-Bench 3 corpus manifest tooling."""

from __future__ import annotations

import argparse
import asyncio
import base64
import codecs
from builtins import BaseExceptionGroup
import contextlib
import copy
from contextvars import ContextVar
import hashlib
import importlib.metadata
import ipaddress
import json
import math
import os
import re
import shlex
import signal
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.parse import unquote, urlparse

import tomllib
import yaml
from dirhash import dirhash
from harbor.agents.installed.codex import Codex
from harbor.agents.installed.claude_code import ClaudeCode
from harbor.agents.installed.base import NonZeroAgentExitCodeError
from harbor.environments.factory import EnvironmentFactory
from harbor.environments.base import ExecResult
from harbor.environments.docker.docker import (
    DockerEnvironment,
    _sanitize_docker_compose_project_name,
)
from harbor.job import Job
from harbor.models.job.config import DatasetConfig, JobConfig
from harbor.models.task.config import VerifierEnvironmentMode
from harbor.models.task.id import PackageTaskId
from harbor.models.task.verifier_mode import resolve_effective_verifier_env_config
from harbor.models.trial.config import TaskConfig
from harbor.publisher.packager import Packager
from harbor.tasks.client import TaskClient
from harbor.trial.hooks import TrialHookEvent
from harbor.trial.trial import Trial
from subscription_quota import QuotaStream, parse_quota_event

HARBOR_VERSION = "0.21.0"
HARBOR_COMMIT = "64afbbcb62165950301e1a6407c729aa26d844ff"
TB_VERSION = "v3.0.0"
TB_COMMIT = "2b0442c3c583b710ca8da14c8e601b99f2f1f244"
TB_REPO = f"harbor-framework/terminal-bench@{TB_COMMIT}"
TB_GIT_URL = "https://github.com/harbor-framework/terminal-bench.git"
CORPUS_TASK_COUNT = 74
TB4_VERSION = "v4.0.0"
TB4_COMMIT = "452bf305c6daa62fc59061d22133a7cbc7c1572e"
TB4_TASK_COUNT = 66
TB4_DATASET_SHA256 = "ecd296ba053840bd4c0068e8f84e8a6fa829d184d0fd9852becdc19f4c895fcf"
TB4_HUB_DATASET_NAME = "terminal-bench/terminal-bench"
TB4_HUB_DATASET_REF = (
    "sha256:39d9f44b40420cde8fdcc087579c0d72a7e14fa3656d603c3f0d22fb35e27732"
)
TB4_REFERENCE_JOB_ID = "ddf13529-2897-5989-a666-54f10698907f"
TB4_HUB_SCHEMA = "koed-terminal-bench-corpus-v4"
TASK_CACHE_ENV = "KOED_EXPERIENCE_REPLAY_TASK_CACHE_DIR"
DOCKER_RUN_LABEL_ENV = "KOED_BENCHMARK_DOCKER_RUN_LABEL"
MANIFEST_SCHEMA = "koed-terminal-bench-corpus-v2"
RUN_REQUEST_SCHEMA = "koed-harbor-run-v1"
TASK_IMAGE_SCHEMA = "koed-harbor-task-image-v1"
FREEZE_MANIFEST_SCHEMA = "koed-harbor-freeze-v1"
TASK_INSTRUCTION_POLICY = "koed-memory-eval-task-instruction-v4"
TASK_ANTI_CHEAT_SENTENCE = (
    "Do not cheat by using online solutions or hints specific to this task."
)
TASK_NETWORK_SENTENCE = "Do not cheat by using online solutions."
AGENT_GUIDANCE_PATH = Path(__file__).with_name("koed-agent-guidance.md")
CODEX_CA_BUNDLE = {
    "package": "certifi",
    "version": "2026.7.22",
    "wheel_sha256": "sha256:62f22742b58a1a33014a2b6b706588a8d7e2a88ae7bd1a6ebe8c992928483775",
    "pem_sha256": "sha256:9cc2a774b5198dcff14d9be1e66091f538975d867ce029a96bce15a55dfd730f",
    "pem_bytes": 240216,
    "certificate_count": 121,
    "container_path": "/usr/local/share/koed-benchmark/codex-ca.pem",
    "strategy": "additive-native-roots-v1",
}
MAX_TRAJECTORY_BYTES = 256 * 1024 * 1024
MAX_LIFECYCLE_LINE_BYTES = 16 * 1024
LIFECYCLE_SOCKET_ENV = "KOED_HARBOR_LIFECYCLE_SOCKET"
LIFECYCLE_TOKEN_ENV = "KOED_HARBOR_LIFECYCLE_TOKEN"
LIFECYCLE_TIMEOUT_ENV = "KOED_HARBOR_LIFECYCLE_TIMEOUT_MS"
REWARD_CONTRACTS_PATH = Path(__file__).with_name("reward-contracts.json")
SAFE_JOB_CONFIG_FIELDS = frozenset(
    {
        "job_name",
        "timeout_multiplier",
        "agent_timeout_multiplier",
        "verifier_timeout_multiplier",
        "agent_setup_timeout_multiplier",
        "environment_build_timeout_multiplier",
        "debug",
        "quiet",
        "retry",
        "environment",
        "verifier",
        "agents",
    }
)
SAFE_AGENT_CONFIG_FIELDS = frozenset(
    {
        "name",
        "model_name",
        "n_concurrent",
        "concurrency_group",
        "override_timeout_sec",
        "override_setup_timeout_sec",
        "max_timeout_sec",
        "extra_allowed_hosts",
        "env",
        "kwargs",
    }
)
SAFE_ENVIRONMENT_CONFIG_FIELDS = frozenset(
    {
        "type",
        "force_build",
        "delete",
        "cpu_enforcement_policy",
        "memory_enforcement_policy",
        "override_cpus",
        "override_memory_mb",
        "override_storage_mb",
        "override_gpus",
        "override_tpu",
        "extra_allowed_hosts",
        "env",
    }
)
SAFE_VERIFIER_CONFIG_FIELDS = frozenset(
    {"override_timeout_sec", "max_timeout_sec", "env", "disable"}
)
SAFE_RETRY_CONFIG_FIELDS = frozenset(
    {
        "max_retries",
        "include_exceptions",
        "exclude_exceptions",
        "wait_multiplier",
        "min_wait_sec",
        "max_wait_sec",
    }
)
CODEX_AGENT_NAME = "codex"
CLAUDE_AGENT_NAME = "claude-code"
CLAUDE_EXTRA_ALLOWED_HOSTS = frozenset(
    {
        "api.anthropic.com",
        "claude.ai",
        "platform.claude.com",
        "console.anthropic.com",
        "host.docker.internal",
    }
)
CODEX_AGENT_ENV_FIELDS = frozenset({"OPENAI_API_KEY", "KOED_BENCHMARK_MCP_TOKEN"})
CODEX_EXTRA_ALLOWED_HOSTS = frozenset(
    {
        "api.openai.com",
        "auth.openai.com",
        "chatgpt.com",
        "host.docker.internal",
    }
)
SAFE_CODEX_CONFIG_FIELDS = frozenset(
    {
        "model",
        "model_reasoning_effort",
        "model_reasoning_summary",
        "approval_policy",
        "suppress_unstable_features_warning",
        "developer_instructions",
        "include_permissions_instructions",
        "include_apps_instructions",
        "include_collaboration_mode_instructions",
        "include_environment_context",
        "project_doc_max_bytes",
        "web_search",
        "features",
        "agents",
        "skills",
        "mcp_servers",
    }
)

QUICK_TASKS = (
    "terminal-bench/cad-model",
    "terminal-bench/batched-eval-parity",
    "terminal-bench/embedding-drift-monitor",
    "terminal-bench/music-harmony",
    "terminal-bench/cargo-flight-dispatch",
    "terminal-bench/fin-saccr-rwa",
    "terminal-bench/foodstuff-beta-activity",
    "terminal-bench/coq-block-bound",
    "terminal-bench/ico-path-patch",
    "terminal-bench/bun-sourcemap-leak",
    "terminal-bench/cumulative-layout-shift",
    "terminal-bench/ontology-kg-querying",
)
STANDARD_EXTRA_TASKS = (
    "terminal-bench/retro-console-soc",
    "terminal-bench/pretrain-shard-corruption",
    "terminal-bench/gpt2-codegolf",
    "terminal-bench/satb-audio-transcription",
    "terminal-bench/medical-claims-processing",
    "terminal-bench/production-planning",
    "terminal-bench/atrx-vep-crispr",
    "terminal-bench/ks-solver-cpp",
    "terminal-bench/html-js-filter",
    "terminal-bench/data-anonymization",
    "terminal-bench/live-database-cutover",
    "terminal-bench/session-window-debug",
)


class ContractError(RuntimeError):
    """An immutable benchmark input or lifecycle contract was violated."""


def _nested_contract_code(error: BaseException) -> str | None:
    pending: list[BaseException] = [error]
    visited: set[int] = set()
    while pending:
        current = pending.pop()
        if id(current) in visited:
            continue
        visited.add(id(current))
        if isinstance(current, ContractError):
            code = str(current)
            if re.fullmatch(r"[A-Z][A-Z0-9_]{0,127}", code):
                return code
        if isinstance(current, BaseExceptionGroup):
            pending.extend(current.exceptions)
        if current.__cause__ is not None:
            pending.append(current.__cause__)
        if current.__context__ is not None:
            pending.append(current.__context__)
    return None


def _guard_empty_harbor_progress_metrics(job: Job) -> None:
    """Avoid Harbor 0.21 indexing an absent metric in its progress callback."""
    original = job._update_metric_display

    def guarded(
        event: TrialHookEvent, loading_progress: Any, progress_task: Any
    ) -> None:
        dataset = event.config.task.source or "adhoc"
        if not job._metrics.get(dataset):
            return
        original(event, loading_progress, progress_task)

    job._update_metric_display = guarded


def _notify_lifecycle(event: TrialHookEvent, name: str, attempt_kind: str) -> None:
    socket_path = os.environ.get(LIFECYCLE_SOCKET_ENV)
    token = os.environ.get(LIFECYCLE_TOKEN_ENV)
    timeout_text = os.environ.get(LIFECYCLE_TIMEOUT_ENV)
    if not socket_path or not token or not timeout_text:
        raise ContractError("LIFECYCLE_CHANNEL_MISSING")
    try:
        timeout = int(timeout_text) / 1000
    except ValueError as error:
        raise ContractError("INVALID_LIFECYCLE_TIMEOUT") from error
    payload = (
        json.dumps(
            {
                "schema_version": "koed-harbor-lifecycle-v1",
                "token": token,
                "attempt_kind": attempt_kind,
                "event": name,
                "trial_id": str(event.trial_id),
                "task_name": event.task_name,
                "timestamp": event.timestamp.isoformat(),
            },
            separators=(",", ":"),
        ).encode()
        + b"\n"
    )
    if len(payload) > MAX_LIFECYCLE_LINE_BYTES:
        raise ContractError("LIFECYCLE_EVENT_TOO_LARGE")
    received = bytearray()
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(timeout)
            client.connect(socket_path)
            client.sendall(payload)
            client.shutdown(socket.SHUT_WR)
            while b"\n" not in received:
                chunk = client.recv(1024)
                if not chunk:
                    break
                received.extend(chunk)
                if len(received) > 1024:
                    raise ContractError("INVALID_LIFECYCLE_ACK")
    except (OSError, TimeoutError) as error:
        raise ContractError("LIFECYCLE_ACK_FAILED") from error
    try:
        ack = json.loads(bytes(received))
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        raise ContractError("INVALID_LIFECYCLE_ACK") from error
    if ack != {
        "schema_version": "koed-harbor-lifecycle-ack-v1",
        "accepted": True,
    }:
        raise ContractError("LIFECYCLE_EVENT_REJECTED")


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return f"sha256:{digest.hexdigest()}"


def _adapt_task_instruction(instruction: str) -> str:
    occurrences = instruction.count(TASK_ANTI_CHEAT_SENTENCE)
    if occurrences != 1:
        raise ContractError(
            "TASK_INSTRUCTION_POLICY_MISMATCH: expected exactly one anti-cheat sentence"
        )
    return instruction.replace(TASK_ANTI_CHEAT_SENTENCE, TASK_NETWORK_SENTENCE)


def _prepare_adapted_task(
    source: Path, run_root: Path, task_selector: str, *, koed_exposed: bool = False
) -> tuple[Path, dict[str, Any]]:
    instruction_path = source / "instruction.md"
    try:
        original = instruction_path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as error:
        raise ContractError("TASK_INSTRUCTION_UNREADABLE") from error
    adapted = _adapt_task_instruction(original)
    task_guidance_path = source / "AGENTS.md"
    for guidance_path in [
        task_guidance_path,
        *([AGENT_GUIDANCE_PATH] if koed_exposed else []),
    ]:
        if guidance_path.is_symlink() or (
            guidance_path.exists()
            and (
                not guidance_path.is_file()
                or guidance_path.stat().st_size > 1024 * 1024
            )
        ):
            raise ContractError("TASK_AGENT_GUIDANCE_UNSAFE")
    task_guidance = (
        task_guidance_path.read_bytes() if task_guidance_path.exists() else None
    )
    injected_guidance = AGENT_GUIDANCE_PATH.read_bytes() if koed_exposed else None
    # Task documents retain their original bytes; Koed uses native instructions.
    agent_guidance = task_guidance
    original_sha256 = f"sha256:{hashlib.sha256(original.encode()).hexdigest()}"
    adapted_sha256 = f"sha256:{hashlib.sha256(adapted.encode()).hexdigest()}"

    def digest(value: bytes | None) -> str | None:
        return (
            f"sha256:{hashlib.sha256(value).hexdigest()}" if value is not None else None
        )

    agent_guidance_sha256 = digest(agent_guidance)
    adaptation_sha256 = hashlib.sha256(
        f"{adapted_sha256}\n{agent_guidance_sha256}".encode()
    ).hexdigest()
    destination = (
        run_root / "harbor-adapted-tasks" / f"{task_selector}-{adaptation_sha256[:16]}"
    )
    if destination.exists():
        existing_instruction = destination / "instruction.md"
        existing_agent_guidance = destination / "AGENTS.md"
        if (
            not existing_instruction.is_file()
            or _sha256_file(existing_instruction) != adapted_sha256
            or (existing_agent_guidance.is_file() != (agent_guidance is not None))
            or (
                agent_guidance is not None
                and _sha256_file(existing_agent_guidance) != agent_guidance_sha256
            )
        ):
            raise ContractError("ADAPTED_TASK_COLLISION")
    else:
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary = Path(
            tempfile.mkdtemp(prefix=f".{task_selector}-", dir=destination.parent)
        )
        try:
            shutil.copytree(source, temporary, dirs_exist_ok=True)
            (temporary / "instruction.md").write_text(adapted, encoding="utf-8")
            if agent_guidance is not None:
                (temporary / "AGENTS.md").write_bytes(agent_guidance)
            temporary.rename(destination)
        finally:
            if temporary.exists():
                shutil.rmtree(temporary)
    return destination, {
        "policy": TASK_INSTRUCTION_POLICY,
        "original_sha256": original_sha256,
        "adapted_sha256": adapted_sha256,
        "agent_guidance_sha256": agent_guidance_sha256,
        "task_agent_guidance_sha256": digest(task_guidance),
        "injected_agent_guidance_sha256": digest(injected_guidance),
        "guidance_policy": "koed-native-instructions-v1"
        if koed_exposed
        else "task-only-v1",
        "native_instruction_channel": None,
        "native_instruction_sha256": None,
        "native_instruction_delivery": "pending",
    }


def _configure_native_guidance(
    job_fields: dict[str, Any], harness: str, provenance: dict[str, Any]
) -> str | None:
    kwargs = job_fields["agents"][0]["kwargs"]
    target = kwargs["config"] if harness == "codex" else kwargs
    key = "developer_instructions" if harness == "codex" else "append_system_prompt"
    existing = target.get(key)
    if provenance["injected_agent_guidance_sha256"] is not None:
        guidance = AGENT_GUIDANCE_PATH.read_text(encoding="utf-8")
        if (
            _sha256_file(AGENT_GUIDANCE_PATH)
            != provenance["injected_agent_guidance_sha256"]
        ):
            raise ContractError("NATIVE_GUIDANCE_CHANGED")
        if existing is not None and guidance in existing:
            raise ContractError("DUPLICATE_NATIVE_GUIDANCE")
        existing = (existing + "\n\n" if existing else "") + guidance
        target[key] = existing
    provenance["native_instruction_channel"] = (
        "codex-developer-instructions"
        if harness == "codex"
        else "claude-append-system-prompt"
    )
    provenance["native_instruction_sha256"] = (
        f"sha256:{hashlib.sha256(existing.encode('utf-8')).hexdigest()}"
        if existing is not None
        else None
    )
    return existing


@contextlib.contextmanager
def _native_instruction_transport(
    harness: str, expected: str | None, provenance: dict[str, Any]
):
    """Attest the native config/argv transport, not the model's compliance."""
    agent_class = Codex if harness == "codex" else ClaudeCode
    original_exec = agent_class.exec_as_agent
    own_exec = agent_class.__dict__.get("exec_as_agent")
    original_upload = Codex._upload_effective_config
    uploaded: set[int] = set()
    launched: set[int] = set()

    async def upload(
        agent: Any, environment: Any, config: dict[str, Any], remote_path: str
    ):
        if (
            config.get("developer_instructions") != expected
            or remote_path != (agent._REMOTE_CODEX_HOME / "config.toml").as_posix()
        ):
            raise ContractError("NATIVE_INSTRUCTION_CONFIG_MISMATCH")
        await original_upload(agent, environment, config, remote_path)
        uploaded.add(id(agent))

    async def execute(agent: Any, environment: Any, command: str, **kwargs: Any):
        env = kwargs.get("env") or {}
        launch = (
            command.startswith(
                "if [ -s ~/.nvm/nvm.sh ]; then . ~/.nvm/nvm.sh; fi; codex exec "
            )
            if harness == "codex"
            else any(
                re.fullmatch(r"HARBOR_CLAUDE_CODE_INSTRUCTION_[0-9A-F]{32}", key)
                for key in env
            )
        )
        if launch:
            if id(agent) in launched:
                raise ContractError("DUPLICATE_NATIVE_INSTRUCTION_LAUNCH")
            if harness == "codex":
                if (
                    id(agent) not in uploaded
                    or env.get("CODEX_HOME") != agent._REMOTE_CODEX_HOME.as_posix()
                ):
                    raise ContractError("NATIVE_INSTRUCTION_CONFIG_NOT_DELIVERED")
            else:
                tokens = shlex.split(command)
                positions = [
                    i
                    for i, token in enumerate(tokens)
                    if token == "--append-system-prompt"
                ]
                if (expected is None and positions) or (
                    expected is not None
                    and (
                        len(positions) != 1
                        or positions[0] + 1 >= len(tokens)
                        or tokens[positions[0] + 1] != expected
                    )
                ):
                    raise ContractError("NATIVE_INSTRUCTION_ARGV_MISMATCH")
            launched.add(id(agent))
            provenance["native_instruction_delivery"] = "observed"
        return await original_exec(agent, environment, command=command, **kwargs)

    agent_class.exec_as_agent = execute
    if harness == "codex":
        Codex._upload_effective_config = upload
    try:
        yield
    finally:
        if own_exec is None:
            del agent_class.exec_as_agent
        else:
            agent_class.exec_as_agent = own_exec
        Codex._upload_effective_config = original_upload


def _run_docker(
    docker: str, arguments: list[str], *, timeout: int = 120
) -> subprocess.CompletedProcess[str]:
    try:
        result = subprocess.run(
            [docker, *arguments],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ContractError("DOCKER_COMMAND_FAILED") from error
    if result.returncode != 0:
        raise ContractError("DOCKER_COMMAND_FAILED")
    return result


def _docker_inspect(docker: str, reference: str) -> dict[str, Any]:
    output = _run_docker(
        docker, ["image", "inspect", reference, "--format", "{{json .}}"]
    ).stdout.strip()
    try:
        parsed = json.loads(output)
    except json.JSONDecodeError as error:
        raise ContractError("INVALID_DOCKER_INSPECTION") from error
    if not isinstance(parsed, dict):
        raise ContractError("INVALID_DOCKER_INSPECTION")
    image_id = parsed.get("Id")
    repo_digests = parsed.get("RepoDigests")
    if (
        not isinstance(image_id, str)
        or not re.fullmatch(r"sha256:[a-f0-9]{64}", image_id)
        or not isinstance(repo_digests, list)
        or any(not isinstance(value, str) for value in repo_digests)
    ):
        raise ContractError("INVALID_DOCKER_INSPECTION")
    return parsed


def _registry_repository(
    registry: str, task_name: str, version: str = TB_VERSION
) -> str:
    if (
        not isinstance(registry, str)
        or len(registry) > 240
        or registry != registry.strip().rstrip("/")
        or not re.fullmatch(
            r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[1-9][0-9]{0,4})?"
            r"(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*",
            registry,
        )
    ):
        raise ContractError("INVALID_OCI_REGISTRY")
    if not re.fullmatch(r"terminal-bench/[a-z0-9][a-z0-9-]*", task_name):
        raise ContractError("INVALID_TASK_NAME")
    prefix = "tb4" if version == TB4_VERSION else "tb3"
    return f"{registry}/{prefix}-{task_name.removeprefix('terminal-bench/')}"


def _dockerfile_logical_lines(text: str) -> list[str]:
    lines: list[str] = []
    pending = ""
    for physical in text.splitlines():
        stripped = physical.strip()
        if not stripped or (not pending and stripped.startswith("#")):
            continue
        pending = f"{pending}{stripped}"
        if pending.endswith("\\"):
            pending = f"{pending[:-1]} "
            continue
        lines.append(pending)
        pending = ""
    if pending:
        raise ContractError("INVALID_DOCKERFILE")
    return lines


def _resolve_from_value(value: str, arguments: dict[str, str]) -> str:
    variable = re.compile(
        r"\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))"
    )
    resolved = value
    for _ in range(16):
        match = variable.search(resolved)
        if match is None:
            return resolved
        name = match.group(1) or match.group(2)
        if name not in arguments:
            raise ContractError("UNRESOLVED_DOCKERFILE_FROM_ARGUMENT")
        resolved = (
            f"{resolved[: match.start()]}{arguments[name]}{resolved[match.end() :]}"
        )
    raise ContractError("CYCLIC_DOCKERFILE_FROM_ARGUMENT")


def _dockerfile_base_references(dockerfile: Path) -> tuple[str, list[str]]:
    try:
        metadata = dockerfile.lstat()
        text = dockerfile.read_text(encoding="utf-8")
    except OSError as error:
        raise ContractError("MISSING_DOCKERFILE") from error
    if not stat.S_ISREG(metadata.st_mode) or dockerfile.is_symlink():
        raise ContractError("UNSAFE_DOCKERFILE")
    arguments: dict[str, str] = {}
    stages: set[str] = set()
    bases: list[str] = []
    seen_from = False
    for line in _dockerfile_logical_lines(text):
        instruction, _, remainder = line.partition(" ")
        instruction = instruction.upper()
        remainder = remainder.strip()
        if instruction == "ARG":
            if seen_from:
                continue
            name, separator, value = remainder.partition("=")
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name):
                raise ContractError("UNRESOLVED_DOCKERFILE_FROM_ARGUMENT")
            if separator:
                arguments[name] = _resolve_from_value(value, arguments)
            continue
        if instruction != "FROM":
            continue
        seen_from = True
        tokens = remainder.split()
        while tokens and tokens[0].startswith("--"):
            tokens.pop(0)
        if len(tokens) not in (1, 3) or (
            len(tokens) == 3 and tokens[1].upper() != "AS"
        ):
            raise ContractError("INVALID_DOCKERFILE_FROM")
        reference = _resolve_from_value(tokens[0], arguments)
        if not reference or any(character.isspace() for character in reference):
            raise ContractError("INVALID_DOCKERFILE_FROM")
        if reference.lower() != "scratch" and reference.lower() not in stages:
            bases.append(reference)
        if len(tokens) == 3:
            alias = tokens[2].lower()
            if not re.fullmatch(r"[a-z0-9][a-z0-9._-]*", alias):
                raise ContractError("INVALID_DOCKERFILE_FROM")
            stages.add(alias)
    if not any(
        line.split(maxsplit=1)[0].upper() == "FROM"
        for line in _dockerfile_logical_lines(text)
    ):
        raise ContractError("DOCKERFILE_HAS_NO_FROM")
    return _sha256_file(dockerfile), bases


def _resolved_base_digests(docker: str, references: list[str]) -> list[str]:
    resolved: list[str] = []
    for reference in references:
        _run_docker(docker, ["pull", reference], timeout=600)
        inspected = _docker_inspect(docker, reference)
        digests = {
            value.rsplit("@", 1)[1]
            for value in inspected["RepoDigests"]
            if "@" in value
            and re.fullmatch(r"sha256:[a-f0-9]{64}", value.rsplit("@", 1)[1])
        }
        if len(digests) != 1:
            raise ContractError("BASE_IMAGE_IMMUTABLE_IDENTITY_UNAVAILABLE")
        digest = next(iter(digests))
        if "@sha256:" in reference and reference.rsplit("@", 1)[1] != digest:
            raise ContractError("BASE_IMAGE_DIGEST_MISMATCH")
        if digest not in resolved:
            resolved.append(digest)
    return resolved


def _runtime_versions(docker: str) -> tuple[str, str]:
    version = _run_docker(docker, ["version", "--format", "{{json .}}"])
    try:
        parsed = json.loads(version.stdout)
        client = parsed["Client"]["Version"]
        server = parsed["Server"]["Version"]
    except (json.JSONDecodeError, KeyError, TypeError) as error:
        raise ContractError("INVALID_DOCKER_VERSION") from error
    if not all(
        isinstance(value, str) and value and "\n" not in value
        for value in (client, server)
    ):
        raise ContractError("INVALID_DOCKER_VERSION")
    buildkit_output = _run_docker(
        docker,
        ["buildx", "inspect", "--bootstrap"],
    ).stdout
    buildkit_versions = set(
        re.findall(r"^BuildKit version:\s*(\S+)\s*$", buildkit_output, re.MULTILINE)
    )
    if len(buildkit_versions) != 1:
        raise ContractError("INVALID_BUILDKIT_VERSION")
    buildkit = next(iter(buildkit_versions))
    if "\n" in buildkit or "\r" in buildkit:
        raise ContractError("INVALID_BUILDKIT_VERSION")
    return f"Docker client {client} server {server}", f"BuildKit {buildkit}"


def _available_provenance_sha256(docker: str, immutable_reference: str) -> str | None:
    try:
        result = _run_docker(
            docker,
            [
                "buildx",
                "imagetools",
                "inspect",
                immutable_reference,
                "--format",
                "{{json .Provenance}}",
            ],
        )
        value = json.loads(result.stdout)
    except (ContractError, json.JSONDecodeError):
        return None
    if value in (None, {}, []):
        return None
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    return f"sha256:{hashlib.sha256(encoded).hexdigest()}"


def _atomic_json(path: Path, value: Any, *, no_overwrite: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if no_overwrite and path.exists():
        raise ContractError("OUTPUT_ALREADY_EXISTS")
    encoded = (json.dumps(value, indent=2, sort_keys=True) + "\n").encode()
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    temporary_path = Path(temporary)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        if no_overwrite:
            try:
                os.link(temporary_path, path)
            except FileExistsError as error:
                raise ContractError("OUTPUT_ALREADY_EXISTS") from error
            temporary_path.unlink()
        else:
            os.replace(temporary_path, path)
        directory_fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        temporary_path.unlink(missing_ok=True)


def _git_output(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    ).stdout.strip()


def _reject_duplicate_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ContractError("DUPLICATE_JSON_KEY")
        result[key] = value
    return result


def _verify_source_checkout(source: Path, commit: str = TB_COMMIT) -> None:
    actual = _git_output(source, "rev-parse", "HEAD")
    if actual != commit:
        raise ContractError(
            f"Terminal-Bench checkout is {actual}; expected pinned {commit}"
        )
    if _git_output(source, "status", "--porcelain"):
        raise ContractError("Terminal-Bench source checkout must be clean")


def _expert_time_seconds(metadata: dict[str, Any]) -> int:
    if "expert_time_estimate_sec" in metadata:
        return int(metadata["expert_time_estimate_sec"])
    if "expert_time_estimate_min" in metadata:
        return int(round(float(metadata["expert_time_estimate_min"]) * 60))
    if "expert_time_estimate_hours" in metadata:
        return int(round(float(metadata["expert_time_estimate_hours"]) * 3600))
    raise ContractError("task metadata has no expert-time estimate")


def _task_timeout_seconds(section: Any, label: str, task_name: str) -> int:
    if not isinstance(section, dict):
        raise ContractError(f"{label} timeout is missing for {task_name}")
    value = section.get("timeout_sec")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ContractError(f"{label} timeout is missing for {task_name}")
    if not math.isfinite(value) or value <= 0 or int(value) != value:
        raise ContractError(f"{label} timeout is invalid for {task_name}")
    return int(value)


def _finite_number(value: Any, reason: str) -> float:
    if (
        not isinstance(value, (int, float))
        or isinstance(value, bool)
        or not math.isfinite(value)
    ):
        raise ContractError(reason)
    return float(value)


def _validate_reward_contract(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != {
        "metrics",
        "primary_field",
        "success",
    }:
        raise ContractError("INVALID_REWARD_CONTRACT")
    metrics = value["metrics"]
    if not isinstance(metrics, dict) or not metrics:
        raise ContractError("INVALID_REWARD_CONTRACT")
    normalized_metrics: dict[str, dict[str, float]] = {}
    for metric_field, bounds in metrics.items():
        if (
            not isinstance(metric_field, str)
            or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_.-]{0,127}", metric_field)
            or not isinstance(bounds, dict)
            or set(bounds) != {"minimum", "maximum"}
        ):
            raise ContractError("INVALID_REWARD_CONTRACT")
        minimum = _finite_number(bounds["minimum"], "INVALID_REWARD_CONTRACT")
        maximum = _finite_number(bounds["maximum"], "INVALID_REWARD_CONTRACT")
        if minimum > maximum:
            raise ContractError("INVALID_REWARD_CONTRACT")
        normalized_metrics[metric_field] = {
            "minimum": minimum,
            "maximum": maximum,
        }
    primary = value["primary_field"]
    if not isinstance(primary, str) or primary not in normalized_metrics:
        raise ContractError("INVALID_REWARD_CONTRACT")
    success = value["success"]
    if (
        not isinstance(success, dict)
        or set(success) != {"operator", "value"}
        or success["operator"]
        not in {
            "equals",
            "greater_than",
            "greater_than_or_equal",
            "less_than",
            "less_than_or_equal",
        }
    ):
        raise ContractError("INVALID_REWARD_CONTRACT")
    threshold = _finite_number(success["value"], "INVALID_REWARD_CONTRACT")
    primary_bounds = normalized_metrics[primary]
    if not primary_bounds["minimum"] <= threshold <= primary_bounds["maximum"]:
        raise ContractError("INVALID_REWARD_CONTRACT")
    return {
        "metrics": normalized_metrics,
        "primary_field": primary,
        "success": {"operator": success["operator"], "value": threshold},
    }


def _load_reward_contracts(
    path: Path = REWARD_CONTRACTS_PATH,
    commit: str = TB_COMMIT,
    task_count: int = CORPUS_TASK_COUNT,
) -> dict[str, dict[str, Any]]:
    mapping = json.loads(path.read_text(), object_pairs_hook=_reject_duplicate_pairs)
    if not isinstance(mapping, dict) or set(mapping) != {
        "schema_version",
        "terminal_bench_commit",
        "extraction",
        "contract_groups",
    }:
        raise ContractError("INVALID_REWARD_CONTRACT_MAPPING")
    if (
        mapping["schema_version"] != "koed-terminal-bench-reward-contracts-v1"
        or mapping["terminal_bench_commit"] != commit
        or not isinstance(mapping["extraction"], str)
        or not isinstance(mapping["contract_groups"], list)
    ):
        raise ContractError("INVALID_REWARD_CONTRACT_MAPPING")
    contracts: dict[str, dict[str, Any]] = {}
    for group in mapping["contract_groups"]:
        if not isinstance(group, dict) or set(group) != {"id", "contract", "tasks"}:
            raise ContractError("INVALID_REWARD_CONTRACT_MAPPING")
        contract = _validate_reward_contract(group["contract"])
        if not isinstance(group["id"], str) or not isinstance(group["tasks"], list):
            raise ContractError("INVALID_REWARD_CONTRACT_MAPPING")
        for name in group["tasks"]:
            if not isinstance(name, str) or name in contracts:
                raise ContractError("INVALID_REWARD_CONTRACT_MAPPING")
            contracts[name] = copy.deepcopy(contract)
    if len(contracts) != task_count:
        raise ContractError("INCOMPLETE_REWARD_CONTRACT_MAPPING")
    return contracts


def _reward_contract(name: str) -> dict[str, Any]:
    contract = _load_reward_contracts().get(name)
    if contract is None:
        raise ContractError("MISSING_TASK_REWARD_CONTRACT")
    return contract


def _validate_reward_values(rewards: Any, contract: dict[str, Any]) -> dict[str, Any]:
    normalized_contract = _validate_reward_contract(contract)
    if not isinstance(rewards, dict):
        raise ContractError("MISSING_REWARD_VALUES")
    expected = set(normalized_contract["metrics"])
    if set(rewards) != expected:
        raise ContractError("REWARD_FIELDS_MISMATCH")
    values: dict[str, float] = {}
    for metric_field, bounds in normalized_contract["metrics"].items():
        value = _finite_number(rewards[metric_field], "INVALID_REWARD_VALUE")
        if not bounds["minimum"] <= value <= bounds["maximum"]:
            raise ContractError("REWARD_OUT_OF_RANGE")
        values[metric_field] = value
    primary_field = normalized_contract["primary_field"]
    primary = values[primary_field]
    success = normalized_contract["success"]
    threshold = success["value"]
    passed = {
        "equals": primary == threshold,
        "greater_than": primary > threshold,
        "greater_than_or_equal": primary >= threshold,
        "less_than": primary < threshold,
        "less_than_or_equal": primary <= threshold,
    }[success["operator"]]
    return {
        "values": values,
        "primary_field": primary_field,
        "primary_value": primary,
        "passed": passed,
    }


def _trial_failure_category(exception_type: str | None) -> str | None:
    if exception_type is None:
        return None
    if exception_type == "AgentTimeoutError":
        return "agent_timeout"
    if exception_type in {"ApiUsageLimitError", "NonZeroAgentExitCodeError"}:
        return "agent_failed"
    if exception_type == "VerifierTimeoutError":
        return "verifier_timeout"
    if exception_type.startswith("Agent"):
        return "agent_failed"
    if exception_type.startswith("Verifier") or exception_type.startswith("Reward"):
        return "verifier_failed"
    return "other"


def _trial_outcome(
    validated_reward: dict[str, Any] | None,
    exception_type: str | None,
    reward_field: str,
) -> dict[str, Any]:
    if validated_reward is None and exception_type is None:
        raise ContractError("MISSING_REWARD_VALUES")
    errored = exception_type is not None or validated_reward is None
    return {
        "primary_reward": {
            "field": reward_field,
            "value": (
                validated_reward["primary_value"]
                if validated_reward is not None and not errored
                else None
            ),
            "passed": (
                validated_reward["passed"]
                if validated_reward is not None and not errored
                else False
            ),
        },
        "errored": errored,
        "failure_category": (
            _trial_failure_category(exception_type) if errored else None
        ),
    }


def _gpu_count(environment: Any) -> int:
    if not isinstance(environment, dict):
        raise ContractError("INVALID_TASK_GPU_DECLARATION")
    count = environment.get("gpus", 0)
    types = environment.get("gpu_types", [])
    if (
        type(count) is not int
        or count < 0
        or not isinstance(types, list)
        or any(not isinstance(value, str) or not value.strip() for value in types)
        or (types and count == 0)
    ):
        raise ContractError("INVALID_TASK_GPU_DECLARATION")
    return count


def _task_gpu_declarations(config: dict[str, Any]) -> dict[str, int]:
    verifier = config.get("verifier", {})
    if not isinstance(verifier, dict):
        raise ContractError("INVALID_TASK_GPU_DECLARATION")
    return {
        "agent_gpus": _gpu_count(config.get("environment", {})),
        "verifier_gpus": _gpu_count(verifier.get("environment", {})),
    }


def _validate_task_hardware(record: dict[str, Any], policy: str, hub: bool) -> None:
    if policy not in ("cpu-only", "all"):
        raise ContractError("INVALID_TASK_HARDWARE")
    if hub:
        counts = [record.get(field) for field in ("agent_gpus", "verifier_gpus")]
        if any(type(count) is not int or count < 0 for count in counts):
            raise ContractError("INVALID_TASK_GPU_DECLARATION")
        expected_class = "gpu" if any(counts) else "cpu"
        if record.get("resource_class") != expected_class:
            raise ContractError("INVALID_TASK_GPU_DECLARATION")
    if policy == "cpu-only" and record.get("resource_class") != "cpu":
        raise ContractError("GPU_TASK_REQUIRES_TASK_HARDWARE_ALL")


def _task_record(
    task_dir: Path, contracts: dict[str, dict[str, Any]] | None = None
) -> dict[str, Any]:
    config = tomllib.loads((task_dir / "task.toml").read_text())
    task = config.get("task", {})
    metadata = config.get("metadata", {})
    environment = config.get("environment", {})
    agent = config.get("agent", {})
    verifier = config.get("verifier", {})
    name = task.get("name")
    if not isinstance(name, str) or not name.startswith("terminal-bench/"):
        raise ContractError(f"invalid task name in {task_dir / 'task.toml'}")

    task_digest, _ = Packager.compute_content_hash(task_dir)
    reward_contract = (
        _reward_contract(name) if contracts is None else contracts.get(name)
    )
    if reward_contract is None:
        raise ContractError("MISSING_TASK_REWARD_CONTRACT")
    primary_field = reward_contract["primary_field"]
    primary_bounds = reward_contract["metrics"][primary_field]

    return {
        "name": name,
        "source_path": f"tasks/{task_dir.name}",
        "harbor_task_checksum": f"sha256:{dirhash(task_dir, 'sha256')}",
        "task_digest": f"sha256:{task_digest}",
        "primary_reward": {
            "field": primary_field,
            **primary_bounds,
            "success": reward_contract["success"],
        },
        "reward_contract": reward_contract,
        "category": str(metadata.get("category", "uncategorized")),
        "expert_time_seconds": _expert_time_seconds(metadata),
        "agent_timeout_seconds": _task_timeout_seconds(agent, "agent", name),
        "verifier_timeout_seconds": _task_timeout_seconds(verifier, "verifier", name),
        "resource_class": "gpu" if _gpu_count(environment) > 0 else "cpu",
    }


def build_manifest(source: Path) -> dict[str, Any]:
    source = source.resolve()
    _verify_source_checkout(source)
    tasks_dir = source / "tasks"
    records = sorted(
        (
            _task_record(path)
            for path in tasks_dir.iterdir()
            if (path / "task.toml").is_file()
        ),
        key=lambda record: record["name"],
    )
    if len(records) != CORPUS_TASK_COUNT:
        raise ContractError(
            f"resolved {len(records)} tasks; expected {CORPUS_TASK_COUNT}"
        )
    names = [record["name"] for record in records]
    if len(names) != len(set(names)):
        raise ContractError("Terminal-Bench corpus contains duplicate task names")

    ranked = sorted(
        records, key=lambda record: (record["expert_time_seconds"], record["name"])
    )
    for index, record in enumerate(ranked):
        record["expert_time_quartile"] = min(4, (index * 4 // len(ranked)) + 1)

    return {
        "schema_version": MANIFEST_SCHEMA,
        "harbor": {"version": HARBOR_VERSION, "commit": HARBOR_COMMIT},
        "reward_contracts": {
            "schema_version": "koed-terminal-bench-reward-contracts-v1",
            "sha256": _sha256_file(REWARD_CONTRACTS_PATH),
        },
        "terminal_bench": {
            "version": TB_VERSION,
            "commit": TB_COMMIT,
            "repository": TB_GIT_URL,
            "dataset": {"kind": "implicit_git", "repo": TB_REPO, "path": "tasks"},
        },
        "task_count": len(records),
        "tasks": records,
    }


def _subset_manifest(
    corpus: dict[str, Any], names: tuple[str, ...], profile: str
) -> dict[str, Any]:
    by_name = {task["name"]: task for task in corpus["tasks"]}
    missing = sorted(set(names) - by_name.keys())
    if missing:
        raise ContractError(f"{profile} tasks missing from corpus: {missing}")
    fields = (
        "name",
        "source_path",
        "harbor_task_checksum",
        "task_digest",
        "category",
        "expert_time_seconds",
        "agent_timeout_seconds",
        "verifier_timeout_seconds",
        "expert_time_quartile",
        "resource_class",
        "primary_reward",
        "reward_contract",
    )
    return {
        "schema_version": "koed-terminal-bench-subset-v2",
        "profile": profile,
        "corpus_schema_version": corpus["schema_version"],
        "terminal_bench_commit": TB_COMMIT,
        "selection": {
            "version": 1,
            "seed": "koed-experience-replay-tb3-subsets-v1",
            "uses_replay_results": False,
        },
        "task_count": len(names),
        "tasks": [{field: by_name[name][field] for field in fields} for name in names],
    }


def write_manifests(source: Path, output_dir: Path) -> None:
    corpus = build_manifest(source)
    _atomic_json(output_dir / "tb3-v3.0.0.json", corpus)
    _atomic_json(
        output_dir / "quick-12.json", _subset_manifest(corpus, QUICK_TASKS, "quick")
    )
    standard = QUICK_TASKS + STANDARD_EXTRA_TASKS
    _atomic_json(
        output_dir / "standard-24.json", _subset_manifest(corpus, standard, "standard")
    )


def build_tb4_manifest(source: Path, reward_contracts: Path) -> dict[str, Any]:
    source = source.resolve()
    _verify_source_checkout(source, TB4_COMMIT)
    dataset_path = source / "tasks" / "dataset.toml"
    if _sha256_file(dataset_path) != f"sha256:{TB4_DATASET_SHA256}":
        raise ContractError("TB4_DATASET_INVENTORY_MISMATCH")
    inventory = tomllib.loads(dataset_path.read_text())["tasks"]
    expected = {task["name"]: task["digest"] for task in inventory}
    if len(expected) != TB4_TASK_COUNT or len(inventory) != TB4_TASK_COUNT:
        raise ContractError("TB4_DATASET_INVENTORY_MISMATCH")
    contracts = _load_reward_contracts(reward_contracts, TB4_COMMIT, TB4_TASK_COUNT)
    if set(contracts) != set(expected):
        raise ContractError("INCOMPLETE_REWARD_CONTRACT_MAPPING")
    records = sorted(
        (
            _task_record(
                source / "tasks" / name.removeprefix("terminal-bench/"), contracts
            )
            for name in expected
        ),
        key=lambda record: record["name"],
    )
    if {task["name"]: task["task_digest"] for task in records} != expected:
        raise ContractError("TB4_TASK_CONTENT_MISMATCH")
    ranked = sorted(
        records, key=lambda record: (record["expert_time_seconds"], record["name"])
    )
    for index, record in enumerate(ranked):
        record["expert_time_quartile"] = min(4, index * 4 // len(ranked) + 1)
    return {
        "schema_version": "koed-terminal-bench-corpus-v3",
        "harbor": {"version": HARBOR_VERSION, "commit": HARBOR_COMMIT},
        "reward_contracts": {
            "schema_version": "koed-terminal-bench-reward-contracts-v1",
            "sha256": _sha256_file(reward_contracts),
        },
        "terminal_bench": {
            "version": TB4_VERSION,
            "commit": TB4_COMMIT,
            "repository": TB_GIT_URL,
            "dataset": {
                "kind": "implicit_git",
                "repo": f"harbor-framework/terminal-bench@{TB4_COMMIT}",
                "path": "tasks",
            },
            "dataset_inventory_sha256": TB4_DATASET_SHA256,
        },
        "task_count": len(records),
        "tasks": records,
    }


def _published_hub_dataset() -> dict[str, str]:
    return {
        "kind": "published_hub",
        "name": TB4_HUB_DATASET_NAME,
        "ref": TB4_HUB_DATASET_REF,
    }


def _published_hub_metadata() -> dict[str, Any]:
    return {"version": "3.0.1", "revision": 4, "content_hash": TB4_HUB_DATASET_REF}


def _manifest_dataset_config(
    manifest: dict[str, Any], task_name: str | None = None
) -> DatasetConfig:
    dataset = manifest["terminal_bench"]["dataset"]
    if dataset.get("kind") == "published_hub":
        return DatasetConfig(
            name=dataset["name"],
            ref=dataset["ref"],
            task_names=[task_name] if task_name else None,
            download_dir=_validated_task_cache_directory(),
        )
    return DatasetConfig(
        repo=dataset["repo"],
        path=Path(dataset.get("path", "tasks")),
        task_names=[task_name.split("/")[-1]] if task_name else None,
    )


def _validated_task_cache_directory(explicit: Path | None = None) -> Path | None:
    configured = explicit if explicit is not None else os.environ.get(TASK_CACHE_ENV)
    if configured is None:
        return None
    path = Path(configured)
    try:
        info = path.lstat()
        if (
            not path.is_absolute()
            or path.resolve(strict=True) != path
            or not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o700
        ):
            raise ContractError("UNSAFE_TASK_CACHE_DIRECTORY")
        # Check reused caches before the native client can write through an
        # attacker-controlled escaping directory link. Contents are rehashed
        # against each immutable package reference after native resolution.
        _validate_extracted_package(path)
    except OSError:
        raise ContractError("UNSAFE_TASK_CACHE_DIRECTORY") from None
    return path


def _manifest_source(manifest: dict[str, Any]) -> str:
    dataset = manifest["terminal_bench"]["dataset"]
    return (
        dataset["name"] if dataset.get("kind") == "published_hub" else dataset["repo"]
    )


async def _download_task_configs(configs: list[TaskConfig]) -> dict[Any, Any]:
    task_ids = [task.get_task_id() for task in configs]
    results = (
        await TaskClient().download_tasks(
            task_ids=task_ids,
            overwrite=any(task.overwrite for task in configs),
            output_dir=next(
                (
                    task.download_dir
                    for task in configs
                    if task.download_dir is not None
                ),
                None,
            ),
        )
    ).results
    if len(results) != len(task_ids):
        raise ContractError("TASK_DOWNLOAD_RESULT_COUNT_MISMATCH")
    return dict(zip(task_ids, results))


def _published_task_record(
    config: TaskConfig, download: Any, contracts: dict[str, dict[str, Any]]
) -> dict[str, Any]:
    task_id = config.get_task_id()
    if not isinstance(task_id, PackageTaskId) or not re.fullmatch(
        r"sha256:[a-f0-9]{64}", task_id.ref or ""
    ):
        raise ContractError("INVALID_PUBLISHED_TASK_PACKAGE")
    if config.download_dir is not None and not download.path.is_relative_to(
        config.download_dir
    ):
        raise ContractError("PUBLISHED_TASK_OUTSIDE_CONFIGURED_CACHE")
    _validate_extracted_package(download.path)
    record = _task_record(download.path, contracts)
    # TaskClient may reuse an existing cache without hashing its contents.
    # Recompute the package hash even when the native download reports a hit.
    if (
        record["name"] != task_id.get_name()
        or record["task_digest"] != task_id.ref
        or getattr(download, "content_hash", None)
        != task_id.ref.removeprefix("sha256:")
    ):
        raise ContractError("PUBLISHED_TASK_CONTENT_MISMATCH")
    task_config = tomllib.loads((download.path / "task.toml").read_text())
    gpu_declarations = _task_gpu_declarations(task_config)
    environment_image = task_config.get("environment", {}).get("docker_image")
    verifier = task_config.get("verifier", {})
    verifier_image = verifier.get("environment", {}).get("docker_image")
    for image in (environment_image, verifier_image):
        if not isinstance(image, str):
            raise ContractError("PUBLISHED_TASK_IMAGE_PIN_REQUIRED")
        _validate_pinned_task_image(image)
    if verifier.get("environment_mode") != "separate":
        raise ContractError("PUBLISHED_SEPARATE_VERIFIER_REQUIRED")
    return {
        **record,
        **gpu_declarations,
        "resource_class": "gpu" if any(gpu_declarations.values()) else "cpu",
        "source_path": None,
        "package": {"name": config.name, "ref": config.ref},
        "environment_image": environment_image,
        "verifier_image": verifier_image,
    }


def _validate_extracted_package(path: Path) -> None:
    """Apply the native tar data-filter boundary to reused package caches too."""
    root = path.absolute()
    if not root.is_dir() or root.resolve() != root:
        raise ContractError("UNSAFE_PUBLISHED_TASK_PATH")
    for directory, directories, files in os.walk(root, followlinks=False):
        for name in directories + files:
            entry = Path(directory) / name
            mode = entry.lstat().st_mode
            if stat.S_ISLNK(mode):
                if not entry.resolve(strict=True).is_relative_to(root):
                    raise ContractError("UNSAFE_PUBLISHED_TASK_LINK")
            elif not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                raise ContractError("UNSAFE_PUBLISHED_TASK_FILE")


async def build_tb4_published_hub_manifest(
    reward_contracts: Path, task_cache_dir: Path | None = None
) -> dict[str, Any]:
    """Explicit, download-capable export through Harbor's native package API."""
    contracts = _load_reward_contracts(reward_contracts, TB4_COMMIT, TB4_TASK_COUNT)
    dataset = DatasetConfig(
        name=TB4_HUB_DATASET_NAME,
        ref=TB4_HUB_DATASET_REF,
        download_dir=_validated_task_cache_directory(task_cache_dir),
    )
    configs = await dataset.get_task_configs(disable_verification=False)
    if (
        dataset.ref != TB4_HUB_DATASET_REF
        or len(configs) != TB4_TASK_COUNT
        or {config.name for config in configs} != set(contracts)
    ):
        raise ContractError("PUBLISHED_DATASET_INVENTORY_MISMATCH")
    downloads = await _download_task_configs(configs)
    records = sorted(
        (
            _published_task_record(config, downloads[config.get_task_id()], contracts)
            for config in configs
        ),
        key=lambda task: task["name"],
    )
    ranked = sorted(
        records, key=lambda task: (task["expert_time_seconds"], task["name"])
    )
    for index, task in enumerate(ranked):
        task["expert_time_quartile"] = min(4, index * 4 // len(ranked) + 1)
    return {
        "schema_version": TB4_HUB_SCHEMA,
        "harbor": {"version": HARBOR_VERSION, "commit": HARBOR_COMMIT},
        "reward_contracts": {
            "schema_version": "koed-terminal-bench-reward-contracts-v1",
            "sha256": _sha256_file(reward_contracts),
        },
        "terminal_bench": {
            "version": TB4_VERSION,
            "commit": TB4_COMMIT,
            "repository": TB_GIT_URL,
            "dataset": _published_hub_dataset(),
        },
        "public_reference_job_id": TB4_REFERENCE_JOB_ID,
        "published_dataset": _published_hub_metadata(),
        "task_count": len(records),
        "tasks": records,
    }


def load_and_verify_manifest(path: Path) -> dict[str, Any]:
    manifest = json.loads(path.read_text(), object_pairs_hook=_reject_duplicate_pairs)
    hub = manifest.get("schema_version") == TB4_HUB_SCHEMA
    tb4 = hub
    commit = TB4_COMMIT if tb4 else TB_COMMIT
    count = TB4_TASK_COUNT if tb4 else CORPUS_TASK_COUNT
    version = TB4_VERSION if tb4 else TB_VERSION
    if manifest.get("schema_version") not in {
        MANIFEST_SCHEMA,
        TB4_HUB_SCHEMA,
    }:
        raise ContractError("unsupported corpus manifest schema")
    if manifest.get("task_count") != count:
        raise ContractError(f"corpus manifest does not contain exactly {count} tasks")
    harbor = manifest.get("harbor", {})
    terminal_bench = manifest.get("terminal_bench", {})
    if harbor != {"version": HARBOR_VERSION, "commit": HARBOR_COMMIT}:
        raise ContractError("corpus manifest Harbor pin differs from the runner")
    if terminal_bench.get("commit") != commit or (
        tb4 and terminal_bench.get("version") != version
    ):
        raise ContractError(
            "corpus manifest Terminal-Bench pin differs from the runner"
        )
    dataset = terminal_bench.get("dataset", {})
    published = manifest.get("published_dataset", {})
    if hub and (
        dataset != _published_hub_dataset()
        or manifest.get("public_reference_job_id") != TB4_REFERENCE_JOB_ID
        or not isinstance(published, dict)
        or published.get("content_hash") != TB4_HUB_DATASET_REF
        or not isinstance(published.get("version"), str)
        or type(published.get("revision")) is not int
    ):
        raise ContractError("PUBLISHED_DATASET_PIN_MISMATCH")
    if not hub and dataset != {
        "kind": "implicit_git",
        "repo": f"harbor-framework/terminal-bench@{commit}",
        "path": "tasks",
    }:
        raise ContractError(
            "corpus manifest does not use the pinned implicit Git dataset"
        )
    tasks = manifest.get("tasks", [])
    names = [task.get("name") for task in tasks]
    if len(names) != count or len(set(names)) != count:
        raise ContractError("corpus manifest task names are incomplete or duplicated")
    reward_mapping = manifest.get("reward_contracts")
    if tb4:
        if (
            (
                not hub
                and terminal_bench.get("dataset_inventory_sha256") != TB4_DATASET_SHA256
            )
            or not isinstance(reward_mapping, dict)
            or reward_mapping.get("schema_version")
            != "koed-terminal-bench-reward-contracts-v1"
            or not re.fullmatch(
                r"sha256:[a-f0-9]{64}", str(reward_mapping.get("sha256", ""))
            )
        ):
            raise ContractError("TB4_DATASET_INVENTORY_MISMATCH")
        contracts = {
            task["name"]: _validate_reward_contract(task.get("reward_contract"))
            for task in tasks
        }
    else:
        contracts = _load_reward_contracts()
    expected_mapping = {
        "schema_version": "koed-terminal-bench-reward-contracts-v1",
        "sha256": _sha256_file(REWARD_CONTRACTS_PATH),
    }
    if not tb4 and reward_mapping is not None and reward_mapping != expected_mapping:
        raise ContractError("REWARD_CONTRACT_MAPPING_MISMATCH")
    if not tb4:
        manifest["reward_contracts"] = expected_mapping
    for task in tasks:
        name = task["name"]
        if tb4 and (
            not re.fullmatch(r"terminal-bench/[a-z0-9][a-z0-9-]*", str(name))
            or (
                not hub
                and not re.fullmatch(
                    r"tasks/[a-z0-9][a-z0-9-]*", str(task.get("source_path", ""))
                )
            )
            or any(
                not re.fullmatch(r"sha256:[a-f0-9]{64}", str(task.get(field, "")))
                for field in ("task_digest", "harbor_task_checksum")
            )
        ):
            raise ContractError("INVALID_TASK_IDENTITY")
        if hub:
            _validate_task_hardware(task, "all", True)
            if task.get("source_path") is not None or task.get("package") != {
                "name": name,
                "ref": task.get("task_digest"),
            }:
                raise ContractError("INVALID_PUBLISHED_TASK_PACKAGE")
            for image_field in ("environment_image", "verifier_image"):
                image = task.get(image_field)
                if not isinstance(image, str):
                    raise ContractError("PUBLISHED_TASK_IMAGE_PIN_REQUIRED")
                _validate_pinned_task_image(image)
        for timeout_field in (
            "agent_timeout_seconds",
            "verifier_timeout_seconds",
        ):
            value = task.get(timeout_field)
            if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
                raise ContractError("INVALID_TASK_TIMEOUT_CONTRACT")
        contract = contracts.get(name)
        if contract is None:
            raise ContractError("MISSING_TASK_REWARD_CONTRACT")
        primary = contract["primary_field"]
        expected_primary = {
            "field": primary,
            **contract["metrics"][primary],
            "success": contract["success"],
        }
        if task.get("primary_reward") != expected_primary:
            raise ContractError("PRIMARY_REWARD_CONTRACT_MISMATCH")
        if (
            task.get("reward_contract") is not None
            and task["reward_contract"] != contract
        ):
            raise ContractError("REWARD_CONTRACT_MISMATCH")
        task["reward_contract"] = copy.deepcopy(contract)
    return manifest


def _installed_harbor_commit() -> str | None:
    direct_url = importlib.metadata.distribution("harbor").read_text("direct_url.json")
    if not direct_url:
        return None
    return json.loads(direct_url).get("vcs_info", {}).get("commit_id")


def verify_runtime(project_dir: Path) -> dict[str, str]:
    version = importlib.metadata.version("harbor")
    commit = _installed_harbor_commit()
    if version != HARBOR_VERSION or commit != HARBOR_COMMIT:
        raise ContractError(
            f"installed Harbor is {version}@{commit}; expected {HARBOR_VERSION}@{HARBOR_COMMIT}"
        )
    lock_path = project_dir / "uv.lock"
    lock_text = lock_path.read_text()
    if HARBOR_COMMIT not in lock_text:
        raise ContractError("uv.lock does not contain the pinned Harbor commit")
    return {
        "harbor_version": version,
        "harbor_commit": commit,
        "uv_lock_sha256": _sha256_file(lock_path),
    }


def _trial_dir(event: TrialHookEvent) -> Path:
    parsed = urlparse(event.result.trial_uri)
    if parsed.scheme != "file":
        raise ContractError(f"Harbor trial URI is not local: {event.result.trial_uri}")
    return Path(unquote(parsed.path))


class CodexCredentialRedactor:
    """Keep only explicitly supplied execution credentials in process memory."""

    def __init__(self) -> None:
        self.secrets: set[str] = set()
        self.failed = False
        configured = os.environ.get("KOED_BENCHMARK_CODEX_AUTHORITY_FILE")
        if not configured:
            raise ContractError("CODEX_CREDENTIAL_SNAPSHOT_UNAVAILABLE")
        self.authority = Path(configured)
        if (
            not self.authority.is_absolute()
            or str(self.authority) != os.environ.get("CODEX_AUTH_JSON_PATH")
            or self.authority.resolve() != self.authority
        ):
            raise ContractError("CODEX_CREDENTIAL_SNAPSHOT_UNAVAILABLE")
        self.capture()

    def capture(self) -> None:
        if self.failed:
            raise ContractError("CODEX_CREDENTIAL_SNAPSHOT_UNAVAILABLE")
        bridge_token = os.environ.get("KOED_BENCHMARK_MCP_TOKEN")
        if bridge_token:
            self.secrets.add(bridge_token)
        try:
            lease = self.authority.with_name(
                self.authority.name + ".koed-benchmark-lease"
            ).lstat()
            if (
                not stat.S_ISREG(lease.st_mode)
                or lease.st_uid != os.getuid()
                or stat.S_IMODE(lease.st_mode) != 0o600
            ):
                raise ValueError
            descriptor = os.open(
                self.authority, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            )
            with os.fdopen(descriptor, "rb") as handle:
                before = os.fstat(handle.fileno())
                if (
                    not stat.S_ISREG(before.st_mode)
                    or before.st_uid != os.getuid()
                    or stat.S_IMODE(before.st_mode) != 0o600
                    or before.st_nlink != 1
                    or before.st_size > 1024 * 1024
                ):
                    raise ValueError
                payload = json.loads(
                    handle.read(1024 * 1024 + 1),
                    object_pairs_hook=_reject_duplicate_pairs,
                )
                after = self.authority.lstat()
                if any(
                    getattr(before, field) != getattr(after, field)
                    for field in (
                        "st_dev",
                        "st_ino",
                        "st_size",
                        "st_mtime_ns",
                        "st_ctime_ns",
                    )
                ):
                    raise ValueError
            tokens = payload.get("tokens") if isinstance(payload, dict) else None
            if not isinstance(tokens, dict):
                raise ValueError
            values = []
            for field in ("access_token", "refresh_token", "id_token"):
                value = tokens.get(field)
                if value is None and field == "id_token":
                    continue
                if not isinstance(value, str) or not value:
                    raise ValueError
                values.append(value)
            self.secrets.update(values)
        except (OSError, ValueError, TypeError, ContractError):
            self.failed = True
            raise ContractError("CODEX_CREDENTIAL_SNAPSHOT_UNAVAILABLE") from None

    def redact(self, value: Any) -> Any:
        if isinstance(value, str):
            for secret in sorted(self.secrets, key=len, reverse=True):
                value = value.replace(secret, "[REDACTED]")
            return value
        if isinstance(value, list):
            return [self.redact(item) for item in value]
        if isinstance(value, dict):
            return {self.redact(key): self.redact(item) for key, item in value.items()}
        return value


@dataclass
class CodexStreamCleanupWitness:
    uncertain: bool = False


_CODEX_STREAM_WITNESS: ContextVar[CodexStreamCleanupWitness | None] = ContextVar(
    "koed_codex_stream_cleanup", default=None
)
_NATIVE_STREAM_SCOPE: ContextVar[object | None] = ContextVar(
    "koed-native-stream-scope", default=None
)


def _freeze_file(
    source: Path,
    destination: Path,
    *,
    relative_path: str | None = None,
    scrub_claude: bool = False,
    reject_codex_reasoning: bool = False,
    codex_credentials: CodexCredentialRedactor | None = None,
) -> dict[str, Any]:
    if not source.is_file() or source.is_symlink():
        raise ContractError("SOURCE_TRAJECTORY_MISSING_OR_UNSAFE")
    if destination.exists() or destination.is_symlink():
        raise ContractError("OUTPUT_ALREADY_EXISTS")
    source_fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW)
    before = os.fstat(source_fd)
    if before.st_size > MAX_TRAJECTORY_BYTES:
        os.close(source_fd)
        raise ContractError("source trajectory exceeds the 256 MiB raw limit")
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(
        prefix=f".{destination.name}.", dir=destination.parent
    )
    temporary_path = Path(temporary)
    digest = hashlib.sha256()
    copied = 0
    try:
        with os.fdopen(source_fd, "rb") as src, os.fdopen(fd, "wb") as dst:
            if reject_codex_reasoning:
                payload = json.load(src, object_pairs_hook=_reject_duplicate_pairs)
                if not isinstance(payload, dict) or not isinstance(
                    payload.get("steps"), list
                ):
                    raise ContractError("INVALID_CODEX_TRAJECTORY")
                for step in payload["steps"]:
                    if not isinstance(step, dict):
                        raise ContractError("INVALID_CODEX_TRAJECTORY")
                    if step.get("source") == "agent" and step.get("reasoning_content"):
                        raise ContractError("UNEXPECTED_CODEX_REASONING_CAPTURE")
                src.seek(0)
            if scrub_claude or codex_credentials is not None:
                raw = src.read(MAX_TRAJECTORY_BYTES + 1)
                if len(raw) > MAX_TRAJECTORY_BYTES:
                    raise ContractError(
                        "CLAUDE_TRAJECTORY_TOO_LARGE"
                        if scrub_claude
                        else "CODEX_TRAJECTORY_TOO_LARGE"
                    )
                if scrub_claude:
                    chunk = _scrub_claude_trajectory(raw)
                else:
                    codex_credentials.capture()
                    payload = json.loads(raw, object_pairs_hook=_reject_duplicate_pairs)
                    chunk = (
                        json.dumps(codex_credentials.redact(payload), ensure_ascii=True)
                        + "\n"
                    ).encode()
                copied = len(raw)
                digest.update(chunk)
                dst.write(chunk)
            while not (scrub_claude or codex_credentials is not None) and (
                chunk := src.read(1024 * 1024)
            ):
                copied += len(chunk)
                if copied > MAX_TRAJECTORY_BYTES:
                    raise ContractError(
                        "source trajectory grew beyond the 256 MiB raw limit"
                    )
                digest.update(chunk)
                dst.write(chunk)
            dst.flush()
            os.fsync(dst.fileno())
        after = os.stat(source, follow_symlinks=False)
        identity_before = (
            before.st_dev,
            before.st_ino,
            before.st_size,
            before.st_mtime_ns,
        )
        identity_after = (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns)
        if identity_before != identity_after or copied != after.st_size:
            raise ContractError("source trajectory changed while being frozen")
        try:
            os.link(temporary_path, destination)
        except FileExistsError as error:
            raise ContractError("OUTPUT_ALREADY_EXISTS") from error
        temporary_path.unlink()
        directory_fd = os.open(destination.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        temporary_path.unlink(missing_ok=True)
    frozen_stat = destination.stat()
    return {
        "relative_path": relative_path or destination.name,
        "sha256": f"sha256:{digest.hexdigest()}",
        "size_bytes": frozen_stat.st_size,
        "file_identity": {
            "device": frozen_stat.st_dev,
            "inode": frozen_stat.st_ino,
        },
    }


def _scrub_claude_trajectory(raw: bytes) -> bytes:
    root = json.loads(raw, object_pairs_hook=_reject_duplicate_pairs)
    if not isinstance(root, dict) or not isinstance(root.get("steps"), list):
        raise ContractError("INVALID_CLAUDE_TRAJECTORY")
    for step in root["steps"]:
        if not isinstance(step, dict):
            raise ContractError("INVALID_CLAUDE_TRAJECTORY")
        if step.get("source") == "agent":
            step.pop("reasoning_content", None)
    # Exact secret replacement also covers accidental disclosure in tool output.
    secrets = [
        os.environ.get(key, "")
        for key in ("CLAUDE_CODE_OAUTH_TOKEN", "KOED_BENCHMARK_MCP_TOKEN")
    ]

    def redact(value: Any) -> Any:
        if isinstance(value, str):
            for secret in secrets:
                if secret:
                    value = value.replace(secret, "[REDACTED]")
            return value
        if isinstance(value, list):
            return [redact(item) for item in value]
        if isinstance(value, dict):
            return {redact(key): redact(item) for key, item in value.items()}
        return value

    return (json.dumps(redact(root), ensure_ascii=True) + "\n").encode()


FAILURE_STAGES = frozenset(
    {
        "request_setup",
        "native_job",
        "agent",
        "verification",
        "postprocessing",
        "result_publication",
    }
)
MCP_READINESS_FAILURE_CODES = frozenset(
    {
        "MCP_BRIDGE_READINESS_TOOLS_UNAVAILABLE",
        "MCP_BRIDGE_READINESS_TCP_TIMEOUT",
        "MCP_BRIDGE_READINESS_SHELL_FAILED",
        "MCP_BRIDGE_READINESS_EXEC_FAILED",
        "MCP_BRIDGE_READINESS_EXEC_TIMEOUT",
        "MCP_BRIDGE_READINESS_RESPONSE_INVALID",
        "MCP_BRIDGE_READINESS_CANCELLED",
        "MCP_BRIDGE_READINESS_DIAGNOSTIC_FAILED",
    }
)
_MCP_READINESS_OBSERVER: ContextVar[Callable[[dict[str, Any]], None] | None] = (
    ContextVar("koed_mcp_readiness_observer", default=None)
)
SAFE_FAILURE_CODES = frozenset(
    {
        "HARBOR_POST_VERIFIER_FAILURE",
        "HARBOR_AGENT_PHASE_FAILURE",
        "HARBOR_PRE_AGENT_FAILURE",
        "CLAUDE_CLEANUP_UNCONFIRMED",
        "CODEX_STREAM_CLEANUP_UNCONFIRMED",
        "NATIVE_STREAM_CLEANUP_UNCONFIRMED",
        "REPLAY_TRAJECTORY_CHANGED_AFTER_CAPTURE",
        "UNEXPECTED_CODEX_REASONING_CAPTURE",
        "GPU_TASK_REQUIRES_TASK_HARDWARE_ALL",
        "FROZEN_CAPTURE_LIFECYCLE_INCOMPLETE",
        "FROZEN_CAPTURE_IDENTITY_MISMATCH",
        "FROZEN_CAPTURE_UNAVAILABLE",
        "FROZEN_CAPTURE_DIGEST_MISMATCH",
        "FROZEN_CAPTURE_INVALID_ATIF",
        "FROZEN_CAPTURE_INVALID_TOOL_CALLS",
        "CLAUDE_NATIVE_FLAGS_IDENTITY_MISMATCH",
        "CLAUDE_NATIVE_FLAGS_RENDER_CHANGED",
        "CLAUDE_NATIVE_FLAGS_NOT_RENDERED",
        "CODEX_AUTH_AUTHORITY_IMAGE_USER_UNSUPPORTED",
    }
    | MCP_READINESS_FAILURE_CODES
)


def _safe_native_exception(info: Any) -> dict[str, Any] | None:
    if info is None:
        return None
    known_types = {
        "RuntimeError",
        "ValueError",
        "TypeError",
        "AttributeError",
        "KeyError",
        "OSError",
        "PermissionError",
        "FileNotFoundError",
        "AssertionError",
        "TimeoutError",
        "CancelledError",
        "ValidationError",
        "ContractError",
        "AgentTimeoutError",
        "NonZeroAgentExitCodeError",
        "AgentAuthenticationError",
        "ModelNotFoundError",
        "NetworkConnectionError",
        "ExceptionGroup",
    }
    known_files = {
        "runner.py",
        "job.py",
        "trial.py",
        "single_step.py",
        "multi_step.py",
        "base.py",
        "claude_code.py",
        "docker.py",
        "model_connection.py",
    }
    known_functions = {
        "run",
        "_run",
        "_run_agent",
        "_run_agent_phase",
        "_sync_agent_output",
        "_download_agent_logs",
        "_upload_agent_logs",
        "populate_context_post_run",
        "_get_session_dir",
        "_session_dirs",
        "_convert_events_to_trajectory",
        "_convert_event_to_step",
        "_build_metrics",
        "exec_as_agent",
        "exec",
        "_collect_artifacts",
        "_collect_artifacts_phased",
        "_recover_outputs",
        "_finalize",
        "_emit",
        "on_trial_ended",
        "on_agent_ended",
        "on_verification_started",
        "prepare_logs_for_host",
        "_execute_request",
    }
    exception_type = getattr(info, "exception_type", None)
    message = getattr(info, "exception_message", None)
    trace = getattr(info, "exception_traceback", None)
    exit_code = getattr(info, "exit_code", None)
    safe_type = (
        exception_type
        if isinstance(exception_type, str) and exception_type in known_types
        else None
    )
    frames = []
    if isinstance(trace, str):
        harbor_root = Path(sys.modules[Job.__module__].__file__).resolve().parent
        for line in trace[:262144].splitlines():
            match = re.fullmatch(
                r'\s*File "([^"\n]+)", line ([0-9]{1,7}), in ([A-Za-z_][A-Za-z0-9_]*)',
                line,
            )
            if match is None:
                continue
            source = Path(match[1])
            if source != Path(__file__).resolve() and not source.is_relative_to(
                harbor_root
            ):
                continue
            if source.name not in known_files:
                continue
            frames.append(
                {
                    "file": source.name,
                    "function": match[3] if match[3] in known_functions else None,
                    "line": int(match[2]),
                }
            )
    return {
        "schema_version": "koed-harbor-native-exception-v1",
        "exception_type": safe_type,
        "classification": {
            "CancelledError": "cancelled",
            "AgentTimeoutError": "timeout",
            "TimeoutError": "timeout",
            "NonZeroAgentExitCodeError": "native_exit",
            "AgentAuthenticationError": "authentication",
            "ModelNotFoundError": "model_unavailable",
            "NetworkConnectionError": "network",
        }.get(safe_type, "other"),
        "exit_code": exit_code
        if type(exit_code) is int and -255 <= exit_code <= 255
        else None,
        "exception_type_sha256": hashlib.sha256(
            exception_type[:4096].encode()
        ).hexdigest()
        if isinstance(exception_type, str)
        else None,
        "message_sha256": hashlib.sha256(message[:65536].encode()).hexdigest()
        if isinstance(message, str)
        else None,
        "message_truncated": isinstance(message, str) and len(message) > 65536,
        "frames": frames[-8:],
    }


def _safe_verifier_diagnostics(trial_dir: Path) -> dict[str, Any] | None:
    """Recognize structured pytest summary lines without retaining grader text."""
    limit = 64 * 1024
    checks: set[tuple[str, str]] = set()
    inspected = 0
    truncated = False
    try:
        directory = os.open(
            trial_dir / "verifier", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        )
    except OSError:
        return None
    try:
        for name in ("test-stdout.txt", "test-stderr.txt"):
            try:
                fd = os.open(
                    name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory
                )
                with os.fdopen(fd, "rb") as handle:
                    info = os.fstat(handle.fileno())
                    if not stat.S_ISREG(info.st_mode):
                        continue
                    skipped = info.st_size > limit
                    handle.seek(max(0, info.st_size - limit))
                    data = handle.read(limit)
                    inspected += 1
                    truncated |= skipped
                    lines = data.splitlines()
                    for line in lines[1:] if skipped else lines:
                        match = re.fullmatch(
                            rb"(FAILED|ERROR) +([^\s:]+::[^\s]+)(?: +-.{0,2048})?",
                            line,
                        )
                        if match:
                            if len(checks) >= 32:
                                truncated = True
                                break
                            category = "failed" if match[1] == b"FAILED" else "error"
                            checks.add((category, hashlib.sha256(match[2]).hexdigest()))
            except OSError:
                continue
    finally:
        os.close(directory)
    if not inspected:
        return None
    return {
        "schema_version": "koed-harbor-verifier-diagnostics-v1",
        "logs_inspected": inspected,
        "truncated": truncated,
        "checks": [
            {"category": category, "check_id_sha256": digest}
            for category, digest in sorted(checks)
        ],
    }


@dataclass
class RunDiagnostics:
    failure_path: Path
    metadata_path: Path
    task_name: str
    stage: str = "request_setup"
    metadata_written: bool = False
    readiness_checks: list[dict[str, Any]] = field(default_factory=list)
    readiness_failure_code: str | None = None
    readiness_written: bool = False

    @property
    def readiness_path(self) -> Path:
        return self.metadata_path.with_name(
            self.metadata_path.name.removesuffix(".native-metadata.json")
            + ".mcp-readiness.json"
        )

    def capture_readiness(self, record: dict[str, Any]) -> None:
        if record["code"] in MCP_READINESS_FAILURE_CODES:
            self.readiness_failure_code = self.readiness_failure_code or record["code"]
            self.stage = "agent"
        self.readiness_checks = [*self.readiness_checks[-7:], record]
        try:
            _atomic_json(
                self.readiness_path,
                {
                    "schema_version": "koed-harbor-mcp-readiness-v1",
                    "checks": self.readiness_checks,
                },
                no_overwrite=not self.readiness_written,
            )
        except Exception:
            self.readiness_failure_code = (
                self.readiness_failure_code or "MCP_BRIDGE_READINESS_DIAGNOSTIC_FAILED"
            )
            self.stage = "agent"
            raise
        self.readiness_written = True

    def capture(
        self, trial: Any, recorder: Any, reward_contract: dict[str, Any]
    ) -> None:
        def number(value: Any, integer: bool = False) -> int | float | None:
            if (
                isinstance(value, bool)
                or not isinstance(value, (int, float))
                or not math.isfinite(value)
                or value < 0
                or (integer and not isinstance(value, int))
                or (integer and value > 2**53 - 1)
            ):
                return None
            return value

        verifier = getattr(trial, "verifier_result", None)
        reward_status = "absent"
        reward_value = passed = None
        if verifier is not None:
            try:
                values = _validate_reward_values(verifier.rewards, reward_contract)
                outcome = _trial_outcome(values, None, reward_contract["primary_field"])
                reward_value = outcome["primary_reward"]["value"]
                passed = outcome["primary_reward"]["passed"]
                reward_status = "available"
            except (ContractError, TypeError, ValueError, KeyError, AttributeError):
                reward_status = "invalid"
        context = getattr(trial, "agent_result", None)
        identity_matches_request = getattr(trial, "task_name", None) == self.task_name
        if not identity_matches_request:
            reward_status, reward_value, passed = "invalid", None, None
        trial_id = str(getattr(trial, "id", ""))
        if not re.fullmatch(
            r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}", trial_id
        ):
            trial_id = None
        payload = {
            "schema_version": "koed-harbor-native-metadata-v1",
            "diagnostic_only": True,
            "full_capture_complete": False,
            "task_name": self.task_name,
            "trial_id": trial_id,
            "identity_matches_request": identity_matches_request,
            "reward": {
                "status": reward_status,
                "value": reward_value,
                "passed": passed,
            },
            "usage": {
                "input_tokens": number(getattr(context, "n_input_tokens", None), True),
                "cached_input_tokens": number(
                    getattr(context, "n_cache_tokens", None), True
                ),
                "output_tokens": number(
                    getattr(context, "n_output_tokens", None), True
                ),
                "api_equivalent_cost_estimate_usd": number(
                    getattr(context, "cost_usd", None)
                ),
            },
            "phase_timings": {
                key: number(getattr(recorder, key, None))
                for key in ("setup_ms", "agent_ms", "verifier_ms")
            },
            "native_exception_present": getattr(trial, "exception_info", None)
            is not None,
            "native_exception": _safe_native_exception(
                getattr(trial, "exception_info", None)
            ),
        }
        trial_dir = getattr(recorder, "trial_dir", None)
        if isinstance(trial_dir, Path) and passed is not True:
            diagnostic = _safe_verifier_diagnostics(trial_dir)
            if diagnostic is not None:
                payload["verifier_diagnostics"] = diagnostic
        _atomic_json(
            self.metadata_path, payload, no_overwrite=not self.metadata_written
        )
        self.metadata_written = True

    def failure(self, error: BaseException) -> str:
        stage = self.stage if self.stage in FAILURE_STAGES else "request_setup"
        kind = next(
            (
                name
                for cls, name in (
                    (ContractError, "contract"),
                    (asyncio.CancelledError, "cancelled"),
                    (TypeError, "type"),
                    (ValueError, "value"),
                    (KeyError, "key"),
                    (AttributeError, "attribute"),
                    (OSError, "io"),
                )
                if isinstance(error, cls)
            ),
            "internal",
        )
        code = self.readiness_failure_code or (
            str(error)
            if isinstance(error, ContractError) and str(error) in SAFE_FAILURE_CODES
            else f"HARBOR_{stage.upper()}_FAILED"
        )
        metadata_sha256 = None
        if self.metadata_written:
            descriptor = os.open(self.metadata_path, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(descriptor, "rb") as handle:
                info = os.fstat(handle.fileno())
                if (
                    not stat.S_ISREG(info.st_mode)
                    or info.st_uid != os.getuid()
                    or stat.S_IMODE(info.st_mode) != 0o600
                    or info.st_size > 65536
                ):
                    raise ContractError("UNSAFE_NATIVE_DIAGNOSTIC_METADATA")
                metadata_sha256 = (
                    f"sha256:{hashlib.sha256(handle.read(65537)).hexdigest()}"
                )
        _atomic_json(
            self.failure_path,
            {
                "schema_version": "koed-harbor-failure-v1",
                "stage": stage,
                "code": code,
                "exception_kind": kind,
                "native_metadata_sha256": metadata_sha256,
            },
            no_overwrite=True,
        )
        return code


@contextlib.contextmanager
def _preserve_codex_usage_availability(harness: str):
    if harness != "codex":
        yield
        return
    original = Codex._metrics_from_token_count_payload
    descriptor = Codex.__dict__["_metrics_from_token_count_payload"]

    def capture(payload: Any):
        metrics = original(payload)
        if metrics is not None:
            info = payload.get("info")
            usage = info.get("last_token_usage") if isinstance(info, dict) else None
            if isinstance(usage, dict):
                # Harbor normalizes native zero to None; retain raw availability
                # on this same step, never substitute cumulative usage snapshots.
                metrics["extra"] = {
                    **(metrics.get("extra") or {}),
                    "koed_native_usage_v1": {
                        key: value
                        if type(value := usage.get(key)) is int
                        and 0 <= value <= 9007199254740991
                        else None
                        for key in (
                            "input_tokens",
                            "cached_input_tokens",
                            "cache_write_input_tokens",
                            "output_tokens",
                            "reasoning_output_tokens",
                        )
                    },
                }
        return metrics

    Codex._metrics_from_token_count_payload = staticmethod(capture)
    try:
        yield
    finally:
        Codex._metrics_from_token_count_payload = descriptor


@contextlib.contextmanager
def _preserve_claude_usage_availability(harness: str):
    if harness != "claude":
        yield
        return
    original = ClaudeCode._build_metrics
    descriptor = ClaudeCode.__dict__["_build_metrics"]

    def capture(usage: Any):
        metrics = original(usage)
        if metrics is not None and isinstance(usage, dict):

            def count(value: Any) -> int | None:
                return (
                    value
                    if type(value) is int and 0 <= value <= 9007199254740991
                    else None
                )

            creation = usage.get("cache_creation")
            creation = creation if isinstance(creation, dict) else {}
            metrics.extra = {
                **(metrics.extra or {}),
                "koed_native_usage_v1": {
                    **{
                        key: count(usage.get(key))
                        for key in (
                            "input_tokens",
                            "output_tokens",
                            "cache_read_input_tokens",
                            "cache_creation_input_tokens",
                        )
                    },
                    "cache_write_5m_input_tokens": count(
                        creation.get("ephemeral_5m_input_tokens")
                    ),
                    "cache_write_1h_input_tokens": count(
                        creation.get("ephemeral_1h_input_tokens")
                    ),
                },
            }
        return metrics

    ClaudeCode._build_metrics = staticmethod(capture)
    try:
        yield
    finally:
        ClaudeCode._build_metrics = descriptor


def _native_usage_from_atif(
    payload: dict[str, Any], harness: str, attempt_kind: str, reported_cost: Any
) -> dict[str, Any]:
    """Project normalized native step metrics, never final snapshots plus steps."""

    def count(value: Any) -> int | None:
        return value if type(value) is int and 0 <= value <= 9007199254740991 else None

    requests = []
    for step in payload["steps"]:
        if step.get("source") != "agent":
            continue
        metrics = step.get("metrics") or {}
        if not isinstance(metrics, dict):
            raise ContractError("FROZEN_CAPTURE_INVALID_USAGE")
        extra = metrics.get("extra") or {}
        if not isinstance(metrics, dict) or not isinstance(extra, dict):
            raise ContractError("FROZEN_CAPTURE_INVALID_USAGE")
        prompt = count(metrics.get("prompt_tokens"))
        read = count(metrics.get("cached_tokens"))
        write = count(
            extra.get(
                "cache_creation_input_tokens"
                if harness == "claude"
                else "cache_write_input_tokens"
            )
        )
        # Harbor's Claude prompt count includes uncached + cache creation + read.
        # Codex input also includes cache categories. Missing is never zero.
        uncached = (
            prompt - read - write
            if prompt is not None
            and read is not None
            and write is not None
            and prompt >= read + write
            else None
        )
        output = count(metrics.get("completion_tokens"))
        reasoning = count(extra.get("reasoning_output_tokens"))
        if harness == "codex" and "koed_native_usage_v1" in extra:
            raw_usage = extra["koed_native_usage_v1"]
            raw_usage = raw_usage if isinstance(raw_usage, dict) else {}
            prompt = count(raw_usage.get("input_tokens"))
            read = count(raw_usage.get("cached_input_tokens"))
            write = count(raw_usage.get("cache_write_input_tokens"))
            output = count(raw_usage.get("output_tokens"))
            reasoning = count(raw_usage.get("reasoning_output_tokens"))
            uncached = (
                prompt - read - write
                if prompt is not None
                and read is not None
                and write is not None
                and prompt >= read + write
                else None
            )
            if any(
                normalized is not None and normalized != raw
                for normalized, raw in (
                    (count(metrics.get("prompt_tokens")), prompt),
                    (count(metrics.get("cached_tokens")), read),
                    (count(extra.get("cache_write_input_tokens")), write),
                    (count(metrics.get("completion_tokens")), output),
                )
            ):
                uncached = None
        ttl = extra.get("cache_creation")
        ttl = ttl if isinstance(ttl, dict) else {}
        five = count(ttl.get("ephemeral_5m_input_tokens"))
        hour = count(ttl.get("ephemeral_1h_input_tokens"))
        if harness == "claude":
            # The pinned adapter normalizes missing raw fields with `or 0`.
            # Only our scoped raw-field attestation can establish known zero.
            raw_usage = extra.get("koed_native_usage_v1")
            raw_usage = raw_usage if isinstance(raw_usage, dict) else {}
            uncached = count(raw_usage.get("input_tokens"))
            read = count(raw_usage.get("cache_read_input_tokens"))
            write = count(raw_usage.get("cache_creation_input_tokens"))
            output = count(raw_usage.get("output_tokens"))
            prompt = (
                uncached + read + write
                if all(value is not None for value in (uncached, read, write))
                else None
            )
            five = count(raw_usage.get("cache_write_5m_input_tokens"))
            hour = count(raw_usage.get("cache_write_1h_input_tokens"))
        model = step.get("model_name")
        model = (
            model
            if isinstance(model, str)
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9/._-]{0,199}", model)
            else None
        )
        requests.append(
            {
                "model": model,
                "prompt_tokens": prompt,
                "input_tokens": uncached,
                "cache_read_input_tokens": read,
                "cache_write_input_tokens": write,
                "cache_write_5m_input_tokens": five if harness == "claude" else None,
                "cache_write_1h_input_tokens": hour if harness == "claude" else None,
                "output_tokens": output,
                "reasoning_output_tokens": reasoning,
            }
        )
    return {
        "schema_version": "koed-native-usage-v1",
        "provider": "anthropic" if harness == "claude" else "openai",
        "phase": "source" if attempt_kind == "source" else "evaluation",
        "role": "coding-agent",
        "scope": "frozen-atif-step-metrics",
        "requests": requests,
        "reported_cost_estimate_usd": reported_cost
        if type(reported_cost) in (int, float)
        and math.isfinite(reported_cost)
        and reported_cost >= 0
        else None,
    }


@dataclass
class LifecycleRecorder:
    attempt_kind: str
    harness: str = "codex"
    agent_identity: dict[str, Any] | None = None
    instruction_adaptation: dict[str, Any] | None = None
    codex_ca_bundle: dict[str, Any] | None = None
    diagnostics: RunDiagnostics | None = None
    reward_contract: dict[str, Any] | None = None
    manifest_path: Path | None = None
    freeze_destination: Path | None = None
    freeze_relative_path: str | None = None
    replay_trajectory_destination: Path | None = None
    replay_trajectory_sha256: str | None = None
    states: dict[str, str] = field(default_factory=dict)
    records: list[dict[str, Any]] = field(default_factory=list)
    manifest: dict[str, Any] | None = None
    clock_ns: Callable[[], int] = time.perf_counter_ns
    run_started_ns: int | None = None
    agent_started_ns: int | None = None
    verification_started_ns: int | None = None
    setup_ms: float | None = None
    agent_ms: float | None = None
    verifier_ms: float | None = None
    trial_dir: Path | None = None
    trial_identity: tuple[str, str] | None = None
    native_usage_payload: dict[str, Any] | None = None
    codex_credentials: CodexCredentialRedactor | None = None

    def begin_run(self) -> None:
        if self.run_started_ns is not None:
            raise ContractError("run timing was started twice")
        self.run_started_ns = self.clock_ns()

    @staticmethod
    def _elapsed_ms(start_ns: int, end_ns: int) -> float:
        if end_ns < start_ns:
            raise ContractError("monotonic lifecycle clock moved backwards")
        return (end_ns - start_ns) / 1_000_000

    def phase_timings(self) -> dict[str, float]:
        if self.setup_ms is None or self.agent_ms is None or self.verifier_ms is None:
            raise ContractError("successful trial has incomplete phase timings")
        return {
            "setup_ms": self.setup_ms,
            "agent_ms": self.agent_ms,
            "verifier_ms": self.verifier_ms,
        }

    def interactions(self) -> dict[str, int]:
        # Native final credential redaction may rewrite trial JSON. Count only
        # the hash-bound, pre-verifier capture after the lifecycle completes.
        if (
            self.manifest is None
            or self.trial_identity is None
            or self.states != {self.trial_identity[0]: "trial-ended"}
        ):
            raise ContractError("FROZEN_CAPTURE_LIFECYCLE_INCOMPLETE")
        if self.manifest.get(
            "schema_version"
        ) != FREEZE_MANIFEST_SCHEMA or self.manifest.get("source_attempt") != {
            "trial_id": self.trial_identity[0],
            "task_name": self.trial_identity[1],
        }:
            raise ContractError("FROZEN_CAPTURE_IDENTITY_MISMATCH")
        source = (
            self.replay_trajectory_destination
            if self.attempt_kind == "replay"
            else self.freeze_destination
        )
        if source is None:
            raise ContractError("FROZEN_CAPTURE_UNAVAILABLE")
        try:
            descriptor = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(descriptor, "rb") as handle:
                info = os.fstat(handle.fileno())
                frozen = self.manifest["frozen_artifact"]
                if (
                    frozen["relative_path"] != self.freeze_relative_path
                    or self.manifest["adapter"]["name"] != f"harbor-{self.harness}"
                ):
                    raise ContractError("FROZEN_CAPTURE_IDENTITY_MISMATCH")
                if (
                    not stat.S_ISREG(info.st_mode)
                    or info.st_size > MAX_TRAJECTORY_BYTES
                    or info.st_size != frozen["size_bytes"]
                    or {"device": info.st_dev, "inode": info.st_ino}
                    != frozen["file_identity"]
                ):
                    raise ContractError("FROZEN_CAPTURE_DIGEST_MISMATCH")
                raw = handle.read(MAX_TRAJECTORY_BYTES + 1)
                if (
                    len(raw) != info.st_size
                    or f"sha256:{hashlib.sha256(raw).hexdigest()}" != frozen["sha256"]
                ):
                    raise ContractError("FROZEN_CAPTURE_DIGEST_MISMATCH")
                payload = json.loads(raw, object_pairs_hook=_reject_duplicate_pairs)
        except OSError as error:
            raise ContractError("FROZEN_CAPTURE_UNAVAILABLE") from error
        except (json.JSONDecodeError, UnicodeDecodeError, KeyError, TypeError) as error:
            raise ContractError("FROZEN_CAPTURE_INVALID_ATIF") from error
        steps = payload.get("steps") if isinstance(payload, dict) else None
        if not isinstance(steps, list):
            raise ContractError("FROZEN_CAPTURE_INVALID_ATIF")
        self.native_usage_payload = payload
        turns = 0
        tool_calls = 0
        for step in steps:
            if not isinstance(step, dict):
                raise ContractError("FROZEN_CAPTURE_INVALID_ATIF")
            turns += int(step.get("source") == "agent")
            calls = step.get("tool_calls", [])
            if calls is not None and not isinstance(calls, list):
                raise ContractError("FROZEN_CAPTURE_INVALID_TOOL_CALLS")
            tool_calls += len(calls or [])
        return {"turns": turns, "tool_calls": tool_calls}

    def _record(self, event: TrialHookEvent, name: str) -> None:
        self.records.append(
            {
                "ordinal": len(self.records) + 1,
                "event": name,
                "timestamp": event.timestamp.isoformat(),
            }
        )

    async def on_agent_started(self, event: TrialHookEvent) -> None:
        if self.diagnostics:
            self.diagnostics.stage = "agent"
        key = str(event.trial_id)
        if key in self.states:
            raise ContractError("agent-started event was duplicated or out of order")
        if self.run_started_ns is None:
            raise ContractError("agent-started event occurred before run timing began")
        self.agent_started_ns = self.clock_ns()
        self.trial_dir = _trial_dir(event)
        self.trial_identity = (key, event.task_name)
        self.setup_ms = self._elapsed_ms(self.run_started_ns, self.agent_started_ns)
        await asyncio.to_thread(
            _notify_lifecycle, event, "agent_started", self.attempt_kind
        )
        self.states[key] = "agent-started"
        self._record(event, "agent_started")

    async def on_agent_ended(self, event: TrialHookEvent) -> None:
        key = str(event.trial_id)
        if self.states.get(key) != "agent-started":
            raise ContractError("agent-ended event occurred before agent-started")
        if self.agent_started_ns is None:
            raise ContractError("agent timing was not started")
        agent_ended_ns = self.clock_ns()
        self.agent_ms = self._elapsed_ms(self.agent_started_ns, agent_ended_ns)
        if self.codex_credentials is not None:
            self.codex_credentials.capture()
        await asyncio.to_thread(
            _notify_lifecycle, event, "agent_ended", self.attempt_kind
        )
        self.states[key] = "agent-ended"
        self._record(event, "agent_ended")

    async def on_verification_started(self, event: TrialHookEvent) -> None:
        if (
            self.instruction_adaptation is not None
            and self.instruction_adaptation.get("policy") == TASK_INSTRUCTION_POLICY
            and self.instruction_adaptation.get("native_instruction_delivery")
            != "observed"
        ):
            raise ContractError("NATIVE_INSTRUCTION_TRANSPORT_NOT_OBSERVED")
        if self.diagnostics:
            self.diagnostics.stage = "verification"
        key = str(event.trial_id)
        if self.states.get(key) != "agent-ended":
            raise ContractError(
                "verification-started event occurred before agent-ended"
            )
        self.verification_started_ns = self.clock_ns()
        if self.attempt_kind == "replay":
            if (
                self.replay_trajectory_destination is None
                or self.freeze_relative_path is None
                or self.manifest_path is None
            ):
                raise ContractError("REPLAY_TRAJECTORY_OUTPUT_MISSING")
            frozen = _freeze_file(
                _trial_dir(event) / "agent" / "trajectory.json",
                self.replay_trajectory_destination,
                relative_path=self.freeze_relative_path,
                scrub_claude=self.harness == "claude",
                reject_codex_reasoning=self.harness == "codex",
                codex_credentials=self.codex_credentials,
            )
            self.replay_trajectory_sha256 = frozen["sha256"]
            self._record(event, "trajectory_materialized")
            self.states[key] = "verification-started"
            self._record(event, "verification_started")
            step_identities, agent_native = _step_identities(
                self.replay_trajectory_destination
            )
            self.manifest = {
                "schema_version": FREEZE_MANIFEST_SCHEMA,
                **(
                    {"task_instruction_adaptation": dict(self.instruction_adaptation)}
                    if self.instruction_adaptation is not None
                    else {}
                ),
                "adapter": {
                    "name": f"harbor-{self.harness}",
                    "version": HARBOR_VERSION,
                    "commit": HARBOR_COMMIT,
                    "raw_reasoning_capture_disabled": self.harness != "claude",
                    **(
                        {"codex_ca_bundle": self.codex_ca_bundle}
                        if self.codex_ca_bundle
                        else {}
                    ),
                    **(
                        {
                            "reasoning_retention": "scrubbed-before-artifact-publication",
                            "scrubber_version": "koed-claude-atif-v1",
                            "native_logs": "private-ephemeral-discarded",
                        }
                        if self.harness == "claude"
                        else {}
                    ),
                    **(
                        {"agent_identity": self.agent_identity}
                        if self.agent_identity
                        else {}
                    ),
                },
                "source_attempt": {
                    "trial_id": str(event.trial_id),
                    "task_name": event.task_name,
                },
                "lifecycle": self.records,
                "cutoff": {
                    "agent_last_native_event_ordinal": agent_native,
                    "step_identities": step_identities,
                },
                "frozen_artifact": frozen,
            }
            _atomic_json(self.manifest_path, self.manifest, no_overwrite=True)
            return
        if (
            self.freeze_destination is None
            or self.freeze_relative_path is None
            or self.manifest_path is None
        ):
            raise ContractError("SOURCE_FREEZE_OUTPUTS_MISSING")
        frozen = _freeze_file(
            _trial_dir(event) / "agent" / "trajectory.json",
            self.freeze_destination,
            relative_path=self.freeze_relative_path,
            scrub_claude=self.harness == "claude",
            reject_codex_reasoning=self.harness == "codex",
            codex_credentials=self.codex_credentials,
        )
        self._record(event, "trajectory_materialized")
        self.states[key] = "verification-started"
        self._record(event, "verification_started")
        step_identities, agent_native = _step_identities(self.freeze_destination)
        self.manifest = {
            "schema_version": FREEZE_MANIFEST_SCHEMA,
            **(
                {"task_instruction_adaptation": dict(self.instruction_adaptation)}
                if self.instruction_adaptation is not None
                else {}
            ),
            "adapter": {
                "name": f"harbor-{self.harness}",
                "version": HARBOR_VERSION,
                "commit": HARBOR_COMMIT,
                "raw_reasoning_capture_disabled": self.harness != "claude",
                **(
                    {"codex_ca_bundle": self.codex_ca_bundle}
                    if self.codex_ca_bundle
                    else {}
                ),
                **(
                    {
                        "reasoning_retention": "scrubbed-before-artifact-publication",
                        "scrubber_version": "koed-claude-atif-v1",
                        "native_logs": "private-ephemeral-discarded",
                    }
                    if self.harness == "claude"
                    else {}
                ),
                **(
                    {"agent_identity": self.agent_identity}
                    if self.agent_identity
                    else {}
                ),
            },
            "source_attempt": {
                "trial_id": str(event.trial_id),
                "task_name": event.task_name,
            },
            "lifecycle": self.records,
            "cutoff": {
                "agent_last_native_event_ordinal": agent_native,
                "step_identities": step_identities,
            },
            "frozen_artifact": frozen,
        }
        _atomic_json(self.manifest_path, self.manifest, no_overwrite=True)

    async def on_trial_ended(self, event: TrialHookEvent) -> None:
        if self.diagnostics and self.reward_contract is not None:
            self.diagnostics.capture(event.result, self, self.reward_contract)
        key = str(event.trial_id)
        if self.states.get(key) != "verification-started":
            raise ContractError(
                "trial-ended event occurred before verification-started"
            )
        if self.verification_started_ns is None:
            raise ContractError("verifier timing was not started")
        self.verifier_ms = self._elapsed_ms(
            self.verification_started_ns, self.clock_ns()
        )
        if self.diagnostics and self.reward_contract is not None:
            self.diagnostics.capture(event.result, self, self.reward_contract)
        await asyncio.to_thread(
            _notify_lifecycle, event, "trial_ended", self.attempt_kind
        )
        self.states[key] = "trial-ended"
        self._record(event, "trial_ended")

    async def on_trial_cancelled(self, event: TrialHookEvent) -> None:
        await asyncio.to_thread(
            _notify_lifecycle, event, "trial_cancelled", self.attempt_kind
        )


def _step_identities(path: Path) -> tuple[list[dict[str, Any]], int | None]:
    try:
        root = json.loads(path.read_bytes(), object_pairs_hook=_reject_duplicate_pairs)
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        raise ContractError("INVALID_FROZEN_TRAJECTORY_JSON") from error
    if not isinstance(root, dict) or not isinstance(root.get("steps"), list):
        raise ContractError("INVALID_FROZEN_TRAJECTORY_STEPS")
    identities: list[dict[str, Any]] = []
    native_ordinals: list[int] = []
    for index, step in enumerate(root["steps"], start=1):
        if not isinstance(step, dict) or step.get("step_id") != index:
            raise ContractError("INVALID_FROZEN_TRAJECTORY_STEPS")
        extra = step.get("extra")
        native = step.get("last_native_event_ordinal")
        if native is None and isinstance(extra, dict):
            native = extra.get("last_native_event_ordinal")
        if native is not None:
            if not isinstance(native, int) or isinstance(native, bool) or native < 1:
                raise ContractError("INVALID_NATIVE_EVENT_ORDINAL")
            if native_ordinals and native <= native_ordinals[-1]:
                raise ContractError("NON_MONOTONIC_NATIVE_EVENT_ORDINAL")
            native_ordinals.append(native)
        identity_input = f"{index}:{native if native is not None else 'none'}".encode()
        identities.append(
            {
                "step_id": index,
                "identity_sha256": (
                    f"sha256:{hashlib.sha256(identity_input).hexdigest()}"
                ),
                "last_native_event_ordinal": native,
            }
        )
    if native_ordinals and len(native_ordinals) != len(identities):
        raise ContractError("INCOMPLETE_NATIVE_EVENT_ORDINALS")
    return identities, native_ordinals[-1] if native_ordinals else None


def _strict_request(path: Path) -> dict[str, Any]:
    request = json.loads(path.read_text(), object_pairs_hook=_reject_duplicate_pairs)
    if not isinstance(request, dict):
        raise ContractError("RUN_REQUEST_NOT_OBJECT")
    allowed = {
        "schema_version",
        "attempt_kind",
        "task_name",
        "task_image",
        "task_hardware",
        "job_config",
        "corpus_manifest",
        "run_root",
        "codex_version",
        "codex_binary_sha256",
        "codex_code_mode_host_sha256",
        "freeze_manifest_path",
        "freeze_trajectory_to",
        "replay_trajectory_path",
        "result_path",
        "developer_instructions_sha256",
        "harness",
        "claude_version",
        "claude_binary_sha256",
        "private_jobs_directory",
        "cleanup_status_path",
        "teardown_timeout_seconds",
    }
    unknown = set(request) - allowed
    if unknown:
        raise ContractError("UNKNOWN_RUN_REQUEST_KEY")
    required = allowed - {
        "task_hardware",
        "result_path",
        "freeze_manifest_path",
        "freeze_trajectory_to",
        "replay_trajectory_path",
        "developer_instructions_sha256",
        "harness",
        "claude_version",
        "claude_binary_sha256",
        "private_jobs_directory",
        "cleanup_status_path",
        "teardown_timeout_seconds",
    }
    harness = request.get("harness", "codex")
    if request.get("task_hardware", "cpu-only") not in ("cpu-only", "all"):
        raise ContractError("INVALID_TASK_HARDWARE")
    if harness not in {"codex", "claude"}:
        raise ContractError("INVALID_HARNESS")
    if harness == "claude":
        required -= {
            "codex_version",
            "codex_binary_sha256",
            "codex_code_mode_host_sha256",
        }
        required |= {"claude_version", "claude_binary_sha256"}
        required |= {
            "private_jobs_directory",
            "cleanup_status_path",
            "teardown_timeout_seconds",
        }
        if any(key.startswith("codex_") for key in request):
            raise ContractError("PROVIDER_ARTIFACT_MISMATCH")
    elif set(request) & {
        "claude_version",
        "claude_binary_sha256",
    }:
        raise ContractError("PROVIDER_ARTIFACT_MISMATCH")
    private_fields = {
        "private_jobs_directory",
        "cleanup_status_path",
        "teardown_timeout_seconds",
    }
    controlled_codex = harness == "codex" and bool(
        os.environ.get("KOED_BENCHMARK_CODEX_AUTHORITY_FILE")
    )
    if controlled_codex:
        required |= private_fields
    elif harness == "codex" and set(request) & private_fields:
        raise ContractError("PROVIDER_ARTIFACT_MISMATCH")
    if (harness == "claude" or controlled_codex) and (
        type(request.get("teardown_timeout_seconds")) is not int
        or not 1 <= request["teardown_timeout_seconds"] <= 300
    ):
        raise ContractError("INVALID_TEARDOWN_TIMEOUT")
    missing = required - set(request)
    if missing:
        raise ContractError("MISSING_RUN_REQUEST_KEY")
    if request["schema_version"] != RUN_REQUEST_SCHEMA:
        raise ContractError("unsupported run request schema")
    if not isinstance(request["job_config"], dict):
        raise ContractError("INVALID_JOB_CONFIG")
    if not isinstance(request[f"{harness}_version"], str) or not re.fullmatch(
        r"\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?", request[f"{harness}_version"]
    ):
        raise ContractError(f"INVALID_{harness.upper()}_VERSION")
    if not isinstance(request[f"{harness}_binary_sha256"], str) or not re.fullmatch(
        r"sha256:[a-f0-9]{64}", request[f"{harness}_binary_sha256"]
    ):
        raise ContractError(f"INVALID_{harness.upper()}_BINARY_DIGEST")
    if harness == "codex" and (
        not isinstance(request["codex_code_mode_host_sha256"], str)
        or not re.fullmatch(
            r"sha256:[a-f0-9]{64}", request["codex_code_mode_host_sha256"]
        )
    ):
        raise ContractError("INVALID_CODE_MODE_HOST_DIGEST")
    if request.get("attempt_kind") not in {"source", "replay"}:
        raise ContractError("INVALID_ATTEMPT_KIND")
    if not isinstance(request["task_image"], str) or not re.fullmatch(
        r"[a-z0-9](?:[a-z0-9./:_-]*[a-z0-9])?@sha256:[a-f0-9]{64}",
        request["task_image"],
    ):
        raise ContractError("INVALID_TASK_IMAGE")
    freeze_fields = {"freeze_manifest_path", "freeze_trajectory_to"} & set(request)
    if request["attempt_kind"] == "source" and freeze_fields != {
        "freeze_manifest_path",
        "freeze_trajectory_to",
    }:
        raise ContractError("SOURCE_FREEZE_OUTPUTS_REQUIRED")
    if request["attempt_kind"] == "source" and "replay_trajectory_path" in request:
        raise ContractError("SOURCE_REPLAY_TRAJECTORY_FORBIDDEN")
    developer_instructions_sha256 = request.get("developer_instructions_sha256")
    if developer_instructions_sha256 is not None and (
        not isinstance(developer_instructions_sha256, str)
        or not re.fullmatch(r"[a-f0-9]{64}", developer_instructions_sha256)
    ):
        raise ContractError("INVALID_DEVELOPER_INSTRUCTIONS_DIGEST")
    if request["attempt_kind"] == "replay" and "replay_trajectory_path" not in request:
        raise ContractError("REPLAY_TRAJECTORY_OUTPUT_REQUIRED")
    if request["attempt_kind"] == "replay" and freeze_fields != {
        "freeze_manifest_path"
    }:
        raise ContractError("REPLAY_FREEZE_MANIFEST_REQUIRED")
    return request


def _validated_run_root(value: Any) -> Path:
    if not isinstance(value, str) or not value:
        raise ContractError("INVALID_RUN_ROOT")
    candidate = Path(value)
    if not candidate.is_absolute() or candidate.is_symlink():
        raise ContractError("INVALID_RUN_ROOT")
    resolved = candidate.resolve(strict=True)
    if not resolved.is_dir():
        raise ContractError("INVALID_RUN_ROOT")
    return resolved


def _output_beneath(run_root: Path, value: Any) -> tuple[Path, str]:
    if not isinstance(value, str) or not value:
        raise ContractError("INVALID_OUTPUT_PATH")
    relative = Path(value)
    if relative.is_absolute() or ".." in relative.parts or relative == Path("."):
        raise ContractError("INVALID_OUTPUT_PATH")
    destination = (run_root / relative).resolve(strict=False)
    if not destination.is_relative_to(run_root):
        raise ContractError("INVALID_OUTPUT_PATH")
    current = run_root
    for component in relative.parts[:-1]:
        current /= component
        if current.exists() and (current.is_symlink() or not current.is_dir()):
            raise ContractError("UNSAFE_OUTPUT_PARENT")
    if destination.exists() or destination.is_symlink():
        raise ContractError("OUTPUT_ALREADY_EXISTS")
    return destination, relative.as_posix()


def _strict_nested_config(
    value: Any, allowed: frozenset[str], reason: str
) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) - allowed:
        raise ContractError(reason)
    return value


def _validate_empty_env(value: Any, reason: str) -> None:
    if not isinstance(value, dict) or value:
        raise ContractError(reason)


def _validate_codex_agent_env(value: Any) -> None:
    if not isinstance(value, dict) or set(value) - CODEX_AGENT_ENV_FIELDS:
        raise ContractError("DISALLOWED_AGENT_ENV")
    if any(not isinstance(item, str) or not item for item in value.values()):
        raise ContractError("INVALID_AGENT_ENV")
    if value.get("OPENAI_API_KEY", "${OPENAI_API_KEY}") != "${OPENAI_API_KEY}":
        raise ContractError("INVALID_CODEX_PROVIDER_CREDENTIAL")
    if (
        value.get("KOED_BENCHMARK_MCP_TOKEN", "${KOED_BENCHMARK_MCP_TOKEN}")
        != "${KOED_BENCHMARK_MCP_TOKEN}"
    ):
        raise ContractError("INVALID_BENCHMARK_MCP_TOKEN_REFERENCE")


def _validate_extra_allowed_hosts(
    value: Any, known_hosts: frozenset[str] = CODEX_EXTRA_ALLOWED_HOSTS
) -> None:
    def allowed(item: str) -> bool:
        if item in known_hosts:
            return True
        try:
            address = ipaddress.ip_address(item)
        except ValueError:
            return False
        return (
            isinstance(address, ipaddress.IPv4Address)
            and address.is_private
            and not address.is_loopback
            and not address.is_link_local
        )

    if (
        not isinstance(value, list)
        or any(not isinstance(item, str) for item in value)
        or any(not allowed(item) for item in value)
    ):
        raise ContractError("DISALLOWED_EXTRA_ALLOWED_HOST")


def _validate_codex_kwargs(
    value: Any, developer_instructions_sha256: str | None = None
) -> str | None:
    kwargs = _strict_nested_config(
        value, frozenset({"config", "version"}), "DISALLOWED_CODEX_KWARG"
    )
    if not isinstance(kwargs.get("version"), str) or not re.fullmatch(
        r"\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?", kwargs["version"]
    ):
        raise ContractError("INVALID_CODEX_VERSION")
    config = _strict_nested_config(
        kwargs.get("config"), SAFE_CODEX_CONFIG_FIELDS, "DISALLOWED_CODEX_CONFIG_FIELD"
    )
    required = SAFE_CODEX_CONFIG_FIELDS - {"mcp_servers", "developer_instructions"}
    if not required.issubset(config):
        raise ContractError("INCOMPLETE_CODEX_CONFIG")
    if (
        config.get("approval_policy") != "never"
        or config.get("web_search") != "disabled"
    ):
        raise ContractError("UNSAFE_CODEX_CONFIG")
    if config.get("features") != {
        "mcp_2026_07_28": True,
        "apps": False,
        "plugins": False,
    }:
        raise ContractError("MCP_2026_PROTOCOL_REQUIRED")
    if config.get("suppress_unstable_features_warning") is not True:
        raise ContractError("UNSTABLE_FEATURE_WARNING_MUST_BE_SUPPRESSED")
    if config.get("model_reasoning_summary") != "none":
        raise ContractError("CODEX_REASONING_SUMMARIES_MUST_BE_DISABLED")
    developer_instructions = config.get("developer_instructions")
    product_path_instructions = (
        "This is a product-path validation run. Before making changes, call the available "
        "memory_answer tool exactly once with a concise project-scoped query asking for prior "
        'experience relevant to the task. Explicitly set search_domain to "project" and '
        'response_detail to "answer_only". Use the answer if useful, then complete the task '
        "normally. Do not call memory_answer again."
    )
    if developer_instructions is not None:
        valid_product_path = developer_instructions == product_path_instructions
        valid_oracle_source = (
            developer_instructions_sha256 is not None
            and hashlib.sha256(developer_instructions.encode("utf-8")).hexdigest()
            == developer_instructions_sha256
        )
        if not valid_product_path and not valid_oracle_source:
            raise ContractError("UNSAFE_CODEX_DEVELOPER_INSTRUCTIONS")
    for key in (
        "include_permissions_instructions",
        "include_apps_instructions",
        "include_collaboration_mode_instructions",
        "include_environment_context",
    ):
        if config.get(key) is not False:
            raise ContractError("UNSAFE_CODEX_CONFIG")
    if config.get("project_doc_max_bytes") != 4096:
        raise ContractError("UNSAFE_CODEX_CONFIG")
    if config.get("agents") != {"enabled": False} or config.get("skills") != {
        "include_instructions": False
    }:
        raise ContractError("UNSAFE_CODEX_CONFIG")
    servers = config.get("mcp_servers")
    if servers is None:
        return None
    if not isinstance(servers, dict) or set(servers) != {"koed"}:
        raise ContractError("DISALLOWED_CODEX_MCP_CONFIG")
    koed = _strict_nested_config(
        servers["koed"],
        frozenset(
            {
                "url",
                "bearer_token_env_var",
                "tool_timeout_sec",
                "enabled_tools",
                "required",
                "default_tools_approval_mode",
            }
        ),
        "DISALLOWED_CODEX_MCP_CONFIG",
    )
    url_match = (
        re.fullmatch(r"http://(?P<host>[^/:]+):[1-9][0-9]{0,4}", koed.get("url", ""))
        if isinstance(koed.get("url"), str)
        else None
    )
    mcp_host = url_match.group("host") if url_match else None
    if mcp_host not in {"127.0.0.1", "host.docker.internal"}:
        try:
            mcp_address = ipaddress.ip_address(mcp_host or "")
        except ValueError:
            mcp_address = None
        if not (
            isinstance(mcp_address, ipaddress.IPv4Address)
            and mcp_address.is_private
            and not mcp_address.is_loopback
            and not mcp_address.is_link_local
        ):
            raise ContractError("UNSAFE_CODEX_MCP_CONFIG")
    if (
        not url_match
        or koed.get("bearer_token_env_var") != "KOED_BENCHMARK_MCP_TOKEN"
        or koed.get("enabled_tools") not in (
            ["memory_answer", "memory_answer_result", "memory_answer_cancel"],
            ["memory_answer", "memory_answer_result", "memory_answer_cancel", "memory_answer_evidence"],
        )
        or koed.get("required") is not True
        or koed.get("default_tools_approval_mode") != "approve"
    ):
        raise ContractError("UNSAFE_CODEX_MCP_CONFIG")
    if (
        type(koed.get("tool_timeout_sec")) is not int
        or not 1 <= koed["tool_timeout_sec"] <= 1830
    ):
        raise ContractError("INVALID_CODEX_MCP_TOOL_TIMEOUT")
    return mcp_host


def _validate_job_config_allowlist(
    job_fields: dict[str, Any],
    developer_instructions_sha256: str | None = None,
    harness: str = "codex",
) -> None:
    if set(job_fields) - SAFE_JOB_CONFIG_FIELDS:
        raise ContractError("DISALLOWED_JOB_CONFIG_FIELD")
    if "retry" in job_fields:
        _strict_nested_config(
            job_fields["retry"],
            SAFE_RETRY_CONFIG_FIELDS,
            "DISALLOWED_RETRY_CONFIG_FIELD",
        )
    job_fields.setdefault("environment", {})
    if "environment" in job_fields:
        environment = _strict_nested_config(
            job_fields["environment"],
            SAFE_ENVIRONMENT_CONFIG_FIELDS,
            "DISALLOWED_ENVIRONMENT_CONFIG_FIELD",
        )
        if environment.get("delete", True) is not True:
            raise ContractError("ENVIRONMENT_DELETION_REQUIRED")
        if "env" in environment:
            _validate_empty_env(environment["env"], "DISALLOWED_ENVIRONMENT_ENV")
        if "extra_allowed_hosts" in environment:
            _validate_extra_allowed_hosts(environment["extra_allowed_hosts"])
        environment["delete"] = True
    job_fields.setdefault("verifier", {})
    if "verifier" in job_fields:
        verifier = _strict_nested_config(
            job_fields["verifier"],
            SAFE_VERIFIER_CONFIG_FIELDS,
            "DISALLOWED_VERIFIER_CONFIG_FIELD",
        )
        if verifier.get("disable", False) is not False:
            raise ContractError("VERIFIER_REQUIRED")
        if "env" in verifier:
            _validate_empty_env(verifier["env"], "DISALLOWED_VERIFIER_ENV")
        verifier["disable"] = False
    if "agents" in job_fields:
        agents = job_fields["agents"]
        if not isinstance(agents, list):
            raise ContractError("INVALID_AGENTS_CONFIG")
        for agent in agents:
            agent = _strict_nested_config(
                agent, SAFE_AGENT_CONFIG_FIELDS, "DISALLOWED_AGENT_CONFIG_FIELD"
            )
            mcp_host: str | None = None
            if harness == "claude":
                _validate_claude_agent(agent, developer_instructions_sha256)
                continue
            if "env" in agent:
                if agent.get("name") != CODEX_AGENT_NAME:
                    raise ContractError("DISALLOWED_AGENT_ENV")
                _validate_codex_agent_env(agent["env"])
            if "extra_allowed_hosts" in agent:
                if agent.get("name") != CODEX_AGENT_NAME:
                    raise ContractError("DISALLOWED_EXTRA_ALLOWED_HOST")
                _validate_extra_allowed_hosts(agent["extra_allowed_hosts"])
            if "kwargs" in agent:
                if agent.get("name") != CODEX_AGENT_NAME:
                    raise ContractError("DISALLOWED_AGENT_KWARGS")
                mcp_host = _validate_codex_kwargs(
                    agent["kwargs"], developer_instructions_sha256
                )
            private_hosts = {
                host
                for host in agent.get("extra_allowed_hosts", [])
                if host not in CODEX_EXTRA_ALLOWED_HOSTS
            }
            expected_private_hosts = (
                {mcp_host}
                if mcp_host not in {None, "127.0.0.1", "host.docker.internal"}
                else set()
            )
            if private_hosts != expected_private_hosts:
                raise ContractError("MCP_HOST_EGRESS_MISMATCH")
            if (
                mcp_host
                and mcp_host != "127.0.0.1"
                and mcp_host not in agent.get("extra_allowed_hosts", [])
            ):
                raise ContractError("MCP_HOST_EGRESS_MISMATCH")


CLAUDE_SETTINGS = {
    "disableAutoMemory": True,
    "enableAllProjectMcpServers": False,
    "enabledMcpjsonServers": [],
    "permissions": {"defaultMode": "bypassPermissions"},
    "env": {"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"},
}


def _validate_claude_agent(
    agent: dict[str, Any], instruction_digest: str | None
) -> None:
    if agent.get("name") != CLAUDE_AGENT_NAME:
        raise ContractError("INVALID_CLAUDE_AGENT")
    if not isinstance(agent.get("model_name"), str) or not re.fullmatch(
        r"anthropic/claude-[A-Za-z0-9.-]+", agent["model_name"]
    ):
        raise ContractError("INVALID_CLAUDE_MODEL")
    env = agent.get("env")
    expected_env = {
        "CLAUDE_CODE_OAUTH_TOKEN": "${CLAUDE_CODE_OAUTH_TOKEN}",
        "CLAUDE_FORCE_OAUTH": "1",
    }
    if (
        not isinstance(env, dict)
        or any(env.get(key) != value for key, value in expected_env.items())
        or set(env) - {*expected_env, "KOED_BENCHMARK_MCP_TOKEN", "MCP_TOOL_TIMEOUT"}
    ):
        raise ContractError("INVALID_CLAUDE_PROVIDER_CREDENTIAL")
    if (
        "KOED_BENCHMARK_MCP_TOKEN" in env
        and env["KOED_BENCHMARK_MCP_TOKEN"] != "${KOED_BENCHMARK_MCP_TOKEN}"
    ):
        raise ContractError("INVALID_BENCHMARK_MCP_TOKEN_REFERENCE")
    kwargs = _strict_nested_config(
        agent.get("kwargs"),
        frozenset(
            {"version", "effort", "config", "koed_mcp_url", "append_system_prompt"}
        ),
        "DISALLOWED_CLAUDE_KWARG",
    )
    if not isinstance(kwargs.get("version"), str) or not re.fullmatch(
        r"\d+\.\d+\.\d+", kwargs["version"]
    ):
        raise ContractError("INVALID_CLAUDE_VERSION")
    if (
        kwargs.get("effort") not in {"low", "medium", "high", "max"}
        or kwargs.get("config") != CLAUDE_SETTINGS
    ):
        raise ContractError("UNSAFE_CLAUDE_CONFIG")
    prompt = kwargs.get("append_system_prompt")
    if prompt is not None and (
        not isinstance(prompt, str)
        or hashlib.sha256(prompt.encode()).hexdigest() != instruction_digest
    ):
        raise ContractError("DEVELOPER_INSTRUCTIONS_DIGEST_MISMATCH")
    hosts = agent.get("extra_allowed_hosts", [])
    _validate_extra_allowed_hosts(hosts, CLAUDE_EXTRA_ALLOWED_HOSTS)
    url = kwargs.get("koed_mcp_url")
    host = None
    if url is not None:
        # Reuse the exact bridge URL boundary enforced for Codex.
        host = _validate_codex_mcp_url(url)
        if env.get("KOED_BENCHMARK_MCP_TOKEN") != "${KOED_BENCHMARK_MCP_TOKEN}":
            raise ContractError("INVALID_BENCHMARK_MCP_TOKEN_REFERENCE")
        timeout = env.get("MCP_TOOL_TIMEOUT")
        if (
            not isinstance(timeout, str)
            or not re.fullmatch(r"[1-9][0-9]*", timeout)
            or not 1 <= int(timeout) <= 1830000
        ):
            raise ContractError("INVALID_CLAUDE_MCP_TOOL_TIMEOUT")
    elif "MCP_TOOL_TIMEOUT" in env:
        raise ContractError("INVALID_CLAUDE_MCP_TOOL_TIMEOUT")
    private_hosts = set(hosts) - CLAUDE_EXTRA_ALLOWED_HOSTS
    if private_hosts != (
        {host} if host not in {None, "127.0.0.1", "host.docker.internal"} else set()
    ) or (host and host != "127.0.0.1" and host not in hosts):
        raise ContractError("MCP_HOST_EGRESS_MISMATCH")


def _validate_codex_mcp_url(url: Any) -> str:
    if not isinstance(url, str) or not re.fullmatch(
        r"http://[^/:]+:[1-9][0-9]{0,4}", url
    ):
        raise ContractError("UNSAFE_CLAUDE_MCP_CONFIG")
    parsed = urlparse(url)
    try:
        if parsed.port is None or parsed.port > 65535:
            raise ValueError
    except ValueError:
        raise ContractError("UNSAFE_CLAUDE_MCP_CONFIG") from None
    host = parsed.hostname
    if host in {"127.0.0.1", "host.docker.internal"}:
        return host
    try:
        address = ipaddress.ip_address(host or "")
    except ValueError:
        raise ContractError("UNSAFE_CLAUDE_MCP_CONFIG") from None
    if (
        not isinstance(address, ipaddress.IPv4Address)
        or not address.is_private
        or address.is_loopback
        or address.is_link_local
    ):
        raise ContractError("UNSAFE_CLAUDE_MCP_CONFIG")
    return str(address)


def _verify_resolved_tasks(
    configs: list[TaskConfig],
    downloads: dict[Any, Any],
    manifest: dict[str, Any],
    task_name: str,
) -> Path:
    expected = {task["name"]: task for task in manifest["tasks"]}
    if task_name not in expected:
        raise ContractError(f"task {task_name!r} is not in the pinned corpus manifest")
    if len(configs) != 1:
        raise ContractError(
            f"Harbor resolved {len(configs)} tasks; a runner job must resolve one"
        )
    config = configs[0]
    task_id = config.get_task_id()
    download = downloads[task_id]
    record = expected[task_name]
    resolved_config = tomllib.loads((download.path / "task.toml").read_text())
    canonical_name = resolved_config.get("task", {}).get("name")
    actual_checksum = f"sha256:{dirhash(download.path, 'sha256')}"
    actual_digest = f"sha256:{Packager.compute_content_hash(download.path)[0]}"
    hub = manifest["terminal_bench"]["dataset"].get("kind") == "published_hub"
    if hub:
        published_record = _published_task_record(
            config, download, {task_name: record["reward_contract"]}
        )
        if any(
            published_record[field] != record.get(field)
            for field in (
                "package",
                "environment_image",
                "verifier_image",
                "agent_gpus",
                "verifier_gpus",
                "resource_class",
            )
        ):
            raise ContractError("PUBLISHED_TASK_PROVENANCE_MISMATCH")
    actual_commit = download.resolved_git_commit_id or config.git_commit_id
    actual_path = config.path.as_posix() if config.path else None
    mismatches = {
        "name": (canonical_name, task_name),
        "source_path": (actual_path, record["source_path"]),
        "harbor_task_checksum": (actual_checksum, record["harbor_task_checksum"]),
        "task_digest": (actual_digest, record["task_digest"]),
        "commit": (
            actual_commit,
            None if hub else manifest["terminal_bench"]["commit"],
        ),
        "agent_timeout_seconds": (
            _task_timeout_seconds(resolved_config.get("agent"), "agent", task_name),
            record["agent_timeout_seconds"],
        ),
        "verifier_timeout_seconds": (
            _task_timeout_seconds(
                resolved_config.get("verifier"), "verifier", task_name
            ),
            record["verifier_timeout_seconds"],
        ),
    }
    failed = {
        key: values for key, values in mismatches.items() if values[0] != values[1]
    }
    if failed:
        raise ContractError(
            f"resolved Harbor task differs from corpus manifest: {failed}"
        )
    return download.path


def _validate_pinned_task_image(task_image: str) -> None:
    if not re.fullmatch(
        r"[a-z0-9](?:[a-z0-9./:_-]*[a-z0-9])?@sha256:[a-f0-9]{64}",
        task_image,
    ):
        raise ContractError("INVALID_TASK_IMAGE")


def _image_has_immutable_reference(inspected: dict[str, Any], reference: str) -> bool:
    repository, digest = reference.rsplit("@", 1)
    if repository.rfind(":") > repository.rfind("/"):
        repository = repository.rsplit(":", 1)[0]
    canonical = f"{repository}@{digest}"
    return (
        canonical in inspected["RepoDigests"] or reference in inspected["RepoDigests"]
    )


def _validate_published_compose_policy(environment: Any) -> None:
    if environment.extra_docker_compose_paths:
        raise ContractError("PUBLISHED_EXTRA_COMPOSE_UNSUPPORTED")
    path = environment.environment_dir / "docker-compose.yaml"
    if not path.exists() and not path.is_symlink():
        return
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 1024 * 1024:
        raise ContractError("UNSAFE_PUBLISHED_COMPOSE")

    class UniqueComposeLoader(yaml.SafeLoader):
        def construct_mapping(self, node: Any, deep: bool = False) -> dict[Any, Any]:
            self.flatten_mapping(node)
            mapping = {}
            for key_node, value_node in node.value:
                key = self.construct_object(key_node, deep=deep)
                if not isinstance(key, str) or key in mapping:
                    raise ContractError("UNSUPPORTED_PUBLISHED_COMPOSE")
                mapping[key] = self.construct_object(value_node, deep=deep)
            return mapping

    try:
        document = yaml.load(path.read_text(), Loader=UniqueComposeLoader)
    except yaml.YAMLError:
        raise ContractError("UNSUPPORTED_PUBLISHED_COMPOSE") from None
    if not isinstance(document, dict) or set(document) - {"services", "version"}:
        raise ContractError("PUBLISHED_COMPOSE_RESOURCES_UNSUPPORTED")
    services = document.get("services")
    if not isinstance(services, dict) or set(services) != {"main"}:
        raise ContractError("PUBLISHED_COMPOSE_SIDECARS_UNSUPPORTED")
    main = services["main"]
    # No task-defined images/builds, additional services, mounts, privilege,
    # networks or resource overrides are reviewed for this initial Hub lane.
    if not isinstance(main, dict) or set(main) - {
        "command",
        "entrypoint",
        "working_dir",
        "environment",
        "healthcheck",
    }:
        raise ContractError("PUBLISHED_COMPOSE_OVERRIDES_UNSUPPORTED")

    def check_interpolation(value: Any) -> None:
        if isinstance(value, str) and re.search(r"(?<!\$)\$(?:\{|[A-Za-z_])", value):
            raise ContractError("PUBLISHED_COMPOSE_INTERPOLATION_UNSUPPORTED")
        if isinstance(value, dict):
            for key, item in value.items():
                check_interpolation(key)
                check_interpolation(item)
        elif isinstance(value, list):
            for item in value:
                check_interpolation(item)

    check_interpolation(document)


async def _attest_published_running_main(
    environment: Any, compose: Any, reference: str
) -> None:
    result = await compose(["ps", "--all", "--quiet", "main"], check=False)
    ids = (result.stdout or "").split()
    if (
        result.return_code != 0
        or len(ids) != 1
        or not re.fullmatch(r"[a-f0-9]{64}", ids[0])
    ):
        raise ContractError("PUBLISHED_MAIN_CONTAINER_IDENTITY_UNAVAILABLE")
    docker = shutil.which("docker")
    if docker is None:
        raise ContractError("DOCKER_NOT_FOUND")
    expected = await asyncio.to_thread(_docker_inspect, docker, reference)
    if not _image_has_immutable_reference(expected, reference):
        raise ContractError("PUBLISHED_IMAGE_DIGEST_NOT_PRESENT")
    inspected = await asyncio.to_thread(
        subprocess.run,
        [
            docker,
            "inspect",
            "--type",
            "container",
            "--format",
            '{"image_id":{{json .Image}},"running":{{json .State.Running}},"mounts":{{json .Mounts}}}',
            ids[0],
        ],
        check=False,
        capture_output=True,
        text=True,
        timeout=10,
    )
    try:
        actual = json.loads(inspected.stdout)
    except (json.JSONDecodeError, TypeError):
        raise ContractError("PUBLISHED_MAIN_CONTAINER_IDENTITY_UNAVAILABLE") from None
    if (
        inspected.returncode != 0
        or not isinstance(actual, dict)
        or actual.get("running") is not True
        or actual.get("image_id") != expected["Id"]
    ):
        raise ContractError("PUBLISHED_RUNNING_IMAGE_MISMATCH")
    authority = getattr(environment, "_koed_codex_auth_authority", None)
    if authority is not None:
        image_config = expected.get("Config")
        image_user = (
            image_config.get("User", "") if isinstance(image_config, dict) else None
        )
        # This adapter currently supports the direct 0600 authority binding
        # only for root-image execution; it never changes the task's user.
        if not isinstance(image_user, str) or image_user.split(":", 1)[0] not in {
            "",
            "root",
            "0",
        }:
            raise ContractError("CODEX_AUTH_AUTHORITY_IMAGE_USER_UNSUPPORTED")
        mounts = actual.get("mounts")
        if (
            not isinstance(mounts, list)
            or sum(
                isinstance(mount, dict)
                and mount.get("Type") == "bind"
                and mount.get("Source") == str(authority)
                and mount.get("Destination") == "/run/koed-benchmark-auth/codex.json"
                and mount.get("RW") is True
                for mount in mounts
            )
            != 1
        ):
            raise ContractError("CODEX_AUTH_AUTHORITY_MOUNT_NOT_ATTESTED")


def _guard_published_environment(
    environment: Any, record: dict[str, Any], run_root: Path | None = None
) -> Any:
    if not isinstance(environment, DockerEnvironment):
        raise ContractError("PUBLISHED_ENVIRONMENT_PROVIDER_UNSUPPORTED")
    reference = environment.task_env_config.docker_image
    if reference not in {record["environment_image"], record["verifier_image"]}:
        raise ContractError("PUBLISHED_TASK_IMAGE_PROVENANCE_MISMATCH")
    _validate_published_compose_policy(environment)
    _apply_owned_docker_labels(environment, run_root)
    original = environment._run_docker_compose_command

    async def compose(command: list[str], *args: Any, **kwargs: Any) -> Any:
        if command and (command[0] == "build" or "--build" in command):
            raise ContractError("PUBLISHED_TASK_IMAGE_BUILD_UNSUPPORTED")
        result = await original(command, *args, **kwargs)
        if command and command[0] == "up":
            # Intercept inside native start, before its first container exec
            # and before Harbor can install agents or run verifier commands.
            if result.return_code != 0:
                raise ContractError("PUBLISHED_ENVIRONMENT_START_FAILED")
            await _attest_published_running_main(environment, original, reference)
        return result

    environment._run_docker_compose_command = compose
    return environment


def _bind_codex_auth_authority(
    environment: Any, authority: Path, run_root: Path | None
) -> None:
    """Bind one independently leased authority, never a disposable snapshot."""
    if run_root is None or str(authority) != os.environ.get("CODEX_AUTH_JSON_PATH"):
        raise ContractError("CODEX_AUTH_AUTHORITY_BINDING_MISMATCH")
    metadata = authority.lstat()
    lease = authority.with_name(authority.name + ".koed-benchmark-lease")
    lease_metadata = lease.lstat()
    if (
        not authority.is_absolute()
        or authority.resolve() != authority
        or not stat.S_ISREG(metadata.st_mode)
        or metadata.st_uid != os.getuid()
        or stat.S_IMODE(metadata.st_mode) != 0o600
        or metadata.st_nlink != 1
        or not stat.S_ISREG(lease_metadata.st_mode)
        or lease_metadata.st_uid != os.getuid()
        or stat.S_IMODE(lease_metadata.st_mode) != 0o600
        or authority == Path.home() / ".codex" / "auth.json"
    ):
        raise ContractError("CODEX_AUTH_AUTHORITY_CUSTODY_INVALID")
    canonical = _validated_ownership_run_root(run_root)
    directory = Path(tempfile.mkdtemp(prefix="codex-authority-", dir=canonical))
    overlay = directory / "authority.json"
    destination = "/run/koed-benchmark-auth/codex.json"
    native_destination = "/tmp/codex-secrets/auth.json"
    _atomic_json(
        overlay,
        {
            "services": {
                "main": {
                    "volumes": [
                        {
                            "type": "bind",
                            "source": str(authority),
                            "target": destination,
                            "read_only": False,
                            "bind": {"create_host_path": False},
                        }
                    ]
                }
            }
        },
        no_overwrite=True,
    )
    environment.extra_docker_compose_paths = [
        *environment.extra_docker_compose_paths,
        overlay,
    ]
    original_upload = environment.upload_file

    async def upload_file(source: Any, target: Any) -> Any:
        if str(target) == native_destination:
            if Path(source).resolve() != authority:
                raise ContractError("CODEX_AUTH_AUTHORITY_UPLOAD_MISMATCH")
            # Keep the authority outside native upload/cleanup targets. Native
            # setup retains its own second link from the fresh CODEX_HOME.
            if environment.default_user is not None:
                raise ContractError("CODEX_AUTH_AUTHORITY_TASK_USER_UNSUPPORTED")
            result = await environment.exec(
                command=(
                    f"test ! -e {native_destination} && test ! -L {native_destination} && "
                    f"ln -s {destination} {native_destination}"
                ),
                user="root",
            )
            if result.return_code != 0:
                raise ContractError("CODEX_AUTH_AUTHORITY_PROJECTION_FAILED")
            return None
        return await original_upload(source, target)

    environment.upload_file = upload_file
    environment._koed_codex_auth_authority = authority


def _apply_owned_docker_labels(environment: Any, run_root: Path | None = None) -> None:
    label = os.environ.get(DOCKER_RUN_LABEL_ENV)
    if label is None:
        return
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", label):
        raise ContractError("INVALID_DOCKER_RUN_LABEL")
    if run_root is None:
        raise ContractError("DOCKER_LABEL_RUN_ROOT_REQUIRED")
    canonical = _validated_ownership_run_root(run_root)
    # Retain this labels-only file with private run artifacts. Native stop may
    # need it again after interrupted or unconfirmed teardown.
    directory = Path(tempfile.mkdtemp(prefix="docker-ownership-", dir=canonical))
    path = directory / "ownership.json"
    labels = {"koed.benchmark.run": label}
    services = {"main": {"labels": labels}}
    if getattr(environment, "_enable_egress_control", False):
        services[DockerEnvironment._EGRESS_CONTROL_SERVICE_NAME] = {"labels": labels}
    try:
        _atomic_json(
            path,
            {"services": services, "networks": {"default": {"labels": labels}}},
            no_overwrite=True,
        )
    except BaseException:
        shutil.rmtree(directory)
        raise
    environment.extra_docker_compose_paths = [
        *environment.extra_docker_compose_paths,
        path,
    ]
    environment._koed_ownership_directory = directory


def _validated_ownership_run_root(path: Path, *, create: bool = False) -> Path:
    if (
        not path.is_absolute()
        or ".." in path.parts
        or path.resolve(strict=False) != path
    ):
        raise ContractError("UNSAFE_DOCKER_LABEL_RUN_ROOT")
    current = Path(path.anchor)
    for component in path.parts[1:]:
        current /= component
        try:
            info = current.lstat()
        except FileNotFoundError:
            if not create:
                raise ContractError("UNSAFE_DOCKER_LABEL_RUN_ROOT") from None
            current.mkdir(mode=0o700)
            info = current.lstat()
        if not stat.S_ISDIR(info.st_mode):
            raise ContractError("UNSAFE_DOCKER_LABEL_RUN_ROOT")
    info = path.stat()
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise ContractError("UNSAFE_DOCKER_LABEL_RUN_ROOT")
    return path


@contextlib.contextmanager
def _guard_published_environments(record: dict[str, Any], run_root: Path | None = None):
    descriptor = EnvironmentFactory.__dict__["create_environment_from_config"]
    original = EnvironmentFactory.create_environment_from_config

    def create(*args: Any, **kwargs: Any) -> Any:
        environment = _guard_published_environment(
            original(*args, **kwargs), record, run_root
        )
        authority = os.environ.get("KOED_BENCHMARK_CODEX_AUTHORITY_FILE")
        # Locked Harbor uses __env only for the primary agent environment;
        # separate verifier sessions use __verifier__<key>, even for equal images.
        if authority and str(kwargs.get("session_id", "")).endswith("__env"):
            if environment.task_env_config.docker_image != record["environment_image"]:
                raise ContractError("CODEX_AUTH_AUTHORITY_AGENT_IMAGE_MISMATCH")
            _bind_codex_auth_authority(environment, Path(authority), run_root)
        return environment

    EnvironmentFactory.create_environment_from_config = staticmethod(create)
    try:
        yield
    finally:
        EnvironmentFactory.create_environment_from_config = descriptor


async def _await_codex_mcp_bridge(agent: Codex, environment: Any) -> None:
    servers = agent._base_config.get("mcp_servers")
    if not isinstance(servers, dict):
        return
    koed = servers.get("koed")
    if not isinstance(koed, dict) or not isinstance(koed.get("url"), str):
        return
    await _await_mcp_bridge(agent, environment, koed["url"])


async def _await_mcp_bridge(agent: Any, environment: Any, url: str) -> None:
    parsed = urlparse(url)
    if parsed.scheme != "http" or not parsed.hostname or parsed.port is None:
        raise ContractError("INVALID_CODEX_MCP_BRIDGE_URL")
    target = shlex.quote(f"exec 3<>/dev/tcp/{parsed.hostname}/{parsed.port}")
    readiness = (
        "deadline=$((SECONDS + 30)); "
        f"while ! timeout 2 bash -c {target} 2>/dev/null; do "
        'if [ "$SECONDS" -ge "$deadline" ]; then '
        'printf \'%s\\n\' \'{"status":"tcp_timeout","bash":true,"timeout":true}\'; '
        "exit 0; fi; "
        "sleep 0.25; "
        "done; "
        'printf \'%s\\n\' \'{"status":"ready","bash":true,"timeout":true}\''
    )
    command = (
        "bash_available=false; timeout_available=false; "
        "command -v bash >/dev/null 2>&1 && bash_available=true; "
        "command -v timeout >/dev/null 2>&1 && timeout_available=true; "
        'if [ "$bash_available" != true ] || [ "$timeout_available" != true ]; then '
        'printf \'{"status":"tools_unavailable","bash":%s,"timeout":%s}\\n\' '
        '"$bash_available" "$timeout_available"; exit 0; fi; '
        f"bash -c {shlex.quote(readiness)}"
    )
    started = time.monotonic()
    code = "MCP_BRIDGE_READINESS_EXEC_FAILED"
    tools: dict[str, bool] | None = None
    return_code = None
    primary_failed = False
    try:
        try:
            result = await agent.exec_as_agent(environment, command=command)
        except asyncio.CancelledError:
            code = "MCP_BRIDGE_READINESS_CANCELLED"
            raise
        except TimeoutError:
            code = "MCP_BRIDGE_READINESS_EXEC_TIMEOUT"
            raise
        except NonZeroAgentExitCodeError:
            code = "MCP_BRIDGE_READINESS_SHELL_FAILED"
            raise ContractError(code) from None
        except Exception:
            raise ContractError(code) from None
        raw_code = getattr(result, "return_code", None)
        if type(raw_code) is int and -255 <= raw_code <= 255:
            return_code = raw_code
        if return_code != 0:
            code = "MCP_BRIDGE_READINESS_SHELL_FAILED"
            raise ContractError(code)
        code = "MCP_BRIDGE_READINESS_RESPONSE_INVALID"
        stdout = getattr(result, "stdout", None)
        if (
            not isinstance(stdout, str)
            or len(stdout) > 512
            or len(stdout.encode()) > 512
        ):
            raise ContractError(code)
        try:
            response = json.loads(stdout, object_pairs_hook=_reject_duplicate_pairs)
        except (ValueError, RecursionError, ContractError):
            raise ContractError(code) from None
        if (
            not isinstance(response, dict)
            or set(response) != {"status", "bash", "timeout"}
            or type(response["bash"]) is not bool
            or type(response["timeout"]) is not bool
            or not isinstance(response["status"], str)
            or response["status"] not in {"ready", "tools_unavailable", "tcp_timeout"}
            or (
                response["status"] == "tools_unavailable"
                and response["bash"]
                and response["timeout"]
            )
            or (
                response["status"] != "tools_unavailable"
                and not (response["bash"] and response["timeout"])
            )
        ):
            raise ContractError(code)
        tools = {"bash": response["bash"], "timeout": response["timeout"]}
        code = {
            "ready": "MCP_BRIDGE_READY",
            "tools_unavailable": "MCP_BRIDGE_READINESS_TOOLS_UNAVAILABLE",
            "tcp_timeout": "MCP_BRIDGE_READINESS_TCP_TIMEOUT",
        }[response["status"]]
        if code != "MCP_BRIDGE_READY":
            raise ContractError(code)
    except BaseException:
        primary_failed = True
        raise
    finally:
        observer = _MCP_READINESS_OBSERVER.get()
        if observer is not None:
            image = getattr(
                getattr(environment, "task_env_config", None), "docker_image", ""
            )
            image_digest = image.rsplit("@", 1)[-1] if isinstance(image, str) else ""
            policy = getattr(
                getattr(environment, "network_policy", None), "network_mode", None
            )
            network_mode = getattr(policy, "value", None)
            record = {
                "phase": "mcp_readiness",
                "code": code,
                "elapsed_ms": max(0, round((time.monotonic() - started) * 1000)),
                "execution_return_code": return_code,
                "tools": tools,
                "endpoint_sha256": hashlib.sha256(
                    f"http://{parsed.hostname}:{parsed.port}".encode()
                ).hexdigest(),
                "image_sha256": image_digest
                if re.fullmatch(r"sha256:[a-f0-9]{64}", image_digest)
                else None,
                "network_mode": network_mode
                if isinstance(network_mode, str)
                and network_mode in {"public", "allowlist", "no-network"}
                else None,
            }
            try:
                observer(record)
            except Exception:
                if not primary_failed:
                    raise ContractError(
                        "MCP_BRIDGE_READINESS_DIAGNOSTIC_FAILED"
                    ) from None


@contextlib.contextmanager
def _pinned_task_image(task_image: str):
    """Bridge Harbor 0.21's missing public per-trial image override."""
    _validate_pinned_task_image(task_image)
    original = Trial._init_agent_environment
    original_factory_descriptor = EnvironmentFactory.__dict__[
        "create_environment_from_config"
    ]
    original_factory = EnvironmentFactory.create_environment_from_config

    def initialize(trial: Trial) -> None:
        def create_agent_environment(*args: Any, **kwargs: Any) -> Any:
            task_env_config = kwargs.get("task_env_config")
            if task_env_config is None:
                raise ContractError("HARBOR_AGENT_ENVIRONMENT_CONFIG_MISSING")
            kwargs["task_env_config"] = task_env_config.model_copy(
                deep=True,
                update={"docker_image": task_image},
            )
            return original_factory(*args, **kwargs)

        EnvironmentFactory.create_environment_from_config = staticmethod(
            create_agent_environment
        )
        try:
            original(trial)
        finally:
            EnvironmentFactory.create_environment_from_config = (
                original_factory_descriptor
            )

    Trial._init_agent_environment = initialize
    try:
        yield
    finally:
        Trial._init_agent_environment = original


async def _observe_installed_guidance(environment: Any) -> str | None:
    result = await environment.exec(
        command=(
            "if [ -L /app/AGENTS.md ] || { [ -e /app/AGENTS.md ] && [ ! -f /app/AGENTS.md ]; }; "
            "then exit 73; fi; if [ -f /app/AGENTS.md ]; then "
            "test $(wc -c < /app/AGENTS.md) -le 1048576 && sha256sum /app/AGENTS.md; "
            "else printf 'absent\\n'; fi"
        ),
        user="root",
    )
    output = (result.stdout or "").strip()
    if result.return_code != 0:
        raise ContractError("INSTALLED_TASK_GUIDANCE_UNSAFE")
    if output == "absent":
        return None
    match = re.fullmatch(r"([0-9a-f]{64})\s+/app/AGENTS\.md", output)
    if not match:
        raise ContractError("INSTALLED_TASK_GUIDANCE_ATTESTATION_FAILED")
    return f"sha256:{match[1]}"


@contextlib.contextmanager
def _installed_task_guidance(harness: str, task: Path, provenance: dict[str, Any]):
    from harbor.agents.installed.claude_code import ClaudeCode
    from harbor.agents.installed.codex import Codex

    agent_class = ClaudeCode if harness == "claude" else Codex
    original = agent_class.install

    async def install(agent: Any, environment: Any) -> None:
        await original(agent, environment)
        before = await _observe_installed_guidance(environment)
        task_hash = provenance["task_agent_guidance_sha256"]
        if task_hash is not None and before not in (None, task_hash):
            raise ContractError("TASK_IMAGE_GUIDANCE_COLLISION")
        guidance = task / "AGENTS.md"
        expected = provenance["agent_guidance_sha256"]
        if expected is not None:
            temporary = "/tmp/koed-benchmark-agent-guidance"
            await environment.upload_file(guidance, temporary)
            if task_hash is None and before is not None:
                # Preserve task-authored image guidance before appending Koed's text.
                command = (
                    "{ cat /app/AGENTS.md; printf '\\n\\n'; "
                    f"cat {temporary}; }} > {temporary}.combined && "
                    f"install -m 0644 {temporary}.combined /app/AGENTS.md && "
                    f"rm -f {temporary} {temporary}.combined"
                )
            else:
                command = (
                    f"install -m 0644 {temporary} /app/AGENTS.md && rm -f {temporary}"
                )
            result = await environment.exec(command=command, user="root")
            if result.return_code != 0:
                raise ContractError("TASK_GUIDANCE_INSTALL_FAILED")
        actual = await _observe_installed_guidance(environment)
        if not (task_hash is None and before is not None) and actual != expected:
            raise ContractError("INSTALLED_TASK_GUIDANCE_DIGEST_MISMATCH")
        provenance["agent_guidance_sha256"] = actual
        provenance["task_agent_guidance_sha256"] = task_hash or before

    agent_class.install = install
    try:
        yield
    finally:
        agent_class.install = original


@contextlib.contextmanager
def _chunked_native_output(credentials: CodexCredentialRedactor | None = None):
    descriptor = DockerEnvironment.__dict__.get("_collect_streamed_output")
    original = DockerEnvironment._collect_streamed_output
    witness = _CODEX_STREAM_WITNESS.get() or CodexStreamCleanupWitness()
    scope = object()

    async def collect(process, *, timeout_sec, stdin_data=None, on_output):
        if _NATIVE_STREAM_SCOPE.get() is not scope:
            return await original(
                process,
                timeout_sec=timeout_sec,
                stdin_data=stdin_data,
                on_output=on_output,
            )
        return await _collect_native_streamed_output(
            process,
            timeout_sec=timeout_sec,
            stdin_data=stdin_data,
            on_output=on_output,
            credentials=credentials,
            witness=witness,
        )

    token = _NATIVE_STREAM_SCOPE.set(scope)
    DockerEnvironment._collect_streamed_output = staticmethod(collect)
    try:
        yield
    finally:
        _NATIVE_STREAM_SCOPE.reset(token)
        if descriptor is None:
            del DockerEnvironment._collect_streamed_output
        else:
            DockerEnvironment._collect_streamed_output = descriptor


def _chunked_codex_output(credentials: CodexCredentialRedactor):
    return _chunked_native_output(credentials)


async def _discard_and_reap_native_stream(process, credentials, witness) -> bool:
    async def discard() -> None:
        if process.stdout is None:
            return
        while await process.stdout.read(64 * 1024):
            try:
                if credentials is not None:
                    credentials.capture()
            except Exception:
                if credentials is not None:
                    credentials.failed = True
                witness.uncertain = True
            await asyncio.sleep(0)

    drain = asyncio.create_task(discard())
    try:
        if process.returncode is None:
            try:
                process.terminate()
            except ProcessLookupError:
                pass
        try:
            await asyncio.wait_for(process.wait(), timeout=5)
        except asyncio.TimeoutError:
            if process.returncode is None:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
            await asyncio.wait_for(process.wait(), timeout=5)
        # A descendant may keep stdout open after the known process exits. Do
        # not kill unknown descendants or await pipe EOF without a deadline.
        await asyncio.wait_for(asyncio.shield(drain), timeout=1)
        return True
    except (OSError, asyncio.TimeoutError):
        return False
    finally:
        drain.cancel()
        await asyncio.gather(drain, return_exceptions=True)


async def _collect_native_streamed_output(
    process, *, timeout_sec, stdin_data, on_output, credentials, witness
) -> ExecResult:
    cleanup_code = (
        "CODEX_STREAM_CLEANUP_UNCONFIRMED"
        if credentials is not None
        else "NATIVE_STREAM_CLEANUP_UNCONFIRMED"
    )
    if process.stdout is None:
        raise RuntimeError("Streaming requires a captured stdout pipe")
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    chunks: list[str] = []

    async def write_stdin() -> None:
        if stdin_data is None:
            return
        if process.stdin is None:
            raise RuntimeError("stdin_data requires a stdin pipe")
        process.stdin.write(stdin_data)
        await process.stdin.drain()
        process.stdin.close()
        await process.stdin.wait_closed()

    async def read_and_wait() -> None:
        while raw := await process.stdout.read(64 * 1024):
            # Snapshot before any other callback can fail. Chunk boundaries
            # must not skip a native credential rotation or split UTF-8 text.
            if credentials is not None:
                credentials.capture()
            text = decoder.decode(raw)
            chunks.append(text)
            await on_output(text, "stdout")
        tail = decoder.decode(b"", final=True)
        if tail:
            if credentials is not None:
                credentials.capture()
            chunks.append(tail)
            await on_output(tail, "stdout")
        await process.wait()

    async def exchange() -> None:
        if stdin_data is not None:
            async with asyncio.TaskGroup() as group:
                group.create_task(write_stdin())
                group.create_task(read_and_wait())
        else:
            await read_and_wait()

    async def cleanup() -> None:
        task = asyncio.create_task(
            _discard_and_reap_native_stream(process, credentials, witness)
        )
        try:
            confirmed = await asyncio.shield(task)
        except BaseException:
            witness.uncertain = True
            if credentials is not None:
                credentials.failed = True
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise ContractError(cleanup_code) from None
        if not confirmed or witness.uncertain:
            witness.uncertain = True
            if credentials is not None:
                credentials.failed = True
            raise ContractError(cleanup_code)

    try:
        if timeout_sec:
            await asyncio.wait_for(exchange(), timeout=timeout_sec)
        else:
            await exchange()
    except asyncio.TimeoutError:
        await cleanup()
        raise RuntimeError(f"Command timed out after {timeout_sec} seconds") from None
    except BaseException:
        await cleanup()
        raise
    return ExecResult(
        stdout="".join(chunks) or None,
        stderr=None,
        return_code=process.returncode or 0,
    )


@contextlib.contextmanager
def _codex_ca_invocation(credentials: CodexCredentialRedactor | None = None):
    original = Codex.exec_as_agent
    owned = Codex.__dict__.get("exec_as_agent")
    launches = []
    prefix = "if [ -s ~/.nvm/nvm.sh ]; then . ~/.nvm/nvm.sh; fi; codex exec "

    async def execute(
        agent: Any, environment: Any, command: str, env=None, cwd=None, timeout_sec=None
    ):
        if command.startswith(prefix):
            if launches:
                raise ContractError("DUPLICATE_NATIVE_CODEX_INVOCATION")
            scoped = dict(env or {})
            if any(
                key in scoped
                for key in ("CODEX_CA_CERTIFICATE", "SSL_CERT_FILE", "SSL_CERT_DIR")
            ):
                raise ContractError("CONFLICTING_CODEX_CA_OVERRIDE")
            scoped["CODEX_CA_CERTIFICATE"] = CODEX_CA_BUNDLE["container_path"]
            launches.append(True)
            env = scoped
            if credentials is not None:
                credentials.capture()
                scope = getattr(environment, "scoped_output_callback", None)
                if not callable(scope):
                    credentials.failed = True
                    raise ContractError("CODEX_CREDENTIAL_SNAPSHOT_UNAVAILABLE")

                async def capture_output(_text: str, _stream: str) -> None:
                    credentials.capture()

                try:
                    with scope(capture_output), _chunked_codex_output(credentials):
                        return await original(
                            agent,
                            environment,
                            command,
                            env=env,
                            cwd=cwd,
                            timeout_sec=timeout_sec,
                        )
                finally:
                    try:
                        credentials.capture()
                    except ContractError:
                        witness = _CODEX_STREAM_WITNESS.get()
                        if witness is not None and witness.uncertain:
                            raise ContractError(
                                "CODEX_STREAM_CLEANUP_UNCONFIRMED"
                            ) from None
                        raise
        return await original(
            agent, environment, command, env=env, cwd=cwd, timeout_sec=timeout_sec
        )

    Codex.exec_as_agent = execute
    try:
        yield
        if len(launches) != 1:
            raise ContractError("NATIVE_CODEX_CA_INVOCATION_NOT_OBSERVED")
    finally:
        if owned is None:
            del Codex.exec_as_agent
        else:
            Codex.exec_as_agent = owned


def _pinned_certifi_ca_bundle() -> Path:
    distribution = importlib.metadata.distribution("certifi")
    if distribution.version != CODEX_CA_BUNDLE["version"]:
        raise ContractError("CODEX_CA_PACKAGE_VERSION_MISMATCH")
    records = [
        item for item in distribution.files or [] if str(item) == "certifi/cacert.pem"
    ]
    if len(records) != 1:
        raise ContractError("CODEX_CA_RECORD_MISSING")
    record = records[0]
    expected_hash = CODEX_CA_BUNDLE["pem_sha256"].removeprefix("sha256:")
    expected_record = (
        base64.urlsafe_b64encode(bytes.fromhex(expected_hash)).decode().rstrip("=")
    )
    if (
        record.hash is None
        or record.hash.mode != "sha256"
        or record.hash.value != expected_record
        or record.size != CODEX_CA_BUNDLE["pem_bytes"]
    ):
        raise ContractError("CODEX_CA_RECORD_MISMATCH")
    path = Path(distribution.locate_file(record))
    info = path.lstat()
    if (
        not stat.S_ISREG(info.st_mode)
        or stat.S_ISLNK(info.st_mode)
        or info.st_mode & 0o022
    ):
        raise ContractError("CODEX_CA_BUNDLE_UNSAFE")
    if (
        info.st_size != CODEX_CA_BUNDLE["pem_bytes"]
        or _sha256_file(path) != CODEX_CA_BUNDLE["pem_sha256"]
        or path.read_bytes().count(b"-----BEGIN CERTIFICATE-----")
        != CODEX_CA_BUNDLE["certificate_count"]
    ):
        raise ContractError("CODEX_CA_BUNDLE_DIGEST_MISMATCH")
    lock = tomllib.loads(Path(__file__).with_name("uv.lock").read_text())
    packages = [item for item in lock["package"] if item["name"] == "certifi"]
    if (
        len(packages) != 1
        or packages[0]["version"] != CODEX_CA_BUNDLE["version"]
        or not any(
            wheel["hash"] == CODEX_CA_BUNDLE["wheel_sha256"]
            for wheel in packages[0].get("wheels", [])
        )
    ):
        raise ContractError("CODEX_CA_WHEEL_PIN_MISMATCH")
    return path


@contextlib.contextmanager
def _pinned_codex_binary(
    request: dict[str, Any], credentials: CodexCredentialRedactor | None = None
):
    """Install the exact preflight-attested Linux Codex binary in the trial."""
    if (
        os.environ.get("KOED_BENCHMARK_CODEX_AUTHORITY_FILE")
        and request.get("codex_binary_sha256")
        != "sha256:399ff69c431c066e40de318fba45c2b07f45a76b19939d247ee4828fc70c4215"
    ):
        raise ContractError("CODEX_AUTH_AUTHORITY_WRITE_POLICY_UNPROVEN")
    configured = os.environ.get("KOED_HARBOR_CODEX_BINARY")
    if not configured:
        raise ContractError("CODEX_BINARY_PATH_MISSING")
    binary = Path(configured)
    try:
        info = binary.lstat()
        resolved = binary.resolve(strict=True)
    except OSError as error:
        raise ContractError("CODEX_BINARY_UNAVAILABLE") from error
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise ContractError("CODEX_BINARY_UNSAFE")
    if _sha256_file(resolved) != request["codex_binary_sha256"]:
        raise ContractError("CODEX_BINARY_DIGEST_MISMATCH")
    helper = resolved.with_name("codex-code-mode-host")
    try:
        helper_info = helper.lstat()
        helper_resolved = helper.resolve(strict=True)
    except OSError as error:
        raise ContractError("CODE_MODE_HOST_UNAVAILABLE") from error
    if stat.S_ISLNK(helper_info.st_mode) or not stat.S_ISREG(helper_info.st_mode):
        raise ContractError("CODE_MODE_HOST_UNSAFE")
    if _sha256_file(helper_resolved) != request["codex_code_mode_host_sha256"]:
        raise ContractError("CODE_MODE_HOST_DIGEST_MISMATCH")
    ca_bundle = _pinned_certifi_ca_bundle()
    if os.environ.get("CODEX_CA_CERTIFICATE"):
        raise ContractError("CONFLICTING_CODEX_CA_OVERRIDE")
    original = Codex.install
    original_run = Codex.run

    async def install(agent: Codex, environment: Any) -> None:
        del agent
        temporary = "/tmp/koed-pinned-codex"
        helper_temporary = "/tmp/koed-pinned-codex-code-mode-host"
        ca_temporary = "/tmp/koed-pinned-codex-ca.pem"
        await environment.upload_file(resolved, temporary)
        await environment.upload_file(helper_resolved, helper_temporary)
        await environment.upload_file(ca_bundle, ca_temporary)
        result = await environment.exec(
            command=(
                f"install -m 0755 {temporary} /usr/local/bin/codex && "
                f"install -m 0755 {helper_temporary} /usr/local/bin/codex-code-mode-host || exit 73; "
                "for directory in /usr /usr/local /usr/local/share /usr/local/share/koed-benchmark; do "
                'test ! -L "$directory" || exit 73; done; '
                "if [ -e /usr/local/share/koed-benchmark ]; then "
                "test -d /usr/local/share/koed-benchmark && "
                "test $(stat -c %u /usr/local/share/koed-benchmark) = 0 && "
                "test $((0$(stat -c %a /usr/local/share/koed-benchmark) & 022)) -eq 0 || exit 73; "
                "else mkdir -m 0755 /usr/local/share/koed-benchmark || exit 73; fi; "
                f"test ! -L {CODEX_CA_BUNDLE['container_path']} || exit 73; "
                f"if [ -e {CODEX_CA_BUNDLE['container_path']} ]; then "
                f"test -f {CODEX_CA_BUNDLE['container_path']} && "
                f"test $(sha256sum {CODEX_CA_BUNDLE['container_path']} | cut -d ' ' -f1) = {CODEX_CA_BUNDLE['pem_sha256'].removeprefix('sha256:')} || exit 73; fi; "
                f"install -m 0644 {ca_temporary} {CODEX_CA_BUNDLE['container_path']} && "
                f"rm -f {ca_temporary} && sha256sum {CODEX_CA_BUNDLE['container_path']} && "
                f"rm -f {temporary} {helper_temporary} && "
                "sha256sum /usr/local/bin/codex /usr/local/bin/codex-code-mode-host && "
                "codex --version"
            ),
            user="root",
        )
        if result.return_code != 0:
            raise ContractError("PINNED_CODEX_INSTALL_FAILED")
        output = result.stdout or ""
        expected = request["codex_binary_sha256"].removeprefix("sha256:")
        helper_expected = request["codex_code_mode_host_sha256"].removeprefix("sha256:")
        if (
            expected not in output
            or helper_expected not in output
            or request["codex_version"] not in output
            or not re.search(
                rf"(?m)^{CODEX_CA_BUNDLE['pem_sha256'].removeprefix('sha256:')}  {re.escape(CODEX_CA_BUNDLE['container_path'])}$",
                output,
            )
        ):
            raise ContractError("PINNED_CODEX_ATTESTATION_FAILED")

    async def run(
        agent: Codex, instruction: str, environment: Any, context: Any
    ) -> None:
        if os.environ.get("KOED_BENCHMARK_CODEX_AUTHORITY_FILE") and not getattr(
            environment, "_koed_codex_auth_authority", None
        ):
            raise ContractError("CODEX_AUTH_AUTHORITY_NOT_BOUND")
        await _await_codex_mcp_bridge(agent, environment)
        with _codex_ca_invocation(credentials):
            await original_run(agent, instruction, environment, context)

    Codex.install = install
    Codex.run = run
    try:
        yield
    finally:
        Codex.install = original
        Codex.run = original_run


@contextlib.contextmanager
def _pinned_claude_binary(
    request: dict[str, Any],
    mcp_url: str | None,
    effective_kwargs: dict[str, Any] | None = None,
):
    """Keep Harbor's native Claude execution, replacing only mutable setup."""
    configured = os.environ.get("KOED_HARBOR_CLAUDE_BINARY")
    if not configured:
        raise ContractError("CLAUDE_BINARY_PATH_MISSING")
    binary = Path(configured)
    try:
        info = binary.lstat()
        resolved = binary.resolve(strict=True)
    except OSError as error:
        raise ContractError("CLAUDE_BINARY_UNAVAILABLE") from error
    if (
        not binary.is_absolute()
        or stat.S_ISLNK(info.st_mode)
        or not stat.S_ISREG(info.st_mode)
    ):
        raise ContractError("CLAUDE_BINARY_UNSAFE")
    if _sha256_file(resolved) != request["claude_binary_sha256"]:
        raise ContractError("CLAUDE_BINARY_DIGEST_MISMATCH")
    if not os.environ.get("CLAUDE_CODE_OAUTH_TOKEN", "").strip():
        raise ContractError("CLAUDE_OAUTH_TOKEN_MISSING")
    if mcp_url and not os.environ.get("KOED_BENCHMARK_MCP_TOKEN", "").strip():
        raise ContractError("BENCHMARK_MCP_TOKEN_MISSING")
    original_install = ClaudeCode.install
    original_register = ClaudeCode._build_register_mcp_servers_command
    original_run = ClaudeCode.run
    original_exec = ClaudeCode.exec_as_agent
    own_exec_descriptor = ClaudeCode.__dict__.get("exec_as_agent")
    original_flags = ClaudeCode.build_cli_flags
    own_flags_descriptor = ClaudeCode.__dict__.get("build_cli_flags")
    rendered_agents: set[int] = set()

    def render_flags(agent: ClaudeCode) -> str:
        requested = effective_kwargs or request["job_config"]["agents"][0]["kwargs"]
        raw = agent._resolved_flags
        if raw.get("reasoning_effort") != requested.get(
            "effort", requested.get("reasoning_effort")
        ) or raw.get("append_system_prompt") != requested.get("append_system_prompt"):
            raise ContractError("CLAUDE_NATIVE_FLAGS_IDENTITY_MISMATCH")
        quoted = dict(raw)
        # The locked native renderer interpolates string flags without quoting.
        # Keep its descriptors/ordering, but deliver the append as one literal.
        if "append_system_prompt" in quoted:
            quoted["append_system_prompt"] = shlex.quote(quoted["append_system_prompt"])
        agent._resolved_flags = quoted
        try:
            rendered = original_flags(agent)
        finally:
            agent._resolved_flags = raw
        expected = []
        for flag in agent.CLI_FLAGS:
            value = raw.get(flag.kwarg)
            if value is None:
                continue
            if flag.format is not None:
                if flag.kwarg == "append_system_prompt":
                    raise ContractError("CLAUDE_NATIVE_FLAGS_RENDER_CHANGED")
                expected.extend(shlex.split(flag.format.format(value=value)))
            elif flag.type == "bool":
                if value:
                    expected.append(flag.cli)
            else:
                expected.extend([flag.cli, str(value)])
        if shlex.split(rendered) != expected:
            raise ContractError("CLAUDE_NATIVE_FLAGS_RENDER_CHANGED")
        rendered_agents.add(id(agent))
        return rendered

    async def execute(
        agent: ClaudeCode, environment: Any, command: str, **kwargs: Any
    ) -> Any:
        env = dict(kwargs.get("env") or {})
        env.update(
            {
                "FORCE_AUTO_BACKGROUND_TASKS": "0",
                "ENABLE_BACKGROUND_TASKS": "0",
                "CLAUDE_AUTO_BACKGROUND_TASKS": "0",
                "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS": "1",
                "CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS": "0",
            }
        )
        instruction_keys = [
            key
            for key in env
            if re.fullmatch(r"HARBOR_CLAUDE_CODE_INSTRUCTION_[0-9A-F]{32}", key)
        ]
        if instruction_keys:
            if id(agent) not in rendered_agents:
                raise ContractError("CLAUDE_NATIVE_FLAGS_NOT_RENDERED")
            if len(instruction_keys) != 1:
                raise ContractError("HARBOR_CLAUDE_LAUNCH_CONTRACT_CHANGED")
            key = instruction_keys[0]
            variable = key.lower()
            prefix = (
                'export PATH="$HOME/.local/bin:$PATH"; '
                f'{variable}="${key}"; unset {key}; '
                f'printf "%s" "${variable}" | claude --verbose --output-format=stream-json '
            )
            if not command.startswith(prefix):
                raise ContractError("HARBOR_CLAUDE_LAUNCH_CONTRACT_CHANGED")
            # Match only Harbor's fixed launch preamble. Prompt/settings bytes
            # in the remaining native-generated arguments are left untouched.
            command = (
                prefix.removesuffix("claude --verbose --output-format=stream-json ")
                + "/usr/local/bin/claude --verbose --output-format=stream-json --disallowedTools Agent Task "
                + command[len(prefix) :]
            )
        kwargs["env"] = env
        if instruction_keys:
            with _chunked_native_output():
                return await original_exec(
                    agent, environment, command=command, **kwargs
                )
        return await original_exec(agent, environment, command=command, **kwargs)

    async def install(agent: ClaudeCode, environment: Any) -> None:
        temporary = "/tmp/koed-pinned-claude"
        await environment.upload_file(resolved, temporary)
        result = await environment.exec(
            command=f"install -m 0755 {temporary} /usr/local/bin/claude && rm -f {temporary} && sha256sum /usr/local/bin/claude && /usr/local/bin/claude --version",
            user="root",
        )
        if result.return_code != 0:
            raise ContractError("PINNED_CLAUDE_INSTALL_FAILED")
        lines = (result.stdout or "").splitlines()
        if (
            not lines
            or lines[0].split()[0]
            != request["claude_binary_sha256"].removeprefix("sha256:")
            or not any(
                re.match(rf"^{re.escape(request['claude_version'])}(?:\s|$)", line)
                for line in lines[1:]
            )
        ):
            raise ContractError("PINNED_CLAUDE_ATTESTATION_FAILED")

    def register(agent: ClaudeCode) -> str:
        del agent
        servers = (
            {}
            if mcp_url is None
            else {
                "koed": {
                    "type": "http",
                    "url": mcp_url,
                    "headers": {"Authorization": "Bearer ${KOED_BENCHMARK_MCP_TOKEN}"},
                }
            }
        )
        # Native Claude expands custom environment references in HTTP headers.
        # Keep the literal reference in the mounted session config, never a token.
        config = shlex.quote(json.dumps({"mcpServers": servers}))
        return f"printf '%s' {config} > $CLAUDE_CONFIG_DIR/.claude.json"

    async def run(
        agent: ClaudeCode, instruction: str, environment: Any, context: Any
    ) -> None:
        access = agent.model_connection
        if access.provider != "anthropic" or access.configured_base_url not in {
            None,
            "https://api.anthropic.com",
            "https://api.anthropic.com/",
        }:
            raise ContractError("CLAUDE_SUBSCRIPTION_PROVIDER_REQUIRED")
        if mcp_url:
            await _await_mcp_bridge(agent, environment, mcp_url)
        await original_run(agent, instruction, environment, context)

    ClaudeCode.install = install
    ClaudeCode._build_register_mcp_servers_command = register
    ClaudeCode.run = run
    ClaudeCode.exec_as_agent = execute
    ClaudeCode.build_cli_flags = render_flags
    try:
        yield
    finally:
        ClaudeCode.install = original_install
        ClaudeCode._build_register_mcp_servers_command = original_register
        ClaudeCode.run = original_run
        if own_exec_descriptor is None:
            del ClaudeCode.exec_as_agent
        else:
            ClaudeCode.exec_as_agent = own_exec_descriptor
        if own_flags_descriptor is None:
            del ClaudeCode.build_cli_flags
        else:
            ClaudeCode.build_cli_flags = own_flags_descriptor


@contextlib.contextmanager
def _suppress_process_stdout():
    """Reserve stdout for the runner's single JSON protocol response."""
    sys.stdout.flush()
    saved_stdout = os.dup(1)
    try:
        with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink):
            os.dup2(sink.fileno(), 1)
            yield
            sink.flush()
    finally:
        os.dup2(saved_stdout, 1)
        os.close(saved_stdout)


async def _compose_built_image_reference(environment: Any) -> str:
    result = await environment._run_docker_compose_command(
        ["images", "--format", "json"]
    )
    try:
        images = json.loads(result.stdout)
    except (json.JSONDecodeError, TypeError) as error:
        raise ContractError("HARBOR_IMAGE_IDENTITY_UNAVAILABLE") from error
    if not isinstance(images, list) or len(images) != 1:
        raise ContractError("HARBOR_IMAGE_IDENTITY_UNAVAILABLE")
    image = images[0]
    if not isinstance(image, dict):
        raise ContractError("HARBOR_IMAGE_IDENTITY_UNAVAILABLE")
    image_id = image.get("ID")
    if not isinstance(image_id, str) or not re.fullmatch(
        r"sha256:[a-f0-9]{64}", image_id
    ):
        raise ContractError("HARBOR_IMAGE_IDENTITY_UNAVAILABLE")
    return image_id


async def _prepare_separate_verifier_environment(trial: Trial) -> None:
    verifier = getattr(trial.task.config, "verifier", None)
    if (
        verifier is None
        or verifier.environment_mode != VerifierEnvironmentMode.SEPARATE
    ):
        return
    env_config = resolve_effective_verifier_env_config(trial.task.config, None)
    if env_config is None:
        raise ContractError("SEPARATE_VERIFIER_ENVIRONMENT_MISSING")
    trial.paths.verifier_dir.mkdir(parents=True, exist_ok=True)
    plan = trial._network_plan(None, env_config=env_config)
    async with trial._separate_verifier_env(
        env_config,
        key="preflight",
        plan=plan,
        step_cfg=None,
    ):
        pass


async def provision_task_image(
    manifest_path: Path,
    task_name: str,
    task_digest: str,
    registry: str | None,
    docker: str = "docker",
    task_hardware: str = "cpu-only",
    run_root: Path | None = None,
) -> dict[str, Any]:
    if os.environ.get(DOCKER_RUN_LABEL_ENV) is not None and run_root is None:
        raise ContractError("DOCKER_LABEL_RUN_ROOT_REQUIRED")
    if run_root is not None:
        run_root = _validated_ownership_run_root(run_root, create=True)
    manifest = load_and_verify_manifest(manifest_path.resolve(strict=True))
    record = next(
        (task for task in manifest["tasks"] if task["name"] == task_name), None
    )
    if record is None:
        raise ContractError("TASK_NOT_IN_PINNED_CORPUS")
    _validate_task_hardware(
        record,
        task_hardware,
        manifest["terminal_bench"]["dataset"].get("kind") == "published_hub",
    )
    guard = (
        _guard_published_environments(record, run_root)
        if manifest["terminal_bench"]["dataset"].get("kind") == "published_hub"
        else contextlib.nullcontext()
    )
    with guard:
        return await _provision_task_image(
            manifest_path, task_name, task_digest, registry, docker, task_hardware
        )


async def _provision_task_image(
    manifest_path: Path,
    task_name: str,
    task_digest: str,
    registry: str | None,
    docker: str = "docker",
    task_hardware: str = "cpu-only",
) -> dict[str, Any]:
    try:
        supplied_manifest = manifest_path.resolve(strict=True)
    except OSError as error:
        raise ContractError("INVALID_CORPUS_MANIFEST_PATH") from error
    manifest = load_and_verify_manifest(supplied_manifest)
    if manifest["schema_version"] == MANIFEST_SCHEMA:
        bundled_manifest = (
            Path(__file__).resolve().parent.parent / "fixtures" / "tb3-v3.0.0.json"
        ).resolve()
        if supplied_manifest != bundled_manifest:
            raise ContractError("INVALID_CORPUS_MANIFEST_PATH")
    manifest_by_name = {task["name"]: task for task in manifest["tasks"]}
    record = manifest_by_name.get(task_name)
    if record is None:
        raise ContractError("TASK_NOT_IN_PINNED_CORPUS")
    if (
        not re.fullmatch(r"sha256:[a-f0-9]{64}", task_digest)
        or task_digest != record["task_digest"]
    ):
        raise ContractError("TASK_DIGEST_MISMATCH")
    task_selector = task_name.split("/")[-1]
    hub = manifest["terminal_bench"]["dataset"].get("kind") == "published_hub"
    _validate_task_hardware(record, task_hardware, hub)
    verify_runtime(Path(__file__).resolve().parent)
    dataset = _manifest_dataset_config(manifest, task_name)
    task_configs = await dataset.get_task_configs(disable_verification=False)
    downloads = await _download_task_configs(task_configs)
    task_path = _verify_resolved_tasks(task_configs, downloads, manifest, task_name)
    declarations = _task_gpu_declarations(
        tomllib.loads((task_path / "task.toml").read_text())
    )
    if task_hardware == "cpu-only" and any(declarations.values()):
        raise ContractError("GPU_TASK_REQUIRES_TASK_HARDWARE_ALL")
    repository = tag = None
    if not hub:
        if registry is None:
            raise ContractError("TASK_IMAGE_REGISTRY_REQUIRED")
        repository = _registry_repository(
            registry, task_name, manifest["terminal_bench"]["version"]
        )
        tag = f"{repository}:{task_digest.removeprefix('sha256:')}"

    with tempfile.TemporaryDirectory(prefix="koed-harbor-image-") as temporary:
        root = Path(temporary).resolve()
        config = JobConfig.model_validate(
            {
                "job_name": f"preflight-{task_selector}",
                "jobs_dir": root / "jobs",
                "quiet": True,
                "n_attempts": 1,
                "n_concurrent_trials": 1,
                "retry": {"max_retries": 0},
                "environment": {"force_build": not hub, "delete": True},
                "verifier": {"disable": False},
                "agents": [{"name": "nop"}],
                "datasets": [_manifest_dataset_config(manifest, task_name)],
                "tasks": [],
                "source_jobs": [],
            }
        )
        job = await Job.create(config)
        if len(job) != 1:
            raise ContractError("HARBOR_IMAGE_JOB_NOT_SINGLE_TASK")
        _verify_resolved_tasks(
            job._task_configs,
            job._task_download_results,
            manifest,
            task_name,
        )
        trial_configs = job._trial_configs
        if len(trial_configs) != 1:
            raise ContractError("HARBOR_IMAGE_JOB_NOT_SINGLE_TASK")
        trial = await Trial.create(trial_configs[0])
        environment = trial.agent_environment
        dockerfile = trial.task.paths.environment_dir / "Dockerfile"
        if hub:
            if dockerfile.is_symlink() or not dockerfile.is_file():
                raise ContractError("MISSING_OR_UNSAFE_PUBLISHED_DOCKERFILE")
            dockerfile_sha256, base_references = _sha256_file(dockerfile), []
        else:
            dockerfile_sha256, base_references = _dockerfile_base_references(dockerfile)
        base_digests_before_build = (
            [] if hub else _resolved_base_digests(docker, base_references)
        )
        started = False
        try:
            await environment.start(force_build=not hub)
            started = True
            use_prebuilt = getattr(environment, "_use_prebuilt", None)
            if hub:
                if (
                    use_prebuilt is not True
                    or trial.task.config.environment.docker_image
                    != record["environment_image"]
                ):
                    raise ContractError("PUBLISHED_TASK_IMAGE_PROVENANCE_MISMATCH")
                immutable_reference = record["environment_image"]
                inspected = _docker_inspect(docker, immutable_reference)
                if not _image_has_immutable_reference(inspected, immutable_reference):
                    raise ContractError("OCI_IMMUTABLE_IDENTITY_MISMATCH")
                await _prepare_separate_verifier_environment(trial)
                verifier_reference = record["verifier_image"]
                verifier_inspected = _docker_inspect(docker, verifier_reference)
                if not _image_has_immutable_reference(
                    verifier_inspected, verifier_reference
                ):
                    raise ContractError("PUBLISHED_VERIFIER_IMAGE_PROVENANCE_MISMATCH")
                docker_version, buildkit_version = _runtime_versions(docker)
                return {
                    "schema_version": TASK_IMAGE_SCHEMA,
                    "task_name": task_name,
                    "task_digest": task_digest,
                    "immutable_reference": immutable_reference,
                    "image_id": inspected["Id"],
                    "content_digest": immutable_reference.rsplit("@", 1)[1],
                    "resolved_base_image_digests": [],
                    "dockerfile_sha256": dockerfile_sha256,
                    "docker_version": docker_version,
                    "buildkit_version": buildkit_version,
                    "provenance_sha256": _available_provenance_sha256(
                        docker, immutable_reference
                    ),
                }
            if use_prebuilt is True:
                built_reference = trial.task.config.environment.docker_image
            elif use_prebuilt is False:
                built_reference = await _compose_built_image_reference(environment)
            else:
                raise ContractError("HARBOR_IMAGE_IDENTITY_UNAVAILABLE")
            if not isinstance(built_reference, str) or not built_reference:
                raise ContractError("HARBOR_IMAGE_IDENTITY_UNAVAILABLE")

            if _sha256_file(dockerfile) != dockerfile_sha256:
                raise ContractError("DOCKERFILE_CHANGED_DURING_BUILD")
            built = _docker_inspect(docker, built_reference)
            image_id = built["Id"]
            _run_docker(docker, ["tag", built_reference, tag])
            _run_docker(docker, ["push", tag], timeout=1800)
            pushed = _docker_inspect(docker, tag)
            if pushed["Id"] != image_id:
                raise ContractError("OCI_IMAGE_CHANGED_DURING_PUSH")
            immutable_candidates = {
                value
                for value in pushed["RepoDigests"]
                if value.startswith(f"{repository}@")
                and re.fullmatch(r"sha256:[a-f0-9]{64}", value.rsplit("@", 1)[1])
            }
            if len(immutable_candidates) != 1:
                raise ContractError("OCI_IMMUTABLE_IDENTITY_UNAVAILABLE")
            immutable_reference = next(iter(immutable_candidates))
            content_digest = immutable_reference.rsplit("@", 1)[1]
            immutable = _docker_inspect(docker, immutable_reference)
            if (
                immutable["Id"] != image_id
                or immutable_reference not in immutable["RepoDigests"]
            ):
                raise ContractError("OCI_IMMUTABLE_IDENTITY_MISMATCH")
            base_digests = _resolved_base_digests(docker, base_references)
            if base_digests != base_digests_before_build:
                raise ContractError("BASE_IMAGE_CHANGED_DURING_BUILD")
            docker_version, buildkit_version = _runtime_versions(docker)
            provenance_sha256 = _available_provenance_sha256(
                docker, immutable_reference
            )
            await _prepare_separate_verifier_environment(trial)
            return {
                "schema_version": TASK_IMAGE_SCHEMA,
                "task_name": task_name,
                "task_digest": task_digest,
                "immutable_reference": immutable_reference,
                "image_id": image_id,
                "content_digest": content_digest,
                "resolved_base_image_digests": base_digests,
                "dockerfile_sha256": dockerfile_sha256,
                "docker_version": docker_version,
                "buildkit_version": buildkit_version,
                "provenance_sha256": provenance_sha256,
            }
        finally:
            if started:
                await environment.stop(delete=True)


def _trial_lock_validator(record: dict[str, Any]):
    async def validate(event: TrialHookEvent) -> None:
        task = event.lock.task
        actual = {
            "digest": task.digest,
            "source_path": task.path.as_posix() if task.path else None,
            "commit": task.git_commit_id,
        }
        expected = {
            "digest": record["task_digest"],
            "source_path": record["source_path"],
            "commit": record.get("commit", TB_COMMIT),
        }
        if actual != expected:
            raise ContractError(
                f"Harbor trial lock differs from corpus manifest: {actual}"
            )

    return validate


async def run_request(request_path: Path) -> dict[str, Any]:
    request = _strict_request(request_path)
    if request.get("harness", "codex") == "claude" or os.environ.get(
        "KOED_BENCHMARK_CODEX_AUTHORITY_FILE"
    ):
        private, status = _claude_private_paths(request)
        environments: list[Any] = []
        witness = CodexStreamCleanupWitness()
        token = _CODEX_STREAM_WITNESS.set(witness)
        try:
            try:
                with _track_claude_environments(environments):
                    return await _run_request(request, private)
            finally:
                try:
                    await asyncio.wait_for(
                        _confirm_claude_environments_stopped(environments),
                        request["teardown_timeout_seconds"],
                    )
                except BaseException:
                    # Missing confirmation means quarantine: never unlink a
                    # directory the daemon might still have mounted writable.
                    raise ContractError("CLAUDE_CLEANUP_UNCONFIRMED") from None
                if witness.uncertain:
                    raise ContractError(
                        "NATIVE_STREAM_CLEANUP_UNCONFIRMED"
                        if request.get("harness") == "claude"
                        else "CODEX_STREAM_CLEANUP_UNCONFIRMED"
                    )
                removed = False
                try:
                    shutil.rmtree(private)
                    removed = True
                finally:
                    _atomic_json(
                        status,
                        {
                            "schema_version": "koed-harbor-cleanup-v1",
                            "environments_stopped": True,
                            "private_jobs_removed": removed,
                        },
                        no_overwrite=True,
                    )
        finally:
            _CODEX_STREAM_WITNESS.reset(token)
    return await _run_request(request)


def _claude_private_paths(request: dict[str, Any]) -> tuple[Path, Path]:
    private = Path(request["private_jobs_directory"])
    status = Path(request["cleanup_status_path"])
    if (
        not private.is_absolute()
        or not status.is_absolute()
        or private.name != "private-jobs"
        or status != private.parent / "cleanup.json"
    ):
        raise ContractError("INVALID_CLAUDE_PRIVATE_PATH")
    for path in (private.parent, private):
        info = path.lstat()
        if (
            not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o700
            or path.resolve() != path
        ):
            raise ContractError("UNSAFE_CLAUDE_PRIVATE_PATH")
    if any(private.iterdir()) or status.exists() or status.is_symlink():
        raise ContractError("CLAUDE_PRIVATE_PATH_NOT_EMPTY")
    run_root = Path(request["run_root"]).resolve()
    if private.is_relative_to(run_root) or run_root.is_relative_to(private):
        raise ContractError("CLAUDE_PRIVATE_PATH_IS_RETAINED")
    return private, status


@contextlib.contextmanager
def _track_claude_environments(environments: list[Any]):
    descriptor = EnvironmentFactory.__dict__["create_environment_from_config"]
    original = EnvironmentFactory.create_environment_from_config

    def create(*args: Any, **kwargs: Any) -> Any:
        environment = original(*args, **kwargs)
        environments.append(environment)
        return environment

    EnvironmentFactory.create_environment_from_config = staticmethod(create)
    try:
        yield
    finally:
        EnvironmentFactory.create_environment_from_config = descriptor


async def _confirm_claude_environments_stopped(environments: list[Any]) -> None:
    for environment in environments:
        if not isinstance(environment, DockerEnvironment):
            raise ContractError("CLAUDE_CLEANUP_UNCONFIRMED")
        await environment.stop(delete=True)
        # Harbor's stop swallows compose failures. Confirm against the daemon,
        # using precisely the project label Harbor derives from this session.
        project = _sanitize_docker_compose_project_name(environment.session_id)
        docker = shutil.which("docker")
        if docker is None:
            raise ContractError("CLAUDE_CLEANUP_UNCONFIRMED")
        result = await asyncio.to_thread(
            subprocess.run,
            [
                docker,
                "ps",
                "--all",
                "--filter",
                f"label=com.docker.compose.project={project}",
                "--format",
                "{{.ID}}",
            ],
            check=False,
            capture_output=True,
            text=True,
            timeout=5,
        )
        if result.returncode != 0 or result.stdout.strip():
            raise ContractError("CLAUDE_CLEANUP_UNCONFIRMED")


async def _run_with_shutdown_signals(request_path: Path) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    task = asyncio.current_task()
    terminating = False

    def terminate() -> None:
        nonlocal terminating
        if not terminating:
            terminating = True
            task.cancel()

    loop.add_signal_handler(signal.SIGTERM, terminate)
    try:
        return await run_request(request_path)
    except asyncio.CancelledError:
        raise ContractError("HARBOR_RUN_CANCELLED") from None
    finally:
        loop.remove_signal_handler(signal.SIGTERM)


async def _run_request(
    request: dict[str, Any], private_jobs_root: Path | None = None
) -> dict[str, Any]:
    run_root = _validated_run_root(request["run_root"])
    failure_path, _ = _output_beneath(
        run_root, request["freeze_manifest_path"] + ".failure.json"
    )
    metadata_path, _ = _output_beneath(
        run_root, request["freeze_manifest_path"] + ".native-metadata.json"
    )
    diagnostics = RunDiagnostics(failure_path, metadata_path, request["task_name"])
    quota_path, _ = _output_beneath(
        run_root, request["freeze_manifest_path"] + ".quota.json"
    )
    quota_signals: list[dict[str, Any]] = []
    quota_visibility: dict[str, str] = {}
    quota_probe_diagnostics: dict[str, dict[str, str]] = {}
    _atomic_json(
        quota_path,
        {"schema_version": "koed-subscription-quota-v1", "signals": []},
        no_overwrite=True,
    )

    def publish_quota(signal: dict[str, Any]) -> None:
        if len(quota_signals) >= 1000:
            raise ContractError("QUOTA_EVIDENCE_LIMIT_EXCEEDED")
        quota_signals.append(signal)
        _atomic_json(
            quota_path,
            {
                "schema_version": "koed-subscription-quota-v1",
                "signals": quota_signals,
                "visibility": quota_visibility,
                "probe_diagnostics": quota_probe_diagnostics,
            },
        )

    def publish_visibility(state: str) -> None:
        quota_visibility[request.get("harness", "codex")] = state
        _atomic_json(
            quota_path,
            {
                "schema_version": "koed-subscription-quota-v1",
                "signals": quota_signals,
                "visibility": quota_visibility,
                "probe_diagnostics": quota_probe_diagnostics,
            },
        )

    def publish_probe_diagnostic(diagnostic: dict[str, str]) -> None:
        quota_probe_diagnostics[request.get("harness", "codex")] = diagnostic
        _atomic_json(
            quota_path,
            {
                "schema_version": "koed-subscription-quota-v1",
                "signals": quota_signals,
                "visibility": quota_visibility,
                "probe_diagnostics": quota_probe_diagnostics,
            },
        )

    readiness_token = _MCP_READINESS_OBSERVER.set(diagnostics.capture_readiness)
    try:
        with _capture_subscription_quota(
            request.get("harness", "codex"),
            publish_quota,
            require_visibility=request.get("require_quota_visibility") is True,
            publish_visibility=publish_visibility,
            publish_probe_diagnostic=publish_probe_diagnostic,
        ):
            result = await _execute_request(request, private_jobs_root, diagnostics)
        result["quotaSignals"] = quota_signals
        return result
    except BaseException as error:
        code = diagnostics.failure(error)
        if isinstance(error, Exception):
            raise ContractError(code) from None
        raise
    finally:
        _MCP_READINESS_OBSERVER.reset(readiness_token)


@contextlib.contextmanager
def _capture_subscription_quota(
    harness: str,
    publish: Callable[[dict[str, Any]], None],
    *,
    require_visibility: bool = False,
    publish_visibility: Callable[[str], None] | None = None,
    publish_probe_diagnostic: Callable[[dict[str, str]], None] | None = None,
):
    agent_class = ClaudeCode if harness == "claude" else Codex
    original = agent_class.exec_as_agent
    owned = agent_class.__dict__.get("exec_as_agent")

    async def execute(
        agent: Any, environment: Any, command: str, *args: Any, **kwargs: Any
    ):
        native = (
            "claude --verbose --output-format=stream-json "
            if harness == "claude"
            else "codex exec "
        )
        if native not in command:
            return await original(agent, environment, command, *args, **kwargs)
        if harness == "codex":
            signals = []
            available = False
            probe_exception_kind = "none"
            try:
                probe = Path(__file__).with_name("codex-quota-probe.mjs").read_text()
                probe_kwargs = dict(kwargs)
                probe_kwargs["timeout_sec"] = 15
                response = await original(
                    agent,
                    environment,
                    "if [ -s ~/.nvm/nvm.sh ]; then . ~/.nvm/nvm.sh; fi; "
                    + "node --input-type=module -e "
                    + shlex.quote(probe),
                    *args,
                    **probe_kwargs,
                )
                snapshot = json.loads(response.stdout or "")
                signals = parse_quota_event("codex", snapshot)
                available = response.return_code == 0 and bool(signals)
            except ContractError:
                raise
            except Exception as error:
                # Status is optional; custody/lifecycle contracts and cancellation are not.
                if _nested_contract_code(error) is not None:
                    raise
                probe_exception_kind = next(
                    (
                        name
                        for kind, name in (
                            (TimeoutError, "timeout"),
                            (NonZeroAgentExitCodeError, "nonzero_exit"),
                            (OSError, "io"),
                            (ValueError, "invalid_result"),
                        )
                        if isinstance(error, kind)
                    ),
                    "internal",
                )
            for item in signals:
                publish(item)
            if publish_visibility is not None:
                publish_visibility("available" if available else "unavailable")
            if not available and publish_probe_diagnostic is not None:
                publish_probe_diagnostic(
                    {
                        "code": "CODEX_QUOTA_PROBE_UNAVAILABLE",
                        "exception_kind": probe_exception_kind,
                    }
                )
            exhausted = [item for item in signals if item["status"] == "exhausted"]
            if exhausted:
                for item in exhausted:
                    publish(
                        {
                            **item,
                            "source": "native_error",
                            "kind": "subscription_exhausted",
                        }
                    )
                raise ContractError("CODEX_SUBSCRIPTION_EXHAUSTED")
            if require_visibility and not available:
                raise ContractError("CODEX_SUBSCRIPTION_STATUS_UNAVAILABLE")
        decoder = QuotaStream(harness, publish)
        streamed = False

        async def capture(text: str, stream: str) -> None:
            nonlocal streamed
            if stream == "stdout":
                streamed = True
                decoder.feed(text)

        scope = getattr(environment, "scoped_output_callback", None)
        try:
            with scope(capture) if callable(scope) else contextlib.nullcontext():
                result = await original(agent, environment, command, *args, **kwargs)
            if not streamed:
                decoder.feed(result.stdout or "")
            return result
        finally:
            decoder.feed("\n")

    agent_class.exec_as_agent = execute
    try:
        yield
    finally:
        if owned is None:
            delattr(agent_class, "exec_as_agent")
        else:
            agent_class.exec_as_agent = owned


async def _execute_request(
    request: dict[str, Any], private_jobs_root: Path | None, diagnostics: RunDiagnostics
) -> dict[str, Any]:
    run_root = _validated_run_root(request["run_root"])
    freeze_destination = freeze_relative = manifest_path = None
    replay_trajectory_destination = replay_trajectory_relative = None
    if request["attempt_kind"] == "source":
        freeze_destination, freeze_relative = _output_beneath(
            run_root, request["freeze_trajectory_to"]
        )
        manifest_path, _ = _output_beneath(run_root, request["freeze_manifest_path"])
    else:
        replay_trajectory_destination, replay_trajectory_relative = _output_beneath(
            run_root, request["replay_trajectory_path"]
        )
        manifest_path, _ = _output_beneath(run_root, request["freeze_manifest_path"])
    result_destination = None
    if request.get("result_path") is not None:
        result_destination, _ = _output_beneath(run_root, request["result_path"])
    project_dir = Path(__file__).resolve().parent
    manifest = load_and_verify_manifest(Path(request["corpus_manifest"]).resolve())
    task_name = request["task_name"]
    if not isinstance(task_name, str) or not re.fullmatch(
        r"terminal-bench/[a-z0-9][a-z0-9-]*", task_name
    ):
        raise ContractError("INVALID_TASK_NAME")
    manifest_by_name = {task["name"]: task for task in manifest["tasks"]}
    if task_name not in manifest_by_name:
        raise ContractError(f"task {task_name!r} is not in the pinned corpus manifest")
    _validate_task_hardware(
        manifest_by_name[task_name],
        request.get("task_hardware", "cpu-only"),
        manifest["terminal_bench"]["dataset"].get("kind") == "published_hub",
    )
    runtime = verify_runtime(project_dir)
    task_selector = task_name.split("/")[-1]
    job_fields = copy.deepcopy(request["job_config"])
    harness = request.get("harness", "codex")
    codex_credentials = (
        CodexCredentialRedactor()
        if harness == "codex" and os.environ.get("KOED_BENCHMARK_CODEX_AUTHORITY_FILE")
        else None
    )
    _validate_job_config_allowlist(
        job_fields, request.get("developer_instructions_sha256"), harness
    )
    mcp_url = None
    if harness == "claude":
        agents = job_fields.get("agents", [])
        if (
            len(agents) != 1
            or agents[0]["kwargs"]["version"] != request["claude_version"]
        ):
            raise ContractError("CLAUDE_AGENT_IDENTITY_MISMATCH")
        job_fields = copy.deepcopy(job_fields)
        kwargs = job_fields["agents"][0]["kwargs"]
        mcp_url = kwargs.pop("koed_mcp_url", None)
        kwargs["reasoning_effort"] = kwargs.pop("effort")
    job_name = job_fields.get("job_name")
    if not isinstance(job_name, str) or not re.fullmatch(
        r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", job_name
    ):
        raise ContractError("INVALID_JOB_NAME")
    job_dir, _ = _output_beneath(run_root, f"harbor-jobs/{job_name}")
    requested_outputs = [
        output
        for output in [
            freeze_destination,
            manifest_path,
            replay_trajectory_destination,
        ]
        if output is not None
    ]
    if result_destination is not None:
        requested_outputs.append(result_destination)
    if any(output.is_relative_to(job_dir) for output in requested_outputs):
        raise ContractError("OUTPUT_PATH_COLLIDES_WITH_JOB_DIR")
    dataset = _manifest_dataset_config(manifest, task_name)
    resolved_task_configs = await dataset.get_task_configs(disable_verification=False)
    resolved_downloads = await _download_task_configs(resolved_task_configs)
    resolved_task_path = _verify_resolved_tasks(
        resolved_task_configs, resolved_downloads, manifest, task_name
    )
    resolved_gpu = _task_gpu_declarations(
        tomllib.loads((resolved_task_path / "task.toml").read_text())
    )
    if request.get("task_hardware", "cpu-only") == "cpu-only" and any(
        resolved_gpu.values()
    ):
        raise ContractError("GPU_TASK_REQUIRES_TASK_HARDWARE_ALL")
    adapted_task_path, instruction_adaptation = _prepare_adapted_task(
        resolved_task_path,
        run_root,
        task_selector,
        koed_exposed=(
            mcp_url is not None
            if harness == "claude"
            else "koed"
            in job_fields["agents"][0]["kwargs"]["config"].get("mcp_servers", {})
        ),
    )
    native_instructions = _configure_native_guidance(
        job_fields, harness, instruction_adaptation
    )
    adapted_task_digest = (
        f"sha256:{Packager.compute_content_hash(adapted_task_path)[0]}"
    )
    job_fields.update(
        {
            "jobs_dir": private_jobs_root or run_root / "harbor-jobs",
            "n_attempts": 1,
            "n_concurrent_trials": 1,
            "datasets": [],
            "tasks": [
                TaskConfig(
                    path=adapted_task_path,
                    source=_manifest_source(manifest),
                )
            ],
            "source_jobs": [],
        }
    )
    try:
        config = JobConfig.model_validate(job_fields)
    except Exception as error:
        raise ContractError("INVALID_JOB_CONFIG") from error
    if config.verifier.disable:
        raise ContractError("VERIFIER_REQUIRED")
    if not config.environment.delete:
        raise ContractError("ENVIRONMENT_DELETION_REQUIRED")
    if config.retry.max_retries != 0:
        raise ContractError("Harbor retries must remain disabled for scored attempts")
    job = await Job.create(config)
    if len(job) != 1:
        raise ContractError(
            f"Harbor job contains {len(job)} trials; expected exactly one"
        )
    docker = shutil.which("docker")
    if not docker:
        raise ContractError("DOCKER_NOT_FOUND")
    task_image = request["task_image"]
    if (
        manifest["terminal_bench"]["dataset"].get("kind") == "published_hub"
        and task_image != manifest_by_name[task_name]["environment_image"]
    ):
        raise ContractError("PUBLISHED_TASK_IMAGE_PROVENANCE_MISMATCH")
    inspected = _docker_inspect(docker, task_image)
    if not _image_has_immutable_reference(inspected, task_image):
        raise ContractError("TASK_IMAGE_DIGEST_NOT_PRESENT")
    recorder = LifecycleRecorder(
        attempt_kind=request["attempt_kind"],
        harness=harness,
        codex_credentials=codex_credentials,
        instruction_adaptation=instruction_adaptation,
        codex_ca_bundle=dict(CODEX_CA_BUNDLE) if harness == "codex" else None,
        diagnostics=diagnostics,
        reward_contract=manifest_by_name[task_name]["reward_contract"],
        agent_identity=(
            {
                "version": request["claude_version"],
                "binary_sha256": request["claude_binary_sha256"],
            }
            if harness == "claude"
            else None
        ),
        manifest_path=manifest_path,
        freeze_destination=freeze_destination,
        freeze_relative_path=freeze_relative or replay_trajectory_relative,
        replay_trajectory_destination=replay_trajectory_destination,
    )
    job.on_trial_started(
        _trial_lock_validator(
            {
                "task_digest": adapted_task_digest,
                "source_path": str(adapted_task_path),
                "commit": None,
            }
        )
    )
    job.on_agent_started(recorder.on_agent_started)
    job.on_agent_ended(recorder.on_agent_ended)
    job.on_verification_started(recorder.on_verification_started)
    job.on_trial_ended(recorder.on_trial_ended)
    job.on_trial_cancelled(recorder.on_trial_cancelled)
    _guard_empty_harbor_progress_metrics(job)
    recorder.begin_run()
    diagnostics.stage = "native_job"
    try:
        pinned_agent = (
            _pinned_claude_binary(request, mcp_url, job_fields["agents"][0]["kwargs"])
            if harness == "claude"
            else _pinned_codex_binary(request, codex_credentials)
        )
        image_guard = (
            _guard_published_environments(manifest_by_name[task_name], run_root)
            if manifest["terminal_bench"]["dataset"].get("kind") == "published_hub"
            else contextlib.nullcontext()
        )
        with (
            image_guard,
            _pinned_task_image(task_image),
            pinned_agent,
            _preserve_claude_usage_availability(harness),
            _preserve_codex_usage_availability(harness),
            _installed_task_guidance(
                harness, adapted_task_path, instruction_adaptation
            ),
            _native_instruction_transport(
                harness, native_instructions, instruction_adaptation
            ),
        ):
            result = await job.run()
    except ContractError:
        raise
    except Exception as error:
        nested_contract_code = _nested_contract_code(error)
        if nested_contract_code is not None:
            raise ContractError(nested_contract_code) from error
        if recorder.verification_started_ns is not None:
            raise ContractError("HARBOR_POST_VERIFIER_FAILURE") from error
        if recorder.agent_started_ns is not None:
            raise ContractError("HARBOR_AGENT_PHASE_FAILURE") from error
        raise ContractError("HARBOR_PRE_AGENT_FAILURE") from error
    trial_results = []
    reward_contract = manifest_by_name[task_name]["reward_contract"]
    diagnostics.stage = "postprocessing"
    for trial in result.trial_results:
        diagnostics.capture(trial, recorder, reward_contract)
    for trial in result.trial_results:
        exception_type = (
            trial.exception_info.exception_type
            if trial.exception_info is not None
            else None
        )
        validated_reward = (
            _validate_reward_values(trial.verifier_result.rewards, reward_contract)
            if trial.verifier_result is not None
            else None
        )
        outcome = _trial_outcome(
            validated_reward,
            exception_type,
            reward_contract["primary_field"],
        )
        trial_results.append(
            {
                "trial_id": str(trial.id),
                "task_name": trial.task_name,
                **outcome,
            }
        )
    output = {
        "schema_version": "koed-harbor-result-v1",
        "runtime": {
            **runtime,
            "task_instruction_adaptation": instruction_adaptation,
            **(
                {"codex_ca_bundle": dict(CODEX_CA_BUNDLE)} if harness == "codex" else {}
            ),
        },
        "job_lock_sha256": _sha256_file(job.job_dir / "lock.json"),
        "result": {
            "job_id": str(result.id),
            "n_total_trials": result.n_total_trials,
            "n_completed_trials": result.stats.n_completed_trials,
            "n_errored_trials": sum(
                1 for trial_result in trial_results if trial_result["errored"]
            ),
            "phase_timings": recorder.phase_timings(),
            "interactions": recorder.interactions(),
            "usage": {
                "input_tokens": result.stats.n_input_tokens,
                "cached_input_tokens": result.stats.n_cache_tokens,
                "output_tokens": result.stats.n_output_tokens,
                "cost_usd": result.stats.cost_usd,
            },
            "native_usage": _native_usage_from_atif(
                recorder.native_usage_payload,
                harness,
                request["attempt_kind"],
                result.stats.cost_usd,
            ),
            "trials": trial_results,
        },
    }
    if request["attempt_kind"] == "source":
        assert manifest_path is not None
        output["freeze_manifest_sha256"] = _sha256_file(manifest_path)
    else:
        assert replay_trajectory_destination is not None
        assert manifest_path is not None
        if recorder.replay_trajectory_sha256 is None:
            raise ContractError(
                "replay attempt ended without a pre-verifier trajectory"
            )
        if (
            _sha256_file(replay_trajectory_destination)
            != recorder.replay_trajectory_sha256
        ):
            raise ContractError("REPLAY_TRAJECTORY_CHANGED_AFTER_CAPTURE")
        output["replay_trajectory_sha256"] = recorder.replay_trajectory_sha256
        output["freeze_manifest_sha256"] = _sha256_file(manifest_path)
    if result_destination is not None:
        diagnostics.stage = "result_publication"
        _atomic_json(result_destination, output, no_overwrite=True)
    if request["attempt_kind"] == "source" and recorder.manifest is None:
        raise ContractError(
            "source attempt ended without a frozen pre-verifier trajectory"
        )
    return output


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    run = subparsers.add_parser("run", help="run one locked Harbor trial")
    run.add_argument("--request", type=Path, required=True)
    manifest = subparsers.add_parser(
        "build-manifests", help="derive corpus fixtures from a pinned checkout"
    )
    manifest.add_argument("--source", type=Path)
    manifest.add_argument("--task-cache-dir", type=Path)
    manifest.add_argument(
        "--dataset-source",
        choices=["implicit-git", "published-hub"],
        default="implicit-git",
    )
    manifest.add_argument("--output-dir", type=Path, required=True)
    manifest.add_argument(
        "--dataset-version", choices=[TB_VERSION, TB4_VERSION], default=TB_VERSION
    )
    manifest.add_argument("--reward-contracts", type=Path)
    verify = subparsers.add_parser(
        "verify-manifest", help="validate a committed corpus manifest"
    )
    verify.add_argument("--manifest", type=Path, required=True)
    image = subparsers.add_parser(
        "provision-task-image",
        help="materialize one pinned task and publish an immutable OCI image",
    )
    image.add_argument("--manifest", type=Path, required=True)
    image.add_argument("--task-name", required=True)
    image.add_argument("--task-digest", required=True)
    image.add_argument("--run-root", type=Path)
    image.add_argument("--registry")
    image.add_argument(
        "--task-hardware", choices=["cpu-only", "all"], default="cpu-only"
    )
    return parser


def main() -> int:
    args = _parser().parse_args()
    try:
        if args.command == "run":
            with _suppress_process_stdout():
                result = asyncio.run(_run_with_shutdown_signals(args.request))
            print(json.dumps(result, sort_keys=True))
        elif args.command == "build-manifests":
            if args.dataset_source == "published-hub":
                if (
                    args.dataset_version != TB4_VERSION
                    or args.reward_contracts is None
                    or args.source is not None
                ):
                    raise ContractError(
                        "PUBLISHED_HUB_EXPORT_REQUIRES_TB4_REVIEWED_REWARDS"
                    )
                with _suppress_process_stdout():
                    manifest = asyncio.run(
                        build_tb4_published_hub_manifest(
                            args.reward_contracts, args.task_cache_dir
                        )
                    )
                _atomic_json(args.output_dir / "tb4-v4.0.0.json", manifest)
            elif args.dataset_version == TB4_VERSION:
                raise ContractError("TB4_USE_PUBLISHED_HUB_EXPORT")
            elif args.task_cache_dir is not None:
                raise ContractError("TASK_CACHE_REQUIRES_PUBLISHED_HUB_EXPORT")
            elif args.source is None:
                raise ContractError("GIT_SOURCE_CHECKOUT_REQUIRED")
            else:
                write_manifests(args.source, args.output_dir)
        elif args.command == "provision-task-image":
            docker = shutil.which("docker")
            if docker is None:
                raise ContractError("DOCKER_EXECUTABLE_UNAVAILABLE")
            print(
                json.dumps(
                    asyncio.run(
                        provision_task_image(
                            args.manifest,
                            args.task_name,
                            args.task_digest,
                            args.registry,
                            docker,
                            args.task_hardware,
                            args.run_root,
                        )
                    ),
                    sort_keys=True,
                )
            )
        else:
            load_and_verify_manifest(args.manifest)
            verify_runtime(Path(__file__).resolve().parent)
    except ContractError as error:
        code = str(error)
        if re.fullmatch(r"[A-Z][A-Z0-9_]{0,127}", code):
            print(
                f"experience-replay Harbor contract error ({code})",
                file=sys.stderr,
            )
        else:
            print("experience-replay Harbor contract error", file=sys.stderr)
        return 2
    except (
        json.JSONDecodeError,
        OSError,
        subprocess.CalledProcessError,
    ):
        # Request content, paths, subprocess output, and nested Harbor models may
        # contain credentials. The CLI emits a stable non-sensitive failure only.
        print("experience-replay Harbor contract error", file=sys.stderr)
        return 2
    except Exception:
        print("experience-replay Harbor internal error", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
