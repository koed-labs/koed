# Service Sequence Overview

This overview describes the high-level service flow for Koed ingestion,
LCM summarisation, and retrieval. It follows the current self-hosted boundary:
the backend stores, projects, embeds, and retrieves memory, while the connected
AI Client performs Answer Synthesis and creates LCM Summaries through the Local
AI Runtime.

LCM leaf summaries preserve speaker attribution and the order of decisions.
Rollups carry those distinctions forward, including revisions and unresolved
questions. Later statements do not automatically supersede earlier ones.

The [benchmark CLI](benchmarks.md) can supply a controlled execution backend
for Codex. It holds a worker slot until the session closes. An unsupported
provider must not fall back to a host process in this mode. Normal local
execution does not require the benchmark runtime.

Sections describing Managed Conversation execution reflect existing implementation,
not current product direction. [ADR 0065](adr/0065-capture-and-recall-without-managed-conversation-execution.md)
removes Koed-managed Conversation execution from scope; retirement and a detailed
documentation inventory remain follow-up work.

## Services In Scope

- **AI Client**: Codex, Claude Code, and Pi are supported AI Clients in this build.
- **Transcript Watcher**: local background service that owns correctness for externally managed Codex, Claude, or Pi Conversation source growth.
- **Capture Hook**: the TypeScript hook that provides content-free, low-latency wake signals.
- **MCP Server**: the MCP `2026-07-28` integration exposing Koed tools through
  a thin local adapter or an opt-in authenticated remote transport.
- **Local AI Runtime**: the single `koed-server`-supervised process per
  `KOED_HOME` that owns Memory Answer workers, LCM Summary work, Curated Memory
  review, and transcript watching.
- **API**: the Fastify backend that authenticates API Tokens and scoped remote
  OAuth grants, persists raw
  records, runs Projection, and serves recall endpoints.
- **Worker**: background process that consumes priority-ordered BullMQ or
  Postgres-backed local queue jobs, performs catch-up Projection, embedding
  work, and LCM node embedding. It admits historical batches only after live
  and interactive pressure clears.
- **Embedding Service**: Operator-managed service in external dependency mode, or native Koed-owned runtime in bundled-local mode, that turns memory text into retrieval vectors.
- **Database**: Postgres storage for raw conversation items, projected semantic
  rows, Memory Events, Memory Nodes, embeddings, questions, token usage,
  Team Workspace access records, Team audit events, and commercial encrypted
  field envelopes for human-readable Memory and evidence fields.
- **Koed Server Control Plane**: the local `koed-server` supervisor surface
  that owns `KOED_HOME`, starts Koed app processes, connects to configured
  dependency endpoints, and reports setup/readiness status for headless and
  desktop use on macOS, Linux, and WSL. Native Windows packaged app support is
  not part of this build.

## Headless Remote Startup

[Headless Remote MCP](headless-remote-mcp.md) is an alternative client startup
path, not an alternative backend pipeline. The Operator explicitly enables
the HTTPS `/mcp` transport and persistent OAuth repository on the existing
backend. The User approves resource-bound OAuth PKCE scopes and installs a
supported harness in a clean dedicated `KOED_HOME`.

`koed remote start` loads the non-secret integration descriptor and
protected credentials, then starts only the existing Local AI Runtime. It
does not bootstrap a local API, Worker, Postgres, Embedding Service, Privacy
Filter, or Electron. The runtime renews credentials per request and reuses its
existing scheduler, provider workers, LCM service, and Transcript Watchers
against the remote backend. Historical coordination is disabled and source
journal uploads begin at retained consent frontiers. Personal and Team durable
tasks remain records on their authoritative backend, serviced by this User-owned
runtime under explicit execution consent and current scope authorization.
Team retrieval uses a frozen, revalidated grant boundary. Ingestion, Projection,
embedding, retrieval, and authority checks use the same backend services as
other clients. No backend synthesis or parallel queue is added.

## Local Service Startup

1. In a source checkout, `pnpm desktop:start` prepares the source runtime before
   Electron starts. The preparation command fingerprints the complete runtime
   package set. It builds that set only when its inputs or outputs are stale.
   A dirty marker blocks partial or interrupted builds from becoming current.
   Packaged and standalone runtimes skip this source-only step.
2. The Operator or Koed Desktop starts `koed-server`.
   A source supervisor checks the fingerprint and records a repository lease
   before it starts dependencies. The direct start command never builds source
   packages. Preparation does not change stale outputs while a live supervisor
   holds a lease.
3. `koed-server` resolves `KOED_HOME`, prepares local config/log/runtime
   directories, and
   resolves runtime/dependency mode from explicit environment overrides,
   `KOED_HOME/config/server.json`, or package/profile defaults. Packaged Koed
   Desktop starts its managed local personal `koed-server` with
   `runtimeMode=local-personal` and `dependencyMode=bundled-local` unless the
   Operator overrides those values. Desktop bundled-local startup allocates free
   local API, Postgres, Embedding Service, and private llama-server
   child ports and persists them under `KOED_HOME/config/local-ports.json` for
   stable later launches. This keeps independent Koed homes from attaching to
   each other's model processes. The same
   control plane uses `KOED_HOME/config`, `run`, `logs`, `data`, `models`,
   `cache`, and `runtime` as durable local state.
4. In the current source-checkout path, bare `koed-server` defaults to external
   dependency mode instead of inferring bundled-local from an empty config. The
   Operator starts Postgres/pgvector, Redis/BullMQ, and the Embedding Service
   separately, for example with Docker Compose, and provides explicit
   `DATABASE_URL`, `REDIS_URL`, and `EMBEDDING_SERVICE_URL` values.
   `koed-server` does not start, stop, or inspect Docker Compose in external
   mode.
5. When configured with `dependencyMode: "bundled-local"`, `koed start`
   starts native Postgres/pgvector and native Embedding Service runtimes under
   `KOED_HOME`. It does not start Docker Compose. Missing native Postgres,
   Embedding Service entry, llama-server, or model assets report setup guidance through
   `koed runtime status/install` and `koed models status/install`,
   not repo scripts. It defaults job processing to the Postgres-backed local
   queue. Packaged Desktop can ship platform/architecture native resources plus
   `runtime-asset-manifest.json`; `koed runtime install --provider packaged --dependency-mode bundled-local --json`
   verifies SHA-256, executable bits, PostgreSQL 17, `llama-server`, and loader
   dependencies before copying resources into `KOED_HOME/runtime`. For local
   packaged-native smoke, `pnpm native-runtime:stage:homebrew` can create a
   `KOED_NATIVE_RUNTIME_SOURCE_DIR` staging directory from local Homebrew/Linuxbrew
   formulas; this is a development helper rather than a release-quality runtime
   distribution. Python virtualenv files are no longer packaged native runtime
   assets. Packaged Koed
   Desktop also calls `koed models status --kind embedding --json` and
   `koed models install --kind embedding --json` during first-run local
   personal setup when the embedding model is missing or checksums do not match.
   On macOS, Linux, and WSL, `koed runtime status --provider homebrew --json` can
   inspect Homebrew-backed runtime assets without installing packages, and
   `koed runtime install --provider homebrew --dependency-mode bundled-local --json`
   explicitly installs missing Homebrew packages and links selected binaries
   under `KOED_HOME/runtime`. Linux packaged native assets target glibc 2.35+
   distributions such as Ubuntu 22.04/Debian 12 or newer; unsupported hosts fail
   with explicit guidance instead of Docker Compose or source-checkout fallback.
   Native Windows packaged app support is not shipped in this build; use WSL for
   local development. Model assets are installed out of band with
   `koed models install`, which requires configured artifact URLs and
   SHA-256 checksums before writing to `KOED_HOME/models`. See
   `docs/native-runtime-assets.md`.
6. `pnpm smoke:bundled-local -- --full --install-runtime --json` verifies this
   native path with an isolated temporary `KOED_HOME`, optional Homebrew-backed
   runtime install for that temporary home, temporary host ports, native resource
   preflight, API Token creation, Capture Hook-like personal ingestion,
   Projection, queue/embedding work, Memory Answer evidence retrieval, API
   readiness, and stop-based cleanup before Operators rely on it for local
   development or packaging checks.
7. The API and Worker run as local app processes supervised by
   `koed-server` and connect to those configured dependency URLs. On a
   Desktop-managed fresh start, the supervisor starts the API first, waits for
   API and migration readiness, provisions the app-owned local API Token inside
   `KOED_HOME`, and only then starts Worker with that credential. This ordering prevents authenticated
   background work from ever starting with an example or stale token. API/Worker
   job queues use `WORK_QUEUE_BACKEND=bullmq` for Redis/BullMQ or
   `WORK_QUEUE_BACKEND=local` for the Postgres-backed `local_work_queue`
   table. Worker loads BullMQ only for the Redis backend. The database
   package loads Drizzle's CommonJS entry points together so schema and
   queries share one runtime without repeated package resolution at startup.
   API and Worker consume the same strict
   `KOED_TEAM_COLLABORATION_ENABLED` setting. When false, the API retains
   Personal notes, channels, realtime, and the local Personal broker, and the
   Worker retains Personal Projection, embedding, LCM, and deletion
   reembedding. Cross-Identity Sync, retention purge, collaboration replay
   pruning, Privacy Filter startup, and other Team collaboration jobs are not
   started. Privacy Filter credentials and model assets are therefore not
   Personal-only startup requirements.
   After the API is healthy and a local API Token exists, the supervisor starts
   one Local AI Runtime. The runtime hosts the Transcript Watcher when enabled.
   The API also starts a bounded Personal Note repair service. It discovers
   pending first-class Note revisions through Postgres, projects bounded work,
   and admits those Personal Memory Events to the normal embedding queue.
   Interactive Note reads and writes never drain this repair backlog. API
   shutdown stops the repair interval before closing queues and Postgres.
   Supervisor readiness has two phases. The first uses lightweight startup
   status to wait only for the API and database before Desktop credential
   provisioning. The second waits for API, database, required Redis, Worker and
   queue, Embedding Service, API Token, and Local AI Runtime health. When Team
   collaboration is enabled, it also waits for the Privacy Filter; Personal-only
   startup reports that service as not required. Both source and packaged
   runtimes use these rules.
8. Packaged Desktop main starts its private supervisor entrypoint as a
   long-running child with inherited IPC, a fresh nonce handshake, and Desktop
   resources path. The child verifies the packaged runtime bundle itself and
   receives process-local Desktop generation authority only after verification;
   it then runs the same Personal supervisor and pins the selected authenticated
   generation until shutdown. Desktop stop/restart is manager-owned and signals
   that child, not a detached CLI daemon. Standalone `koed start --daemon --json`
   remains available for CLI/scripts and starts a detached `koed start`
   supervisor. `koed stop --json` stops standalone supervised processes in
   dependency-safe order: Local AI Runtime, Worker, API, native
   Embedding Service, then native Postgres through `pg_ctl stop`. Stopping the
   Local AI Runtime before the API lets active local work finish or terminate without
   losing the API dependency. Stop treats stale process IDs as an idempotent
   no-op and does not stop Docker Compose or Operator-managed dependencies.
   Standalone `koed restart --json` runs the same stop lifecycle, starts a
   detached supervisor, and returns machine-readable JSON without streaming
   startup logs. Packaged Desktop restart keeps ownership in its Electron main
   manager and restarts its inherited-IPC child.

   The CLI launcher installed from Desktop shares that same instance. It runs
   the packaged `desktop-cli-entrypoint.js`, which derives authority only from
   its own real location, the running Electron executable in the same
   installation, and full bundle verification (never from argv or environment
   resource paths), binds `KOED_HOME` to Desktop's instance, and injects the
   verified capability into the shared `status`, `doctor`, `setup`, repair,
   `start`, `stop`, and `restart` functions. `start --daemon` and `restart`
   re-enter this entrypoint, so a detached supervisor survives the launcher and
   remains the Desktop-owned generation. A standalone npm installation keeps its
   own signed standalone owner and never manages a Desktop-owned instance. The
   persisted generation owner remains checked after shutdown, so a standalone
   `start` cannot claim a stopped Desktop generation when the lock is free. The
   persisted bundle record identifies its owner but never grants Desktop authority.
   Packaged `stop` and `restart` require the expected generation owner and
   matching supervisor process identity before they signal services or clear
   runtime state. Missing, stale, or foreign proof fails closed; restart does not
   start a replacement after a rejected stop.

   Ownership is the live supervisor pin: the singleton supervisor lock, the
   generation pin, process identity, and the Desktop runtime owner. A healthy
   API alone proves nothing. When Desktop finds a live supervisor it opens a
   short-lived management session (no process-exclusive ownership and no pointer
   rewrite under the live pin), and adopts the instance only when the pin owner
   and process identity match; a different owner or an unpinned starting
   supervisor is refused. Simultaneous starts converge on the single lock
   holder. Desktop quit stops only a supervisor it spawned; an adopted instance
   keeps running. An explicit stop fences any older start or resume still in
   flight.

   One cheap local observer (lock, pin, runtime state and process identity only;
   no service probes, bundle verification, model hashing or access checks) feeds
   the window and the tray. An external stop is shown as explicit **Stopped**
   with a Start action, and a status response collected for an older supervisor
   epoch is discarded rather than shown as healthy.

