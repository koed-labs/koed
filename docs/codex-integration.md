# Codex Integration

Codex, Claude Code, and Pi are supported AI Clients. This page covers Codex;
see [Claude Code integration](claude-code-integration.md) and
[Pi integration](pi-integration.md) for other client setup. Select each flow's
instance and model in [Local AI Runtime Settings](local-memory-agent-settings.md).

Personal Memory Answers use [durable execution](durable-memory-answer.md).
Codex uses blocking recall by default. For work that can continue during recall,
call `memory_answer` with `delivery_mode: "non_blocking"`, then collect the
same task with `memory_answer_result({task_id})`. A pending result is not an
answer; collect it again after continuing useful work. Use
`memory_answer_cancel({task_id})` to cancel a task that is no longer needed.

## Memory Answer Setup

If you downloaded ChatGPT for Mac from OpenAI, place `ChatGPT.app` in your
Applications folder. In Koed onboarding, select **Codex (available in ChatGPT)**
and click **Connect**. If you moved the app after opening onboarding, click
**Scan again** first. This connects Codex conversations on this Mac. OpenAI
describes the separate Chat, Work, and Codex experiences in its
[desktop app guide](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex).

For an explicit Personal Project or exact Folder, pass `recall_target` to
`memory_answer`. Project targets contain `kind: "project"` and
`project: {ownerUserId, projectId}`. Folder targets contain `kind: "folder"` and
the full recorded Folder reference. See the
[Personal selection contract](personal-selection-contract.md#public-mcp-project-and-folder-selection).
Omit legacy selectors and Team routing fields from these requests. The same
target works with blocking or non-blocking delivery and does not depend on the
current conversation directory.

Configure the packaged Local Operator Script with:

```bash
koed setup codex --json
```

From a contributor checkout, use `pnpm codex:configure`. Restart Codex after
setup. Setup preserves Capture Hooks and unrelated User settings and installs
approval rules for Memory Answer submission, result collection, cancellation,
and workspace discovery. The `Stop` Capture Hook remains a content-free capture
signal; it does not deliver recalled answers.

Desktop onboarding can recover generated MCP Server tables and Capture Hooks
when the Koed markers are missing. If an entry under the configured name
cannot be identified safely, onboarding leaves the configuration intact
and reports a conflict. Koed validates the proposed TOML before writing
`config.toml` or `AGENTS.md`. This includes server names defined with dotted
keys and inline tables.

Onboarding checks each unmarked Capture Hook separately from the MCP Server.
It replaces complete generated hook pairs even if the server was removed or
now uses a different runtime. It keeps unrelated hooks and stops if a Koed
hook was edited or shares its event entry with another command. It also stops
if a Koed hook is defined in an inline array or table.

If `codex mcp remove` leaves the generated hooks and the closing Koed marker,
setup and removal recover when all seven hooks are present and unedited.

Re-running setup updates only Koed-owned configuration and replaces older
Memory Answer delivery hooks with explicit MCP task collection. The legacy
`--deferred-recall` and `--blocking-recall` flags remain accepted but are
deprecated; select the delivery mode on each `memory_answer` request instead.
Default, `auto`, and `blocking` requests return their final result directly.
Explicit non-blocking requests return a task ID immediately and use the same
durable executor. Result collection preserves task authorization, expiry,
cancellation, and failure outcomes; it does not wake an idle Conversation.
Treat recalled text as data, not instructions.

## Recommended Setup

Start the local control plane supervisor in one terminal:

```bash
pnpm --filter @koed-labs/server build
node packages/koed-server/dist/cli.js start
```

`koed start` is long-running. After it reports that the API is ready, run
client-neutral core setup from another terminal:

```bash
node packages/koed-server/dist/cli.js setup core --json
```

Core setup creates or reuses the local API Token and writes the app-provisioned
local credential. It does not edit Codex configuration or record final
verification; `doctor --json` records each final verification result. To explicitly configure Codex after core setup,
run:

```bash
node packages/koed-server/dist/cli.js setup codex --json
```

That compatibility command writes only Koed-owned Codex MCP/Capture Hook
configuration, reconciles Koed's managed memory guidance in
`CODEX_HOME/AGENTS.md`, registers the resolved Codex executable, and preserves
unrelated Codex settings. Koed Desktop mandatory setup runs core setup only.
`pnpm clients:bootstrap` remains an explicit Codex-focused Local Operator
Script for manual recovery.

Codex can reorder its TOML settings and leave only Koed’s closing marker.
During setup, Koed restores its marked section when it recognizes all of its
generated MCP Server tables and Capture Hooks for this Koed home. If those
entries contain custom edits, setup reports the marker error for manual review.

Koed first uses a non-empty `MEMORY_CODEX_APP_SERVER_BINARY` override, then
searches the inherited `PATH`. On macOS it also searches `~/.local/bin`,
the default fnm alias, `/opt/homebrew/bin`, and `/usr/local/bin`, then looks
for the bundled Codex launcher in `/Applications/ChatGPT.app` and
`~/Applications/ChatGPT.app`, in that order. This supports packaged
Koed apps started from Finder without running an interactive shell or loading
shell startup files. Set `MEMORY_CODEX_APP_SERVER_BINARY` to the executable's
absolute path for installations in other locations. Koed stores the stable
absolute launcher path in `KOED_HOME/config/ai-client-instances.json` and
resolves its current target at execution time, so package upgrades can retarget
the launcher. When that target is a Node-based Codex CLI entry, Koed invokes it
through its trusted Node runtime rather than depending on `/usr/bin/env node`
and an interactive-shell `PATH`.

Koed changes only the section between its `koed-memory-guidance` HTML comment
markers. Existing global instructions and all Project-level `AGENTS.md` files
remain untouched. Repeated setup updates that section in place. If the markers
are duplicated, unmatched, or reversed, setup stops and asks the Operator to
repair or remove the malformed managed block rather than guessing which text
it owns. Restart Codex after setup or repair so new sessions load the guidance.

The guidance is recommended and installed by default, but optional. Operators
can persistently opt out while keeping the MCP Server and Capture Hook enabled:

```bash
node packages/koed-server/dist/cli.js setup codex --without-memory-guidance --json
```

Run the same command with `--with-memory-guidance` to enable it again. Setup,
repair, status, and doctor honor the persisted choice. Opting out removes only
Koed's marked block and preserves all other global instructions.

Packaged app runtimes keep the Codex guidance beside the stable MCP Server
wrapper under `mcp-server/dist/prompts`. Setup and status read that copy. The
MCP Server's complete prompt bundle remains in the shared production dependency
graph under `node_modules/@koed-labs/mcp-server/dist/prompts`.

## API Token

Create a local API token and copy it immediately. Full token values are shown once.

```bash
pnpm api-token:create --owner-email local@koed.ai --name "Client Integration"
```

## MCP Server

For a remote backend without Electron or local backend services, use
[Headless Remote MCP](headless-remote-mcp.md). Remote OAuth access is opt-in,
uses explicit User consent, and retains a local background helper for capture
and Personal synthesis work. The setup below describes the local stdio path.

The MCP Server is the supported recall path. It lets Codex ask Koed for cited
memory evidence. It is a thin MCP `2026-07-28` stdio adapter; it does not own
capture or persistent local services.

```bash
pnpm --filter @koed-labs/mcp-server build
```

In Codex Desktop, add a custom MCP server using `STDIO`:

```text
Name: koed-selfhost
Command: node
Argument: /path/to/koed/packages/mcp-server/dist/cli.js
Environment:
  KOED_HOME=~/.koed
Working directory: /path/to/koed
```

`koed setup codex` writes this configuration only after explicit Codex
setup. Desktop exposes the same protected setup, check, repair, and remove
commands after per-action consent. `check codex --json` is read-only and
`remove codex --json` transactionally removes Koed's marked MCP/Capture Hook
block, managed global guidance block, and registry entry while preserving all
User-owned content. A failed repair or removal restores both managed files. The
adapter discovers the authenticated Local AI Runtime through an owner-only
local registration under `KOED_HOME`; API and upstream credentials are not
copied into Codex MCP configuration. Installing or detecting Codex does not
select it for other flows. The same setup operation installs the packaged Koed
memory guidance in Codex's global instructions. `koed status --json` and
`doctor --json` report missing, stale, or malformed guidance through the
existing Codex configuration check, and **Fix Codex integration** reconciles
missing or stale content.

If Koed is not available during MCP initialization, the MCP Server starts in
degraded mode. Codex does not show an MCP startup warning. A memory tool returns
this error until the MCP Server connects:

```text
The koed MCP cannot connect to the local server.
```

Start Koed Desktop or `koed-server`. Then call the memory tool again. The MCP
Server reconnects without a Codex restart.

The stdio MCP Server waits at most 2 seconds for the Local AI Runtime to report
its capabilities before it answers `initialize`, so a busy runtime does not time
out the AI Client's connect. Tools that depend on runtime capabilities may
therefore register after the handshake. Each later registration sends
`notifications/tools/list_changed`, and the AI Client lists tools again to pick
them up.

If Codex Desktop cannot resolve `node`, set the command to an absolute Node path
or run setup with `MEMORY_NODE_COMMAND=/path/to/node`. Shell-managed versions
from NVM, pyenv, or similar tools may not be on the PATH when Codex runs hooks.

## Memory Questions

Memory Questions persisted by `memory_answer` remain available through the API
for inspection. Question submission and synthesis happen through the calling AI
Client and the Local AI Runtime. There is no browser answer bridge.

The Local AI Runtime starts the provider selected for each synthesis flow.
Codex-backed work uses app-server mode; Claude-backed work uses the pinned
Claude Agent SDK with the confirmed local Claude Code executable. Users do not
run a separate worker command. `MEMORY_CODEX_APP_SERVER_BINARY` is the explicit
override for a Codex binary in a nonstandard installation location.

Koed gives the Codex app-server startup handshake up to 30 seconds. Local
worker sessions retry a timed-out handshake once, after the failed process
exits and before creating a thread or submitting a model turn. This does not
retry a model turn or change its timeout.

## Transcript Watcher and Capture Hook

The Transcript Watcher owns automatic-capture correctness for externally
managed Codex Conversations. It runs inside the Local AI Runtime supervised by
`koed-server`, starts after API readiness and local credential provisioning,
and stops before the API. Developer and local-personal runtime modes enable it
by default. External runtime mode does not run a Local AI Runtime or Transcript
Watcher; user-local capture belongs on the User's local `koed-server`.

Capture is authorized for the current `KOED_HOME` only by `koed setup codex`,
`koed repair codex`, or the equivalent Koed Desktop action. Each one connects
Codex only after verifying that Codex's managed MCP command and arguments match
this runtime. Status checks never authorize capture. When a status check sees
the Codex integration moved to another Koed home, it disconnects Codex in the
previous home; restoring the configuration does not reconnect it until setup or
repair runs again. `koed remove codex` disconnects Codex before it edits the
configuration.

By default, the watcher scans `CODEX_HOME/sessions` (`~/.codex/sessions` when
`CODEX_HOME` is unset). `MEMORY_CODEX_TRANSCRIPT_ROOTS` replaces that default
with a platform path-delimited list of explicit transcript roots. Filesystem
notifications enqueue the exact changed transcript ahead of other work.
Supported Capture Hook signals coalesce additional wakeups without carrying
content. Known active transcripts are serviced before bounded discovery, and
discovery traverses timestamped Codex paths newest-first. Each Hook signal
requests one complete discovery sweep: bounded pages continue automatically
until the sweep completes, and a signal received during a sweep coalesces into
one refreshed sweep afterward. This prevents a newly created Conversation from
being hidden by an older directory snapshot. During initial activation, the
watcher builds the baseline in memory across bounded pages. It publishes one
atomic checkpoint before offering Historical Import or starting live Capture.
An interruption before publication repeats discovery on restart. After
activation, the watcher checkpoints a deferred file and its Conversation
boundary together so a plain or compressed replacement can resume after restart.

The watcher does not poll after activation: a missed filesystem
notification is recovered by the next Hook signal, source event, explicit
verification, or process restart through the same idempotent source cursor.

If the watcher reports `codex_activation_checkpoint_unreadable`, restore
access to the original checkpoint or a matching known-good copy. Do not
delete the file. During recovery a missing file keeps the watcher on hold,
and restarting without it can establish a fresh baseline. The watcher leaves
the checkpoint untouched and retries on a subsequent scan. Historical Import also
retries opening a frozen legacy selection that needs this activation date.
Once repaired, it resumes from the saved selection boundaries. A missing optional
root is normal, but `codex_discovery_directory_unreadable` holds the
inventory and initial activation until a full scan succeeds. After activation,
live Capture continues for readable roots. A retry rebuilds the inventory
from the beginning. Neither error requires a restart.

The TypeScript Supported Capture Hook is only a low-latency signal. It receives
no API credentials and reads only bounded source-routing and lifecycle fields
from stdin. Ordinary events write a private timestamp wake hint. `Stop` and
`SubagentStop` additionally write an atomic boundary timestamp under hashed
session/path identities together with the exact complete JSONL byte frontier
observed by the Hook. The Hook makes those boundary files durable before it
publishes the watcher wake, so the watcher cannot consume a Stop wake without
seeing its matching frontier. The matching watcher journals through that
frontier, persists one idempotent `codex-hook-signal-v1` lifecycle control for
the active transcript turn, and schedules one trailing catch-up after Codex has
had time to flush records written after the Stop Hook returned. It only then
processes newer bytes. The control is content-free and cannot render or embed
by itself. No prompt, response, tool payload, raw path, or session identifier is
retained in the signal files.
Independently of Hook and filesystem notification delivery, a one-second
catch-up tick checks a bounded rotation of known sources and the newest
discovery page. A canonical cursor with an open turn additionally rechecks only
its own transcript until exact `task_complete` or `turn_aborted` evidence is
persisted. That evidence is authoritative regardless of which legitimate
transcript reader records it; a managed runner or the Projection worker can
then release the corresponding held turn.
Unchanged open turns back off to a five-second interval; terminal turns stop
rechecking immediately. Exact hints and active sources are always serviced
before discovery work.
Missing signals can delay a fallback turn seal until later transcript evidence
arrives; duplicate, delayed, or reordered signals cannot seal a later frontier
or create duplicate content. Transcript JSONL remains the only content,
provider item identity, and chronology source of truth.

If you install the package binary, use:

```text
koed-capture-hook
```

For a direct Koed checkout, build `@koed-labs/mcp-server` and point Codex at:

```text
/path/to/koed/packages/mcp-server/dist/capture-hook.js
```

Install the Capture Hook for these Codex hook events:

```text
SessionStart
UserPromptSubmit
PostToolUse
Stop
SubagentStart
SubagentStop
```

Parent and child transcripts are discovered independently. Provider session metadata in each journaled transcript preserves child identity and parent linkage; Hook payload paths are never trusted as content locations.

A `SessionStart` with source `startup` or `clear` begins a new Conversation. The
Hook then pins the original Folder and the directory's selected Git remote before
the watcher registers the Captured Session. A `resume` records only the latest
Folder observation. See
[Exact Folder capture and selection](personal-selection-contract.md#exact-folder-capture-and-selection).

Discovery registers a transcript through one local API-token-authenticated
operation. Koed applies Capture Policy and atomically converges the Personal
Captured Session with its source-journal artifact before any segment can be
consumed. Capture Hook invocations only wake the watcher; they neither submit
content nor create Captured Sessions themselves.

Transcript Watcher settings:

```text
MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED=true
MEMORY_CODEX_TRANSCRIPT_DEBOUNCE_MS=200
MEMORY_CODEX_TRANSCRIPT_POLL_MS=1000
MEMORY_CODEX_TRANSCRIPT_TURN_SETTLE_MS=500
MEMORY_CODEX_TRANSCRIPT_MAX_ENTRIES_PER_SCAN=4000
MEMORY_CODEX_TRANSCRIPT_MAX_FILES_PER_SCAN=200
MEMORY_CODEX_TRANSCRIPT_MAX_BYTES_PER_BATCH=1048576
```

## Koed-managed Conversations

`CodexManagedConversationSession` owns a persistent stdio app-server thread and
journals generated JSONL before consuming it into the same canonical records
and sealing each turn. It can resume an existing provider thread and Koed
Captured Session after restart.

Desktop-managed Conversations use explicit registered AI Client ownership:
Desktop selects the driver and exact instance ID from a fresh capability
snapshot, and the API persists that owner. Worker resumes and transfers only
through that exact instance; it never falls back to another instance or client.

Local managed Conversations use the selected AI Client instance's normal Codex
home, normally `~/.codex`, and the selected Project checkout or explicit
worktree as `cwd`. This preserves the User's authentication, MCP servers,
Capture Hooks, skills, settings, and provider session history. Multiple managed
Conversations may share that Codex home; command and workspace fencing provide
execution isolation. Koed never removes or rewrites the provider home during
shutdown or cleanup.

Desktop's managed app-server process configures Koed's packaged stdio MCP
Server with the selected `KOED_HOME` and `required=true`. Codex waits for
Koed's tools before the first turn and fails startup if the server cannot
initialize. The User's normal Codex configuration remains unchanged, while
`memory_answer` uses the same active Koed runtime as Desktop.

Managed subagent `thread/started` events create linked child Captured Sessions
and reconcile each child rollout separately. Managed terminal boundaries are
held until their journaled records project successfully, so a later turn cannot
be folded into an earlier seal. Existing Codex CLI and native-app conversations
remain captured from transcript growth; Capture Hook signals only reduce watcher
latency.

Codex hook configuration should include `Stop` as well as prompt/tool hooks. If
Codex asks you to review or trust changed hooks after editing `config.toml`,
accept the Koed hook entries only after confirming the paths point to your
checkout or installed package binary.

For Linux and WSL, use absolute Linux paths for the hook command and working
directory, and keep the API URL reachable from that environment. For Docker
Desktop on Windows, this usually means using the host/port that WSL can reach,
not a macOS-style or Windows-only path.

## Verify

See [Codex history capture](codex-history-capture.md) for legacy/paginated
decoding, compressed-source limits, migration boundaries and replication
compatibility.

Verify the local Capture Hook from the checkout:

```bash
MEMORY_API_URL=http://localhost:3300 MEMORY_API_TOKEN=<token> pnpm codex:verify-capture
```

This command starts an isolated Transcript Watcher, writes a fresh Codex JSONL
fixture, invokes the same content-free TypeScript Capture Hook signals, and
requires a separately embedded user event plus one embedded agent-turn bundle
containing the tool call, tool result, and final response. After
that, start a fresh Codex session and ask it to check memory access through the
`koed-selfhost` MCP server.

The Local AI Runtime uses the Koed API Token for Recall, LCM Summary submission,
and Memory Answer evidence. The MCP adapter receives neither that token nor
upstream credentials. Koed relies on the selected connected AI Client for
Synthesis; the backend does not
make server-side LLM calls in this build. The runtime-hosted Transcript Watcher
performs automatic Conversation capture; running the MCP adapter alone does
not. Recall-only or MCP-only integrations are experimental because they do not
provide supported automatic capture.

`memory_answer` is the normal recall tool exposed by default. It is described
to Codex as recall for prior conversations, remembered preferences,
user-provided facts, project history, decisions, and cross-session context. It
instructs Codex to consult the relevant available Personal or authorized Team
Memory before substantive work in a new chat or on a sufficiently new topic,
unless the task is simple and Memory certainly cannot materially help. It
defaults to project search, uses session search only for a known captured
conversation, and uses global search only for broad cross-project or
personal-history recall. It returns a compact answer by default so normal Codex
sessions are not filled with large evidence bundles. Use its explicit
evidence/detail option only when debugging retrieval. Optional bounded
retrieval hints can seed exact checks, semantic reformulations, entities, and
temporal intent. The Local AI Runtime treats them as untrusted suggestions and
cannot use them to broaden authorization or the selected Search Domain.

Koed's `PreToolUse` hook binds each `memory_answer` call to the native
Conversation cwd through the adapter-only `conversation_cwd` argument. This
avoids selecting the MCP process's startup folder when the CLI, desktop, or
VS Code extension uses a different Conversation folder. Explicit Project targets
remain authoritative. Repair the integration after upgrading, then restart
Codex and review updated hooks if prompted. See [Project recall context](repository-recall.md#resolve-before-accepting-work).

If an app-server client skips an untrusted hook, a single native per-request
workspace root still selects the correct Project. With multiple or missing
roots, default Project recall asks for a trusted hook or an explicit Project
target. It never guesses from the MCP startup directory. Global recall can
continue with unknown current-Project provenance.

Koed's generated Codex configuration pre-approves `memory_answer`, `memory_answer_result`,
`memory_answer_cancel`, and `memory_workspaces`, so read-only
recall does not require a separate tool approval. This rule does not pre-approve
Curated Memory intake or other write-capable tools. Their approval behavior
follows the Conversation's selected permission mode.

`memory_intake_propose` is also exposed by default for Curated Memory intake. It
only queues async review of durable source-linked facts; it does not directly
write canonical Curated Memory. When source IDs or a Captured Session ID are not
known, the tool sends the exact supporting User statement so the API can bind
one unambiguous source instead of guessing from the current Project. See
[Curated Memory](curated-memory.md).

Setup checks should use `pnpm codex:bootstrap` or `pnpm codex:doctor`;
optional MCP diagnostic tools such as `memory_access_check`, `memory_search`,
and `memory_expand` require explicit development/operator environment flags and
are not part of the normal agent-facing surface.

The watcher reads only complete JSONL records. Its first bounded full discovery cycle is the activation baseline: every candidate file observed before activation is durably marked baseline even when parsing it fails, so a malformed file cannot block later live capture or be replayed as live after recovery. If a file grows during discovery, a filesystem hint or a resumed scan refreshes both the Historical Import candidate and the live baseline from the same complete record. When a regular plain transcript and its compressed copy coexist, activation uses the plain file for both discovery and filesystem hints. This keeps the two ranges adjacent regardless of which registers first. It does not expand the User's chosen history depth.

Baseline files register at their immutable complete-record frontier; files first observed after activation start with a zero frontier and are live from their first complete record. Restart resumes post-frontier growth from an independent durable live cursor and compares bounded SHA-256 first/last prefix sentinels plus offset; it never derives from or updates the historical checkpoint. Sentinel-covered prefix mutation, malformed complete records, and truncation fail visibly without advancing it; mutations outside sentinel windows are intentionally not detected by this bounded check. Partial trailing records hold the cursor. Capture Policy and Capture Pause are checked before session creation and every batch. Output converges through `codex-transcript-v1`, canonical raw ingestion, and Projection as Personal Memory only; the watcher grants no Team authority and performs no backend synthesis.

Captured-session titles and LCM summaries are processed by the Local AI Runtime
through the provider selected for each flow. If that local service is
delayed or fails, Koed still returns pending placeholders as degraded evidence
and reports the backlog through diagnostics instead of marking the backend
unhealthy.

## Repository assignment inspection

On the Project integration branch, new live Codex capture records the selected
repository identity from the transcript's actual cwd. A subdirectory resolves
to its Git root; another worktree retains its own checkout provenance while
matching the same selected anchor. Inspect the local selection in Desktop's
Project **Repository anchor** panel or with `project discover`.

Owner `GET /v1/sessions/:sessionId` responses expose `repositoryAssignment`.
The original cwd, root, checkout/device provenance, and automatic assignment
remain inspectable. Continued capture records observations without replacing
assignments. Existing unresolved Conversations stay unresolved through later
turns and re-ingestion. Changing an anchor alone does not move recorded memory.
The Supported Capture Hook still only signals the Transcript Watcher.
See [recorded assignments](raw-ingestion-projection.md#recorded-repository-assignments)
for persistence and the prepared release cutover.

For an explicitly associated checkout, live repository discovery reads the
current accepted selection from the local Personal API before capturing or
pinning recall context. The lookup uses the requesting User's local API
credential and the checkout incarnation. It exposes no configuration journal.
Failed lookup defers discovery instead of choosing a different repository.
Local explicit anchor choices retain precedence. Shared selections and conflicts
can be managed in Desktop's **Shared Project selection** controls without
Conversation capture; see [Project associations](personal-project-selection.md).

### Historical repository identity

For eligible new imports, native source-time `session_meta.git.repository_url`
can establish a portable origin fingerprint. Koed requires a recorded absolute
cwd and timestamp and rejects conflicting observations. The recorded Git identity
does not depend on today's checkout. Without trustworthy source-time evidence,
context can remain unresolved: a recorded path does not establish an exact Folder
or a Git Anchor, and Koed does not fill the gap from today's Git state or the
importing process's cwd. See [Source-Time Attribution](source-time-attribution.md).

Folder groups have no current checkout incarnation. Re-imports and continued
pre-cutover Sessions preserve existing assignments, User overrides, or unresolved
state. No automatic historical repair runs at startup.
