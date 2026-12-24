<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/koed-logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/koed-logo.svg">
  <img alt="Koed" src="docs/assets/koed-logo.svg" width="186" height="60">
</picture>

### Solve it once. Remember it for good.

Long-term memory for agents. Private, local, and yours.

[![Latest release](https://img.shields.io/github/v/release/koed-labs/koed)](https://github.com/koed-labs/koed/releases/latest)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-24-339933?logo=node.js&logoColor=white)](https://nodejs.org)
![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20WSL-lightgrey)
[![Supported AI Clients](https://img.shields.io/badge/AI%20Clients-Codex%20%7C%20Claude%20Code%20%7C%20Antigravity%20%7C%20Pi%20%7C%20Grok%20Build-6e40c9)](#connect-an-ai-client)

[Benchmark](#benchmark) • [Features](#features) • [Quickstart](#quickstart) • [Connect an AI Client](#connect-an-ai-client) • [Documentation](#documentation)

</div>

Every new AI session starts from zero. You explain the project again, repeat
your preferences again, and watch the agent try the fix that failed last week.

Koed ends that. It captures your AI coding sessions in the background and gives
your AI Client a memory it can search. The next session starts with the
decisions, dead ends, and context from the last one.

Your memory stays on your machine or on a server you run. Koed stores and
searches it. Your AI Client writes the answers, so no extra LLM sits in the
middle.

## Benchmark

We ran 20 selected Terminal-Bench 4 tasks 3 times each on GPT-6 Luna, with and
without Koed. With Koed, 12 tasks improved with captured knowledge and estimated cost per passing run fell from $1.16 to $0.12. Cost figures include Koed's known recall and preparation costs. Full results [here](docs/benchmark-results.md).

<br/>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/koed-benchmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/koed-benchmark.svg">
    <img alt="With Koed, 38 of 60 runs passed, against 7 of 60 without it. Coding time was 52% lower, coding tokens 69% lower, and cost with overhead 42% lower." src="docs/assets/koed-benchmark.svg" width="680">
  </picture>
</p>

## Features

- **Zero-effort capture.** Koed records Codex, Claude Code, Pi, Antigravity, and Grok Build
  conversations in the background. There is nothing to copy, paste, or tag.
- **Recall with receipts.** The `memory_answer` MCP tool gives your AI Client
  evidence with citations, so you can see where each answer came from.
- **Local first.** Postgres, pgvector, and the models run natively under
  `KOED_HOME`. No Docker and no cloud account.
- **Organize without losing the source.** Include a Conversation in several
  Projects. Recall its recorded Git Anchor or exact Folder independently.
- **See everything Koed knows.** Koed Desktop lets you browse every Project,
  session, and conversation in your memory.
- **You decide what is remembered.** Capture Policies, Capture Pause, and a
  local Privacy Filter model control what Koed keeps and what it masks.

## Quickstart

### Requirements

- macOS, Linux, or WSL
- [Node.js](https://nodejs.org) 24 (build toolchain) and [pnpm](https://pnpm.io); newly built standalone components support Node 24–26
- Linux/WSL: x64 with glibc 2.35 or later (for example, Ubuntu 22.04+)
- macOS: [Homebrew](https://brew.sh), for the native runtime when running from source

> [!NOTE]
> On Windows, run Koed in WSL. Keep `KOED_HOME` and the checkout on the Linux
> filesystem.

### Start Koed Desktop from source

```bash
pnpm install
KOED_HOME=~/.koed-dev pnpm desktop:start
```

On first launch, choose **Set up Koed** and confirm. Desktop installs the
runtime and models it needs, then starts the local services.

The next stable release defaults to [Swift MLX](docs/swift-mlx-qualification.md)
on fresh Apple silicon installs running macOS 26 or later when Metal and
inference checks pass. Choosing CPU processing uses GGUF. Existing installs
keep their selected runtime.

The reviewed catalog in this checkout lists the approved runtime downloads.
Linux/WSL installs its CPU runtime. Compatible NVIDIA devices can also use the
CUDA download. Koed still requires archive and file checksums, values calculated
from file contents. See [fresh-home CPU/CUDA testing](docs/running-koed.md#test-source-setup-with-a-fresh-home).

To stop Koed, run:

```bash
pnpm koed stop --json
```

<details>
<summary>Set up without Desktop</summary>

Run this command. It does not connect an AI Client.

```bash
pnpm source-runtime:prepare
pnpm koed setup core --json
```

Each release also publishes an installer for Koed Server on macOS arm64 and
Linux x64 that needs no Homebrew or source checkout:

```bash
curl -fsSL https://github.com/koed-labs/koed/releases/latest/download/install-koed-server.sh | bash
```

See [Standalone Server installer](docs/running-koed.md#standalone-server-installer)
for what it does and how to inspect it or pin a version first.

For other ways to run Koed, see [Running Koed](docs/running-koed.md).

</details>

## Connect an AI Client

Koed works without an AI Client. Install each client yourself.

After setup, Koed Desktop offers to connect your clients. Review the detected
clients and confirm **Connect**, or select **Set up later**. Discovery and
selection alone never change a client profile.

You can also connect a client from the command line:

| AI Client                         | Minimum version             | Setup                                | Guide                                                                                    |
| --------------------------------- | --------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------- |
| Codex                             | Not listed                  | `pnpm koed setup codex --json`       | [Codex integration](docs/codex-integration.md)                                           |
| Claude Code                       | `2.1.227`                   | Desktop → **Preferences → Agents**   | [Claude Code integration](docs/claude-code-integration.md)                               |
| Pi                                | `0.84.2`                    | `pnpm koed setup pi --json`          | [Pi integration](docs/pi-integration.md)                                                 |
| Antigravity (Linux/WSL and macOS) | CLI `1.5.21` / App `2.37.0` | `pnpm koed setup antigravity --json` | [CLI](docs/antigravity-cli-integration.md) or [App](docs/antigravity-app-integration.md) |
| Grok Build                        | Not established             | `pnpm koed setup grok-build --cli`   | [Grok Build integration](docs/grok-build-integration.md)                                 |

Select **Grok Build** in onboarding or **Settings → AI models** to connect the
CLI on Linux, WSL or Apple silicon Macs. On WSL, run Koed and the CLI in the
same Linux distribution. On Apple silicon Macs, the same control also connects
the Desktop editor. Use editor chat for Capture. The Agents
Window did not provide a local transcript in our tests.
New connections use your history range. Desktop shares settings with Cursor
and can import compatible Cursor Conversations. The signed-in CLI also
provides Memory Models.

> [!IMPORTANT]
> Each client works independently. If one client fails, the others continue to
> work. Koed never uses one client in place of another. To choose the model for
> each task, see [Local AI Runtime settings](docs/local-memory-agent-settings.md).

> [!NOTE]
> This release runs Koed on one device. Pairing devices and Personal Device
> Sync are turned off by default. To try them anyway, see
> [Device pairing](docs/device-pairing.md).

## Documentation

| Topic      | Read                                                                                                                                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run        | [Running Koed](docs/running-koed.md) · [Configuration](docs/configuration.md) · [Server deployment boundary](docs/server-deployment-boundary.md)                                                                                      |
| Desktop    | [Desktop UI](docs/desktop-ui.md) · [Packaged Desktop](apps/desktop/README.md) · [Desktop CLI](docs/desktop-cli.md) · [Managed Conversation routing](docs/managed-conversation-ai-client-routing.md)                                   |
| Memory     | [Service sequence overview](docs/service-sequence-overview.md) · [Durable Memory Answer](docs/durable-memory-answer.md) · [Curated Memory](docs/curated-memory.md) · [Raw ingestion and Projection](docs/raw-ingestion-projection.md) |
| Teams      | [Team collaboration](docs/team-collaboration.md) · [Shared memory owner workflow](docs/shared-memory-owner-workflow.md)                                                                                                               |
| Operations | [Security](docs/security.md) · [Backup and restore](docs/backup-restore.md) · [Upgrades](docs/upgrades.md) · [Observability](docs/observability.md)                                                                                   |
| Project    | [Glossary (`CONTEXT.md`)](CONTEXT.md) · [ADRs](docs/adr/) · [Release versioning](docs/release-versioning.md) · [Commercial feature boundary](docs/commercial-feature-boundary.md)                                                     |
| Benchmarks | [Benchmark CLI](docs/benchmarks.md) · [Experience Replay](docs/experience-replay-benchmark.md)                                                                                                                                        |

Personal Projects support direct inclusion, Git Anchor and exact Folder rules,
and Project-only exclusions. **Add to Project** keeps recorded source context
and Capture Targets independent. Projects are available directly; no existing-Project
upgrade or activation step is required. See the
[Personal selection contract](docs/personal-selection-contract.md).
For practical steps, see [Organize Conversations without losing the source](docs/organizing-conversations.md).

## Security

The Operator (the person who runs Koed) controls the deployment. Clients use
API Tokens, and Koed stores only token hashes. Keep Postgres and Redis on
private networks. On a VPS or team server, turn on envelope encryption for
Memory and evidence.

> [!CAUTION]
> Do not report vulnerabilities or share Memory data in public issues. Use the
> private process in [SECURITY.md](SECURITY.md). To harden a deployment, see
> [docs/security.md](docs/security.md).