9. `koed status --json` and `koed doctor --json` poll the API
   readiness endpoint, dependency readiness as reported by the API, local
   Worker and Local AI Runtime process state, local API Token configuration, MCP
   artifact health, Supported Capture Hook config, per-client Codex configuration
   and global memory guidance, Claude Code and Pi config, LCM Summary Service
   process health, and last verification metadata. Core status is separate from
   client diagnostics:
   zero configured AI Clients is healthy core state. Client profile MCP config,
   Capture Hook, Transcript Watcher, authentication, and synthesis readiness do
   not gate core. Doctor prints all diagnostics, but only core components affect
   `ok`, `state`, and exit status. LCM process health is separate from any
   assigned client/model readiness. MCP configuration contains `KOED_HOME`
   rather than API credentials. Stale ports, credentials, or runtime paths show
   as explicit mismatches. Status also exposes client-neutral `aiClients` readiness
   records keyed by registered instance, with installed/version/authentication
   facts and shared capability descriptors for automatic capture, MCP Recall,
   local Synthesis, and Managed Conversation. Status reads the authenticated
   AI Client instance capability read model best-effort: current or stale
   snapshots gate Local Synthesis and Managed Conversation alongside current
   profile authentication checks.
   AI Client installation, Koed-owned profile configuration, and execution
   authentication are separate states. Desktop check results for configured
   clients that require authentication remain structured readiness results, so
   Preferences
   refreshes its cards and presents sign-in remediation. Desktop requests the
   check's collected status with `--include-status` and reuses it, avoiding a second
   full CLI inspection. After successful capability refresh, Desktop also passes
   `--capabilities-refreshed-since` with the refresh start time. Pi status reuses
   the execution discovery results for both startup and manual status checks.
   The snapshot must belong to `pi.default`, match the installed version, and be
   unexpired; a manual refresh additionally requires an observation since its
   start time. Status never launches a second model catalog query. Missing
   discovery is reported as pending, and stale or failed discovery offers a
   concrete retry action. Individual model probe failures do not hide other
   independently usable models; execution still validates the selected model.
   Capability publication discovers at most three independent
   AI Client instances concurrently, retaining per-instance identity validation and
   failure isolation. Any failed capability refresh, including registration, network, and timeout
   errors, returns its diagnostic without launching another check or full status
   scan; a failed refresh cannot clear a verification warning using older snapshots. Other failed
   operations refresh status before reporting their error. A current unauthenticated or
   unknown profile authentication result overrides older authenticated execution
   descriptors; automatic capture continues to use profile and Transcript Watcher
   health independently.
   Desktop AI Client status chips prioritize execution sign-in requirements and
   capability readiness over profile configuration health. Completed check errors
   remain attached to the affected client and its dialog rather than the entire
   Connections list. Status chips open a details dialog with the current reason,
   recovery guidance, capability states, and a check action. Pi profile inspection
   timeouts are reported as inconclusive checks with retry guidance rather than
   evidence that repair is required. Failed verification keeps the displayed
   capability results explicitly marked as last known, with the observation time
   when available. The warning survives dialog reopening and retries, and clears
   when a check returns a fresh status result. AI Client instance registration,
   capability publication, and Local AI Client settings share a separate bounded
   API rate limit (120 requests per minute per authenticated User, or per IP for
   unauthenticated requests). Capture and import writes cannot exhaust this
   allowance. Desktop preserves a specific rate-limit explanation if publication
   is throttled. Claude Code sign-in
   guidance includes a copyable terminal command. Authentication guidance follows
   the latest observation for each enabled instance, including newer card checks,
   so a successful sign-in clears older guidance without another capability scan.
   Configured unauthenticated Claude Code and Pi profiles can report automatic
   capture Ready from profile and
   Transcript Watcher health while their supported execution capabilities report
   Unauthenticated. Pi continues to report Managed Conversation unsupported.
   Automatic capture is not downgraded by an unauthenticated or stale execution
   snapshot. Execution admission still requires a fresh,
   healthy, authenticated snapshot. Stale snapshots are non-runnable, and
   read-model failure reports Unknown
   without degrading core status. Pi reports Managed Conversation unsupported.
   Legacy `aiClients` remains provider-keyed; `aiClientInstances` exposes every
   registered instance, including healthy secondary instances when a default is
   broken. These records do not select execution flows or change Managed
   Conversation routing. Per-flow assignment readiness is reported separately
   for Conversations, Memory Answer, LCM Summary, Session Title, and Curated Memory Review.
   The narrower `status --startup --json` contract is used only for supervisor
   and Desktop readiness polling. It reuses live health checks and managed
   process state but skips client/setup diagnostics and model digests. Normal
   status retains its full response and deep Privacy Filter model verification.

## Floating Kin

[The Floating Kin](floating-kin.md) follows a separate, read-only path:
Desktop → existing Local AI Runtime → local API for Personal capture and
sealed Memory evidence → assigned AI Client for bounded synthesis. Neither
polling nor summarizing can start Koed or control a Conversation. The backend
has no synthesis step in this flow.

## Managed Conversation execution

Desktop uses explicit AI Client ownership for Managed Conversation lifecycle:

1. Desktop presents enabled Codex, Claude Code, and Pi instances from the
   published capability read model. It enables start only for an instance with
   a fresh, healthy, authenticated `managed_conversation_start` snapshot.
2. Desktop sends both driver and instance ID. API validates ownership, enabled
   state, and fresh capability readiness before creating or idempotently
   returning execution.
3. Database persists `provider` and `ai_client_instance_id` independently.
   Migration `0033_fixed_scarlet_witch` backfills historical rows as
   `${provider}.default`; no foreign key is used so retained execution history
   survives client removal.
4. Worker resolves exact persisted driver and instance on start, resume, send,
   handoff, and fork. Codex uses app-server and Claude Code uses the Agent SDK.
   Missing, stale, unavailable, or unsupported owners fail closed; Pi is visible
   but unsupported for this lifecycle.
5. Handoff and fork manifests and child executions retain exact owner identity.
   Desktop displays selected client name and gates send and transfer controls
   from current owner capability readiness.

See [managed Conversation AI Client routing](managed-conversation-ai-client-routing.md).

10. `koed setup core --json` validates or provisions client-neutral core
    local credential state. Final verification is recorded by `doctor --json`.
    `koed setup codex --json` remains an explicit Codex profile
    compatibility path that may compose core setup with Codex MCP/Capture Hook
    configuration and managed global memory guidance. Setup applies persisted
    auto-allocated local ports before
    resolving the API URL, so Desktop-managed ports and direct CLI
    setup write the same target URL/token. `koed repair codex --json` is
    the narrower Desktop repair path: it rewrites the Koed-managed Codex MCP
    block for the active Local AI Runtime, the credential-free Hook command, and
    the Koed-managed section of `CODEX_HOME/AGENTS.md` without
    running the full bootstrap. The managed supervisor is the sole owner of
    Desktop API Token provisioning and rotation. Source and packaged runtimes
    both mint the token through the active runtime repository with the same
    database and token pepper used by the API; Electron main only retains and
    rereads that supervisor-owned credential.
    `koed setup claude --json` independently verifies Claude Code version,
    records sign-in as advisory readiness, and preserves unrelated user settings
    while transactionally installing Koed's user-scoped MCP and Supported
    Capture Hook entries and registering `claude.default`. Signed-out setup
    succeeds with structured partial-readiness output. Desktop boundedly asks
    the Local AI Runtime to refresh capabilities after registration. Running
    `claude auth login` and refreshing makes execution capabilities ready without
    profile reinstall. Claude Desktop authentication and Anthropic API keys are
    outside this flow and are never inspected or reused. `koed setup pi
    --json` independently installs Koed's stable local package and registers
    `pi.default` after canonical executable/version checks. Authenticated-model
    discovery is advisory for profile setup: no-model setup succeeds with
    structured partial readiness, while Pi execution remains unavailable until
    model authentication and capability refresh. Both commands are idempotent
    and use strict subprocess environment allowlists.
    Claude setup replaces an existing user-scoped MCP entry under the configured
    name and restores the displaced entry if setup fails; Pi's
    installed package derives custom `KOED_HOME` from its stable package path.
11. Koed Desktop can start/connect to the same headless command surface, run
    mandatory client-neutral core setup and health checks, poll status, offer
    optional independently consented multi-select client setup with defer,
    per-client check/repair/remove for stale local config, and
    provision the embedding model through `koed models status/install
    --json` in bundled-local mode without requiring the Operator to invoke
    repo-local scripts directly. Its Project and Captured Session navigation is
    native to the Desktop renderer. Selecting a Captured Session requests
    paginated Memory Events from the API and renders the raw Conversation
    in-process; Desktop does not put API Token credentials in navigation URLs.
    Desktop readiness reports API, Worker/queues, and provisioned app-credential
    health so a local service failure is actionable. Desktop manages only its
    local personal `koed-server`; remote, Team
    Self-Hosted, and cloud targets are connect-only.
12. Personal Conversation navigation augments Captured Session rows with an
    owner-scoped presentation record keyed by stable logical session identity.
    Pin, explicit active/settled mode, and snooze are display-only state. The
    renderer computes the fixed three-day automatic settle deadline from latest
    activity and schedules only the next transition. A successful versioned
    presentation update publishes a content-free graph invalidation through the
    existing durable realtime stream; clients resnapshot rather than poll.
    Presentation changes never mutate source, Capture, Projection, Memory,
    retention, Share Grants, managed execution, or checkout cleanup.

## Server Deployment Boundary

Server, private VPS, Team Self-Hosted, and Koed-managed cloud deployments are
described as `koed-server` plus dependencies. API, Worker, queue
processors, and diagnostics are implementation surfaces inside that server
boundary. Postgres/pgvector, the selected queue backend, the Embedding Service,
reverse proxy/TLS, and backup/restore jobs are dependencies of the deployment.
This remote/server boundary is not the normal MCP or Capture Hook target when a
User has a local Koed install: Codex MCP Server and Supported Capture Hook
configuration should point at the local `koed-server`, and that local edge
server routes explicitly approved Team Workspace, Share Grant, sync/offload, or
remote capture-bearing operations to the registered upstream.

Local Desktop native setup is distinct: Desktop starts and monitors its managed
local personal `koed-server`, and bundled-local mode may run native Postgres and
Embedding Service resources under `KOED_HOME` without Docker. Source-checkout
Docker Compose remains a dependency starter and example, not the long-term
product boundary. See
[server-deployment-boundary.md](server-deployment-boundary.md) for migration
notes and Linear planning references.

## Capability Discovery

The API exposes `GET /v1/capabilities` as the stable discovery boundary for
clients that can target more than one Koed backend. The endpoint is
unauthenticated and intentionally coarse for this self-hosted distribution: it
does not inspect Memory, emit diagnostics, disclose local paths, or expose
deployment secrets.

Clients should use the capability contract before enabling backend-specific
surfaces. Capability schema version 4 reports the deployment profile, runtime
shape, authentication providers, memory surfaces, commercial gates, entitlement
status shape, security posture, and capability-gated Curated Memory intake for
the current `koed-server` instance.
Supported deployment profiles
are `developer`, `local_personal`, `private_vps`, `team_self_hosted`, and
`koed_managed_cloud`. The profile tells clients which positive surfaces are
available, partial, or unavailable; clients must not infer behavior from
hostnames, ports, package names, or route probing. The public capability
contract is safe for unauthenticated discovery and must not disclose local
paths, secrets, tenant internals, provider configuration, diagnostics, or
Memory content.

Authenticated clients may call `GET /v1/capabilities/authenticated` for the
same versioned contract under session authentication. That authenticated
surface is the extension point for future identity-bound capabilities, device
enrollment, upstream routing, entitlements, and support/admin scopes. WorkOS or
other browser identity providers identify the User, but Koed remains the source
of truth for Memory authorization, Share Grants, Team Workspace access, Access
Suspension, and commercial entitlements.

Authenticated clients may include `teamId` when they need Team-scoped
entitlement and billing state. The response reports only coarse gate data:
entitlement status, whether Team access is allowed, denied operation families,
billing status, over-limit state, and the billing-seat sync state. It also
publishes `commercial.featureGates`, which maps concrete client features such
as Team Workspaces, Share Grants, Memory Inbox, Cross-Identity Sync, hosted
operations, support/admin, and Team limits to capability keys, availability,
entitlement state, billing state, and server-side enforcement status. The stable
entitlement/billing state vocabulary lets Desktop render inactive, trial,
expired, canceled, over-limit, unsupported, and unavailable states without
probing routes. It must not include billing-provider ids, invoices, subscription
internals, raw Memory, provider credentials, or operator-entered private billing
notes. If the User cannot view that Team entitlement gate, the request fails
closed.

WorkOS/AuthKit is advertised only when the backend deployment profile supports
it and the Operator has explicitly enabled AuthKit configuration. `GET
/auth/workos/login` creates a short-lived state cookie and redirects the
browser to AuthKit. `GET /auth/workos/callback` validates that state, exchanges
the returned code with WorkOS, maps the provider user id to a Koed User, and
creates a Koed browser session. Provider access tokens, refresh tokens, API
keys, and OAuth credentials are not stored in Koed identity snapshots. Email is
an identity attribute, not the linking key: an external identity that matches an
existing Koed email but has no provider mapping must fail closed instead of
silently attaching to that account.

The public capability contract includes `auth.enrollment.setupPath` so Desktop
can choose a setup screen without probing routes. Local personal backends report
`local_simple_api_token` for local-only Personal Memory setup, while still
advertising device enrollment as available for registered remote/private/cloud
upstream pairing. Remote/private/cloud backends report
`remote_device_enrollment` when browser-mediated device enrollment is available.
The same block repeats the device-enrollment availability, the personal-only API
Token fallback scope, and the invariant that MCP Server and Supported Capture
Hook configuration should normally target local `koed-server`.

## Managed source-control sequence

