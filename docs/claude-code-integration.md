# Claude Code Integration

Claude Code is a supported AI Client Integration for Koed. Its integration is
installed independently from Codex and provides automatic capture through a
Supported Capture Hook and supervised Transcript Watcher, Recall through the
MCP Server, and optional local Synthesis through Claude Code.

Koed does not require Codex for the Claude integration. Codex and Claude Code
use the same [durable Personal Memory Answer path](durable-memory-answer.md).
Both AI Clients may connect to the same local Koed deployment, but neither
installation is used as a fallback for the other.

The installed `PreToolUse` hook passes the native Conversation cwd on every
`memory_answer` call. Koed uses this folder for default Project recall instead
of the MCP process's startup folder. Explicit Project targets still take
precedence. Repair the integration and restart Claude Code after upgrading to
load the added hook. Managed Conversations also bind their adapter to the
configured Conversation folder. See [Project recall context](repository-recall.md#resolve-before-accepting-work).

The MCP tools expose explicit task collection. Omitted, `auto`, and `blocking`
`delivery_mode` values return the completed Memory Answer through the ordinary
MCP result path. Explicit `non_blocking` returns a pending task receipt promptly.
Continue independent work, then call `memory_answer_result` with the receipt's
`task_id` when the next action needs recalled memory. Collection checks promptly
by default; set `wait=true` to await the same task until it settles, subject to
existing expiry, cancellation and harness timeouts. There is no separate
30-second collection cap. A timeout detaches observation, not durable work;
retain the task ID rather than resubmitting recall. Pending is not an answer.
Cancel unnecessary work with `memory_answer_cancel({task_id})`.

Claude Code's optional native backgrounding of ordinary MCP calls is independent
of this explicit non-blocking contract. A blocking Koed request still returns
its completed result through that host-managed path; Koed's per-call mode does
not enable or disable Claude's native backgrounding. Explicit non-blocking
requests need result collection and do not depend on a Stop hook or automatic
follow-up message. See [asynchronous Memory Answers](async-memory-answer.md)
for the shared execution and collection contract.

Choose blocking when the next planned action needs prior memory. Independent
diagnostics may overlap a pending task, but the agent must collect and apply
its result before a memory-dependent decision. Do not repeat the submission,
use a tight polling loop, invent an answer, or claim dependent work is complete
before collection. Failed execution or uncertain acceptance leaves that
prerequisite unresolved.

Desktop-managed Conversations require explicit `claude` driver and instance
selection. API accepts only an enabled instance with a fresh healthy,
authenticated `managed_conversation_start` capability snapshot. Worker keeps
that exact instance through restart, send, handoff, and fork; it does not fall
back to Codex or another Claude instance. Pi remains visible in Desktop as an
unsupported Managed Conversation owner.

## Requirements

- A running local `koed-server`. The default API host port is `3300`.
- A built MCP Server: `pnpm --filter @koed-labs/mcp-server build`.
- A configured Local AI Runtime under `KOED_HOME`. `koed-server` provisions and
  retains its Personal API Token; Claude Code does not receive it.
- Claude Code 2.1.227 or newer installed separately. This is the oldest release
  covered by Koed's pinned Agent SDK compatibility contract; older or
  unparseable versions fail with an update diagnostic.
- Claude Code sign-in through `claude auth login` for any capability that causes
  Claude Code to execute. Sign-in is not required to install Koed's profile or
  run automatic capture through the Transcript Watcher.

Koed does not bundle Claude Code and does not accept an Anthropic API key for
Claude-managed Synthesis. It uses the pinned official TypeScript Claude Agent
SDK with the canonical local Claude Code executable and reuses the User's
Claude Code subscription authentication. The executable path and authentication
state stay local and are not stored by the Koed backend.

## Configure Claude Code

In Koed Desktop, open **Settings → AI models**. Choose **Connect** next to
Claude Code. Confirm to let Koed set up its MCP Server and Capture Hook.
Koed can capture Claude Code Conversations while Claude Code is signed out.

To use Claude Code for Memory Model tasks, open **Memory Model**. If Claude Code
requires sign-in, copy `claude auth login` and run it in your terminal. Return
to **Memory Model** and choose **Check Claude Code again**.

From a contributor checkout after building the MCP Server, the equivalent Local
Operator Script is:

```bash
pnpm claude:configure
```

The Local Operator Script checks Claude Code sign-in before changing the profile,
installs the Koed MCP Server at Claude Code's user scope,
merges the Koed Capture Hook into the local Claude settings file, and registers
`claude.default`. It preserves unrelated hooks and MCP entries. Restart Claude
Code after the command completes.

The headless `koed setup claude --json` command, like Desktop setup, can
configure the profile while signed out and report that sign-in is required.

Validate or remove only the Koed-owned integration with:

```bash
pnpm claude:configure --check
pnpm claude:configure --remove
```

Running the normal configure command again repairs the Koed-owned MCP and Hook
entries without replacing unrelated Claude configuration. Desktop and the
headless CLI also expose read-only `check claude --json` plus protected
`remove claude --json`; removal requires consent and touches only Koed-owned
entries.

Koed first searches the inherited `PATH`. On macOS it also searches
`~/.local/bin`, `/opt/homebrew/bin`, and `/usr/local/bin`, which lets a packaged
Koed app find Claude Code without loading interactive shell startup files. For
an installation elsewhere, pass an absolute executable path:

```bash
KOED_CLAUDE_CODE_EXECUTABLE=/absolute/path/to/claude \
pnpm claude:configure
```

`KOED_CLAUDE_CODE_EXECUTABLE` takes priority over discovered paths. The stable
absolute launcher path is stored in the AI Client registry before Claude
synthesis work and its current target is resolved at execution time. When that
target is a Node-based Claude Code CLI entry, Koed invokes it through its
trusted Node runtime rather than depending on `/usr/bin/env node` and an
interactive-shell `PATH`. A missing or invalid executable fails closed. There
is no direct CLI synthesis fallback and no bundled Claude runtime.

The setup script writes only `KOED_HOME` to the local MCP configuration. The
stateless MCP adapter discovers the authenticated Local AI Runtime through its
owner-only registration. Neither the MCP adapter nor Capture Hook receives a
Koed credential.

Installation, profile configuration, and execution authentication are separate
states. While Claude Code is signed out, Koed reports automatic capture ready
when the configured profile and Transcript Watcher are healthy. MCP
configuration remains installed, but Recall through Claude Code, Local
Synthesis, and Managed Conversation execution report unauthenticated and fail
closed. Running `claude auth login` followed by capability refresh makes those
execution capabilities ready without reinstalling the profile. Claude Desktop
uses a separate authentication context: Koed never inspects, copies, or reuses
Claude Desktop credentials. Koed also does not read or store Anthropic API keys.

Managed Conversations canonicalize the selected config home, and the Agent SDK
may temporarily relocate that home when resuming from the managed Session Store.
Koed pins `CLAUDE_SECURESTORAGE_CONFIG_DIR` to the original CLI authentication
context before either change: an inherited override wins, otherwise the original
`CLAUDE_CONFIG_DIR` is used, or an empty value preserves the default secure-storage
identity. This keeps macOS Keychain lookup from selecting a different service
merely because a transcript is resumed. The value is a config path, not a
credential; Koed does not extract or copy Keychain contents.

A successful `claude auth status` proves reported login state, not that a model
request will authenticate or that token refresh and account authorization will
succeed. An SDK authentication rejection preserves the prompt without automatically
resending it. Diagnose the exact selected instance, executable, config-home path,
and safe auth state before retrying; never dump authentication files or tokens.

Desktop onboarding shows one replacement notice above the connection buttons
when it detects an existing Koed integration. Connecting Claude Code replaces
the conflicting user-scoped MCP Server entry under the configured name
without a second prompt, even if it belongs to another installation or server.
Home and Settings still ask for confirmation before Repair replaces an entry.
Desktop checks the name again before replacement. If a different conflict
appears, refresh status before retrying.

Claude Code tries to connect to an MCP Server before reporting its settings.
For `claude mcp get`, Koed Desktop gives this connection attempt five seconds
within a ten-second command timeout. This lets Claude Code report a configured
entry even when its server is slow. If the command itself times out, Desktop
leaves the entry in place. This limit only applies to the lookup.

Standalone CLI setup and repair treat an existing user-scoped MCP entry under
the configured name (`koed` by default, or `MEMORY_MCP_NAME`) as a reinstall and replace it with
this Koed instance's adapter, even when it points to another installation or an
unrelated server. App setup removes any partially written replacement and
restores the exact previous entry if setup fails, including when removal takes
effect before reporting failure or the add command fails after writing. The
Local Operator Script also restores the exact displaced entry if MCP replacement
fails and reports any rollback failure.
Removal still requires the entry to identify this Koed instance. Claude Code
setup subprocesses receive a strict system/profile environment allowlist; Koed
service secrets and provider credential environment variables are not passed
through.

The watcher coalesces transcript filesystem writes and ordinary lifecycle
signals for a short quiet period before reading the source frontier. Each
Stop and StopFailure waits separately for the watcher, so a new prompt
cannot replace an unprocessed completion. The Capture Hook records the
transcript file size when available. The watcher uses it to keep the
completion before the next human request. This prevents a Stop or
SessionEnd signal from sealing a turn before Claude Code has flushed its final
assistant record. Configure the bounded quiet period with
`MEMORY_CLAUDE_TRANSCRIPT_DEBOUNCE_MS` when filesystem behavior requires it.
`SessionEnd` additionally requires the main transcript and every discovered
subagent transcript to remain unchanged for a bounded quiet interval before
Koed finalizes the source set. An unstable set fails closed and remains
recoverable instead of sealing an incomplete component set.

## Capture

Claude Code invokes the TypeScript Supported Capture Hook for lifecycle events
including session start/end, prompts, tool completion/failure, stop/failure,
and subagent start/stop. The Hook uses the event only to identify and wake the
matching local transcript source. It does not send prompt, response, or tool
content to the API.

Only `SessionStart` with `startup` or `clear` can pin original Folder and Git
context. A `resume` can update the latest Folder and wake the watcher, but
copied history is ambiguous: it does not prove a new Conversation. See
[Exact Folder capture and selection](personal-selection-contract.md#exact-folder-capture-and-selection).

The `koed-server`-supervised Local AI Runtime owns the Claude Transcript Watcher when
`MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED` is enabled (the default in developer
and local-personal runtime modes) and a local API Token is available. The
watcher consumes each signalled Claude session through
the official Claude Agent SDK session reader, uses the Claude transcript for
timestamps and complete-record validation, and submits canonical raw
conversation items through the normal Projection path. The transcript remains
the source of truth; Hook payloads are signals, not captured semantic content.
Duplicate signals and replayed transcript items converge through stable
idempotency keys.

The Claude capture implementation keeps filesystem discovery, transcript-to-item
adaptation, source journaling and generation transitions, one-signal capture,
and daemon scheduling behind separate module contracts. The watcher owns only
debounce, retry, and filesystem wake scheduling. This keeps changes to Claude's
disk layout independent from Projection policy and source-set lifecycle rules.

On first activation the watcher records an activation time and does not import
older messages as live capture. Historical import is a separate concern.
Capture creates Personal Memory only and grants no Team or Workspace authority.

On first activation, the Local AI Runtime considers Claude Conversations within
the configured lookback, newest first in pages of 50. Activity is the latest
valid timestamp in a complete record of the main transcript or a discovered
component. A copied transcript keeps its source time. A Conversation without
a usable timestamp is omitted from automatic selection and can still be selected
explicitly. Transcript discovery and historical import do
not require Claude Code execution authentication and continue while Claude Code
is signed out. The import includes the main transcript and
its discovered source components. The managed SessionStore exposes each
subagent to the SDK by its extensionless key and reads its existing JSONL file.
Explicit User-selected import continues to
use the same historical-import orchestration boundary. Import registers the
complete signed source journal, then processes only the range before the live
activation frontier. It never treats pre-activation history as live capture and
cannot write Team Memory.

A transcript record can be too large to send as an import batch, for example a
message with pasted screenshots. The Local AI Runtime then names the record's
range in the Conversation Source Journal instead of sending its content, and the
local API imports the complete record from the stored journal segment. Batches
of several records that exceed the batch limits together are split at a record
boundary. One record contributes at most 1,000 content blocks.

The Conversation Source Journal keeps the `api-request-blob` records from Claude
Code. These records contain API request snapshots. Koed skips them when it
builds Conversation Items and Memory Events. Any duplicates from earlier imports
remain in Personal Memory.

The Local AI Runtime skips a source component and logs the reason if a record
exceeds the journal's 16 MiB segment limit or the API rejects a journal record
as invalid or finds too many items. Koed leaves the original transcript intact
and the journal cursor stops at the oversized record. The Conversation's other
components and later Conversations still import. If Koed stops during the skip,
the next import pass resumes it. If Koed skips the main transcript, the
Conversation stays open until its other components finish.

## Recall

Check the MCP connection:

```bash
claude mcp list
```

Inside Claude Code, `/mcp` shows the Koed server and tools. The normal recall
tool appears as `mcp__koed__memory_answer` when the default setup name is used.
Run the direct Koed access check with:

```bash
node packages/mcp-server/dist/cli.js doctor
```

`memory_answer` defaults to the Project Search Domain. Project search resolves
from the MCP Server process working directory; pass `project_id` explicitly
when it does not match the captured Project. Session search requires a backend
`session_id`, and global search spans all Personal Memory visible to the API
Token.

For a personal fact that may have been saved outside the current Project, ask
explicitly for `search_domain: "global"`. Use `response_detail: "with_evidence"`
when the answer must include its sources. A Project-scoped `not_found` result
does not establish that the fact is absent from all Personal Memory.

These checks confirm MCP and API connectivity; they are not a substitute for a
live capture acceptance test. After restarting Claude Code, create a fresh
session, then inspect Koed for the resulting Captured Session before treating
capture as verified.

### Background recall in independently started Claude Code

The headless setup command and Local Operator Script provide an explicit opt-in
for Claude Code's native backgrounding of ordinary MCP calls:

```bash
pnpm koed setup claude --background-recall --json
pnpm claude:configure --background-recall
```

Choose either command, then restart Claude Code. This option sets
`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` to `500` in the Claude host's settings
environment when no existing threshold or disable setting takes precedence.
It affects all ordinary MCP calls in Claude Code, including calls to other MCP
Servers. Ordinary setup and Desktop setup retain the existing host behavior.

For a temporary manual test, launch a fresh interactive host with:

```bash
CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=500 claude
```

This applies the threshold to that host process without editing settings files.
It still affects all ordinary MCP calls. Check for the native background-task
receipt before assessing continuation: a final tool result followed by independent
work is synchronous recall, even if the agent describes it as background work.
An existing background-task disable setting can still prevent backgrounding.

Claude Code can release its main Conversation after that threshold while Koed's
ordinary `memory_answer` call remains pending. The agent can continue independent
work, and Claude supplies the completed result through its native background
notification. A decision that depends on memory must wait for that result.
Koed keeps the same Local AI Runtime and Memory Answer execution path; this
option does not introduce another executor or expose native MCP Tasks.

To verify the interactive flow after setup, use a question whose answer is
already saved in Personal Memory, and request independent work in the same
prompt. For example:

```text
First call memory_answer with query "What is my favourite colour?",
search_domain "global", and response_detail "with_evidence".
While it runs, summarise package.json's development commands.
Automatically report the completed answer and evidence. Do not poll or retry.
```

Check that the independent work appears before the native completion and that
Claude then cites the saved source without another User prompt.

Completion can be queued while an independent foreground tool is running. The
notification does not interrupt that tool, so a long foreground call delays the
agent's use of the completed Memory Answer. Stopping the host request detaches
its wait while the durable Koed task continues. Revocation and expiry suppress
the completed answer and produce an automatic failure. Repeated calls in one
Conversation and delivery after reopening are untested.

Setup preserves an existing threshold, a threshold of `0`, and
`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`. An inherited host environment threshold
also takes precedence. The setup result reports whether it configured,
preserved, or could not enable prompt backgrounding. A Koed-owned journal under
`KOED_HOME/config/claude-background-recall.json` records values inserted by this
opt-in. Integration removal removes only that recorded value when it is still
unchanged; later User edits and preexisting values remain.

Each settings or journal file is written atomically, and reported setup failures
trigger rollback. These files and Claude's MCP configuration do not form a
single filesystem transaction; an interrupted setup may need repair. Claude's
MCP display loses argument boundaries for custom entries, so Koed refuses an
ambiguous existing entry before replacing or removing it.

This option requires the same minimum Claude Code version as Koed setup.
Claude's automatic MCP backgrounding applies to interactive main Conversations;
subagent and IDE tool calls have different host behavior. Noninteractive
backgrounding requires an additional Claude option that Koed setup does not
enable. Server timeouts and cancellation still apply. Exiting Claude Code can
stop pending calls; reopening a Conversation does not establish delivery
recovery for this host mechanism. See
[asynchronous Memory Answer delivery](async-memory-answer.md) for the shared
lifecycle and separately validated client limits, and
[Claude's backgrounding documentation](https://code.claude.com/docs/en/mcp#automatic-backgrounding-of-long-tool-calls)
for host behavior.

## Per-flow Synthesis routing

Memory Answer, LCM Summary, session-title synthesis, and Curated Memory Review
resolve provider, AI Client instance, model, and reasoning effort independently.
Set a flow's provider to `claude` and choose a model exposed by the local Claude
Agent SDK model list. Other flows may remain on `codex` or `pi` when installed.
Desktop Advanced settings shows current auth, availability, and snapshot
staleness; unavailable persisted assignments remain visible and do not fall back.

For example:

```bash
MEMORY_ANSWER_PROVIDER=claude
MEMORY_ANSWER_MODEL=<claude-model>
MEMORY_LCM_SUMMARY_PROVIDER=claude
MEMORY_LCM_SUMMARY_MODEL=<claude-model>
```

Persisted User settings take precedence for flows that support them; environment
values are bootstrap defaults. Koed does not silently switch provider or model
when the selected provider is unavailable. Claude execution uses no AI-client
tools, does not load project settings, does not persist an SDK session, and
runs as a single local synthesis turn. The backend continues to store and
retrieve evidence but never calls an LLM.

See [Configuration](configuration.md) and
[Local Memory Agent Settings](local-memory-agent-settings.md) for all flow
settings and precedence.

## Running alongside Codex

Codex and Claude Code can attach separate stateless MCP adapters to the same
Local AI Runtime under one `KOED_HOME`. Persistent watcher, LCM, review, and
Memory Answer work has one runtime owner, so additional AI Client sessions do
not create competing ports or background services.

Claude Code currently connects through MCP's initialize-based stdio path. Koed
serves that path and MCP `2026-07-28` discovery through the same adapter factory;
neither path owns persistent work. On the stdio path, capability-gated tools can
register after `initialize` and arrive through `notifications/tools/list_changed`;
see [Codex Integration](codex-integration.md#mcp-server).

Capture remains provider-specific: Codex transcript growth is handled by the
Codex watcher, while Claude hook signals are handled by the Claude watcher.
Installing one integration neither configures nor disables the other.

## Current setup boundaries

- Claude Code remains optional. Guided first-run setup reports executable/profile
  availability, but never selects or configures Claude automatically. Select
  Claude Code explicitly in the post-core AI Client screen; setup has its own
  consent prompt and can be cancelled without affecting core or other clients.
  A detected unsupported installation affects only the Claude client result,
  not core Koed runtime health. A supported signed-out installation can still be
  configured: onboarding reports partial success, automatic capture stays
  independent, and Claude-executed capabilities remain unavailable until
  sign-in. Preferences can set up, check, repair, refresh, or remove Claude
  later.
- Desktop setup configures MCP and hooks but does not run an automated end-to-end
  capture fixture. Verify a fresh live session explicitly.
- Documented synthesis defaults remain Codex-oriented. A Claude-only installation
  must select `claude`, its explicit instance, and an exposed Claude model for each
  flow it wants Claude Code to run. Resetting one flow leaves other assignments
  unchanged.

Onboarding verifies both the integration profile and AI Client registration.
An existing MCP Server and Capture Hooks can be configured while the Claude
instance is absent from Koed's local registry. Backend instance records may
remain after a local registry reset; status checks the local registration that
capability discovery consumes. In that case, onboarding repairs the
registration so capability discovery can publish a Local Synthesis snapshot.

## Conditional delivery validation

Validate conditional delivery separately in native print execution, the interactive
TUI, and reopened Conversations. An explicit noninteractive background opt-in does
not establish normal interactive delivery. Check enabled and disabled backgrounding,
final statuses, dependency ordering, and waiter interruption. See
[validation](async-memory-answer.md#validation) for protocol checks and agent evaluations.

### Repository assignments

Claude Code transcripts can supply a recorded working directory. Koed uses Git
Anchor and Folder records from the time of capture when available. Replay and
continued capture preserve existing assignments and User corrections.
See [Source-Time Attribution](source-time-attribution.md).

For imported Claude Code Conversations with an unresolved Git Anchor, Desktop
can infer the Git Anchor from evidence about the local import and checkout.
The first user record must establish when the Conversation started. The Git
Anchor must match a rule in a Project. See
[Organizing Conversations](organizing-conversations.md).
