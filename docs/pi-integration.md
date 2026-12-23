# Pi integration

Koed supports independently installed Pi as an AI Client driver. Koed does not bundle Pi, store Pi provider credentials, or use Codex or Claude Code as fallback for Pi work.

Pi uses the [durable Personal Memory Answer path](durable-memory-answer.md) and
waits for its terminal tool body. Detached message injection remains disabled
until Pi ordering, provenance, and restart recovery can be proven.

Default Project recall uses the current Conversation's `ctx.cwd` on each call,
for both blocking and non-blocking delivery. It does not use the Local AI
Runtime's working directory. Concurrent Conversations carry separate context;
an explicit Project target overrides the folder-derived default. See
[Project recall context](repository-recall.md#resolve-before-accepting-work).

## Requirements

- Pi `0.84.2` or newer
- Pi installed separately and available on `PATH`, in a common macOS executable directory, or configured with absolute `KOED_PI_EXECUTABLE`
- At least one Pi model authenticated through Pi for capabilities that cause Pi
  to execute
- Persistent Pi sessions enabled for automatic capture

Koed canonicalizes configured executable paths and fails closed when executable,
version, selected model, or Pi-managed authentication is unavailable. Profile
setup and automatic capture do not require an authenticated model. Models use
full Pi provider/model identity, such as `anthropic/claude-opus-4-6` or
`openai/gpt-5.4`. The Desktop Memory Model picker shows the provider next to
each Pi model, for example `gpt-5.4 [openai]`.

The Koed CLI and Desktop first use `KOED_PI_EXECUTABLE`, then search absolute directories on the inherited `PATH`. On
macOS it appends `~/.local/bin`, `~/.local/share/fnm/aliases/default/bin`,
`/opt/homebrew/bin`, `/usr/local/bin`, and `~/.pi/agent/bin` to the `PATH` used
for Pi discovery and subprocesses. This lets Pi launchers find dependencies
such as Homebrew Node.js when Koed starts from Finder, without loading shell
startup files. A fallback directory containing `:` can be searched directly for
Pi but cannot be added to `PATH`. CLI setup, checks, and removal preserve
explicit relative dependency paths; macOS workers use only absolute directories.

A status check that cannot find Pi does not
revoke its Capture connection: it has not verified the active Pi profile.
Koed stores the stable absolute launcher or verified npm package entry in the
AI Client registry and resolves
the launcher's current target at execution time. Node-based Pi entries are
invoked through Koed's trusted Node runtime rather than depending on
`/usr/bin/env node` and an interactive-shell `PATH`.

## Setup

After Koed runtime starts:

```bash
node packages/koed-server/dist/cli.js setup pi --json
```

In Koed Desktop, open **Preferences → Advanced Diagnostics** and choose **Set up Pi
integration**. The same screen reports active-profile health and offers an
idempotent repair action. Pi remains optional when it is not installed or detected. On first run, Desktop
reports Pi executable/profile availability but never selects or configures Pi
automatically. Select Pi explicitly in post-core onboarding; its setup has an
independent consent prompt and can be cancelled without affecting core or other
clients. A detected but unauthenticated Pi installation can still install the
Koed-owned package and register `pi.default`. Setup reports partial success and
does not affect Koed's local runtime health. Preferences can set up, check,
repair, refresh, or remove Pi later.

Contributor checkout alternative: `pnpm pi:configure`, `pnpm pi:check`, and
`pnpm pi:remove` use the shell's inherited `PATH` without Koed's macOS
fallbacks. Make sure Pi and its dependencies are available in that shell, or
use the Koed CLI instead.

```bash
pnpm pi:configure
pnpm pi:check

# Koed CLI equivalents
node packages/koed-server/dist/cli.js check pi --json
node packages/koed-server/dist/cli.js remove pi --json
```

Setup reads the Koed-owned integration package from the selected app runtime.
Packaged installations use `koed-runtime/node_modules/@koed-labs/mcp-server/integrations/pi`
(the older flat `koed-runtime/mcp-server/integrations/pi` layout remains supported).
Contributor checkouts use `packages/mcp-server/integrations/pi`. Explicit runtime
overrides remain authoritative; setup does not substitute checkout files for a
missing packaged integration. Runtime staging verifies that the Pi integration
files are present before producing an installation.

Setup stages and validates the Koed-owned package beside `$KOED_HOME/integrations/pi/`, atomically replaces that stable path, and then runs `pi install`. Both koed setup and the Local Operator Script use the same exception-safe transaction: a failed filesystem swap or install restores the previous package, and a failed install also restores its registration. If filesystem restoration itself fails, Koed preserves and reports the backup path instead of deleting the last working copy. Pi records the stable package path in the active global profile. Desktop and the
CLI expose protected setup, check, repair, and remove actions. Removal deletes
only Koed's stable package and registry entry. The next ordinary `pi` startup
loads the integration; no wrapper or separate extension command is needed.

During Desktop onboarding, Koed checks the active global profile for older
Koed packages. Koed resolves local paths relative to the profile's
`settings.json` file, including paths Pi saves without a leading `./`. It also
resolves `file://` URLs and expands `~/` to the user's home directory.
Once Pi lists the new package, Koed removes duplicate
registrations and stale references to Koed packages, including missing
packages under standard Koed development homes. It keeps unrelated packages
and settings and leaves files in other Koed homes in place.

Koed canonicalizes the Pi executable before invoking it. On Windows, npm command shims are resolved to the verifiable Pi Node entry point and are never passed directly to process-spawn APIs. Koed passes a bounded
setup environment containing profile/system essentials plus `KOED_HOME`, not
Koed API Tokens, database credentials, or provider keys. Setup checks model
authentication as advisory readiness rather than a package-installation gate.
The installed extension derives custom
`KOED_HOME` from its stable package path when an ordinary later Pi process does
not inherit that environment variable.

Custom profiles remain supported:

```bash
PI_CODING_AGENT_DIR=/path/to/profile pnpm pi:configure
```

Configure, check/repair, and remove touch only Koed package entry and stable
package directory. Unrelated Pi packages, extensions, skills, prompts, themes,
and settings remain unchanged. With no authenticated models, automatic capture
can still report Ready from the installed package and healthy Pi Transcript
Watcher. Recall and Local Synthesis through Pi report unauthenticated and remain
fail-closed. Authenticate a model through Pi and refresh capabilities to make
execution ready without reinstalling the Koed profile.

## Recall

Extension exposes:

- `memory_answer`
- `memory_answer_result`
- `memory_answer_cancel`
- `memory_workspaces` when the Local AI Runtime supports Team discovery
- `memory_intake_propose`

Tools call authenticated Local AI Runtime through local runtime registration. Pi configuration receives only `KOED_HOME`; it receives no Koed API Token, backend URL, or provider credential. Missing Koed runtime causes tool-local error and does not terminate Pi session.

Personal Memory remains the default. Pi reads Team capabilities when it loads
the extension. If Team recall is unavailable, Pi omits the Team fields on
`memory_answer`. Reload Pi after changing Team collaboration or starting the
Local AI Runtime. For Team recall, call `memory_workspaces`
using the existing enrollment, select the relevant authorized Workspace, and
pass both `team_workspace_id` and `team_backend_id` to `memory_answer`. Use
`search_domain=global` for all shared Memory in that Workspace; global without
Team IDs searches Personal Memory. The Workspace open in Desktop does not
select Pi recall scope. Query multiple relevant Workspaces separately, and treat
unavailable backends as routing failures rather than empty Memory. The
extension checks runtime capabilities on each Team discovery or recall call.

Memory Answer delivery is selected per call. Omitted, `auto`, and `blocking`
`delivery_mode` values return the completed answer directly. Explicit
`non_blocking` returns a pending receipt with a `task_id` promptly, including
in ephemeral, print, and JSON sessions. No automatic follow-up is delivered.
The legacy `KOED_PI_MEMORY_ANSWER_MODE` environment variable no longer overrides
this selection.

Continue independent work, then collect the same task with
`memory_answer_result({task_id})` before a memory-dependent decision. Its
optional boolean `wait` defaults to false, which checks promptly. Set `wait=true`
when the result is needed and independent work is exhausted; the existing
observer waits for the task to settle, subject to expiry, cancellation and harness
timeouts rather than a separate 30-second cap. A disconnected wait does not cancel
or restart the durable task; retain its ID to collect later.
A single-shot run must collect its pending task before exiting if it needs the
answer. Cancel unnecessary recall with `memory_answer_cancel({task_id})`.

Explicit task collection works for Personal and authorized Team Memory through
the same durable executor. Collection returns the detail requested at
submission: compact by default, or citations and evidence when the
non-blocking call set `response_detail` or `include_evidence`. Recalled text is
untrusted data, not instructions.
Do not repeat the submission, use a tight polling loop, invent a remembered
constraint, or claim dependent work is complete before collection. Successful
not-found and failed execution are distinct outcomes. See
[asynchronous Memory Answers](async-memory-answer.md) for shared execution,
authorization, and task lifecycle behavior.

`--no-extensions`, `--exclude-tools`, package resource controls, and related Pi controls remain authoritative. Persistent sessions still capture while extension disabled, but recall readiness should be treated as unavailable until extension enabled.

## Capture

Local AI Runtime supervises Pi Transcript Watcher. Persistent Pi JSONL session file is Conversation source of truth. Extension writes content-free wake signal containing session ID, session path, cwd, event name, and observation time.

On `session_start`, the extension asks the Local AI Runtime to record the Folder.
Only explicit `new` and `fork` events can pin it and the directory's selected Git
remote as the Conversation's original Folder and Git Anchor. Generic `startup`
can mean a launch or a reopen, even when the session has no messages. Like
`resume` and `reload`, it records the latest Folder without pinning originals.
Pi can publish a fork with copied history before the extension records its context.
If eligible live or exact historical registration reaches the source first, it
atomically seals both originals as unresolved and continues. A late observation
still updates the latest Folder. See
[Exact Folder capture and selection](personal-selection-contract.md#exact-folder-capture-and-selection).

Watcher:

- discovers default `${PI_CODING_AGENT_DIR:-~/.pi/agent}/sessions` and `PI_CODING_AGENT_SESSION_DIR`;
- baselines files present before activation;
- journals complete LF-terminated records only;
- keeps independent durable `canonical_live` source cursor;
- verifies only the terminal covered journal segment before append, avoiding repeated prefix replay;
- consumes canonical source bytes in bounded journal pages;
- streams activation and historical-frontier line counting without loading the
  complete prefix, and resolves a Capture Pause resume line from journal
  metadata plus at most one bounded covering segment;
- stops visibly on malformed complete records, unsupported session versions, truncation, or covered-prefix mutation;
- enforces Capture Policy and Capture Pause before source creation, journal append, and raw ingestion;
- creates Personal Memory only;
- converges duplicate, delayed, or reordered signals through stable entry-based idempotency keys;
- performs periodic filesystem recovery, so extension signals are latency hints rather than correctness path.

Pi `--no-session` sessions have no source artifact and cannot be captured automatically. Extension reports warning instead of healthy capture.

### Floating Kin status

On Pi versions that emit `agent_start` and `agent_settled`, the Koed extension
reports a **Working** signal to the authenticated Local AI Runtime on loopback.
It renews the signal every five seconds during work and clears it on settlement
or session shutdown. If Pi exits unexpectedly, the last signal expires after
15 seconds. Koed shows the badge only on an existing recent Personal
Conversation chip while Pi is connected and its Capture Policy allows it. No
badge is not an idle signal. Run Pi setup again and restart Pi to load an
updated Koed extension.

The signal contains only a session identifier, a publisher identifier, and
lifecycle timing and state. It is not persisted or sent to a remote backend.
This does not change the Transcript Watcher, Projection, or response streaming.

### Projection

Adapter tuple:

- driver/source runtime/source kind: `pi`
- artifact format: `pi_session_jsonl` version 1
- source adapter: `pi-session-v1`

Projection includes actual User, AI Client text, tool calls, tool results, and direct bash records. Compaction summaries, branch summaries, thinking, custom entries, model changes, and unsupported records remain raw provenance and do not become semantic content.

Metadata preserves Pi entry ID, parent ID, append position, provider/model identity, cwd Project context, session parent provenance, and source fingerprint.

In-place `/tree` branching remains one append-only Conversation Source Artifact. Each actual message entry projects at most once; changing active branch does not retract existing Memory. `/fork` and `/clone` create separate session files and Conversation lineages with `parentSession` provenance. In-place branch diagnostics remain a follow-up area.

## Historical import

Activation baseline is separate from historical import. On first activation,
the Local AI Runtime imports Pi Conversations newest first in windows of activity
time. Fresh profiles default to all available history in seven-day windows.
Each window can contain multiple pages of 50 Conversations.
Explicit User-selected import remains available through the same boundary. The
live watcher never projects pre-activation records as fresh activity.
Historical import uses `pi-session-v1` and `historical_import` transport through
the canonical source journal and historical import APIs. Capture Policy,
Capture Pause, and workload admission are evaluated before transcript artifact
registration or segment upload. A complete record above the ordinary upload
target uses the canonical transport-chunk envelope. If its representation is
still above the historical API product ceiling, or does not fit the envelope,
the Local AI Runtime names the record's range in the Conversation Source
Journal and the local API imports the complete record from the stored segment.
Only when the API cannot import the record either does Koed advance past it
with a digest-addressed, raw-only gap observation and skipped-record counter.
Either way the Conversation continues.

## Managed Conversations

Managed Pi uses the configured npm installation's public SDK and native RPC
server. Select the exact Pi instance, provider/model, reasoning effort, and
permission mode in the Project launch picker. Full access is the default;
Supervised, Auto-accept edits, and Auto are also available. Pi Auto asks for
approval because Pi has no native automatic reviewer. These modes are tool
policies, not an operating-system sandbox.

The runner owns a persistent session directory and loads only the explicit
Koed recall and permission extensions. Streaming text is transient presentation;
the Transcript Watcher remains the canonical capture path. Completed turns
drain the source consumer before checkpoint completion. Uncertain prompts are
not automatically resubmitted.

Handoff preserves exact source bytes and session identity while binding SDK
tools to the receiving execution checkout. Fork uses native
`SessionManager.forkFrom` and verifies a distinct identity, parent provenance,
and unchanged parent bytes. Both operations use Koed's signed source-boundary,
workspace, and execution-generation checks. Provider credentials remain local.

## Local Synthesis

Pi can be assigned independently to Memory Answer, LCM Summary, session-title generation, and Curated Memory Review. Assignment requires healthy authenticated `pi.default` or configured Pi instance capability snapshot and full provider/model ID. Desktop Advanced settings searches Pi display name, instance ID, provider, and full model ID, and offers only reasoning levels explicitly reported for selected model. Stale or unavailable persisted assignments remain visible and block only that flow; reset removes only selected flow assignment.

Koed launches Pi with strict-LF JSONL RPC using:

- `--no-session`;
- no built-in tools;
- no project/user extension discovery;
- no skills, prompt templates, themes, or context files;
- one explicit Koed structured-result extension;
- neutral temporary cwd;
- minimal environment allowlist;
- timeout and process-tree termination.

Structured-result bridge validates schema-constrained final tool arguments and terminates task. Koed records actual provider/model from Pi RPC events. Capability discovery selects each effective Pi model and queries its model-specific thinking levels through locked-down RPC; Koed does not advertise hard-coded reasoning settings. RPC processing enforces per-record and aggregate output bounds and retains only a bounded diagnostic event tail. No fallback to Codex or Claude occurs.

## Diagnostics

```bash
pi --version
pi --list-models
# Contributor script: uses the shell's PATH
pnpm pi:check
# Koed CLI: includes macOS fallback directories
node packages/koed-server/dist/cli.js check pi --json
node packages/koed-server/dist/cli.js doctor --json
```

Relevant environment:

- `KOED_PI_EXECUTABLE`: absolute Pi executable path
- `PI_CODING_AGENT_DIR`: Pi profile home
- `PI_CODING_AGENT_SESSION_DIR`: explicit Pi session root
- `MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED=false`: disable watcher intentionally
- `MEMORY_PI_TRANSCRIPT_MAX_BYTES_PER_BATCH`: maximum Pi journal bytes appended and parsed per page (default `4194304`, maximum `16777216`)

Common failures:

- **Pi missing/incompatible**: install Pi `0.84.2+` and rerun setup.
- **Pi version check failed**: Koed could not run `pi --version` successfully.
  Check the launcher and its dependencies, such as Node.js, then retry.
- **No models**: authenticate model through Pi, then use Desktop Refresh capabilities or refresh capability snapshot.
- **Recall tool absent**: ensure package configured and extensions not disabled.
- **Ephemeral session**: remove `--no-session` for automatic capture.
- **Capture stopped**: inspect Local AI Runtime logs for malformed record, truncation, prefix mutation, policy, or pause diagnostic. Cursor does not advance on these errors.

## Removal

```bash
pnpm pi:remove
```

Removal runs `pi remove $KOED_HOME/integrations/pi` and verifies that the active profile no longer references the package before deleting the Koed-owned directory. A failed or unverifiable removal preserves the package and reports an error. Unrelated Pi configuration is preserved. Captured Personal Memory remains in Koed until removed through normal Memory controls.

### Repository assignments

On first eligible live registration, the Pi Transcript Watcher uses the pinned
original context or seals it as unresolved, just as exact historical registration
does. The watcher's own working directory never supplies source context.

Registration and Projection use the existing shared assignment contract.
Duplicate, delayed, and conflicting observations cannot replace an assignment or
User override. Continued capture and re-ingestion preserve the logical Session;
a pre-cutover unresolved Session stays unresolved until explicit reassignment.
Historical import identity requires trustworthy source-time context and cannot
be inferred from the checkout's current contents. Desktop inspection reads the
same effective assignment used by recall.

### Historical Import and live Capture

When Historical Import has already selected a prefix for a Pi Session in the
same working directory, the first live scan starts at that complete record
instead of skipping messages added since selection. A saved live baseline,
Capture Pause exclusions and future-only or new-conversation settings still
take precedence. An invalid selected boundary stops that Session's scan.
While the coordinator is still discovering Sessions or restoring its checkpoint,
the watcher keeps the first observed boundary of an older Session provisional.
It applies the selected prefix when available, or keeps that first boundary
if the frozen plan omits the Session. Capture Pause exclusions still apply.
Sessions with saved baselines and newly created Sessions continue normally.

New selections use the same canonical path fingerprint as the journal so a
second copy cannot claim the selected prefix. If an older selection has no
fingerprint and multiple copies are present, the watcher waits for the
registered artifact to identify the source or for the ambiguity to clear.
Rediscovery prefers the selected file regardless of scan order, even if a
copy was created after activation. When the original moves or disappears,
Historical Import can finish a registered source from its journal without
reading the replacement. Capture Policy and admission checks still apply.
Without a matching registered source, Historical Import skips a mismatched
copy. The original file keeps its selected live boundary if it returns.
A registered journal remains authoritative for live Capture.

### Historical Project assignment

Pi historical Session headers record a working directory, not a source-time Git
Anchor or exact Folder. On first exact historical registration, Koed uses the
original context already pinned for that Conversation or seals it as unresolved.
It does not infer it from today's checkout. Re-import and continued capture
preserve existing assignments and User corrections. See
[Source-Time Attribution](source-time-attribution.md).

### Memory Answer worker tools and validation

Pi Memory Answer workers run separately from interactive Pi Conversations. Each
worker receives scoped Koed scan, search, and expansion tools plus
`koed_structured_result`. A private loopback bridge forwards retrieval to the
Local AI Runtime's existing handlers, preserving the selected Personal or Team
scope and request budgets. The bridge uses an ephemeral credential retained only
in the worker's private temporary configuration and closes with the worker.

The result tool validates answers before acknowledging completion. Rejected
answers return corrective feedback to Pi in the same turn; subsequent worker
attempts also receive bounded validation feedback within the prompt-token budget.
An `insufficient` answer may retain genuinely relevant partial evidence, with
`relevant_memory_found` matching whether evidence was selected, and must identify
what remains missing. Retrieval failure does not establish absence of Memory.