Desktop sends a typed source-control operation through its allowlisted preload
API. Electron main requests native confirmation for a mutation and calls the
local API with its scoped Desktop credential; it never returns credential or
remote URL material to the renderer.

The API then:

1. authenticates the User and required approval tier;
2. verifies the current managed-execution generation and exact Git checkout;
3. rediscovers and normalizes the selected remote;
4. resolves the exact active connection, capability, credential generation,
   and opaque secure-store reference;
5. checks expected local and remote revisions;
6. records mutation dispatch immediately before the bounded provider or Git
   side effect; and
7. returns a provider-neutral result and durable idempotent outcome.

Fetch and explicit fast-forward are separate. Provider HTTP uses the shared
DNS-pinned secure upstream transport and fixed driver paths. See
[Managed Source Control](source-control.md) and
[ADR 0038](adr/0038-runner-owned-source-control-credentials.md).

## Route Identity Contract

API routes declare their identity boundary in
`apps/api/src/server/route-identity.ts`, and the same contract is exported
through `GET /openapi.json`. The contract is the source of truth for clients,
tests, and future route review. It distinguishes:

- `public`: unauthenticated discovery or health surfaces.
- `optional_session`: redacted public behavior with additional details for a
  browser-authenticated User.
- `session`: browser/User operations, including Team management, Team
  Workspace management, API Token management, authenticated diagnostics, and
  authenticated capability discovery.
- `api_token`: AI-client compatibility operations for personal Memory capture,
  personal recall, local work queues, and diagnostic smoke tests.
- `session_or_api_token`: personal/local surfaces that are safe through either
  browser session or API Token.
- `session_or_device_credential`: Team-scoped remote-control surfaces that
  accept either a browser session or a scoped enrolled device credential.
  Browser session is the preferred identity for interactive Team operations.
  Device-mediated administration requires the narrow `action_grant` family
  plus an exact, short-lived Action Grant. The Team Backend selects Direct,
  Native review, or independently authenticated browser Step-up from the
  allowlisted action and authoritative current state; the device credential
  never receives reusable `admin` authority.
  For a reviewed Managed Conversation handoff or fork, the enrolled target
  runner obtains its exact source-download authorization through the validated
  operation route without a second interactive approval. That authorization
  remains bound to the initiating operation, source generation, target
  deployment, segment boundary, recipient key, and target device credential.
- `conditional_team_session_or_device`: personal recall/graph routes that
  accept an API Token only for personal scope and require a browser session or
  scoped enrolled device credential for Team Workspace scope. Team semantic
  search, answer evidence, and candidate expansion operate exclusively over the
  selected grant-scoped representation. Generic Team graph routes remain
  unavailable.
- `device_credential`: enrolled local-edge status and remote-operation
  credential checks. Device credentials identify a User, upstream backend, and
  local device; they do not carry Team authority.
- `pds_browser_governance`: browser-session-only Personal Device Group genesis,
  challenge, transition, policy, and Remote Account Link routes. Bearer API
  Tokens and device credentials are denied; active-device/recovery signatures
  remain required in request body and Authority countersigns through the
  application-managed PDS secret store. Standalone local Koed and Desktop use
  the same owner-only `KOED_HOME/secrets` store; no OS credential provider or
  Desktop child-process bridge is required.
- `upstream_credential` and `internal_service_token`: explicit future
  boundaries that must remain `not_implemented` until the corresponding relay
  or internal-service design exists.

API Tokens remain personal-memory credentials for AI Client compatibility. They
must not carry Team authority, create Share Grants, manage Workspaces, unlock
Shared Memory, or act as a hosted-service credential. Team authority is
resolved at request time from Koed-owned Membership, Team Workspace Access,
Share Grant, lifecycle, profile, and entitlement state. The explicit Shared
Memory list, timeline, detail, realtime, semantic search, answer-evidence, and
candidate-expansion routes apply that boundary to the selected redacted
representation. They cannot treat a Share Grant as authority over canonical
Personal Memory. Generic Team graph routes remain unavailable.

The route contract also exports `x-koed-deployment-modes` for each implemented
OpenAPI operation. This metadata describes where an endpoint is product-applicable
across `developer`, `local_personal`, `private_vps`, `team_self_hosted`, and
`koed_managed_cloud`; it is not an authorization grant and does not replace
`/v1/capabilities`. Clients should use capability discovery for runtime
availability, deployment-mode metadata for documentation and generated-client
applicability, and request-time authorization for actual access decisions.
Team, Team Workspace, entitlement, and invite routes are applicable only to
Team-capable deployment profiles. WorkOS/AuthKit and device-enrollment setup
routes are applicable only to remote Team/cloud profiles. Local-edge relay and
device-credential validation routes are applicable to local edge profiles.

## Operations Status

`GET /ready` remains the machine-readable readiness gate for process
supervision and load balancers. It reports whether core dependencies are ready
enough to serve traffic.

`GET /ops/status` is the authenticated redacted operations snapshot for
Operators. It reports API runtime state, Postgres readiness, migration status,
pgvector, Redis when required, work queue counts, Embedding Service/model
compatibility, request latency/error-rate status from
`KOED_OPS_REQUEST_METRICS_STATUS_PATH` when configured, API process resource
pressure, disk pressure for `KOED_HOME`, and backup freshness when
`KOED_BACKUP_STATUS_PATH` is configured. The endpoint produces alert-shaped
items with optional runbook links from `KOED_RUNBOOK_BASE_URL`; it must not
emit raw Memory, prompts, transcripts, request bodies, provider secrets, API
Tokens, database URLs, or backup object credentials. A missing backup or
request-metrics status file is an operations degradation signal, not a readiness
failure. In hosted-capable profiles (`private_vps`, `team_self_hosted`, and
`koed_managed_cloud`), `/ops/status` and `POST /ops/test-alert` additionally
require the browser-session email to be listed in `KOED_OPS_OPERATOR_EMAILS`
for hosted operations routes, including
`GET /ops/support/teams/{teamId}/overview`. `POST /ops/test-alert` is a
browser-session-only synthetic alert payload for validating alert routing and
runbook links without inducing a real outage. When
`KOED_OPS_ALERT_WEBHOOK_URL` is configured, the test-alert route posts the
redacted alert payload to that webhook using the optional
`KOED_OPS_ALERT_WEBHOOK_TOKEN`; status responses disclose only that the webhook
sink and token are configured, never the URL or token value.

Koed-managed cloud support/admin surfaces use the separate
[Hosted Support And Admin Access Policy](hosted-support-admin-policy.md).
Default support views are redacted operational views. The hosted-operator view
is `GET /ops/support/teams/{teamId}/overview`, requires an allowed ops operator
browser session, records `hosted_operator_redacted` audit metadata, and returns
Team-level identifiers, status, counts, setup/integration health aggregates,
and timestamps only. `POST /ops/support/teams/{teamId}/bundle` packages that
redacted hosted support overview through the shared encrypted package envelope,
requires an envelope provider, expires the package, and writes
`team.hosted_support_bundle.created` audit metadata. The customer-visible
Team-manager view remains
`GET /v1/teams/{teamId}/support/overview`; it requires a browser-session Team
owner/admin and records `team_manager_redacted` audit metadata. Both views link
to support-safe related surfaces such as `/ops/status`, authenticated
capabilities, entitlement, billing-seat, and audit-event routes; global
runtime, queue, backup, and readiness state stay in `/ops/status`. Any
raw-content break-glass flow must be separately scoped, approved, expiring,
audited, and customer-visible; support/admin tooling must not use normal recall
routes as an impersonation path.

Embedding capacity telemetry follows
[ADR 0027](adr/0027-embedding-capacity-telemetry.md). `/ops/status` includes a
redacted Operator snapshot for configured Worker-owned embedding and LCM
compaction-admission queues, measured-token throughput, semantic backlog, the
active capacity profile, and an estimated drain range. These queue counters do
not represent Local AI Runtime LCM Summary synthesis completion. The private `/internal/metrics` surface exports
OpenMetrics-compatible aggregates under a dedicated monitoring credential and
must not be exposed by the public gateway. Neither surface starts calibration;
the Worker performs missing-profile calibration asynchronously after model
readiness using synthetic inputs only.

Hosted backup and restore checks are operator-run workflows. `pnpm
hosted:backup -- create` writes a `pg_dump` custom archive encrypted through
the configured envelope provider (`local_test_key`, `managed_kms`, `byok`, or
`cmek`), a manifest, and a redacted status file. The archive ciphertext lives in
the `.dump.enc` file; the manifest keeps only non-secret envelope metadata. For
encrypted backups, the temporary plaintext dump is removed in failure paths as
well as success paths. `pnpm hosted:backup -- verify` decrypts the archive to a
temporary local file, checks archive readability with `pg_restore --list`, and
deletes the temporary file. `pnpm hosted:backup -- restore-smoke` decrypts the
archive to a temporary local file, restores into an explicit clean disposable
database URL after the Operator repeats the target database name with
`--confirm-restore-smoke-target`, and deletes the temporary file. These commands
feed `/ops/status` through
`KOED_BACKUP_STATUS_PATH`; failed runs write a redacted `status: "error"` status
payload when a status path is configured, so operations alerts do not have to
wait for freshness expiry. Backup commands do not run inside request handling.

Backup creation computes content-free summaries of actual collaboration
threads, messages, encrypted companions, outbox rows, key references, and link
integrity immediately before and after `pg_dump`; source churn fails the backup.
After `pg_restore` and before any synthetic writes, restore-smoke requires the
target summary to match the stored stable source summary exactly, including an
explicit all-zero `empty` state. This proves transport of pre-existing stored
collaboration rows without decrypting customer content.

Encrypted manifests separately carry ciphertext-only synthetic collaboration
sentinels. Once transport comparison passes, restore-smoke seeds them only into
the confirmed disposable target, verifies their schema relationships and key
references, and decrypts through the synthetic owner's authorized selection
with the retained provider key. That second check proves restored schema and
provider decrypt viability, not `pg_dump` transport. Missing summaries,
mismatches, sentinel metadata, or key material fail closed; neither proof
mutates the source database.

Hosted capacity checks are also operator-run workflows. `pnpm hosted:capacity
-- plan` prints the current launch assumptions, and `pnpm hosted:capacity -- run`
exercises public readiness/capability routes, personal capture, personal recall,
Team Workspace authentication denial and unavailable-surface behavior through
browser sessions and scoped device credentials, local-edge Team relay behavior,
graph overview, and `/ops/status`
depending on the selected scenario and available credentials. When
`DATABASE_URL` is available, the harness records before/after database and local
queue snapshots; when a browser session cookie is available, it records redacted
`/ops/status` snapshots. The report includes a launch-gate assessment with
latency and error-rate headroom, failed bottleneck checks, and queue/storage
observations so launch reviewers can attach the result directly to the relevant
validation issue. The harness must not log API Tokens, cookies, device
credentials, database passwords, raw Memory, transcripts, prompts, or provider
secrets.

Hosted activation analytics use `POST /v1/analytics/activation-events`. The
route requires a browser session, accepts only enumerated activation events and
surfaces, checks supplied Team or Workspace IDs against request-time Koed
authorization, and records durable `analytics.activation.*` audit events with
flat scalar metadata only. Metadata uses an explicit low-cardinality allowlist;
string values must be short token-like values rather than free-form text. API
Tokens, device credentials, and MCP Server credentials must not record hosted
product analytics. `GET
/v1/analytics/activation-funnel` returns redacted event-count summaries grouped
by event, surface, and deployment profile. Personal summaries are scoped to the
authenticated User's own activation events; Team or Workspace summaries require
an enabled Team owner/admin and never expose event metadata attributes or raw
Memory.

## Local Edge Upstream Registry

Local edge `koed-server` can register upstream backends for later remote,
private VPS, Team Self-Hosted, or Koed-managed cloud routing. The registry lives
under `KOED_HOME/config/upstream-backends.json` and stores only non-secret
metadata: stable upstream id, display name, base URL, deployment profile,
credential existence/status, route-policy metadata, and a sanitized cache of the
upstream public capability contract.

Remote upstream base URLs must use HTTPS. Exact loopback HTTP targets remain
available for local development, and capability, enrollment, and Memory proxy
requests reject redirects rather than allowing a transport downgrade.

Registering an upstream is not sufficient to route memory traffic. Route policy
defaults are fail-closed for capture-bearing writes, Team Workspace reads,
Share Grant management, sync/offload, and admin operations. `koed upstream
refresh --id <id> --json` validates the upstream `/v1/capabilities`
contract and records checked, expiry, schema, profile, release, and failure
metadata. `koed upstream policy --id <id> --... enabled --json`
explicitly enables the operation families the Operator has approved. Stale,
failed, and unchecked upstreams show as attention items in `koed status
--json` and `doctor --json`. Remote-dependent routing refuses those states
without guessing from hostnames, ports, or route availability.

The API local-edge layer resolves remote routing through explicit route
decisions. `POST /v1/local-edge/route-decisions` uses the upstream registry,
cached capability state, route policy, the User's active device credential
metadata, and the effective Capture Policy where capture-bearing writes are
requested. Personal Memory read/capture stays local unless an upstream id is
explicitly supplied. Remote Team Workspace read, sync, or capture-bearing
actions fail closed when the upstream is missing, route policy is disabled,
capabilities are stale/failed/unchecked, the User has no matching device
credential, or the device credential does not allow the requested operation
family. Share Grant management retains its dedicated family. Team
administration through Desktop uses `action_grant` only to request, poll, and
present exact one-use authority created by fresh browser confirmation; normal
browser-session administration remains available directly.

The typed local-edge search, answer, and node-expansion relays under
`/v1/local-edge/team-memory/*` accept only the per-install Local-Edge Client
Credential, bind it to the selected backend and `team_workspace_read`, validate
the exact request schema, and translate it to a fixed remote Memory route. The
Team Backend applies the complete Workspace, Share Grant, representation, and
lifecycle boundary before semantic search, answer evidence, or candidate
expansion. The relay does not create authority. Local edge resolves the separate
upstream device credential from secret storage and never forwards the local
credential, arbitrary paths, methods, browser headers, or reusable credentials.
Chat, Shared Memory, Team lifecycle, and realtime use their own typed
collaboration controls; there is no general local-edge HTTP proxy.
Capability schema 9 advertises the currently instantiated realtime adapters
and local managed-development-preview availability.
SSE remains available through session or scoped device authentication.
WebTransport and future WebSocket sessions must first obtain a 30-second, hash-only,
single-use ticket from `POST /v1/realtime/transport-tickets`; the ticket binds
the current principal/session-or-device, deployment, client instance,
transport, protocol, operation families, and Origin or native device. The
first reliable control stream consumes the ticket and stays open for the
session lifetime. Independent durable and interactive streams then use strict
ticket-free attach frames, inherit only the admitted operation-family set, and
reauthorize the active principal and requested resource. Durable streams
delegate replay, materialization, revocation, backpressure, and heartbeat to
the same engine used by SSE and preserve the same event/data/cursor semantics.
Acknowledgement remains an authenticated HTTPS mutation, so an unacknowledged
disconnect never advances durable state. The optional sibling UDP/TLS HTTP/3
listener is advertised only after it starts successfully; a disabled listener
leaves SSE as the compatibility path. Datagrams remain bounded disposable
hints and are dropped until a resource-authorized domain handler exists.
Managed Conversation launch treats a local Project path as a source locator,
not an execution-ready binding. The local API stores a pending binding and
wakes the assigned worker. Pending discovery includes runner-local bindings
whose execution record lives upstream. The worker verifies the current
assignment with that authority before preparing the checkout and releasing
start. Project selection records the existing user-managed Git checkout or
non-Git directory; an initialized Git Project may have an unborn branch.
The checkout driver also supports explicit Koed-owned linked worktree creation. It verifies the
canonical filesystem and VCS identity, persists the immutable execution
checkout, and only then releases the authority's blocked start command. Local
paths and Git administration never cross the authority boundary. Cleanup is a
separate authenticated request after execution becomes terminal and removes
only an unchanged, clean Koed-owned worktree and its exact branch.
Desktop composes the Project around the existing Conversation timeline
through strict main-process IPC. Recorded diffs and changed-file summaries come
from runner checkpoints. Rooted browse, read, search, and file mentions remain
queued runner work and settle from durable realtime revisions rather than UI
polling. Electron main owns the loopback-scoped file credential and terminal
WebSocket; renderer code receives only validated DTOs, inert diff/file text,
terminal frames, and opaque prompt-attachment references. General Conversation
revisions do not tear down an attached terminal.
Managed Conversation events carry a versioned execution, latest-command
sequence, and at most one changed runtime item. Desktop reduces those events
directly by execution generation and item revision. It reads the bounded
runtime snapshot only on initial attachment, authoritative stream recovery,
generation change, or an explicit runtime reset; ordinary streaming output
does not create a snapshot-fetch loop.
When a terminal emits a credential-free loopback HTTP(S) URL, the runner uses a
bounded event-driven verification sequence to prove the exact listener belongs
to that terminal's process tree before issuing a readiness request. A User may
also nominate a port for the same verified terminal. The API returns only an
opaque preview lifecycle record; Electron main obtains the verified URL through
a loopback-only `managed_preview` credential operation and loads it in an
ephemeral origin-restricted `WebContentsView`. Renderer code never receives the
URL or port. Stopping the terminal closes its previews, and an execution
checkout cannot enter cleanup while any managed terminal process remains
live. Local preview and source-control operations use the same current-assignment
resolver as terminals, including when only the runtime binding is stored locally.
Remote-operation suspension prevents managed proxy requests before upstream
credentials are resolved. Remote preview relay remains unavailable until its dedicated origin and
ticketed outbound-runner transport are implemented.
Source-control operations follow ADR 0038 and remain separate from file,
terminal, Conversation, and Team authority. The assigned runner binds one
verified remote, provider host, account, repository, execution generation, and
credential generation before any network action. Local credentials remain in
platform-secure storage or an explicitly selected delegated CLI/SSH provider;
hosted credentials use scoped provider applications and envelope-encrypted
custody. Renderer and AI Client code receive neither credential material nor a
generic Git, provider-CLI, or HTTP operation surface. Mutations are structured,
revision-bound, idempotent, and approval-gated.
Cross-Identity Sync uses a typed `queued_sync_handoff` route decision, durable
source outbox and target inbox processing, resumable encrypted upload sessions,
bounded chunks, and idempotent target apply. Its state model records logical
Memory identity, source and target replicas, sync relationships, cursors,
package state, and inbox/outbox entries independently from Share Grants.

For MCP Team recall, the incoming `Koed-Device` value is a Local-Edge Client
Credential created during enrollment and scoped to the selected backend plus
`team_workspace_read`. It is not the upstream device credential. The local edge
validates the local credential before opening secure storage for the separate
upstream credential. Personal API Tokens remain on Personal Memory routes and
cannot be promoted into Team authority from the requested operation body.

## Desktop Auth And Device Enrollment

Koed Desktop is the setup and inspection surface for local, private VPS, Team
Self-Hosted, and Koed-managed cloud targets. The retired Explorer-first design
is recorded as historical context in
[ADR 0008](adr/0008-explorer-first-auth-and-device-enrollment.md).

Local personal setup may keep app-provisioned API Tokens for AI-client
compatibility. Cloud and Team setup must guide the User through browser session
auth and, where supported, browser-mediated device enrollment. Browser sessions,
API Tokens, device credentials, upstream credentials, and WorkOS/AuthKit server
secrets are distinct credential classes. API Tokens stay personal-memory
credentials and do not carry Team authority. Device credentials identify an
enrolled local edge and upstream, but all Team Membership, Workspace Access,
Share Grant, lifecycle, and entitlement decisions remain request-time Koed
authorization checks.

Browser-mediated device enrollment uses local-edge routes, not API Tokens. The
local edge creates a short-lived enrollment challenge with
`POST /v1/local-edge/device-enrollments/challenges` and opens
`GET /device-enrollment/{challengeId}` on the Team Backend API origin. The API-
hosted page reviews the bounded context through
`GET /v1/local-edge/device-enrollments/challenges/{challengeId}` and can approve
or deny the challenge through
`POST /v1/local-edge/device-enrollments/challenges/{challengeId}/approval`;
approval binds a device credential to the User, upstream backend, device
instance, operation families, and server-side verifier material, while denial
consumes the challenge. For shared-secret credentials, the client submits a
fresh device secret over the browser-authenticated enrollment channel and the
server hashes it with server-side secret material before persistence. The older
direct redemption route `POST /v1/local-edge/device-enrollments/credentials`
remains available for headless/browser-mediated exchanges that already have
session auth. Server-side persistence stores only verifier hashes or public-key
material, never reusable device secrets. `GET
/v1/local-edge/device-credentials/status` accepts the `Koed-Device` credential
scheme for credential validation. Browser sessions can list and revoke any of
the User's enrolled credentials, while `DELETE
/v1/local-edge/device-credentials/current` lets a local edge revoke only its
currently authenticated credential during an explicit disconnect. Revoking a
device credential stops future device-credential authentication without
rotating local personal API Tokens. A local edge keeps its secure credential and
route state unchanged when remote revocation cannot be confirmed, so the User
can retry without leaving an untracked remote credential.

Step-up Action Grants follow the same deployment boundary. Desktop resolves
the backend-provided `/high-risk/browser-activations/{selector}` path against
the registered backend and opens it in the system browser. The API-hosted page
uses the authenticated `/v1/high-risk/browser-activations/{selector}` JSON
endpoint for review and the corresponding `/decision` endpoint for one explicit
approve or deny choice. Only a freshly authenticated matching User can decide;
API Tokens and device credentials cannot inspect or decide the activation.

Device credential metadata records created, updated, last-used, last-validated,
expiry, and revocation state. Audit events record credential creation and
revocation without verifier hashes, challenge hashes, public keys, reusable
secrets, or Team authority. Diagnostics may show credential existence, status,
and timestamps only. Detached Capture Hook child processes inherit local
capture configuration but scrub upstream/cloud/device credential environment
variables so MCP Server and Supported Capture Hook execution never receive
remote credential material directly.

## Team Entitlement And Access Suspension Gates

Team entitlement state is a request-time lifecycle gate on Team and Team
Workspace behavior. The current coarse states are `active`, `grace`,
`suspended`, and `revoked`. `active` and `grace` allow normal Shared Memory
views, sharing, ingestion, sync handoff, and Team admin flows. `suspended` and
`revoked` deny those Team operation families without deleting Users, Teams,
Workspaces, Share Grants, or retained Memory rows.

The gate is enforced alongside existing Team Membership, Workspace Access,
Workspace archive, and Share Grant checks; it does not replace them. Repository
authorization returns coarse gate status for later capability discovery and
billing integration, while public capability responses remain owned by the
capability-discovery work. Entitlement changes emit Team audit events with
previous/current status, reason, and denied operation families only; they must
not include Memory content, API Tokens, provider credentials, or billing
secrets.

Team billing seat state is stored separately from provider-specific billing
integration. Membership enablement, invite acceptance, and member disablement
reconcile billable seat counts transactionally and emit redacted Team audit
events. Generic member-management routes reject self-directed role/status
changes and must not remove the last enabled owner from the Team. Seat overage
records an explicit `over_limit` state and may move the Team into `grace` with
`seat_limit_exceeded`; reducing seats back within the configured limit restores
only that seat-caused grace state. External billing provider synchronization
remains a later integration on top of this durable seat lifecycle state.

## Grok Build Capture

The Local AI Runtime follows the separate CLI and Desktop grants. Each
Transcript Watcher checks its pending turns on startup, after a hook
signal and every 30 seconds. The headless runtime skips both watchers.

1. The watcher binds a completed request to the local API Token's User.
   The local API checks the installation, device, Conversation and Folder.
   It checks Capture Pause and the effective Capture Policy before the
   watcher reads a transcript range.
2. The watcher verifies any previous signed range and reads one completed
   turn. The API checks the range digest and native message evidence.
   It signs the source segment with the device key. A gap starts a new
   generation. Byte offsets remain absolute. Line numbers count retained
   records with one marker per gap.
3. The API reads back the segment, projects messages and supported tool records, and schedules
   further processing. It advances the live cursor only after these steps.
   After an interruption it can finish from the journal. Repeating a
   native turn reuses its existing items. Another turn with the same text
   has its own identity.

Only the local API exposes this operation. Grok Build has no general raw
message or transfer registration. New installations use the saved range for
[Historical Import](raw-ingestion-projection.md#grok-build-historical-import).
Onboarding waits for the User to confirm that range. If the User chooses
**New conversations only**, Koed waits until the runtime starts with a
history range. An explicit **Stop import** cancels that request.
The Local AI Runtime starts a separate coordinator for each permission.
It shares the batch scheduler with other AI Clients. Stopping the import
leaves the live watcher running. See [native observations](raw-ingestion-projection.md#grok-build-observations).

## Ingestion

Capture is provider-specific but follows one correctness boundary: each
Transcript Watcher reads its AI Client's source of truth, while Projection,
Personal Memory ownership, and Local AI Runtime supervision stay shared. Codex
uses `CODEX_HOME/sessions` and `codex-transcript-v1`; Claude uses its transcript
source and Claude adapter; Pi uses persistent session JSONL and
`pi-session-v1`. A client may be absent or unhealthy without changing core
health or another client's capture path.

1. The supervised Transcript Watcher combines recursive filesystem notification
   hints with bounded periodic rescans of its configured provider source roots.
   For Codex, the default roots are `CODEX_HOME/sessions` and
   `CODEX_HOME/archived_sessions`; path-delimited
   `MEMORY_CODEX_TRANSCRIPT_ROOTS` replaces it. Claude and Pi use their own
   provider-specific source roots. Notifications only reduce latency: missed
   notifications still converge through rescans.
2. Desktop onboarding records `historyPending` with each new connection in
   `state/ai-client-connections.json`. Live Capture can start immediately.
   Repair, restarting services and reopening setup preserve the hold. Existing
   connections continue under their current permissions.
   After the connection results, the User confirms the shared history range
   before choosing a Memory Model. Desktop verifies the running settings and
   runtime generation, then clears the pending flags under the connection lock.
   This preserves each live Capture boundary and any Antigravity refusal.
   The Local AI Runtime checks connections every ten seconds. It picks up
   confirmation even when the range stayed the same and services kept running.
   With **New conversations only**, live watchers continue without automatic
   Historical Import. Otherwise the following steps apply.
   The first successful bounded full discovery cycle establishes activation.
   The Local AI Runtime anchors each connected client’s lookback at discovery,
   freezes source frontiers and processes recent activity windows first. Each
   page admits up to 50 Conversations. Raw catch-up advances to the next page
   while earlier sources await downstream completion. The watcher and
   provider-neutral coordinator race safely through one artifact registration:
   journal start zero and one immutable complete-record live frontier. A file
   created after activation registers frontier zero and is live from its first
   complete record. Restart resumes post-frontier growth from
   `canonical_live`, never from independent `canonical_historical` parser state.
3. Before reading a page, the watcher validates file size and compares bounded
   SHA-256 first/last cursor-prefix sentinels. It reads only complete JSONL
   records within bounded file, entry, and byte limits. Partial trailing records
   hold the cursor; malformed complete records, truncation, and sentinel-covered
   prefix mutation fail visibly without advancing it. Mutations outside sentinel
   windows are intentionally not detected by this bounded check.
4. Provider lifecycle signals, when available, write only a content-free local
   wake hint. Codex emits `SessionStart`, `UserPromptSubmit`, `PostToolUse`,
   `Stop`, `SubagentStart`, and `SubagentStop`; Claude and Pi use their own
   lifecycle signals. Stop events additionally record the exact complete JSONL
   byte frontier under hashed source-routing identities. The watcher journals
   through that frontier and writes one idempotent, server-validated lifecycle
   control for the active turn before consuming newer bytes. Hooks never supply
   semantic content or provider item identity, and controls cannot render or
   embed. Missing signals may delay a fallback seal; duplicate, delayed, or
   reordered signals cannot seal a later frontier or create duplicate content.
   Each provider's transcript or session source remains content, identity, and
   chronology authority.
5. The watcher checks Capture Policy and Capture Pause before session creation
   and before every batch, then converts provider records with their explicit
   adapter version into canonical `conversation_items` plus immutable
   `conversation_item_observations`. The API authenticates the Personal API
   Token and persists each raw batch as Personal Memory. No Team Workspace,
   Share Grant, remote authority, or backend synthesis is introduced.
6. Exact provider identity controls canonicalization across live watcher,
   managed ingestion, and historical import. Replayed observations are
   idempotent, conflicting bytes fail, and a later live observation promotes
   work to live Projection priority without another canonical item or Memory
   Event. Cursor advancement occurs only after raw persistence and direct live
   Projection succeed.
7. Projection reads `projection_policy_rules` to decide which canonical
   provider item types become UI rows, tool events, Memory Events, embeddings,
   and LCM sources. Provider adapters retain Codex, Claude, and Pi source
   identity while applying one shared policy. The seeded policy projects user,
   agent, subagent, tool call/result, and reasoning summary items; context,
   telemetry, raw reasoning, lifecycle, and unknown items remain raw provenance
   only.
8. Projection derives Koed semantic rows: Captured Sessions, turns, messages,
   tool events, Memory Events, source links, and token usage where available.
   Agent work is bundled into semantic `agent_turn` Memory Events only when a
   seal condition is reached. When a commercial envelope provider is configured,
   raw `conversation_items`, projected message/tool payloads, projected
   Memory Event payloads, Memory Node text/source fields, embedding source
   text receive encrypted field companions with owner, visibility, source
   table, source column, provider, and key metadata when the deployment profile
   requires them. Memory Question query/answer/evidence/worker payloads always
   use encrypted field companions in every profile. In paid Koed-managed cloud, new raw
   conversation-item rows store redacted operational source fields; Projection
   hydrates the raw source companions inside the repository boundary before
   deriving semantic rows. New message, tool-event, Memory Event, Memory Node,
   embedding, and Memory Question rows also store redacted operational payloads,
   and repository read paths hydrate authorized graph, embedding, retrieval,
   LCM source content, and Memory Question payloads from encrypted companions
   after access checks. Memory Question history applies metadata filters and
   pagination before decrypting the bounded result page; it does not offer
   server-side text filtering or scan decrypted history for matches.
9. Projection persists an identifier-only processing outbox before raw rows are
   marked projected. API and Worker queue producers use deterministic job ids
   and acknowledge each outbox row only after its policy-eligible embedding and
   compaction jobs are admitted. Worker catch-up replays unacknowledged rows
   after queue failures or restart. Queue payloads hold only identifiers plus
   one work class: interactive Recall/Memory Questions, live Capture Projection,
   normal embedding/LCM, or historical import/backfill.
10. Direct API Projection selects only live rows. The Worker also selects live
    rows first. Historical rows have the durable
    `historical_import_backfill` Projection class and are selected only as one
    bounded batch when API readiness, queue, and Embedding Service probes are
    healthy and configured live/interactive pressure thresholds are clear.
    Physical row/payload-byte limits and runtime checks apply at completed-turn
    segment boundaries. A Postgres advisory lease permits one historical batch
    across Worker processes. It yields after each batch and reevaluates after
    restart.
11. The Worker independently derives missing embedding jobs and pending LCM
    compaction scopes from PostgreSQL. Deterministic queue identities make this
    reconciliation idempotent, so outbox admission failure, exhausted retries,
    or restart cannot permanently strand work or promote historical work into
    the normal class. Embedding reconciliation accepts only complete active
    chunk sets for current source version. LCM dispatch is bounded per owner and
    work class; compaction selects only Memory Events with the requested durable
    lineage. Created leaves and rollups persist that lineage, and derived node
    embeddings retain it.
12. Before each new raw historical batch, the Local AI Runtime calls
    authenticated local-only `GET /v1/historical-import-admission`. The API
    returns only `{ admitted, reason }` after applying the shared Worker
    admission policy to API/repository, queue, Embedding Service, usable
    current-model capacity profile, and live-pressure state. It does not expose
    content or paths, reuse Operator `/ops/status`, affect `/ready`, or ask the
    runtime to inspect the Embedding Service directly.
13. Local historical import state uses authenticated
    `/v1/historical-imports` and `/v1/historical-import-sources` routes. A
    strict local-only lookup resolves one owner-scoped source by Conversation
    Source Artifact identity. These
    routes exist only on developer/local-personal edges. Durable run/source
    records validate transitions and retain the immutable registration
    frontier, separate historical ranges and journal consumer cursor, stage
    counters, retry/failure timestamps, and immutable detected Project
    provenance. Raw source paths remain local process state and are never
    persisted or returned. New sources can be registered only while a run is
    active or paused; completed, failed, and skipped runs reject registration
    transactionally.
14. Before source eligibility/queueing and every import batch, API resolves
    owning User's effective Capture Policy and Capture Pause. Disabled, ask,
    paused, or non-personal results fail closed. Policy mutation is serialized
    against batch persistence. Batch writes use the same
    `codex-transcript-v1` journal consumer and `conversation_items` path as live
    capture.
    The boundary accepts canonical response-item identity, immutable observation
    fields, observation-only records, and raw-only classifications without
    rewriting them; raw persistence, counters, and checkpoint advancement
    commit atomically. Offset/prefix-hash
    retries distinguish exact replay from sentinel-covered mutation, rotation, or truncation.
    Pre-frontier records are historical; post-frontier/downtime-recovery records
    are live. No Team,
    Workspace Access, or Share Grant mutation occurs.
    A batch may name a journal range instead of carrying records, when a
    transcript record is too large to send. API checks Capture Policy and
    the registration frontier before it reads the stored segment, then commits
    the record through the same batch transaction. The Local AI Runtime resumes
    from the committed checkpoint and parser state in the response.
15. Worker consumes queued jobs from Redis/BullMQ or `local_work_queue`.
    Both backends use lower-number-first priority and FIFO as the current
    within-class tie-breaker, so
    live capture runs ahead of queued historical embedding/LCM work. Schema
    upgrades assign existing local jobs normal priority. Before BullMQ workers
    start, Koed assigns same normal priority to legacy waiting, paused, and
    delayed jobs that have no stored priority. Aging, token-cost fairness,
    per-User/tenant shares, reserved interactive capacity, and dynamic dispatch
    priority are deferred to KOE-355.
16. Worker embeds Memory Events by calling Embedding Service and atomically
    replaces source's complete embedding chunk set.
17. Worker schedules compaction, creating or updating LCM Placeholder Memory
    Nodes from Memory Events and child nodes, then queues Memory Node embedding.
    In paid Koed-managed cloud, placeholder summaries, body text, source item
    JSON, completed LCM summaries, and structured LCM summary JSON are stored as
    redacted Memory Node fields with encrypted companions.
18. Pending LCM placeholders remain available as degraded evidence until local
    LCM summaries are submitted. Desktop uses the existing historical source
    status to report indexed Conversations separately from pending LCM Summaries.
    Once the selection is indexed or skipped, pending summaries no longer keep
    Home on the history-preparation screen. This does not change when a
    historical import run is marked complete.

## Managed Conversation threads

For a Managed Conversation thread, local `koed-server` owns persistent work for
the selected Codex, Claude Code, or Pi AI Client instance. Before starting, provider
adapter verifies installed client compatibility. Stable item lifecycle events
are persisted immediately as source observations of canonical Conversation
items; completed item payloads are preferred over started snapshots. Provider
source time and Koed observation time remain separate.

### Verified managed terminal Projection

Live managed output may precede native item identity. Desktop displays those
updates by runtime item identity and retires them after the prompt completes.
Runtime snapshots and realtime command updates include the exact client User
message ID, so completed Claude and Pi prompts clear their optimistic copy
without relying on matching text or Codex-specific item IDs.

Managed Conversation items remain held for semantic Projection until native
terminal evidence is verified. Codex retains its transcript reconciliation
check. After Claude or Pi capture drains the completed source frontier, the
runner asks the local API to release the journal boundary. The API authenticates
the owner, reads the retained source segments in contiguous order, verifies their
digests, and parses the native completion records independently of runtime or
Capture Hook completion claims.

Claude completion requires a native assistant stop reason (`end_turn`,
`stop_sequence`, or `max_tokens`). Pi completion requires a terminal assistant
stop reason and a connected parent-entry chain back to a User message. An
unfinished tool call, disconnected branch, partial JSONL record, or unfinished
latest turn cannot release the hold. Pi preserves the existing canonical
parent-entry identities when matching captured items.

Release is restricted to the verified source identities and exact captured
content blocks and adapter-derived text in both the canonical item and its
observation. Encrypted payloads are authorized before decryption and checked
against the same source evidence. A mismatch rolls back the release.
The transaction rechecks the source artifact owner, session, generation, and
lifecycle after source reads. Claude's content-free completion control is
released only when its frontier falls after the matching native terminal and
before the next User turn. Pi retains the native record on the final content
block; ingestion derives the semantic completion signal from that record, and
release checks the record against the journal. Projection orders completion
after the preceding content and seals the assistant Memory. Released items use normal Projection and
embedding work; repeat capture can retry a failed release.

The local-only `POST /v1/memory/conversation-items/release-journal` request
contains a Captured Session ID, artifact ID, and byte frontier, never a
caller-supplied verification result. Verification currently requires a journal
beginning at byte zero and bounds each request to 64 MiB. Unsupported or
incomplete evidence fails closed with the items held.

### Codex app-server transport

Codex uses persistent app-server stdio. Adapter verifies installed binary's
generated protocol schema before start.

### Claude Code Agent SDK transport

Claude Code uses its Agent SDK transport and provider-specific transcript
frontier. Worker persists same canonical Conversation items and applies same
terminal evidence, ownership, and no-fallback rules as Codex.

Desktop first requests redacted launch options from its local edge. Those
options contain current AI Client instance labels, model and reasoning choices,
exactly supported permission modes, and the current runner identity, but no
executable paths or account details. The local edge validates the User's
selection against its current capability snapshot. The authority then stores
the AI Client driver and instance, model, reasoning effort, permission mode,
and runner kind as immutable execution configuration. The selected runner
resolves the same instance and native permission mapping again before create or
resume. Resume failure never falls through to a new provider thread.

After the API durably accepts a start command, Desktop opens its Conversation
surface without waiting for Codex app-server startup. The accepted execution id
is the provisional UI and command identity until the runner publishes the
canonical Captured Session and provider thread identities. Desktop can accept a
draft immediately and can enqueue its first prompt against that execution while
it remains `starting`. Repository command claiming permits only the earliest
non-terminal command for an execution generation, so the prompt cannot reach
the provider until startup has completed and a fresh claim contains the bound
canonical identities. Realtime events replace the provisional identity; no
renderer polling loop drives this transition.

The runner captures a content baseline before each managed prompt and a
terminal checkpoint after its durable provider turn. Capture uses one temporary
index and bounded Git batch plumbing, so child-process count does not grow with
Project file count. Provider startup and optimistic Conversation rendering do
not wait on terminal capture; mutating prompt dispatch remains fenced until its
baseline is durable.

Unsent prompt text remains Desktop presentation state. Desktop main stores it
through platform secure storage under a hash of authenticated User, backend,
Project, Captured Session, and provider thread. It is not replicated, ingested,
or projected and is deleted only after durable prompt-command acceptance.

Koed assigns each managed prompt a `clientUserMessageId`, which is the exact
shared user-item identity in app-server and JSONL. Role-user response records
without that id are retained as raw-only context because Codex uses that shape
for injected setup data as well as rendered prompt copies.

Managed canonical rows are held outside the worker backlog. At turn completion,
Koed first reconciles the persisted JSONL rollout. JSONL records attach to the
same canonical keys, provide transcript-only context and chronology, and
recover missed lifecycle notifications. Only after that pass and terminal
verification from a persisted `task_complete` or `turn_aborted` record does the
API release the full turn for Projection. If another transcript reader persists
the exact terminal record first, or the managed runner exits before release,
the Projection worker promotes that turn from the same durable evidence before
processing it. Projection orders the terminal control after
all non-control items in the same turn and orders tool calls before their
results even when source times or source sequence spaces differ. A restarted
coordinator reuses the selected AI Client instance's existing Codex home and
atomic transcript checkpoint, resumes by provider thread id, verifies the rollout path,
revalidates the existing Captured Session, and runs the same reconciliation.
The common Projection, embedding, LCM, encryption, retention, and sync paths
receive only canonical rows and do not know whether app-server or JSONL was the
first observation.

When app-server reports a child `thread/started`, Koed creates a linked child
Captured Session and reconciles that child's rollout independently. Parent and
child turns use the same terminal-evidence requirement and remain distinct
through Projection and downstream memory.

Threads started outside Koed are captured from transcript growth; Supported
Capture Hook signals only reduce watcher latency.

Commercial/private VPS/Team deployments can run encrypted-field backfill over
existing human-readable Memory and evidence columns. Backfill is whitelist-based
per source table/column, skips already-encrypted fields, records resumable
cursors and counts, and fails closed when the configured envelope provider or
key cannot encrypt the next field. The provider boundary supports
`local_test_key` for local/operator-managed use and KMS-backed modes
(`managed_kms`, `byok`, or `cmek`) for paid Koed-managed cloud. Paid cloud must
delegate DEK wrap/unwrap to KMS and may rewrap DEKs to the current key version
without rewriting payload bytes by running `pnpm hosted:encryption-rewrap` in
bounded batches. `operator_kms` is reserved until a real
operator KMS adapter exists. BYOK and CMEK use the same KMS provider path with
customer-controlled key references; if that key access is revoked, suspended,
unreachable, or denied, decrypt-dependent recall, evidence, export, support,
sync, backup, and restore paths fail closed for affected payloads.
Decrypted values must not be written to queue payloads, audit metadata, status
responses, logs, or diagnostics.

Raw-ingestion validation treats tool names as bounded source-protocol
identifiers rather than classification tokens. In particular, a tool name may
begin with an underscore and is preserved exactly for Projection and rendering.
Other provider IDs, hashes, and classification fields retain their separate
schemas. A rejected batch does not advance the Transcript Watcher's durable
cursor, so corrected validation or source data is replayed without skipping
later records.

```mermaid
sequenceDiagram
  participant Client as AI Client
  participant Transcript as Codex Transcript JSONL
  participant Watcher as Transcript Watcher
  participant Hook as Capture Hook
  participant API as API
  participant DB as Database
  participant Worker as Worker
  participant Embed as Embedding Service

  Client->>Transcript: Append transcript records
  Hook-->>Watcher: Content-free wake hint
  Watcher->>API: Read durable frontier and live cursor
  API->>DB: Resolve owner-scoped source state
  Watcher->>Transcript: Compare prefix sentinels and parse bounded complete records
  Watcher->>API: Capture Policy/Pause check and raw conversation_items
  API->>DB: Persist or reconcile transcript rows idempotently
  Watcher->>API: Advance independent durable live cursor
  API->>DB: Compare-and-swap live cursor
  Worker->>DB: Catch up pending raw rows
  Worker->>DB: Read projection_policy_rules
  Worker->>DB: Project sessions, turns, messages, Memory Events
  Worker->>Embed: Embed Memory Event text
  Embed-->>Worker: Vectors
  Worker->>DB: Store embeddings and LCM placeholders
```

## Team Workspace Access Foundation

The Team SaaS storage foundation keeps Memory ownership separate from
Team Workspace visibility. Team membership identifies whether a User can manage
team-level settings, while a Team Workspace access grant controls whether that
User can recall from, share into, or manage a specific Team Workspace.

1. Team creation atomically stores the Team, owner membership, exactly one
   default Workspace, and exactly one structural `#general` channel. Retrying
   the same idempotency key returns that completed Team without creating more
   default records.
2. A User with enabled owner/admin membership may create another Team
   Workspace. Workspace creation always stores one structural `#general`; there
   is no caller-controlled omission option.
3. The API stores each `team_workspaces` row, creator self-grant with `write`
   access, and structural `#general` in one transaction.
4. Workspace access checks resolve enabled membership and the Workspace grant at
   request time. A missing grant is treated as `disabled`.
5. Recall and share decisions use the resolved Workspace grant: `read` can
   recall, `write` can recall and create shares, and `disabled` can do neither.
6. Workspace grant management requires both enabled owner/admin membership and a
   `write` grant on that Team Workspace, so Workspace-level downgrades take
   effect without rotating credentials.

```mermaid
sequenceDiagram
  participant User as User
  participant API as API
  participant DB as Database

  User->>API: Create Team or Team Workspace
  API->>DB: Atomic Team/Workspace, access, and #general writes
  User->>API: Recall, share, or manage Workspace
  API->>DB: Resolve membership and Workspace grant
  DB-->>API: Request-time access profile
```

## Team Audit Log

Team audit events record Team and Workspace control-plane changes without
copying or re-owning Memory. The audit surface is manager-only and scoped by
Team id stored in audit metadata, so Team managers can inspect Team changes
without gaining direct access to unrelated personal records.

1. Team creation writes an audit event with `metadata.teamId` set to the new
   Team id.
2. Team Workspace creation writes an audit event after the Workspace row and
   creator access grant are persisted.
3. Workspace Access create, update, and removal flows write audit events after
   the access mutation is stored.
4. A User requests `GET /v1/teams/:teamId/audit-events`.
5. The API authenticates the User session, resolves Team Membership, and allows
   the listing only for enabled Team managers.
6. The repository lists audit rows whose `metadata.teamId` matches the
   requested Team id, optionally filtered by action and limit.
7. The API returns audit records without exposing sensitive invite or password
   fields in metadata.

```mermaid
sequenceDiagram
  participant User as User
  participant API as API
  participant DB as Database

  User->>API: Create Team, Workspace, or Workspace Access change
  API->>DB: Persist mutation
  API->>DB: Insert audit event with metadata.teamId
  User->>API: GET Team audit events
  API->>DB: Resolve enabled manager membership
  API->>DB: List audit events by metadata.teamId
  DB-->>API: Team-scoped audit rows
  API-->>User: Audit events
```

## LCM Summarisation

1. Projection and compaction create LCM Placeholder Memory Nodes from
   token-bounded Memory Event spans or lower-level Memory Nodes.
2. The Local AI Runtime starts the LCM Summary Service on a timer and can also
   nudge it after capture.
3. The LCM Summary Service asks the API for pending session titles and pending
   LCM summaries. A work signal received during an active run is retained. When
   a complete batch is submitted, the service schedules a prompt follow-up
   batch because those summaries may have made a parent rollup eligible; an
   empty or partial batch returns to the ordinary background interval.
4. The API returns LCM nodes plus ordered source items and marks the work as
   local-only; the backend does not call an LLM for LCM summaries. If the node
   is encrypted at rest, the repository hydrates source items and child
   summaries only after the caller has passed the visibility boundary.
5. The local LCM worker builds token-bounded prompts from exact source items or
   child summaries. The prompt requires secret-like literal redaction and, when
   ordered source items or child summaries conflict, prefers later items while
   preserving older conflicts only as superseded context. `@koed-labs/core` owns the
   `lcm-semantic-summary-v1` schema and parser shared by the DB, MCP Server, and
   evaluation suites. LCM summaries use a JSON envelope containing a title,
   one canonical `summary_text`, and a bounded `lexical_anchors` list selected
   by the LLM.
   That text contains every parent-relevant semantic fact: leaves describe each
   distinct topic briefly, while rollups compress complete child summary
   envelopes into broader themes. Detailed commands, logs, filenames,
   identifiers, provenance, and intermediate steps remain in child summaries
   and source Memory Events for drill-down unless a detail is needed to
   understand, distinguish, or retrieve the topic. Completed child payloads
   must match the current semantic-summary contract; this alpha contract is
   replaced in place and fresh/reset data is assumed. Only a legitimate
   pending child without completed structured output is wrapped as a
   deterministic placeholder for parent summarisation.
   For leaves, every proposed lexical anchor must be an exact, contiguous,
   case-sensitive substring of the exact source payload supplied to the LLM.
   For rollups and token-bounded reductions, the supplied child or shard JSON
   includes its already validated anchors, while grounding checks use the
   actual child `summary_text` and validated anchor values before JSON escaping.
   Quotes, backslashes, and newlines therefore retain their original values
   instead of being validated against serialized escape sequences.
   Koed exact-deduplicates anchors and enforces count and length limits, but
   measures anchor length in Unicode code points rather than UTF-16 code units.
   It
   does not extract or classify anchors with regexes or scripts. Rejections are
   reported to the LLM for one repair attempt. A partial repair retains the
   valid summary and valid grounded anchors and drops anything still invalid.
   Other unsupported worker output fails at the worker boundary.
6. Before invoking the selected AI Client, the LCM Summary Service acquires a
   durable claim bound to the input revision and complete LCM compatibility
   contract. In a Personal Device Group, relay authority also binds the
   claimant device and a monotonic generation. The worker renews both leases
   during synthesis; loss of either lease aborts submission.
7. The LCM worker runs the selected AI Client instance through its
   provider-specific transport. Codex uses app-server mode; Claude uses the
   pinned Agent SDK and confirmed local Claude Code executable; Pi uses
   isolated strict-LF RPC with no persistent session or user/project
   resources. The worker parses the returned structured LCM Summary.
8. Available provider workflow telemetry is persisted as raw-only conversation
   items where supported, and provider token usage is recorded for attribution.
9. The LCM worker submits the completed LCM Summary to
   `POST /v1/memory/lcm/summaries/{nodeId}`. The API requires the shared
   semantic-summary schema, matching schema-version metadata, and canonical
   `summaryText` consistent with structured `summary_text`. After authenticating
   the caller and hydrating the visible node sources, the API independently
   enforces that every submitted lexical anchor is an exact, contiguous,
   case-sensitive substring of a supplied source payload. Worker-side repair is
   therefore not the trust boundary for anchor grounding.
10. The API updates the Memory Node summary fields and enqueues Memory Node
    embedding. In paid Koed-managed cloud, the stored summary/body/structured
    JSON fields remain redacted and the submitted LCM Summary, including its
    lexical anchors, is written to encrypted companions. If a completed child
    summary or its lexical anchors change, the same transaction requeues every
    completed ancestor rollup transitively and invalidates their embeddings so
    no completed ancestor remains current against stale child input.
11. The Worker embeds the updated Memory Node so retrieval can use the
    completed summary. Validated anchors are appended in a separate
    `Lexical anchors:` section of the embedding input. The embedding source hash
    includes both this composition epoch and the Memory Node summary revision.
    Embedding writes compare-and-set that revision while holding a database row
    lock, so an in-flight vector for an older summary-plus-anchor composition
    cannot become current after regeneration.

LCM prompt versions are forward-only. A new prompt version applies to newly
created placeholders and nodes that are naturally invalidated and rebuilt; it
does not automatically regenerate already completed summaries.
`lcm-semantic-summary-v1` is the release-V1 semantic payload shape for this
alpha product; it is intentionally not renamed when the pre-release shape is
replaced. Generation compatibility is recorded separately in
`summary_model`, `summary_prompt_version`, and
`summary_structured_schema_version`; embedding compatibility is recorded by
the embedding model/version fields plus the composition epoch and summary
revision in `source_hash`. Existing local data whose completed structured JSON
does not match release V1 must be reset or explicitly regenerated. Koed does
not reinterpret or migrate an incompatible completed payload at read time.

```mermaid
sequenceDiagram
  participant DB as Database
  participant Runtime as Local AI Runtime
  participant API as API
  participant Client as Selected AI Client
  participant Worker as Worker
  participant Embed as Embedding Service

  DB-->>API: Pending LCM Placeholder nodes
  Runtime->>API: GET pending LCM summaries
  API-->>Runtime: Nodes and source items
  Runtime->>Client: Local LCM summary prompt through selected transport
  Client-->>Runtime: Structured LCM Summary
  Runtime->>API: Persist available telemetry and token usage
  Runtime->>API: POST completed LCM Summary
  API->>DB: Update Memory Node summary
  API->>Worker: Enqueue Memory Node embedding
  Worker->>Embed: Embed completed summary
  Worker->>DB: Store Memory Node embedding
```

## Team Sharing

Team-shared Memory remains user-owned. Sharing is represented by a Share Grant
from a user-owned memory source to one Team and one Workspace. The first
implemented source type is a Captured Session. A Workspace is the stable shared
ID for memories; Project context such as local repo, filepath, ref, branch, or
cwd is used only to resolve or display a Workspace.

1. The User selects a user-owned memory source, Team, Workspace, and expansion
   level. In the first implementation the source is a Captured Session.
2. The API authenticates the browser session as the owning User.
3. The API verifies Team Membership and Workspace Access for the User.
4. The API creates or revokes the Share Grant and writes an audit event.
   Captured Session grants are managed through browser-session Team Workspace
   routes; API Tokens remain personal-memory credentials and cannot create,
   list, or revoke Team Share Grants. Team creation atomically establishes the
   initial Team retention policy. Share Grant revocation removes access and
   atomically creates the immutable grant-scoped retention decision, purge job,
   and artifact inventory; later purge remains a separate Worker operation.
5. Shared Memory list, timeline, detail, realtime, semantic search, answer
   evidence, and candidate expansion use the exact active grant-scoped
   representation plus independent lifecycle gates for Access Suspension,
   Workspace archive state, membership state, and Workspace Access. Generic
   graph and export do not inherit Share Grant authority.
6. Materialization inserts pending plaintext-free semantic item metadata. The
   Worker reconciles it asynchronously: all grant, consent, policy,
   representation, replica, sync, Team, and Workspace metadata joins complete
   before it decrypts one precise already-redacted representation item for the
   Embedding Service. Search applies the same joins before candidate decrypt;
   exact hints are checked only over those semantic candidates. Replacement,
   revocation, or policy invalidation deletes the derived vector rows.
7. Personal deletion removes memory from the owner's Personal Memory recall
   surface through `personal_deleted_at` lifecycle markers. It is not the same
   as global invalidation and does not revoke an active Team / Workspace Share
   Grant in the first version.
8. If local Project metadata is supplied during recall, Koed may use an exact
   Project root or device-local Project id from an explicit Project-to-Workspace
   link. Worktrees keep separate local ids and share only a salted local Git
   common-directory signal. Current and historical remote aliases are
   non-authoritative matching evidence for future trusted personal-device
   association; they cannot select or authorize a Workspace.
9. Archived search is an explicit mode, not the default active recall path. It
   may include retained Workspaces only when the caller and retention policy
   allow it. Access-suspended Team data belongs to a separate admin, legal, or
   Operator mode, not ordinary archived search.
10. A retained Team session Share Grant keeps references to the owning User and
    Captured Session nullable rather than cascading. User account deletion is
    represented by a User tombstone, and retained Team knowledge remains tied to
    the Team and Workspace retention record for audit, restore, and future
    authorized Team recall.
11. Team-visible derived memory is built only from source items inside the
    authorized Team and Workspace boundary. Private personal summaries, graph
    edges, embeddings, or rollups cannot become Team-visible by label change
    when they include unrelated private source material.
12. Creating a Captured Session Share Grant is idempotent for an active
    session / Workspace pair, so repeated client submissions return the
    existing active grant instead of creating duplicate Team visibility.
13. Listing grants requires current Workspace recall access. Creating grants
    requires current Workspace share access and ownership of the Captured
    Session. Revocation is allowed by a current Workspace sharer or by the
    original source owner, preserving a User-controlled privacy exit even if
    their Workspace grant later changes.
14. Exact Conversation source bytes remain owner-private unless the owner adds
    a separate Conversation Source Access grant to the active Captured Session
    Share Grant. Semantic expansion level never implies source access.
15. Snapshot source access pins one verified artifact frontier. Continuous
    source access follows verified generations for the same logical source and
    publishes metadata-only SSE wake events; each manifest and segment read is
    independently reauthorized.
16. A Team member may request a bounded fork snapshot ending at a completed
    turn boundary through a fresh browser session. The export does not mutate
    the owner's Conversation or create a Koed-side Conversation automatically.

Team chat is a separate collaboration path even when Desktop presents it beside
Team-shared Captured Sessions. Team Chat Messages use dedicated encrypted tables
and durable content-safe outbox events; they do not enter raw ingestion,
Projection, LCM, embedding, or recall. Collaboration storage selects the
Personal provider for Personal threads and the distinct Team Memory provider
for Team threads. Local-edge Team chat uses separately scoped
`team_chat_read` and `team_chat_write` device operations and the same
request-time Team Membership, Workspace Access, lifecycle, and entitlement
boundaries. See [Team Collaboration Architecture](team-collaboration.md).

## Cross-Identity Sync And Offload

Cross-Identity Sync covers cases where the same logical memory lifespan must be
available across identities or deployments, such as a personal Koed identity
and a Team-side personal identity. It is not a fork or import. A policy-aware
synced replica may exist for availability, indexing, and Team recall, but the
product treats it as the same logical memory lifespan until an explicit
Fork/Import operation is introduced.

1. The source identity authorizes sync of a memory source to a target identity
   or deployment.
2. The target side stores enough synced source material, provenance, and sync
   state to support recall even when the source device is temporarily offline.
3. Team sharing from the target identity still requires a Share Grant and the
   caller's current Team Membership and Workspace Access.
4. Sync revocation stops future propagation. Data already made Team-visible is
   then governed by the target Team, Workspace, Share Grant, and retention
   policy.
5. Fork/Import remains a separate future operation for intentionally creating a
   new, independently evolving memory lifespan.
6. Offload moves storage or processing to a hosted Koed service; it does not by
   itself grant Team visibility or create a fork.
7. Durable sync/offload state is stored separately from Share Grants. The
   schema distinguishes the logical memory lifespan from physical deployment
   replicas, records Captured Session as the first supported V1 source
   boundary, stores policy/consent/cursor manifests, and uses idempotency keys
   on relationships, upload sessions, chunks, and inbox/outbox entries.
8. Retrying sync package creation, chunk upload, or queue insertion must resume
   the same records rather than creating another logical memory or fork.
9. Sync/offload upload sessions must store a redacted encrypted package
   manifest. Payload bytes live only in the encrypted package envelope or in
   encrypted object storage; package manifests, queue metadata, logs, and
   status surfaces must not contain raw Memory, source payloads, credentials,
   raw DEKs, wrapped DEK ciphertext, or plaintext-equivalent vectors.
   Upload-session creation validates the exact object class, protocol format
   and version, package digest, recipient key ID and version, and bounded record
   count before accepting bytes; incomplete, unknown, unsafe, or out-of-bounds
   manifest fields fail closed.
10. In the implemented Captured Session path, a local-personal source writes a
    durable coalesced outbox signal when canonical Memory changes or a local
    AI-client-created, session-bound LCM Summary snapshot changes. It packages
    only Events after the acknowledged source cursor plus, when changed, one
    complete authoritative summary snapshot, and encrypts each bounded chunk to
    the target deployment's active recipient key.
11. A private VPS, Team Self-Hosted, or Koed-managed cloud target verifies the
    encrypted upload and queues durable inbox processing. Authorization,
    deployment identity, target User, policy, consent, version, size, ordering,
    hash, and replay checks run before content is decrypted or made visible.
12. Target apply is atomic and idempotent. The target preserves canonical
    provenance and timestamps, reconstructs synchronized summary nodes as
    owner-private encrypted target records, then uses its existing embedding,
    indexing, evidence, graph, and invalidation paths. Exact summary content,
    model, prompt, schema, algorithm, and provenance cross the encrypted sync
    boundary; source vectors and source-local node identities do not. The target
    does not run LCM compaction or summary synthesis over synchronized replica
    Events.
13. Processing and partially available replicas are excluded from Recall. A
    target replica becomes recallable only after target processing reaches the
    package cursor and marks it ready. An overdue `stale_after` deadline removes
    it from Recall until a later successful sync makes it ready again.
    The source does not acknowledge the package cursor while the target remains
    in processing; it polls durable target state without spending transport
    retry attempts and becomes ready only after target completion.
    Summary representation readiness additionally requires acknowledgment of
    the exact source snapshot revision. Revision replacement invalidates prior
    target nodes and embeddings, an authoritative empty snapshot removes them,
    and event-only packages do not alter the last acknowledged summary snapshot.
    `hasSynchronizedRevision` records that at least one target revision completed
    and therefore may remain true during later processing or after relationship
    revocation; `syncState` is the current transfer/freshness state.
    When the source acknowledgement changes the relationship from `processing`
    to `ready`, that transaction also appends one durable, content-free
    `personal_memory_changed` collaboration outbox event and issues its Postgres
    wake-up notification. Personal realtime replay binds the event to the exact
    owner and Captured Session, materializes the current authorized
    `PersonalMemoryEntry`, and delivers `personal_memory_upserted` through the
    normal renderer acknowledgement queue. The outbox remains the recovery
    source when a notification is missed; no Personal Memory polling or display
    content in the outbox is used.
14. Sync revocation stops future transfer but leaves existing Share Grant and
    retention semantics independent. Share Grant revocation removes Team
    visibility without deleting the synchronized target replica.
15. Multiple enrolled devices may map to the same User and create their own
    sync relationships. Re-verification may rotate the recorded proof for the
    same local/external principal mapping, but every relationship remains bound
    to the exact device credential that created it. V1 does not replicate one
    device's local Personal Memory database onto another device; authorized
    devices recall the hosted replica, while any future pull protocol must
    define cursor, conflict, deletion, key, retention, and offline behavior.

## Personal Device Sync V1

Personal Device Sync is not Directed Hosted Cross-Identity Sync; both remain
Cross-Identity Sync umbrella specializations. PDS V1 now exposes browser-session
Personal Device Group authority routes only: challenge, genesis, membership
transition, signed key-bundle ACK, scoped group/status/key-bundle/certificate
retrieval, policy, and opaque Remote Account Link proof submission. A membership
transition advances log head but leaves its epoch pending. Every active
post-transition device must submit its signed ACK, bound to bundle, recipient
KEM key commitment, and epoch, before authority activates epoch or issues
membership certificates. Invalid, stale, missing, or revoked-device ACKs never
activate an epoch. Relay authenticates each request with active membership
certificate and Ed25519 proof, validates signed transport metadata/current
recipient snapshot, stores only encrypted package bytes, verifies complete
chunk/digest commit without decrypting, delivers mailbox chunks, validates
signed package ACKs, and tracks independent recipient/origin high-water cursors.
All-recipient ACK cleanup waits seven days; unacked package retention expires
after thirty days; finalized post-acceptance revocation can waive only its
snapshot recipient. Before every package accept, restore, materialization, or
re-serve, device fetches current Authority lifecycle/floor state and rejects a
matching opaque logical-memory/floor pair regardless of package origin sequence
or delivery order. Tombstone apply disables source packages and converged
replicas, invalidates derived Memory/embeddings/graph/evidence, excludes Recall,
then sends a signed tombstone ACK. Snapshot quorum plus thirty days retains
signed tombstone ledger records; opaque floors survive normal relay cleanup for
group lifetime. Conflict records name exact observed closure hashes and either
select one closure or mark candidates intentionally distinct; no latest-clock or
silent merge exists. Materialization stays device-local.

KOE-351 adds local materialization foundation: browser-authenticated close seals
one eligible future Captured Session after Personal Sync Policy activation;
association alone never publishes. Source raw items are sanitized, closure-bound,
and retained only as an application-envelope-encrypted PDS package. Receiver
claims inbox work with leases, verifies/decrypts only inside secure worker,
then materializes read-only raw source before compatible portable artifact
import or fallback local Projection, embedding, and LCM dispatch. Equal source
fingerprint/closure converges observations;
different closure quarantines every synchronized representation before Projection
or Recall. PDS data-plane tables remain separate from directed sync tables.

PDS protocol is [Personal Device Sync Protocol V1](personal-device-sync-protocol.md).
Same-network Desktop enrollment is a narrow transport over these existing
primitives, not another membership protocol. The active Desktop creates a
ten-minute one-use invitation and listens on a configurable private IPv4 port.
The joining Desktop retrieves the invitation, submits its signed request, and
uses only allowlisted enrollment control routes through AES-256-GCM envelopes
derived from the invitation fragment. The active Desktop uses its loopback-only
scoped Desktop credential to reach its local Authority, displays the joining
device and comparison code, and requires explicit approval. Its approval IPC
remains pending without polling until the joining device activates the new
epoch. The Authority-hosting gateway then invalidates the invitation. Every
enrolled Desktop may keep a package receive path available and advertise a
short-lived signed route through the Authority/Relay; the unchanged encrypted
package falls back to the durable relay unless every intended recipient returns
a verified materialization acknowledgement. PDS private keys, runtime secrets,
browser sessions, and Desktop credentials never enter renderer IPC.

Any future eligible closed Captured Session sequence remains separate: source
seals contiguous raw closure; origin signs JCS source manifest; source encrypts
package and recipient CEK envelopes; relay stores encrypted chunks; every active
device verifies membership/log, signatures, hashes, and AEAD before local
materialization. A receiver imports separately signed compatible portable
Memory Event, embedding, and LCM node artifacts when available, otherwise it
rebuilds them locally. Semantic work uses stable logical identities, exact
compatibility contracts, signed bounded capability advertisements, and fenced
claims; physical queue leases remain local. Local indexes, queues, credentials,
and runtime state never replicate. Team-owned collaboration data remains Team
backend governed. PDS must not use Cross-Identity Sync's RSA recipient-envelope
or target-processing path.

## Future Memory Inbox

Memory Inbox is a future ingestion surface for external Content Objects such as
files, URLs, repository references, meeting notes, or other uploaded material.
It is not part of the first Team memory core, but Team architecture reserves
room for it so external knowledge can use the same flat ownership and
grant-based visibility model.

1. A Content Object is identified and checked against Content Inventory before
   ingestion so duplicate uploads can reuse the existing object where policy
   allows.
2. Ingestion jobs transform approved Content Objects into memory with
   provenance, processing state, and quota/entitlement metadata.
3. Related Content Objects may be grouped into a Knowledge Collection.
4. A Knowledge Collection can be granted to multiple authorized groups without
   re-ingesting the same underlying Content Objects.
5. Recall treats Memory Inbox outputs like any other source class: candidates
   must pass authorization, lifecycle, and provenance checks before ranking,
   expansion, summarization, graph traversal, or export.
6. Future Content Object payloads, support bundles, and export packages must
   use the shared encrypted package helper so manifests remain redacted and
   payload decrypts fail closed when the deployment key provider is unavailable.

## Retrieval

1. The AI Client calls the MCP Server's `memory_answer` tool with a query,
   Retrieval Scope, Search Domain, and optional bounded retrieval hints.
2. The MCP adapter forwards the validated call to the Local AI Runtime. The
   runtime runs a scripted first pass through the same authorized Recall API
   used by worker follow-up calls. A global Personal question without hints
   uses one hydrated search across all stages. A question with hints uses the
   concurrent scan and routed search path. The first pass gathers initial
   semantic evidence without an additional LLM planning call. Interactive
   query and Note embeddings take priority over background capture embedding.
   A single interactive input that fits in one chunk keeps its scheduler slot
   through tokenization and model inference.
   Background embedding uses bounded requests so it releases the model between
   segments. Team recall first receives a server-issued, signed run boundary
   containing the exact admitted Share Grant set and authority-row versions.
   The MCP Server forwards it on every later search and expansion; the model
   cannot alter it.
3. The Local AI Runtime starts a memory-answer worker through the selected AI
   Client. Codex uses app-server mode; Claude uses pinned Agent SDK and
   confirmed local Claude Code executable; Pi uses isolated strict-LF RPC and
   schema-constrained terminating tool. Worker receives original
   question, fixed effective boundary, caller hints, first-pass
   diagnostics, and initial evidence. The worker is given only Koed dynamic RAG
   tools: `scan`, `search`, and `expand`. Personal Project search uses Captured
   Sessions' effective
   organizational assignment: a User override, then automatic detection, then
   `Unassigned`. Session search requires a captured-session id; global search
   still only searches Personal Memory visible through the selected Retrieval
   Scope.
4. Each first-pass or worker-directed API call authenticates the applicable
   credential and calls the same core recall path.
5. The repository validates the Search Domain, applies Personal Memory
   authorization during candidate selection, and runs retrieval stages over
   Memory Nodes, Curated Memory, fresh pending Memory Events, and raw fallback
   evidence.
   Semantic stages use local embedding search.
   Memory Answer retains complete observed references when canonical candidates
   merge. Reference resolution checks complete identity, node, and visibility
   together and rejects unresolved or ambiguous selections. Distinct selected
   parent summaries and expanded children remain in the Evidence Bundle, with
   shared lineage and the existing evidence budgets.
   Personal assignment changes only Personal Memory grouping and candidate
   filtering; immutable capture provenance remains available independently.
   Supplying a Team Workspace id changes the authentication requirement but does
   not authorize canonical Personal Memory. Search uses dedicated grant-scoped
   semantic item vectors built asynchronously from already-redacted encrypted
   Team representations. Candidate expansion repeats the complete boundary and
   decrypts only the same precise representation item. Generic Team graph
   traversal remains unavailable. The Team boundary admits at most 128 grants,
   excludes grants created after run start, and fails closed immediately on
   revocation or authority-row replacement, including a later regrant.
   In commercial encrypted-field mode, any decrypt needed for source text,
   Evidence Bundle expansion, graph/source expansion, LCM Summary source items,
   Memory Node summary text, embedding source text, Memory Question result
   or persistence must happen only after this authorization
   boundary admits the row.
   Koed-managed cloud treats queryable vectors as sensitive in-boundary search
   data. Production exposes semantic candidate generation plus narrowed exact
   checks only; plaintext `lexical_search` is not an API or repository stage.
   `memory_embeddings` records the launch
   strategy as `trusted_backend_pgvector_v1` with the
   `owner_user_dynamic_grants` search boundary and
   `canonical_embedding_state='not_stored'`; the pgvector dimension tables are
   the operational queryable representation, not a plaintext canonical
   embedding archive. See
   [ADR 0010](adr/0010-managed-saas-queryable-vectors.md).
6. The API returns hits, citations, and retrieval metadata. Caller or worker
   lexical phrases seed focused semantic queries and exact checks over the
   bounded, authorized candidate summaries and validated anchors. When a
   promising Memory Node needs more detail, the local memory-answer worker can
   call `expand` to fetch underlying source items.
7. The local memory-answer worker performs Answer Synthesis from the retrieved
   Evidence Bundle and returns structured answer JSON.
8. The Local AI Runtime compacts the response according to `response_detail`.
9. The Local AI Runtime persists the Memory Question result and records token usage
   for the local app-server answer work. In paid Koed-managed cloud, stored
   Memory Question query, answer, evidence, citation, retrieval, local
   memory-worker, response, and error payloads are redacted in operational
   columns and stored in encrypted field companions.
10. The AI Client receives the final Memory Answer and can cite returned
    evidence when requested.

### Recall Stage Ordering

Default Recall gathers applicable semantic stages concurrently within one
budget. Repository results retain deterministic stage priority, while the
Memory Answer candidate ledger deduplicates chunk-aware identities and applies
reciprocal-rank fusion with `k=60` across independent query/stage result lists:

1. **Rollup search** looks for broad LCM Rollup matches first.
2. **Scoped leaf search** searches LCM Leaves beneath selected rollups for
   more detailed evidence.
3. **Leaf search** also searches LCM Leaves independently, so detailed evidence
   can surface even when its parent rollup was not selected.
4. **Curated Memory search** searches active source-grounded durable assertions.
5. **Fresh pending search** searches recent Memory Events that have not yet
   been compacted into LCM Leaves.
6. **Raw fallback search** searches raw embedded evidence within its bounded
   semantic candidate path.

Production Recall has no lexical database search stage. Exact phrases,
identifiers, filenames, error text, and named topics are used as focused
semantic-query seeds and checked only against the small authorized candidate
set and validated LCM lexical anchors.

Stage scores and fused rank are prioritization signals, not proof. Final worker
selection must remain grounded in the admitted evidence and its provenance.
Pending LCM Summary work may be returned as degraded evidence; the AI Client
should surface that status and rely cautiously on exact source text rather than
treating the pending summary as complete.

```mermaid
sequenceDiagram
  participant Client as AI Client
  participant MCP as MCP Server
  participant Runtime as Local AI Runtime
  participant Answer as Local Memory Answer Worker
  participant API as API
  participant DB as Database
  participant Embed as Embedding Service

  Client->>MCP: memory_answer(query, Search Domain)
  MCP->>Runtime: Authenticated typed local request
  Runtime->>API: Concurrent scripted first-pass searches
  API->>Embed: Query embeddings
  API->>DB: Search authorized semantic candidates
  DB-->>API: Initial evidence and retrieval metadata
  API-->>Runtime: Compact first-pass result
  Runtime->>Answer: Start selected AI Client worker with hints and initial evidence
  Answer->>API: scan/search dynamic RAG calls
  API->>Embed: Query embedding when semantic retrieval runs
  API->>DB: Search Memory Nodes and fallback evidence
  DB-->>API: Hits, citations, retrieval metadata
  API-->>Answer: Evidence Bundle candidates
  Answer->>API: expand relevant Memory Nodes
  API-->>Answer: Underlying source items
  Answer-->>Runtime: Structured Memory Answer
  Runtime->>API: Persist Memory Question and token usage
  Runtime-->>MCP: Compact Memory Answer
  MCP-->>Client: MCP tool result
```

## Pending Share activation sequence

1. Desktop reserves the captured session's semantic sync cursor and requests a
   bounded local candidate at that revision; no sync relationship or upload
   exists.
2. The Team Backend validates destination and policy and persists an expiring,
   immutable candidate binding. The binding covers the ordered source manifest,
   per-source revision hashes, representation, semantic source revision, item
   and byte counts, exclusion count, and candidate hash. An oversized candidate
   fails before consent rather than exposing a truncated authorized set.
3. One reviewed operation persists Pending Share, audit, and outbox with
   Workspace access `none`.
4. The local authority persists source-preparation work before Desktop reports
   acceptance. A restart-safe local worker starts or resumes synchronization
   only after acceptance.
5. The Team worker resumes durable work, waits for the exact source revision,
   excludes Approval Activity from semantic content, reproduces the complete
   reviewed manifest, and creates the authoritative encrypted preview. A
   changed identity, order, revision hash, count, or hash requires owner review.
6. Consent and an `unavailable` Share Grant are created idempotently.
7. The Team worker stages the exact representation in a non-readable state and
   creates or resolves the deterministic Shared Session companion while both
   the Share Grant and representation remain unavailable. One final transaction
   attaches the companion, publishes the representation, activates the Share
   Grant and Pending Share, and emits the lifecycle events. Recovery selects
   quarantined pre-publication operations and never relies on owner listing to
   repair authority. The activation transaction appends an owner-only Pending
   Share lifecycle event before Desktop announces completion.
8. A deterministic activation failure stops automatic delivery and waits for
   an explicit retry, which reuses the original identities. If the source moved
   beyond the reviewed revision, Desktop requires a fresh preview and consent
   instead. Pause preserves the last authorized representation. Revocation
   remains separate.

A detail-level replacement reuses this durable lifecycle while keeping the
current Share Grant active. The worker creates the replacement authoritative
preview and consent, then changes the grant and materialized representation in
one transaction. A crash after that transaction reconciles through the stable
replacement mutation; it does not create a second grant or an access gap.

Semantic privacy preparation is a durable bounded workflow. The Worker creates
an immutable expected manifest of ordered 16-field cache chunks, claims the
target with a fenced lease, attaches exact owner-scoped encrypted cache hits,
and classifies missing chunks within a request-count and UTF-8-byte quantum.
Every completed chunk is committed before the Worker yields. PostgreSQL
notifications wake eligible work and one exact timer wakes deferred retries;
there is no idle polling.

The semantic preview stays pending until every manifest chunk is ready. Final
publication decrypts and revalidates each Personal classification result,
reconstructs one bounded complete sanitized payload, rechecks current consent,
Share Grant, source revision, policy, and Workspace authority, then encrypts
the Team payload and changes it to ready in the same transaction. Queue state,
claims, progress, and partial chunks never satisfy Team visibility.
Reconstruction runs only while holding the single deployment-wide PostgreSQL
finalization advisory lock. Another Worker releases its target claim and uses
an exact retry instead of blocking or increasing peak memory; process failure
releases the lock with its database session.

Approval Activity flows only to the owner activity timeline or separately
authorized byte-exact Conversation Source Access. Projection, embeddings, LCM,
Recall, semantic sync, and semantic Shared Memory each enforce the exclusion.
Correction uses the same complete classification predicate as ingestion and
uses semantic-change cursors for snapshot boundaries. Contaminated continuous
representations and their semantic rows become unavailable in the correction
transaction; durable Pending Share work is then queued to rebuild clean data.
Conversation Source artifacts and access grants are outside this correction.

## Implementation Anchors

- Capture Hook: `packages/mcp-server/src/capture-hook.ts`
- Raw ingestion API: `apps/api/src/memory/raw-conversation-routes.ts`
- Raw projection catch-up: `apps/worker/src/raw-projection-service.ts`
- Embedding workflow: `apps/worker/src/embedding-workflow.ts`
- LCM Summary Service: `packages/mcp-server/src/lcm-summary-service.ts`
- LCM summary worker: `packages/mcp-server/src/lcm-summary-worker.ts`
- LCM API routes: `apps/api/src/memory/lcm-routes.ts`
- Koed Server control plane: `packages/koed-server/src/cli.ts`
- MCP server factory: `packages/mcp-server/src/mcp-server-factory.ts`
- Local AI Runtime: `packages/mcp-server/src/local-runtime-server.ts`
- Memory answer worker: `packages/mcp-server/src/answer-worker.ts`
- Recall API routes: `apps/api/src/memory/recall-routes.ts`
- Core recall contract: `packages/core/src/index.ts`
- Repository retrieval stages: `packages/db/src/repository.ts`
- Team routes: `apps/api/src/team/routes.ts`
- Team audit repository: `packages/db/src/audit-repository.ts`

Conversation presentation rebuilds pass the reset-time presentation-policy
revision to every batch. The projector checks it while holding the shared policy
lock; a policy change returns a conflict instead of completing a rebuild with
mixed revisions. The User can retry the rebuild under the new policy.

## Upstream capability maintenance

The local Server supervisor maintains capability caches for registered upstreams
with enabled routes, independently of Desktop and its collaboration broker. It
checks every 30 seconds, refreshes within one minute of expiry, and retries failed
validation on later checks. Revoked upstream credentials are skipped. Capability
requests have a ten-second deadline and are cancelled when the supervisor stops.
This background work does not block Personal startup or weaken Team authorization:
expired, failed, or unsupported capabilities continue to deny routing until a
fresh validation succeeds. Desktop may still refresh capabilities during its
foreground collaboration flows. The supervisor also discovers upstreams added or
changed after startup on its next check.

After machine sleep or a network outage, Team routing can remain denied until the
next successful maintenance check. This does not extend expired authorization or
retry an agent request automatically.

## Private Desktop component management

Packaged Desktop can open a private stopped management child before core services
are ready. The child authenticates the bundled Base payload using the same issued
capability as runtime startup, reconciles the installation-owned bundle generation
under the lifecycle lock, and serves status, catalog-pinned Privacy installation/cancellation,
activation, core setup, doctor, and AI Client setup/repair over nonce-correlated IPC.
Before core setup or doctor, it checks startup status and refuses to proceed when a
healthy API belongs to a supervisor this Desktop manager does not own. The stopped
management child starts no services. Core setup still requires reachable PostgreSQL
while it provisions or revalidates the local API Token; it does not start the
database. This breaks the first-install cycle when Team startup requires Privacy.
The parent closes the helper after the operation; disconnect, exit, send failure
and deadline remove pending RPC listeners and fail the request. A historical test-signed
macOS arm64 packaged-manager integration (not pin-only acceptance) ran this setup before daemon startup with
an isolated fixture database, then started the normal supervisor, reached healthy
Team readiness, and stopped cleanly. It used packaged Electron in Node mode and did
not validate full GUI launch.

Running installations stage Privacy without activation, then stop, activate and
restart through the manager-owned lifecycle. If restart fails, the transaction restores
the previous generation and restarts it; failed rollback leaves services stopped.
An application upgrade admits the newly verified Base bundle using the same stable
installation owner without executing the previous bundle journal. A Privacy generation
bound to a different bundle is not carried forward automatically.

Status uses one authenticated runtime selection per collection, including failed
selection results. Startup passes its pinned selection into readiness; Privacy and
AI Client/MCP inspectors reuse that selection. A subsequent poll revalidates disk state.
Claude Code and Pi setup/repair, as well as Codex, receive private Desktop authority
in both running and stopped modes; standalone CLI requests cannot claim it.
