# Configuration

Use `.env.example` as the canonical Koed environment example. It is the starting point for local and production deployments.

The README Quickstart covers the basic bundled-local setup and packaged Desktop first-run. This page is the advanced reference for environment variables, runtime modes, external dependency URLs, and production settings.

The source Desktop build reads approved runtime downloads from
`config/source-runtime-catalogs.json`. This file applies to all profiles.
Environment variables cannot replace it. Every `KOED_HOME`, including an empty
one, uses the same downloads and file integrity tests.

Native runtime versions must meet compatibility requirements. They do not need
to match the product version. Optional component downloads use
`config/source-component-catalog.json` and require an exact product-version match.
See the [Version Koed workflow](release-versioning.md#source-runtime-pin-updates)
for catalog updates and [source runtime testing](running-koed.md#test-source-setup-with-a-fresh-home)
for setup tests.

On Apple silicon, source setup treats the unchanged pair of
`EMBEDDING_MODEL_KEY=qwen3-0.6b` and
`EMBEDDING_LLAMA_SERVER_BINARY=/opt/llama.cpp/llama-server` inside the
generated section of the checkout's `.env` as app defaults. They do not
force GGUF. To pin GGUF explicitly, set the model key in the shell or
outside the generated section, or select a profile with `KOED_ENV_PATH`.
Explicit profiles retain all their settings.

For an AI Client connected to an existing backend without local backend
dependencies, see [Headless Remote MCP](headless-remote-mcp.md). That opt-in path
does not use the local dependency setup below.

## Personal recommendations preview

Set `KOED_RECOMMENDATIONS_PREVIEW=1` in the Desktop launch environment to
show suggestions in enrolled Projects on a standalone local Personal deployment.
The flag is off by default. It does not start a scan or a model call. See the
[local pilot](recommendations.md#running-the-local-pilot) for scan settings
and the [one-time review](recommendations.md#one-time-ai-review-in-desktop)
for the Codex requirements, data destination and usage limits.

## Seasonal Project Kin accessories

`pnpm env:sync` copies the defaults from `apps/desktop/.env.example` into the
root `.env.example`. Run `pnpm env:setup` to add missing flags to the root
`.env`. Vite maps each root setting to its Desktop name at startup or build time.

| Root `.env` or GitHub Actions repository variable | Desktop build setting        |
| ------------------------------------------------- | ---------------------------- |
| `DESKTOP_KIN_CHRISTMAS_ENABLED`                   | `KOED_KIN_CHRISTMAS_ENABLED` |
| `DESKTOP_KIN_HALLOWEEN_ENABLED`                   | `KOED_KIN_HALLOWEEN_ENABLED` |

Both default to `false`. Set either or both to `true` to offer the corresponding
accessories under **Project settings → Kin → Accessories → Seasonal**.

```bash
DESKTOP_KIN_CHRISTMAS_ENABLED=true pnpm desktop:start
KOED_KIN_HALLOWEEN_ENABLED=true pnpm desktop:build
```

Shell settings take precedence over files. In the shell, `KOED_KIN_*` takes
precedence over `DESKTOP_KIN_*`. In files, `KOED_KIN_*` in `apps/desktop/.env`
takes precedence over `DESKTOP_KIN_*` in the root `.env`. Restart
`pnpm desktop:dev` or rebuild Desktop to apply changes. Packaged apps keep
the build settings.

## Remote MCP

- `KOED_REMOTE_MCP_ENABLED`: exact `true` or `false`, default `false`. Enables
  `/mcp` and its OAuth discovery, registration, consent, authorization, token,
  and revocation routes. Disabled deployments do not mount those routes.
- `KOED_REMOTE_MCP_PUBLIC_URL`: required when enabled. Canonical absolute HTTPS
  resource URL with path `/mcp`, without credentials, query, or fragment.
  Outside production, HTTP is accepted only for literal `127.0.0.1` or `[::1]`,
  not `localhost`. The backend needs its persistent database-backed OAuth
  repository. Requests use the canonical Host; browser Origins are limited to
  configured CORS origins and this resource origin.

The headless User profile stores non-secret integration configuration in
`KOED_HOME/config/headless-remote.json` and OAuth credentials in the protected
`KOED_HOME/config/remote-mcp-credentials.json` file. `remote start` forces
future-only capture and disables historical ingestion regardless of
`MEMORY_HISTORICAL_IMPORT_ENABLED`. Do not enable the internal
`KOED_HEADLESS_FUTURE_CAPTURE_ONLY` setting manually to convert an existing
local profile; use the consent-aware remote commands and a dedicated home.

## Local Environment Setup

For any local deployment, start by running:

```bash
pnpm env:setup
```

This creates `.env` and generates `API_DATA_ENCRYPTION_KEY`,
`API_TOKEN_PEPPER`, `EMBEDDING_SERVICE_TOKEN`, `PRIVACY_SERVICE_TOKEN`, and a
local `POSTGRES_PASSWORD`. If `.env` already exists, the command preserves
existing values and adds any missing keys from `.env.example`.
It also migrates the old documented accelerator allocation defaults—32,768
embedding context tokens and 8,192-token microbatches—to the safer 8,192-token
context and 512-token microbatch values. Other explicit Operator overrides are
preserved.

When Desktop starts a bundled-local Personal runtime from a checkout, it fills
missing secrets in `.env` from `KOED_HOME/config/local-service-secrets.json`.
This lets the API and onboarding validate the same API Token on the first run.
Existing configured values in `.env` are preserved.

For server/private VPS deployments, treat `koed-server` as the application
deployment unit and Postgres, queue backend, Embedding Service, reverse
proxy/TLS, and backup/restore jobs as dependencies. See
[server-deployment-boundary.md](server-deployment-boundary.md) for the
operator-facing boundary and migration notes.

## `koed-server` Dependency Ownership

`koed-server` reads `KOED_HOME/config/server.json` plus environment overrides.
Source checkouts default to `runtimeMode: "developer"` and
`dependencyMode: "external"`.

Configuration precedence is deterministic: values already present in the
launching process environment take precedence over app-local `.env` files,
which are loaded with overwrite disabled. For `koed-server` mode and dependency
settings, explicit process-environment values also override
`KOED_HOME/config/server.json`; absent values fall back to that file and then to
documented defaults. API and Worker processes in one deployment must be started
from the same resolved environment. Changing `.env` after startup has no effect
until the affected processes are restarted.

Effective runtime resolution uses process environment over an explicitly supplied
`KOED_ENV_PATH` file, then `KOED_HOME/config/server.json`. Packaged execution
never discovers checkout `.env` implicitly. Source execution retains checkout
`.env` discovery; an explicitly supplied `KOED_ENV_PATH` must exist in either
mode. Explicit env files use strict parsing and report file/line for malformed
syntax. Packaged resolution rejects malformed, non-object, and invalid-valued
`server.json` rather than silently falling back to defaults. Team state comes
from `KOED_TEAM_COLLABORATION_ENABLED` (including explicit env-file values),
not a `server.json` field.

If you set `KOED_ENV_PATH`, the API, Worker, and Embedding Service read that
file in place of their app-local `.env` files, with the same strict syntax as
Koed Server. Koed Server resolves a relative path from the directory where you
run `koed start`, `koed start --daemon`, or `koed restart`. Values from the
process environment take precedence over values in the selected file.

The API, Worker and Embedding Service ignore `KOED_LOCAL_GGUF_EPOCH`,
`KOED_LOCAL_MLX_EPOCH`, `KOED_LOCAL_EMBEDDING_SELECTION` and
`KOED_LOCAL_MLX_SELECTION` in both kinds of environment file. Koed Server
sets these values after checking the installed runtime and any approved
embedding switch.

Effective requirements default queue to `local` for `bundled-local` and
`bullmq` for `external`. An explicit process-environment
`WORK_QUEUE_BACKEND=local|bullmq` overrides either default. A value inherited
only from a source `.env` file does not change the bundled-local default; to
select BullMQ there, set it in the launching process and provide Operator-managed
`REDIS_URL`. `bundled-local` requires Postgres and Embedding Service processes and
embedding model/native runtime assets. Team adds local Privacy Filter Service
and privacy model only with `bundled-local`. External dependencies retain
Operator-managed database, queue, embedding, and (when Team enabled) privacy
endpoint/token requirements; they do not add local privacy artifacts.

External dependency mode means the Operator manages Postgres, Redis/BullMQ, the
Embedding Service, and the Privacy Service lifecycle. The services may be
launched by Docker Compose, systemd, Homebrew, managed infrastructure, or
another Operator-managed path.
`koed-server` connects to those services and supervises Koed app processes; it
does not start or stop Docker Compose in this mode.

Bundled-local dependency mode is a native local runtime for Postgres/pgvector,
the Embedding Service, and the pinned Privacy Service. In this mode,
`koed start` starts Koed-owned native runtimes under `KOED_HOME`; it never
starts Docker Compose. API/Worker jobs default to `WORK_QUEUE_BACKEND=local`, so
Redis is not required for queues unless the Operator explicitly sets
`WORK_QUEUE_BACKEND=bullmq`. With BullMQ, Redis is Operator-managed external
infrastructure. Native local personal mode stores data, queue state, logs,
model files, Postgres data, and runtime state under `KOED_HOME`. Required
native binaries and pinned model files still need to exist through the current
local setup path.

Supported mode fields:

- `KOED_DEPLOYMENT_PROFILE`: capability profile reported by
  `/v1/capabilities`. Supported values are `developer`, `local_personal`,
  `private_vps`, `team_self_hosted`, and `koed_managed_cloud`. Hyphenated
  aliases such as `local-personal`, `private-vps`, `team-self-hosted`, and
  `koed-managed-cloud` are accepted. If omitted, `local-personal` runtime mode
  reports `local_personal`; other source checkout runs report `developer`.
- `KOED_RUNTIME_MODE`: `local-personal`, `external`, or `developer`.
- `KOED_TEAM_COLLABORATION_ENABLED`: the shared API/Worker Team collaboration switch.
  It accepts only `true` or `false`. Operator-managed server deployments default
  to `false`. A Desktop-managed local edge also defaults to `false`, so a
  packaged Desktop install starts Personal-only and does not provision the
  Privacy Filter model. To enable its Team collaboration client, the Operator
  must explicitly launch Desktop with `KOED_TEAM_COLLABORATION_ENABLED=true`;
  this provisions the Privacy Filter model and enables the local Team routes
  after restart. Upgrading an existing Desktop installation preserves an
  explicit environment value; otherwise, Team collaboration becomes disabled
  until this opt-in is supplied. When disabled,
  Desktop presents a Personal-only interface: Team rail entries, navigation,
  commands, sharing actions, connection preferences, and add-or-join actions
  are absent. Retained Team selections and navigation history reconcile to a
  Personal route rather than exposing cached Team state.
  capability discovery reports Team Workspaces, collaboration, Share Grants,
  Cross-Identity Sync, remote upstreams, and device enrollment unavailable.
  Team chat, Shared Memory, Team realtime, retention, high-risk, support, Team
  lifecycle, Cross-Identity Sync, enrollment, and upstream local-edge requests
  receive an empty `404` before repository access, content materialization,
  mutation, or upstream routing. Scope-discriminated realtime acknowledgements
  may validate and decrypt the signed cursor only to reject a Team scope.
  Personal Memory capture, recall, graph, API Token, session APIs, Personal
  notes and channels, Personal realtime, and the local Personal broker remain
  available. Neither Pending Share worker family is constructed, drained, or
  scheduled while this switch is false: accepted work remains durable and
  unavailable until the Operator re-enables Team collaboration and restarts the
  service. Shutdown is valid when those worker timers were never created. The
  Worker continues Personal Projection, embedding, LCM, and
  deletion reembedding, but does not start Cross-Identity Sync, retention purge,
  collaboration replay pruning, Privacy Filter infrastructure, or other Team
  collaboration jobs. External mode does not require Privacy Filter URLs or
  credentials while this switch is false. Bundled-local and Desktop do not
  start the Privacy Filter Service or require its model while this switch is
  false. Restart the supervisor, API, and Worker after changing the value.
- `KOED_PERSONAL_DEVICE_SYNC_ENABLED`: makes the `koed pair` and
  `koed personal-sync` CLI commands available. It accepts only `true` or
  `false`, and defaults to `false`: this release supports one device. While it
  is off, both commands are absent from `koed --help` and exit with status 1
  without reading runtime state; with `--json` they report
  `{"ok": false, "error": ...}`. Any other value makes both commands fail with a
  validation message. The switch also gates the API and Worker Personal Device
  Sync runtime. While it is off, they do not read the Personal Device Sync
  secret provider, the Worker does not start local sync work, and the API starts
  without a Personal Device Sync authority or source context. An invalid value
  stops the API and Worker at startup. Koed Desktop does not show device
  pairing or the Project settings **Sync** page. Existing Personal Device Groups and stored data are not changed, but
  they do not sync until the switch is `true` for the supervisor, API and
  Worker. Restart them after changing the value. Desktop passes its own
  environment to the services and CLI commands it runs, so set the variable for
  Desktop to use Personal Device Sync there.
- `KOED_DEVELOPER_TEAM_BACKEND_ENABLED`: an isolated local-testing switch that
  lets the `developer` deployment profile truthfully advertise and serve the
  Team backend capability foundation. It accepts only `true` or `false`,
  defaults to `false`, requires `KOED_TEAM_COLLABORATION_ENABLED=true`, and is
  ignored by every non-developer deployment profile. Do not enable it for a
  production deployment. When enabled, the isolated developer backend reports
  Cross-Identity Sync available only while application-layer encryption and
  the Cross-Identity Sync Worker are ready. It does not relax the verified
  WorkOS/AuthKit identity requirement for Team Self-Hosted or Koed-managed
  cloud.

Authentication providers are part of the deployment capability contract.
Private VPS and Team Self-Hosted profiles expose local session authentication;
when WorkOS/AuthKit is configured, Team Self-Hosted exposes it instead of
local session authentication. Local setup, registration, and password-login
routes are unavailable while WorkOS/AuthKit is the configured provider.
Koed-managed cloud never advertises local session authentication and exposes
WorkOS/AuthKit only when it is configured. Local session authentication alone
does not establish verified Team identity. Outside the isolated `developer`
profile, Team creation, high-risk Team administration, and invite acceptance
require a current verified WorkOS/AuthKit identity in the configured provider
environment whose email matches the local User and, for invite acceptance, the
email-bound, backend-bound, one-time invite token. A deployment without that
verified identity path remains fail-closed for those Team-authority operations.
The verified identity establishes who the User is; Koed Team Membership and
roles determine what that User may do. A Personal API Token is a User-owned AI
Client integration credential. It is neither a Team backend identity nor an
Operator or Team administrative credential.

- `KOED_DEPENDENCY_MODE`: `external` or `bundled-local`.
- `MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED`: enables the supervised Codex Transcript Watcher. When unset, developer and local-personal runtime modes enable it. External runtime mode cannot enable it because that mode does not own a Local AI Runtime; attempting to do so fails configuration. `KOED_HOME/config/server.json` may set the equivalent `codexTranscriptWatcherEnabled` field, with the environment taking precedence.
- `MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED`: enables the Claude Transcript Watcher in the same supervised Local AI Runtime. It has the same runtime-mode defaults and environment-over-file precedence; the equivalent server config field is `claudeTranscriptWatcherEnabled`.
- `MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED`: enables Pi Transcript Watcher in same Local AI Runtime. Default enabled. Filesystem discovery remains correctness path even when Pi extension is disabled.
- `KOED_EXTERNAL_DATABASE_URL` or `DATABASE_URL`: Operator-managed Postgres URL in external mode.
- `KOED_EXTERNAL_REDIS_URL` or `REDIS_URL`: Operator-managed Redis/BullMQ URL when the queue backend is `bullmq`.
- `KOED_EXTERNAL_EMBEDDING_SERVICE_URL` or `EMBEDDING_SERVICE_URL`: Operator-managed Embedding Service URL in external mode.

Example external `KOED_HOME/config/server.json`:

```json
{
  "runtimeMode": "external",
  "dependencyMode": "external",
  "codexTranscriptWatcherEnabled": false,
  "claudeTranscriptWatcherEnabled": false,
  "external": {
    "databaseUrl": "postgres://koed:password@127.0.0.1:15432/koed",
    "redisUrl": "redis://127.0.0.1:16379",
    "embeddingServiceUrl": "http://127.0.0.1:3800"
  }
}
```

Example bundled-local `KOED_HOME/config/server.json`:

```json
{
  "runtimeMode": "developer",
  "dependencyMode": "bundled-local",
  "codexTranscriptWatcherEnabled": true,
  "claudeTranscriptWatcherEnabled": true
}
```

`koed setup core --json` is the client-neutral Operator bootstrap. It
creates or reuses and validates the local API Token used privately by the
Local AI Runtime. It does not write final verification state; `doctor --json`
persists final success or failure. `koed setup codex --json`, `setup claude`, and
`setup pi` are explicit client-profile commands and are not run by core setup.
The Desktop supervisor may provision the same local credential automatically;
manual token bootstrap remains supported.

`koed status --json` and `doctor --json` report core components separately
from AI Client profile diagnostics. In `developer` and `local-personal` runtime
modes, core includes API, storage, queues, Embedding Service, Local AI Runtime
process, MCP artifacts, and its local Personal API Token. In `external` runtime
mode, core does not own a Local AI Runtime and does not require
`MEMORY_API_TOKEN`; a missing, invalid, or revoked Personal API Token remains
visible as Diagnostic Status without making the server unhealthy. Zero
configured AI Clients is healthy core state. Koed reports each AI Client’s
configuration, authentication, Capture Hook, Transcript Watcher, and Synthesis
readiness separately. LCM Summary Service process health is
reported separately from any assigned AI Client/model. Doctor prints all client
diagnostics, but only core failures affect `ok`, `state`, and exit status.

AI Client instances are written to the local registry after explicit profile
setup succeeds. One-time core migration also registers `codex.default` when an
existing Codex config contains Koed's ownership marker and the registry lacks
Codex; it preserves existing registry entries and config bytes. Unrelated
detection never selects a client or edits its profile. Existing Codex configuration, API Token, and Personal Memory remain
in place.

AI Client registration resolves the executable before writing it to the
registry. Koed first uses the client's non-empty explicit override, then
searches the inherited `PATH`. On macOS, Codex, Claude Code, and Pi discovery
additionally searches `~/.local/bin`, `/opt/homebrew/bin`, and `/usr/local/bin`,
in that order. Koed does not start an interactive shell for discovery. The
registry stores the resulting stable absolute launcher path so the Local AI
Runtime does not need to search `PATH` again. Koed resolves the launcher's
current target at execution time, allowing package upgrades to retarget it.
Node-based CLI entries are invoked through Koed's trusted Node runtime, so npm
launchers do not depend on `/usr/bin/env node` finding Node in Finder's minimal
`PATH`. Pi retains its additional canonical-target and npm shim validation.

## Clone-Safe Local Device Identity

On first local control-plane use, `koed-server` creates opaque stable
`deploymentId` and `deviceInstanceId` values. Ordinary identity state lives at
`KOED_HOME/config/device-identity.json`; it contains IDs, a host-proof reference,
a public fingerprint, and non-secret status metadata only. It never contains raw
proof material.

Raw host proof is stored outside `KOED_HOME` by the platform proof-store
implementation: `~/Library/Application Support/Koed/device-proof` on macOS,
`$XDG_STATE_HOME/koed/device-proof` (or `~/.local/state/koed/device-proof`) on
Linux/WSL, and `%LOCALAPPDATA%/Koed/device-proof` on Windows. Set
`KOED_DEVICE_PROOF_DIR` only to select another user-private directory outside
`KOED_HOME`, such as isolated test state. This file-backed store is not an OS
keychain and is distinct from API Tokens, upstream credentials, Local-Edge
Client Credentials, and Personal Device Group governance material.

On POSIX, Koed requires owner-only proof directories/files and identity-state
files (no group/other permission bits; current-user ownership; no symlinks).
Unsafe, missing, malformed, or mismatched proof/state never regenerates or
rotates identity automatically. First boot writes a durable bootstrap journal in
`KOED_HOME/config`, not disposable `KOED_HOME/run`, before proof or state
mutation. A copied `KOED_HOME` without matching host proof therefore enters
clone quarantine: local capture, Personal Memory, and Recall continue, while
enrollment, sync, Team, and remote local-edge work fail closed. Copying to a
new path on same host also fails because proof binds keyed canonical
`KOED_HOME`; proof, paths, and fingerprints never appear in status.

Windows path selection uses user-local application state, but Node cannot verify
all ACL inheritance and ownership guarantees with this implementation. Windows
therefore reports `platformProtection: "limited"` and fails remote operations
closed. Operators should enforce user-only ACLs and avoid shared profiles.

No local proof can distinguish a perfect full-machine clone or restored image at
the same canonical path. Remote service collision detection and explicit
re-enrollment remain required for that case.

During upgrade, API startup adopts an existing local Cross-Identity Sync
protocol deployment ID into freshly bootstrapped device identity once. This
preserves existing relationships and transport references without rewriting the
database identity. After adoption, any mismatch fails closed. Status reports
proof placement inside `KOED_HOME` as `unsafe_proof_storage` with move-storage
remediation; owner, mode, or symlink problems remain `unsafe_proof_permissions`
with permission remediation.

Inspect or explicitly repair identity with machine-readable output:

```bash
koed identity status --json
koed identity rotate --json
```

`identity rotate` preserves verified deployment ID, creates a fresh device ID
and proof, preserves local Memory, and disables local upstream route policies.
It revokes/removes locally stored enrollment references where possible. Koed
never self-revokes remote credentials without upstream authority: if one may
remain active, rotation stays `repair_required` with redacted
`pendingRemoteRevocation: true`; it does not report healthy. Revoke upstream
credential through authorized remote flow, run `identity rotate` again as
Operator acknowledgement, then explicitly re-enroll. Status redacts proof
material, proof references, paths, and fingerprints.

## Personal Device Sync V1 authority configuration

PDS uses one Koed-owned application-managed secret store for standalone
`koed-server`, Worker, API, and Desktop. By default it lives under
`KOED_HOME/secrets`:

- `pds-secrets.json` stores AES-256-GCM envelopes keyed by opaque references.
- `pds-secret-store.key` stores the local application-store key.

Koed creates the directory with mode `0700` and files with mode `0600`. Writes
use bounded values, owner-only temporary files, fsync, atomic rename, and an
inter-process lock. Symlinks, unsafe permissions, malformed state, missing
keys, and oversized values fail closed. The store provides same-user/root
filesystem trust; it does not claim protection from that account. Native Windows
ACL validation is not part of this build; use WSL for Windows-hosted local
runtime work.

Desktop and headless `koed-server` use this same store. Desktop does not use
Electron `safeStorage`, Keychain, Credential Manager, Secret Service/KWallet,
D-Bus, WSL DPAPI, or an interactive credential session for PDS. Child services
receive only the store location and opaque reference through their normal
provider command; secret values never appear in arguments, environment values,
ordinary configuration, status, logs, queue payloads, or renderer IPC.

Desktop protected invitation, recovery-code, and IPC payloads use a separate
owner-only `0600` transient file under `KOED_HOME/run`: Koed writes and fsyncs
the payload, reopens it read-only, unlinks the path before passing the open file
descriptor to the child, then closes the descriptor after the operation. A
startup cleanup removes only recognized stale files from the pre-unlink
implementation when their recorded owner PID is no longer alive. This protects
filesystem path exposure; it does not claim protection from a process that
already holds the descriptor or from same-user/root access.

The default bundled provider is configured automatically. An explicitly
configured `PDS_SECRET_PROVIDER=headless` and
`PDS_SECRET_PROVIDER_COMMAND` remains an Operator-managed override for
special deployments; it receives bounded `get`, `put`, or `delete` requests
with opaque references and must preserve the same no-plaintext boundary.
Never set raw `PDS_AUTHORITY_*`, group keys, recovery material, private keys,
passwords, or `env://` PDS secret values.

### Secret provider CLI

The bundled `koed secret-provider` command is the internal runtime provider
that services invoke to retrieve PDS secrets. It is not a general-purpose
secret manager. Usage is strictly three arguments:

```bash
koed secret-provider get <reference>
koed secret-provider put <reference>
koed secret-provider delete <reference>
```

`get` reads from the store and writes the plaintext value to stdout.
`put` reads the plaintext value from standard input and stores it.
`delete` removes the reference from the store.
The command does not accept `--json` output formatting.

This is a Koed-internal diagnostic and runtime interface. Do not call it from
external scripts or use it as a credential manager. Operators inspecting state
may invoke it during troubleshooting; missing or inaccessible provider commands
trigger fail-closed PDS behavior as documented in [Running Koed](running-koed.md#personal-device-sync-local-data-plane).

PDS secret state is not migrated from prior Electron `pds-secrets.json` files
or branch-created OS credential-store entries. Fresh alpha setup may use a new
`KOED_HOME`; re-enroll devices when changing store state. Koed does not silently
delete legacy state.

### Capability-based Personal Device pairing

A one-time Personal Device invitation link is the enrollment capability.
Possession authorizes one joining device after Koed validates expiry, group,
transport binding, signed device request, and single-use state. There is no
human-facing short code and no separate **Approve device** action. The opaque
`challenge_id` remains an internal binding value only.

The link is short-lived, sensitive bearer material. Do not place it in logs,
analytics, shell history, or ordinary persistent files. The CLI accepts only
standard input or an inherited file descriptor; it does not accept `--link`.
The pairing server durably encrypts only claimed recovery state: exact request
binding, device label, approval state, used message IDs, and bounded expiry.
Listener startup restores valid claimed state; the Desktop manager then resumes
automatic enrollment.
Recovery lasts ten minutes; after completion, final completion replay remains
available for one further bounded ten-minute window, within a 64-exchange
invitation limit. Final client retry uses up to three fresh encrypted message
IDs; reusing one message ID is rejected.

```bash
koed personal-sync join redeem --link-stdin --device-label studio
koed personal-sync join redeem --link-fd 3 --device-label studio
```

Desktop paste or QR scan is preferred. A registered `koed-pair://` deep link
is also supported: macOS normally delivers protocol activation through
Electron's `open-url` event, while Windows and Linux may deliver the complete
URL in argv on initial launch or single-instance activation. This is OS handler
behavior, not a blanket no-argv guarantee. Koed must not log or persist the
URL. Users avoiding argv exposure should paste or scan.

This changes authorization, not transport exposure. The current pairing endpoint
is private HTTP on `KOED_PDS_LAN_PORT`; its listener binds one concrete
non-loopback private IPv4 interface, never `0.0.0.0`, a wildcard, or a public
address. It accepts private-network and Tailscale addresses, including
`100.64.0.0/10`, and must not be exposed to the public internet. Invitation
control and relay URLs use the exact bound origin. Application-level encryption,
signed enrollment, replay protection, expiry, and device revocation remain
required. During SSH redemption, local reconciliation uses only the exact
loopback `PDS_LOCAL_CONTROL_URL` and scoped `Koed-Desktop` authorization; API
Tokens, `Koed-Device`, credentials-bearing URLs, and non-loopback origins are
rejected. Future public or remote pairing must use HTTPS or a secure relay with
separate endpoint and abuse controls.

PDS relay capability additionally requires usable Authority state and migrated
relay repository. Relay requests authenticate only with an unexpired
Authority-signed `pds_relay` membership certificate plus a domain-separated
Ed25519 request proof; API Tokens, browser sessions, and `Koed-Device` do not
authorize relay traffic. Authority may be temporarily unreachable while a valid
certificate remains unexpired; stale, expired, revoked, wrong-head, and
wrong-epoch certificates fail closed.

Every relay action rereads and locks current Group, active member, certificate,
head, epoch, and no-pending-epoch state in same database transaction as relay
mutation/read. Revocation or epoch transition wins races; stale actions fail
closed. Recipient reads also bind current recipient state to intended snapshot.

Relay stores canonical encrypted transport/package bytes and bounded opaque
metadata only while active. Runtime resolves secret reference only inside
process boundary; route/worker queue payloads contain encrypted package IDs and
opaque work IDs only. Durable database notifications, exact retry timers, and
an authenticated long-lived relay wake request drive reconciliation. It never
polls or enables a fallback provider.

Expiry and seven-day post-quorum ACK cleanup delete
ciphertext chunks and recipient envelopes, retaining only redacted receipt
metadata; tombstones remain reserved. It does not decrypt, project, embed,
recall, inspect Project aliases, or access Team state. API Tokens, device
credentials, Cross-Identity Sync configuration, and RSA envelope settings do
not authorize PDS relay.

## Local Edge Upstream Registry

Local edge `koed-server` stores remote/private/cloud upstream backend metadata
under `KOED_HOME/config/upstream-backends.json`. This registry is first-class
local configuration, not a loose environment-variable convention. It stores the
upstream id, display name, base URL, deployment profile, cached public
capabilities, validation timestamps, credential status/reference metadata, and
route-policy metadata. It also stores one explicit `activeBackendId` for Desktop
and implicit local-edge Team routing. Registry array order is never authority;
an operation without an explicit backend id fails closed when no active backend
is selected. Connecting selects the enrolled backend, while cancellation,
disconnect, or removal clears the selection when it targets that backend.

The registry must not contain reusable upstream credentials, WorkOS secrets,
API Tokens, device secrets, bearer tokens, token prefixes, or database
credentials. Upstream URLs with username/password material, query strings, or
fragments are rejected. Remote upstreams must use HTTPS; HTTP is accepted only
for exact loopback targets (`localhost`, `127.0.0.1`, or `::1`) used by local
development. Upstream requests reject redirects so an accepted endpoint cannot
downgrade credential or Memory traffic. Each outbound request resolves its host
once, rejects forbidden, link-local, metadata, disguised-loopback, and mixed
network-trust targets, and pins the approved address for the connection. Private
network targets are accepted only when their exact registered backend is marked
`private_vps` or `team_self_hosted`; managed-cloud registrations remain
public-network only. Device/upstream credential material is handled by the
separate credential model; this registry only records non-secret existence and
status metadata.

Live local-edge upstream proxying needs separate upstream relay authorization.
The registry may record a sanitized credential `reference`, but the reusable
secret must live in the encrypted local credential store or deployment secret
storage. Browser-mediated upstream enrollment writes a `keychain://koed-upstream/...`
reference into the registry and stores the reusable device secret separately
under `KOED_HOME/secrets` with owner-only file permissions. That reference is an
opaque compatibility identifier for Koed's encrypted file store; current shared
credential storage is not an OS keychain. At runtime the API
resolves that reference from the local credential store; when no reference is
configured it falls back to `KOED_UPSTREAM_CREDENTIAL_<BACKEND_ID>`, where the
backend id is uppercased and non-alphanumeric characters become `_`. The value
may be a full `Bearer ...` or `Koed-Device ...` authorization header, or a
`key:secret` value which is sent as `Koed-Device key:secret`. Local browser
session cookies and personal API Tokens are never forwarded upstream.

The file-backed custody implementation has one internal encrypted-state
transaction core for key handling, authenticated encryption, bounded lock
recovery, schema parsing, and durable atomic replacement. Public code consumes
separate upstream/Desktop credential custody, Local-Edge Client Credential
custody, pending Team-send persistence, and Action Grant custody capabilities;
the generic transaction core is not a package export. All four capabilities
continue to read and write the existing schema-version-1 file and key paths.
Action Grant custody keeps its legacy `state` field inside the vocabulary a
previous binary accepts and records the current approval lifecycle separately,
so unclassified and Native-review records remain rollback-readable as legacy
`pending` state without losing their current semantics. This requires no data
migration. Unknown, malformed, or undecryptable state fails closed rather than
falling back to plaintext or a weaker store. Enrollment may declare an explicit
cross-domain transaction so its upstream credential and Local-Edge Client
Credential are staged in one replacement.

Supported commands:

```bash
SOURCE_OWNER_PRINCIPAL_ID="<local-owner-user-uuid>"
koed upstream register --url https://koed.example.test --id team-vps --name "Team VPS" --profile private_vps --json
koed upstream list --json
koed upstream refresh --id team-vps --json
koed upstream policy --id team-vps --team-workspace-read enabled --share-grant-management enabled --admin enabled --json
koed upstream enroll start --id team-vps --source-owner-principal-id "$SOURCE_OWNER_PRINCIPAL_ID" --json
koed upstream enroll status --id team-vps --json
koed upstream enroll cancel --id team-vps --json
koed upstream disconnect --id team-vps --json
koed upstream remove --id team-vps --json
```

Capability refresh calls the upstream public `/v1/capabilities` endpoint,
requires the versioned Koed capability schema, and records `validated`,
`stale`, `failed`, or `not_checked` cache state. The cache expires after the
local freshness window and status/doctor report stale or failed caches as
attention items. While Koed Desktop is connected, its local collaboration
broker revalidates the active backend before that window expires and retries a
failed refresh without accepting stale capabilities. Headless Operators can use
`upstream refresh` to revalidate explicitly. Route-policy defaults are
fail-closed: registering an upstream
does not enable capture-bearing writes, Team Workspace recall, Share Grant
management, sync/offload, or admin operations. Operators must explicitly enable
allowed operation families with `koed upstream policy`; later routing and
sync work must consume the cached capabilities and route policy before enabling
remote-dependent surfaces. Enabling the `--admin` route policy for
browser-mediated enrollment requests the narrow `action_grant` device family,
not reusable `admin` authority. Every resulting administration request still
requires an exact one-use grant produced by fresh browser confirmation.

Enrollment orchestration state is separate from the upstream backend registry.
`upstream enroll start/status/cancel` and `upstream disconnect` record only
non-secret local state under `KOED_HOME/run/upstream-enrollments.json`, including
state, requested operation families, timestamps, and credential status/reference
metadata. Each record also carries a transaction identity, monotonically
increasing backend-local generation, phase, and distinct active and pending
credential references. `upstream enroll start` first commits a non-authoritative
prepared transaction and encrypted pending custody under the per-backend lock,
then creates a short-lived browser approval challenge on the upstream backend
and records its activation URL. After the user
approves the challenge in a browser session, `upstream enroll status` validates
the scoped device credential with the upstream backend and marks the local
backend credential configured. Koed Desktop performs that reconciliation
automatically during its normal bounded status refresh cycle. The CLI command
remains available for headless operation and diagnostics. Desktop also displays
the activation URL so Linux/WSL Users can open it manually if host-browser
integration is delayed or unavailable. API Tokens remain personal AI-client
compatibility credentials. Team Workspace recall through MCP uses a distinct
Local-Edge Client Credential scoped to the selected backend and
`team_workspace_read`. The local edge validates that credential, then uses the
separate enrolled upstream device credential without exposing it to MCP. A
Personal API Token alone is rejected from Team, Share Grant, sync, and admin
operation families. Enrollment status, replacement, cancellation, recovery, and
disconnect mutations are serialized per backend across CLI processes. Remote
requests run outside the lock, while every authority-changing effect is preceded
by a durable transaction decision and every final state commit occurs under the
same lock after rereading transaction identity and generation. Interrupted
preparation is compensated; interrupted commit or abort effects resume
idempotently. Replacement commits the successor into the registry before
deleting predecessor custody, and temporary remote uncertainty retains the
active credential.

`KOED_TEAM_WORKSPACE_AUTO_RESOLUTION_ENABLED=true` lets the MCP Server resolve
an explicit local Project-to-Team Workspace mapping when `memory_answer` receives
a Project-scoped request without a `team_workspace_id`. Personal Memory remains
the default, and the mapped Team path still requires enrolled local-edge and
upstream device credentials. See `docs/team-workspace-project-mapping.md`.

MCP `memory_workspaces` discovers authorized Team Workspaces through existing
local-edge enrollment under `KOED_HOME`. No Electron process or separate MCP
login is required. `memory_answer` accepts `team_backend_id` together with
`team_workspace_id`; explicit request routing takes precedence over Project
mapping and `KOED_TEAM_UPSTREAM_BACKEND_ID`. When a Workspace is explicitly
selected and no backend is configured, live discovery may resolve exactly one
authorized backend. Discovery never changes the Personal Memory default.

## KOED_HOME Layout

Koed-owned local state lives under `KOED_HOME`:

- `config/` for `server.json`, `local-ports.json`, `local-app-credential.json`,
  non-secret `device-identity.json`, local Project metadata in `projects.json`,
  and Project-to-Team Workspace mappings in `project-team-workspaces.json`
- `run/` for `koed-server.json`, `last-verification.json`, identity bootstrap
  marker/lock state, upstream enrollment orchestration state, and native runtime
  state
- `logs/` for service logs, including `postgres.log`
- `data/` for native database files, including `data/postgres`
- `models/` for embedding model files
- `cache/` for installer metadata and downloaded artifact cache
- `runtime/` for bundled or packaged native runtime binaries

Packaged Desktop, headless local-personal startup, and repair commands all read and write this same layout. Host proof is deliberately excluded from this layout so copying it alone cannot copy usable device identity.

## Platform Expectations

- macOS: packaged Desktop and bundled-local provisioning path.
- Linux and WSL: headless development, smoke, and the same CLI contracts when bundled-local runtime assets are available. Packaged Linux native assets require glibc 2.35+ on Ubuntu 22.04/Debian 12 or newer. Keep `KOED_HOME` and checkout paths on Linux filesystem paths inside WSL, not `/mnt/<drive>`.
- Native Windows packaged app support: not shipped in this build; use WSL for local development. Windows host browsers can reach Koed through WSL localhost forwarding when available, or by browsing the WSL IP directly as a fallback.

## Required Deployment Values

- `POSTGRES_DB`: Postgres database name used by Docker Compose.
- `POSTGRES_USER`: Postgres user used by Docker Compose.
- `POSTGRES_PASSWORD`: Postgres password. `pnpm env:setup` generates this for
  local Docker Compose deployments. Use a deployment-specific secret for
  production.
- `POSTGRES_HOST_PORT`: host port mapped to the Postgres container.
- `DATABASE_URL`: local Postgres URL used by operator scripts such as
  `pnpm api-token:create`. Docker Compose derives service-internal database URLs
  from `POSTGRES_DB`, `POSTGRES_USER`, and `POSTGRES_PASSWORD`. Hosted
  `koed-server` traffic should use the runtime Postgres role; use the migration
  role only for `pnpm --filter @koed-labs/db migrate:up`. See
  [hosted-database-roles.md](hosted-database-roles.md).
- `API_NODE_ENV`: runtime environment for the internal API app. Use
  `production` for deployed `koed-server` runs.
- `API_HOST`: API bind host for direct local runs. Defaults to `127.0.0.1` in development and `0.0.0.0` in production. Override only when you intentionally want LAN access.
- `API_HOST_PORT`: host port used by the local API process supervised by `koed-server`. The API listens on process-local `API_PORT`.
- `API_LOG_LEVEL`: API log level. See [observability](observability.md) for
  the structured API log schema and redaction rules.
- `API_DATA_ENCRYPTION_KEY`: base64 32-byte key used by the `local_test_key`
  envelope provider for local development, private/operator-managed, and non-paid
  operator-managed deployments. It is not the paid Koed-managed cloud KMS.
- `API_ENVELOPE_ENCRYPTION_PROVIDER`: envelope provider mode. Defaults to
  `local_test_key`; paid Koed-managed cloud must use a KMS-backed mode:
  `managed_kms`, `byok`, or `cmek`. Premium customer-controlled modes `byok`
  and `cmek` use the same provider contract but require a customer
  key-reference onboarding flow before use. `operator_kms` is reserved for
  Team Self-Hosted/private VPS KMS integration and is not implemented in this
  build.
- `KOED_MANAGED_CLOUD_RELEASE_STAGE`: `alpha` or `paid`. Team Self-Hosted,
  private VPS, and Koed-managed cloud profiles store new human-readable Memory
  payloads through encrypted field companions and keep operational source
  columns redacted. When this is set to `paid` with
  `KOED_DEPLOYMENT_PROFILE=koed_managed_cloud`, the API and Worker refuse to
  start unless `API_ENVELOPE_ENCRYPTION_PROVIDER` is KMS-backed.
- `MANAGED_KMS_KEY_ID` and `MANAGED_KMS_KEY_VERSION`: safe managed KMS key
  reference metadata required when the API or Worker is configured for
  `managed_kms`, `byok`, or `cmek`.
- `MANAGED_KMS_ENDPOINT_URL` and `MANAGED_KMS_AUTH_TOKEN`: managed KMS
  wrap/unwrap endpoint and bearer credential for the generic HTTPS KMS adapter.
  The endpoint must use HTTPS unless it targets localhost for local tests. KMS
  credentials and key material must live in deployment secret management, not in
  app rows, diagnostics, logs, or client-visible configuration.
  After a KMS key version is rotated, run `pnpm hosted:encryption-rewrap` in
  bounded batches to rewrap encrypted-field DEKs to the configured current key
  version without rewriting plaintext payload bytes. Use
  `pnpm hosted:encryption-rewrap --dry-run` first to count the exact matching
  rows without invoking rewrap or changing envelope metadata.
- `OWNER_PRIVATE_REPLICA_DATA_ENCRYPTION_KEY`: independent base64 32-byte key
  for owner-private remote replica payloads when their provider mode is
  `local_test_key`. `pnpm env:setup` and packaged local startup generate this
  separately from `API_DATA_ENCRYPTION_KEY` on first setup and retain it across
  later runs.
- `OWNER_PRIVATE_REPLICA_ENVELOPE_ENCRYPTION_PROVIDER`: owner-private replica
  provider mode. It supports `local_test_key`, `managed_kms`, `byok`, and
  `cmek`, matching the implemented Team/general provider modes. Owner-private
  operations never fall back to `API_ENVELOPE_ENCRYPTION_PROVIDER`; when this
  family is absent, those operations fail closed while the alpha API may still
  start.
- `OWNER_PRIVATE_REPLICA_MANAGED_KMS_KEY_ID`,
  `OWNER_PRIVATE_REPLICA_MANAGED_KMS_KEY_VERSION`,
  `OWNER_PRIVATE_REPLICA_MANAGED_KMS_ENDPOINT_URL`, and
  `OWNER_PRIVATE_REPLICA_MANAGED_KMS_AUTH_TOKEN`: isolated KMS key reference,
  wrap/unwrap endpoint, and bearer credential used for owner-private replicas
  in `managed_kms`, `byok`, or `cmek` mode. These values are required together
  for a KMS-backed owner-private provider and are never inherited from
  `MANAGED_KMS_*`.
- `TEAM_MEMORY_DATA_ENCRYPTION_KEY` and
  `TEAM_MEMORY_ENVELOPE_ENCRYPTION_PROVIDER`: the independent Team
  representation key family. Explicit Team Curated Memory requires this
  provider and rejects a key ID shared with either the Personal/base or
  owner-private replica provider. The supported modes match the other envelope
  families.
- `TEAM_MEMORY_MANAGED_KMS_KEY_ID`,
  `TEAM_MEMORY_MANAGED_KMS_KEY_VERSION`,
  `TEAM_MEMORY_MANAGED_KMS_ENDPOINT_URL`, and
  `TEAM_MEMORY_MANAGED_KMS_AUTH_TOKEN`: isolated Team Memory KMS settings for
  `managed_kms`, `byok`, or `cmek`. They are never inherited from the Personal
  or owner-private KMS families.
- `API_TOKEN_PEPPER`: Operator-controlled server-side pepper used when hashing
  API Tokens. It is a required server secret, not a User identity, Personal API
  Token, or administrative account.
- `API_CORS_ORIGINS`: comma-separated exact browser origins, including scheme,
  host, and port. Cookie-authenticated Shared Memory,
  retention, high-risk activation, Team, Workspace, and invite writes require
  an explicitly allowed `Origin` or `Referer`. When both headers are present,
  both must be valid, allowed, and identify the same origin. When Fetch Metadata
  is present, these high-risk writes require `Sec-Fetch-Site: same-origin`;
  malformed, `same-site`, `cross-site`, and `none` evidence is rejected. Scoped
  device credentials and API Tokens do not require browser-origin evidence.
- `API_REQUEST_BODY_LIMIT_BYTES`: maximum API request body size. Default `4194304`.
- `API_AUTH_RATE_LIMIT_WINDOW_MS`: auth rate-limit window.
- `API_AUTH_RATE_LIMIT_MAX`: auth requests allowed per window.
- `API_MEMORY_RATE_LIMIT_WINDOW_MS`: fallback API-token memory rate-limit window. The default window is 60 seconds.
- `API_MEMORY_RATE_LIMIT_MAX`: fallback API-token memory requests allowed per window. The default is 1000 requests per 60-second window, which is intended to absorb local Desktop and MCP Server bursts in a Koed deployment without changing the stricter auth rate limit.
- `API_MEMORY_READ_RATE_LIMIT_MAX`: overrides the general read quota. It covers Capture Policy, graph, and import reads. Recall access checks use the separate AI Client control quota.
- `API_MEMORY_READ_RATE_LIMIT_WINDOW_MS`: overrides the general read window. It otherwise uses `API_MEMORY_RATE_LIMIT_WINDOW_MS`.
- `API_MEMORY_WRITE_RATE_LIMIT_MAX`: write-oriented memory requests allowed per window. The window uses `API_MEMORY_RATE_LIMIT_WINDOW_MS`; the default max is 300 requests per 60-second window.
- `API_MANAGED_CONVERSATION_RATE_LIMIT_WINDOW_MS`: window for interactive managed AI Client Conversation requests. The default is 60 seconds.
- `API_MANAGED_CONVERSATION_READ_RATE_LIMIT_MAX`: read-oriented managed Conversation requests allowed per managed Conversation window. The default is 1000. This independent bucket prevents background capture and import traffic from blocking launch options or active Conversation reads.
- `API_MANAGED_CONVERSATION_WRITE_RATE_LIMIT_MAX`: write-oriented managed Conversation requests allowed per managed Conversation window. The default is 300. This independent bucket prevents background capture and import traffic from blocking Conversation start or control commands.
- `API_SOURCE_JOURNAL_RATE_LIMIT_WINDOW_MS`: window for authenticated local conversation-source journal transfer. This workload has an independent bucket so first-run source replication cannot consume interactive Memory read/write capacity. The default is 60 seconds.
- `API_SOURCE_JOURNAL_RATE_LIMIT_MAX`: conversation-source journal requests allowed per journal window. The default is 10,000. Ordinary API Token access remains limited to developer and Local Personal deployment profiles. An explicitly enabled remote MCP deployment also admits the appropriate scoped OAuth grants; it does not broaden hosted API Token access. Store journal payloads on an Operator-controlled encrypted volume and protect backups. See [Headless Remote MCP](headless-remote-mcp.md).
- `API_MEMORY_RECALL_RATE_LIMIT_MAX`: recall-oriented memory requests allowed per window. The window uses `API_MEMORY_RATE_LIMIT_WINDOW_MS`; the default max is 300 requests per 60-second window.
- `API_RATE_LIMIT_STORE`: `memory` by default for direct/local runs; set `redis`
  to share API rate-limit counters across API replicas. The server/private-VPS
  Compose wrapper defaults this to `redis`.
- `API_RATE_LIMIT_REDIS_URL`: optional Redis URL for API rate-limit counters; falls back to `REDIS_URL`.
- `API_CACHE_STORE`: `memory` by default; set `redis` to enable short-lived graph response caching.
- `API_CACHE_REDIS_URL`: optional Redis URL for API cache entries; falls back to `REDIS_URL`.
- `API_GRAPH_CACHE_TTL_SECONDS`: graph overview/thread cache TTL when Redis caching is enabled.
- `API_GRAPH_UPDATE_DEBOUNCE_MS`: debounce window for coalescing graph stream update events.
- `API_MEMORY_EVENT_GRAPH_UPDATE_DEBOUNCE_MS`: shorter debounce window for captured event stream updates that drive the open history thread.
- `API_MANAGED_TERMINAL_DETACHED_TTL_MS`: maximum time an unattached managed terminal remains alive before its owning runner stops the process group. Default `1800000` (30 minutes).
- `API_COLLABORATION_REALTIME_STREAM_MAX_CLIENTS`: maximum concurrent collaboration realtime clients for one API process. The default is 1000.
- `API_COLLABORATION_REALTIME_STREAM_MAX_CLIENTS_PER_PRINCIPAL`: maximum concurrent collaboration realtime clients for one authenticated principal on one API process. The default is 6.
- `API_COLLABORATION_REALTIME_WEBTRANSPORT_ENABLED`: enables the optional sibling UDP/TLS HTTP/3 and WebTransport listener. Default `false`. Enabling it is an explicit deployment choice and fails startup when its endpoint, TLS material, provider, or socket is unavailable.
- `API_COLLABORATION_REALTIME_WEBTRANSPORT_ENDPOINT`: canonical public `https://` WebTransport endpoint, including its path and non-default port where applicable.
- `API_COLLABORATION_REALTIME_WEBTRANSPORT_LISTEN_HOST`: UDP bind host. Default `0.0.0.0`.
- `API_COLLABORATION_REALTIME_WEBTRANSPORT_LISTEN_PORT`: UDP bind port. Default `3443`; the public endpoint may differ when an HTTP/3-capable edge forwards it.
- `API_COLLABORATION_REALTIME_WEBTRANSPORT_TLS_CERTIFICATE_PATH`: readable PEM certificate chain for the HTTP/3 listener.
- `API_COLLABORATION_REALTIME_WEBTRANSPORT_TLS_KEY_PATH`: readable PEM private key for the HTTP/3 listener. Keep it outside the repository with operator-managed file permissions.
- `API_COLLABORATION_REALTIME_WEBTRANSPORT_MAX_SESSIONS`: maximum pending plus admitted WebTransport sessions for one API process. Default `200`.
- `API_COLLABORATION_REALTIME_WEBTRANSPORT_MAX_STREAMS_PER_SESSION`: maximum concurrent application streams in one admitted session. Default `16`.
- `API_COLLABORATION_REALTIME_WEBTRANSPORT_MAX_DATAGRAM_BYTES`: disposable datagram byte limit, capped at `1200`. Datagrams remain disabled at the domain layer until a resource-authorized handler is registered.
- `API_COLLABORATION_REALTIME_CURSOR_SECRET`: signs and encrypts Personal and
  Team durable realtime cursors. It remains required when Team collaboration is
  disabled because Personal realtime remains available.
- `API_COLLABORATION_LOCAL_BROKER_SECRET`: authenticates the local Personal and
  Team collaboration broker. It remains required for non-external runtimes when
  Team collaboration is disabled because Personal broker commands and
  subscriptions remain available.
- `MEMORY_CURATED_REVIEW_PROVIDER`: local Curated Memory review provider. Supported values are `codex`, `claude`, `pi`, and `antigravity`; default `codex`. Pi requires the full provider/model ID. Antigravity requires an exact ID reported by `agy models`.
- `MEMORY_CURATED_REVIEW_AI_CLIENT_INSTANCE`: selected local AI Client instance for Curated Memory Review. Default `<provider>.default`.
- `MEMORY_CURATED_REVIEW_MODEL`: model for the separate local Curated Memory reviewer. Default `gpt-5.6-luna` for Codex; Claude uses `haiku` when unset, and Pi requires an explicit full provider/model ID.
- `MEMORY_CURATED_REVIEW_REASONING_EFFORT`: reasoning effort for Curated Memory review. Default `low` for Codex; `none` for Claude's default `haiku` model, which does not support an explicit reasoning-effort level.
- `MEMORY_CURATED_REVIEW_TIMEOUT_MS`: maximum duration of one local review call. Default `90000`.
- `MEMORY_CURATED_REVIEW_MAX_ATTEMPTS`: maximum review attempts before a non-stale worker failure becomes a rejection. Default `2`.
- `MEMORY_CURATED_REVIEW_MAX_PROMPT_TOKENS`: maximum complete review-bundle size. Oversized evidence fails closed instead of being truncated. Default `24000`.
- `MEMORY_CURATED_REVIEW_INITIAL_DELAY_MS`: delay before the local service first checks pending proposals. Default `5000`.
- `MEMORY_CURATED_REVIEW_PUSH_DELAY_MS`: debounce after the proposal tool nudges the local service. Default `250`.
- `MEMORY_CURATED_REVIEW_INTERVAL_MS`: recovery scan interval for pending or expired review leases. Default `60000`.
- `MEMORY_CURATED_REVIEW_BATCH_LIMIT`: maximum proposals leased by one service pass. Default `3`, maximum `20`.
- `API_COOKIE_SECURE`: set `true` behind HTTPS; local HTTP development may use `false`.
- `KOED_BACKUP_STATUS_PATH`: optional path to a redacted JSON backup status file consumed by `/ops/status`. When omitted, backup freshness is reported as `not_configured`.
- `KOED_BACKUP_MAX_AGE_SECONDS`: maximum acceptable age for `lastSuccessfulAt` in the backup status file. Default `86400`.
- `KOED_OPS_REQUEST_METRICS_STATUS_PATH`: optional path to a redacted JSON request-metrics status file consumed by `/ops/status`. This is the integration point for reverse proxy, load balancer, or external telemetry jobs that calculate request latency and error-rate health.
- `KOED_OPS_REQUEST_METRICS_MAX_AGE_SECONDS`: maximum acceptable age for `checkedAt` in the request-metrics status file. Default `300`.
- `KOED_OPS_MAX_RSS_BYTES`: maximum acceptable API process resident set size before `/ops/status` reports runtime resource pressure. Default `1610612736`.
- `KOED_OPS_OPERATOR_EMAILS`: comma-separated allowlist of browser-session email addresses that may access hosted `/ops/status` and `/ops/test-alert` in `private_vps`, `team_self_hosted`, and `koed_managed_cloud` profiles. Local personal/developer profiles do not require this allowlist.
- `KOED_OPS_METRICS_TOKEN`: dedicated monitoring-service bearer credential for the private `/internal/metrics` OpenMetrics endpoint. Keep this identity separate from User sessions, API Tokens, Capture Hook credentials, and device credentials. Do not route the endpoint through the public gateway.
- `KOED_RUNBOOK_BASE_URL`: optional base URL used by `/ops/status` to attach runbook links to generated operational alerts.
- `KOED_OPS_ALERT_WEBHOOK_URL`: optional HTTPS webhook endpoint used by `/ops/test-alert` to validate alert delivery. `/ops/status` reports only that a webhook sink is configured; it does not disclose the URL.
- `KOED_OPS_ALERT_WEBHOOK_TOKEN`: optional bearer token sent only to `KOED_OPS_ALERT_WEBHOOK_URL` during test-alert delivery. It must not appear in `/ops/status`, `/ops/test-alert` responses, diagnostics, logs, or support exports.
- `KOED_CAPACITY_API_TOKEN`: optional API Token consumed by `pnpm hosted:capacity -- run` for personal capture and recall load checks.
- `KOED_CAPACITY_SESSION_COOKIE`: optional browser session Cookie header consumed by `pnpm hosted:capacity -- run` for private operations-status and Team Workspace recall load checks.
- `KOED_CAPACITY_DEVICE_CREDENTIAL`: optional scoped `Koed-Device` credential consumed by `pnpm hosted:capacity -- run` for Team Workspace device-route and local-edge proxy load checks.
- `KOED_CAPACITY_TEAM_WORKSPACE_ID`: optional Team Workspace id consumed by `pnpm hosted:capacity -- run` for Team Workspace recall and local-edge proxy scenarios.
- `KOED_CAPACITY_UPSTREAM_BACKEND_ID`: optional local-edge upstream backend id consumed by `pnpm hosted:capacity -- run --scenario local-edge-team-recall`.
- `KOED_LAUNCH_BASE_URL`: optional running API target consumed by `pnpm team-launch:validate --with-staged-remote`.
- `KOED_LAUNCH_SESSION_COOKIE`: optional browser session Cookie header consumed by staged launch validation for Team Workspace routes.
- `KOED_LAUNCH_DEVICE_CREDENTIAL`: optional scoped `Koed-Device` credential consumed by staged launch validation for Team Workspace routes.
- `KOED_LAUNCH_API_TOKEN`: optional API Token consumed by staged launch validation to prove Team Workspace recall rejects API Tokens.
- `KOED_LAUNCH_TEAM_WORKSPACE_ID`: optional Team Workspace id consumed by staged launch validation; defaults to the synthetic fixture Workspace.
- `KOED_LAUNCH_TEAM_NODE_ID`: optional Memory node id consumed by staged launch validation; defaults to a synthetic fixture node.
- `KOED_LAUNCH_LOCAL_EDGE_BASE_URL`: optional local-edge API target consumed by staged launch validation for proxy probes.
- `KOED_LAUNCH_LOCAL_EDGE_BACKEND_ID`: optional registered upstream backend id consumed by staged launch validation for proxy probes.
- `WORKOS_AUTHKIT_ENABLED`: set `true` on Team Self-Hosted backends that use WorkOS/AuthKit as their browser-session identity provider. A configured Team Self-Hosted backend exposes only WorkOS/AuthKit for browser sign-in; local setup, registration, and password-login routes are unavailable. WorkOS/AuthKit is required for verified Team invite acceptance on Koed-managed cloud. The backend still uses Koed Team Membership, Workspace Access, Share Grants, lifecycle state, and entitlement records for Memory authorization.
- `WORKOS_CLIENT_ID`: WorkOS/AuthKit client id used to build `/auth/workos/login` authorization redirects.
- `WORKOS_API_KEY`: WorkOS server API key used only by `koed-server`/API when exchanging an AuthKit callback code or validating opt-in Agent Registration credentials. It must not be exposed to browser clients, MCP Server, Capture Hook, upstream registries, logs, or diagnostics.
- `WORKOS_REDIRECT_URI`: absolute callback URL registered with WorkOS, normally ending in `/auth/workos/callback`.
- `WORKOS_PROVIDER_ENVIRONMENT`: stable namespace for WorkOS identity mappings, such as `production`, `staging`, or `default`. Provider user ids are unique only inside this namespace.
- `WORKOS_AGENT_REGISTRATION_ENABLED`: opt-in Agent Registration on the existing remote MCP endpoint. Requires remote MCP, supported WorkOS AuthKit sign-in and the existing identity links. Defaults to `false`.
- `WORKOS_AGENT_REGISTRATION_FREE_TIER_CONFIRMED`: explicit Operator acknowledgement of verified entitlement, required when enabling Agent Registration. This is not a billing limit. Do not enable paid WorkOS products for this integration.
- `WORKOS_AGENT_REGISTRATION_ISSUER_URL`: exact default HTTPS AuthKit origin, without path, credentials, port, query or fragment. Custom domains are not required or supported by this integration.
- `WORKOS_AGENT_REGISTRATION_ALLOWED_ORGANIZATIONS`: required comma-separated explicit WorkOS organisation IDs; no wildcard. Team grants additionally require an existing linked organisation-to-Koed-Team mapping.
- `WORKOS_AGENT_REGISTRATION_SCOPES`: configured permission ceiling, default `koed:memory:read`. Add `koed:team:read` for Team recall; `koed:capture` and `koed:local-execution` are separate opt-ins. A token must also carry each scope. Team access remains limited to the mapped Team and current membership, Workspace Access and Share Grants.
- `WORKOS_AGENT_REGISTRATION_REQUESTS_PER_MINUTE`: shared upstream WorkOS API request budget per configured issuer, default `120`, range `1..10000`. Each authenticated HTTP request normally consumes two upstream API requests, after local JWT signature verification. Public signing-key retrieval is separate: the configured issuer's `/oauth2/jwks` only, at most one refresh attempt per 30 seconds per API process, five-minute key cache, five-second timeout and 32-KiB response limit. Eight verifications may run concurrently per API process; excess requests receive a retryable error. Online credential revocation and durable Koed consent are still checked on every HTTP request.
- `WORKOS_AGENT_REGISTRATION_USER_REQUESTS_PER_MINUTE`: authenticated requests per verified local User across registrations, IPs and API/MCP routes. Blank/unset defaults to `max(1, floor(WORKOS_AGENT_REGISTRATION_REQUESTS_PER_MINUTE / 4))`, normally `30`; overrides must be positive and no higher than that default.
- `WORKOS_AGENT_REGISTRATION_REGISTRATION_REQUESTS_PER_MINUTE`: authenticated requests per signed registration subject. Blank/unset defaults to the User limit; overrides must be positive and no higher than the User limit.
- `WORKOS_AGENT_REGISTRATION_PEER_REQUESTS_PER_MINUTE`: coarse outer admission limit per hashed transport IP before signature verification. Blank/unset defaults to `max(1000, WORKOS_AGENT_REGISTRATION_REQUESTS_PER_MINUTE * 10)`, normally `1200`; range `1..1000000`. This is not the normal User fairness boundary. Caller-supplied forwarding headers do not select it. Configure shared rate-limit storage and edge abuse protection for multiple API replicas. Redis counters use atomic Lua `EVAL` with `INCR`, `PTTL` and `PEXPIRE`; restricted Redis ACLs must permit these commands. See [WorkOS Agent Registration](workos-agent-registration.md).

`KOED_BACKUP_STATUS_PATH` should point to JSON written by the deployment's
backup verification job. See [hosted backups](hosted-backups.md) for the
operator runbook. Example status payload:

```json
{
  "status": "ok",
  "provider": "pgbackrest",
  "checkedAt": "2026-07-03T10:00:00.000Z",
  "lastSuccessfulAt": "2026-07-03T09:55:00.000Z"
}
```

The file must not contain storage credentials, customer data, raw Memory,
database URLs, or backup object paths with embedded secrets.

`KOED_OPS_REQUEST_METRICS_STATUS_PATH` should point to redacted JSON written by
deployment telemetry or a scheduled probe. Example payload:

```json
{
  "status": "ok",
  "checkedAt": "2026-07-03T10:00:00.000Z",
  "windowSeconds": 60,
  "requestRatePerSecond": 12.5,
  "p95LatencyMs": 250,
  "p99LatencyMs": 400,
  "errorRate": 0.001
}
```

The file must not contain request bodies, prompts, raw Memory, cookies, API
Tokens, provider secrets, IP addresses unless explicitly approved by deployment
policy, or full URLs containing customer content.

- `BROWSER_PUBLIC_URL`: optional public browser-reachable base URL for the
  existing API process, used when device-enrollment links cannot be built from
  the registered backend URL. Set it to the externally reachable API URL, for
  example `https://koed.example.com` or `https://example.com/koed`. A path
  prefix is preserved in generated approval links and asset requests. It is not
  the URL of a separate browser service. Step-up and device-enrollment pages,
  authentication, and approval JSON all remain on this same origin. Its HTTP
  origin is automatically trusted for same-origin browser writes.
  With TLS termination, also configure secure cookies and make the WorkOS
  callback use this public API origin.
  Registered backend URLs may still contain a reverse-proxy base path. The
  generated activation URL and browser approval requests preserve that path.
- `REDIS_HOST_PORT`: host port mapped to the Redis dependency container when using the Docker Compose starter. Default `16379`.
- `REDIS_URL`: explicit Redis/BullMQ URL consumed by `koed-server`, API, and Worker in external dependency mode when `WORK_QUEUE_BACKEND=bullmq`. For the Docker Compose starter, use `redis://localhost:${REDIS_HOST_PORT}`.
- `WORK_QUEUE_BACKEND`: `bullmq` by default for Redis/BullMQ queues. Set `local` to use the Postgres-backed `local_work_queue` table for API/Worker jobs; this does not require Redis for job queues, though Redis may still be used for rate-limit or cache stores if configured.
- `CROSS_IDENTITY_SYNC_INTERVAL_MS`: Worker interval for durable Cross-Identity
  Sync outbox/inbox processing. Default `1000`; values below `250` are clamped.
- `CROSS_IDENTITY_SYNC_STALE_AFTER_SECONDS`: freshness duration applied after a
  successful source acknowledgement or target processing completion. Default
  `86400`. API and Worker processes for one deployment must use the same value.
  Authenticated durable heartbeats refresh inactive ready relationships;
  overdue replicas become stale and are excluded from Recall until a later
  successful package or valid heartbeat.
- `RETENTION_PURGE_INTERVAL_MS`: Worker interval for claiming and completing
  durable retention purge jobs. Default `1000`; values below `250` are clamped.
- `PRIVACY_SERVICE_URL`: authenticated internal Privacy Service URL consumed by
  the Worker. This dependency is required only when
  `KOED_TEAM_COLLABORATION_ENABLED=true`. Production Team mode requires this
  setting and fails closed for
  Team materialization when the service or pinned classifier is unavailable.
  Personal capture, Projection, LCM, embedding, and Recall continue.
- `KOED_EXTERNAL_PRIVACY_SERVICE_URL`: `koed-server` external-dependency URL
  override for the same service.
- `PRIVACY_SERVICE_TOKEN`: shared internal token required by the Privacy
  Service. Keep it in deployment secret storage and off public networks.
- `PRIVACY_RUNTIME_ENGINE`: `transformers` by default. The separate Linux x64
  Team CPU candidate image selects `onnx-worker`, with its interpreter and pinned
  ONNX dependencies included. It supports CPU only. See [packaging, lifecycle and qualification](privacy-cpu-worker.md).
- `PRIVACY_CPU_WORKERS`: `1` or `2`, default `2` in the packaged CPU candidate.
  Two workers use two intra-op threads each and admit at most two requests;
  one uses four threads and admits one. Native/accelerator execution stays at
  one request. Capabilities report the active profile, reducing pooled admission
  while replacement is validating. This does not widen publication concurrency.
  Both worker counts batch up to eight ready short fields within one request;
  each field has at most 256 tokens and each batch at most 2,048 padded positions.
  The pool also caps combined active positions at 2,048 to bound model activation
  memory. Long fields retain complete existing windows. Field identities and
  result ordering remain independent of batch membership.
- `PRIVACY_RUNTIME_PROVIDER`: Privacy Filter execution preference: `cpu`,
  `auto`, `cuda`, `coreml`, or `dml`. Bundled-local operation inherits the
  product-level `KOED_HARDWARE_ACCELERATION` preference and therefore defaults
  to `auto`; an explicit value remains an Operator override. Candidate
  accelerators require model loading and final-mask parity validation.
  Startup never runs performance calibration. `auto` uses cached measurements
  or starts on CPU when measurements are absent. After readiness, a deferred
  task measures CPU and the candidate accelerator, then stores the measurements.
  Classification remains available during this task. Provider controls serialize
  with calibration, and shutdown cancels calibration that has not started.
  An explicit runtime control request for `auto` also measures providers when needed. Explicit provider choices
  do not require performance calibration. `auto` keeps CPU
  when accelerator pressure is critical or measured benefit is insufficient;
  explicit unavailable providers fail without changing the active runtime.
  Active accelerator inference failure reloads the verified CPU provider and
  retries the side-effect-free classification once. This setting does not
  change Embedding Service acceleration.
  Successful validation and measurements are stored in
  `KOED_PRIVACY_TRANSFORMERS_CACHE/runtime-validation-v1.json`. This file contains
  synthetic validation outputs, with no Personal Memory or Team Memory. The cache
  identity includes model revision, classifier hash, service implementation,
  resolved runtime dependencies, OS version, CPU and GPU identity, GPU driver version, Node version, and model
  cache location. Every startup runs the complete three-input parity corpus on CPU.
  Each provider activation checks the complete corpus against the current CPU baseline.
  Cached measurements avoid repeated calibration but never replace parity checks.
  A changed CPU baseline discards cached measurements.
  An accelerator that fails validation cannot activate. Delete this cache after
  GPU hardware or driver changes to force validation and new measurements.
  Cache write failures do not prevent startup. Model loading still occurs on every
  service start.

- `PRIVACY_GPU_IDLE_UNLOAD_SECONDS`: seconds of Privacy Filter accelerator
  inactivity before the model is unloaded from accelerator memory. Defaults to
  `300`; `0` keeps it resident. The next classification reloads the selected
  provider transparently. CPU inference is unaffected.
- `PRIVACY_RUNTIME_CONTROL_TOKEN`: separate internal credential for detailed
  Privacy Filter runtime diagnostics and provider changes. It is retained only
  by the supervisor/service control boundary and must not be passed to the
  Worker or other classification callers.
- `PRIVACY_FINGERPRINT_KEY`: optional stable key of at least 32 bytes for
  trust-boundary-scoped content fingerprints. Production Team mode requires
  this or derives it from `API_DATA_ENCRYPTION_KEY`/`DATA_ENCRYPTION_KEY`.
- `PRIVACY_SERVICE_TIMEOUT_MS`: Worker request inactivity deadline. Default
  `30000`; valid range `100`–`120000`. Classification uses a versioned internal
  NDJSON response with content-free completed-window and completed-field counters.
  Only validated, consecutive progress within the input-derived work bound renews
  the deadline. A large field can finish while making progress; a stalled call
  still aborts at the configured deadline. Service proxies must forward these
  progress frames without buffering. The complete final result retains the same
  classifier, source-hash, field-path, byte-count and masking validation.
- `PRIVACY_SERVICE_MAX_ATTEMPTS`: bounded Team materialization attempts.
  Default `3`; valid range `1`–`5`.
  A timed-out request, or an explicit capacity response with `Retry-After`,
  returns to durable retry immediately instead of exhausting immediate HTTP
  attempts against occupied inference capacity.
- Transient Privacy Service and Team-safe embedding failures remain durable
  pending work. PostgreSQL notifications wake immediate work, while each
  Worker keeps one exact timer for the earliest persisted retry, claim-expiry,
  or stale-lock deadline. Processing failures use bounded backoff and long
  inference renews its fenced claim; neither path uses an idle polling interval.
- `PRIVACY_MATERIALIZATION_TARGET_LIMIT`: Team targets reconciled per Worker
  pass. Default `25`; valid range `1`–`100`.
- `PRIVACY_MATERIALIZATION_MAX_FRONTIER_BYTES`: maximum source frontier bytes
  admitted to one materialization. Default `67108864`; valid range `1024`–
  `268435456`.
- `PRIVACY_MATERIALIZATION_MAX_RECORDS`: maximum source records admitted to one
  materialization. Default `20000`; valid range `1`–`100000`.
- `PRIVACY_SERVICE_HOST` / `PRIVACY_SERVICE_PORT`: bind address and port for the
  service process. Defaults to `127.0.0.1:8092`.
- `PRIVACY_MAX_FIELDS`, `PRIVACY_MAX_FIELD_BYTES`,
  `PRIVACY_MAX_REQUEST_FIELD_BYTES`, and `PRIVACY_MAX_BODY_BYTES`: the shared,
  versioned Privacy transport contract. Values are fixed at `128`, `262144`,
  `1048576`, and `2097152`; startup rejects deployment overrides that differ.
  Limits measure field count, one field's UTF-8 bytes, all field UTF-8 bytes,
  and the encoded request body respectively. The pinned byte-level tokenizer
  has a `262144`-token outer field guard while model inference remains bounded
  to a 256-token core plus 128 context tokens on either side.
- CPU Privacy inference caps the ONNX session at four intra-operation threads
  (or the available CPU count when lower) and one inter-operation thread. This
  avoids oversized thread pools competing with other services for small,
  sequential windows. Model weights, complete window coverage, calibration,
  decoding, and the existing provider parity checks remain unchanged.
- A semantic preview admits at most 65,536 classification fields, 64 MiB of
  classification text, and 80 MiB for its complete encoded canonical payload.
  Privacy work persists deterministic 16-field cache chunks. Each limit has
  one meaning; these whole-preview limits bound trusted Worker finalization
  memory and do not alter the Privacy request limits.
- Shared Memory classification sends at most one manifest chunk per request,
  normally at most 8 KiB of text. A target's turn admits at most two requests
  and normally 16 KiB, yielding after five seconds between requests. The Worker
  also yields between targets after that time budget. One larger indivisible
  field is admitted alone and receives complete, overlapping window inference;
  it is never truncated. Split chunks save encrypted, owner-bound field results
  after each response and reconstruct the original manifest chunk after every
  field is available. Restart and transient retry reuse those verified results.
  Yielded targets return to the existing durable eligibility ordering.
- The general/native Privacy Service admits one classification request at a time;
  the packaged two-worker CPU candidate admits at most two. Excess
  authenticated requests receive `503` with `Retry-After`; they do not enter
  an unbounded inference queue. Admission occurs before HTTP body buffering.
  Client disconnect cancels remaining fields and model
  windows after the current native inference returns. Cancellation produces
  no partial classification response and does not trigger provider fallback.
  The packaged Linux CPU candidate instead terminates a cancelled inference
  child and validates replacement capacity under its bounded restart policy;
  [worker lifecycle details](privacy-cpu-worker.md) apply only to that engine.
  Complete source, classifier, policy, consent and publication checks remain
  required after all manifest chunks finish.
- Complete semantic-preview reconstruction and publication use one
  deployment-wide PostgreSQL advisory-lock slot. The slot is non-blocking,
  crash-released, and fixed at one. The opt-in maximum-preview capacity test
  (`KOED_RUN_PRIVACY_CAPACITY_TESTS=1`) measures finalization at the full 64 MiB
  classification-text ceiling; the reference Linux/Node run required hundreds
  of MiB of transient heap, so additional concurrent finalizations are not
  admitted without new measured capacity evidence.
- `koed models status --kind privacy --json` and `koed models
  install --kind privacy --json`: verify or install the pinned local Privacy
  Service model, tokenizer, decoder, and calibration assets in Koed's
  content-addressed model cache. Runtime configuration cannot silently select a
  different classifier generation.
- `COLLABORATION_REPLAY_PRUNE_INTERVAL_MS`: Worker interval for pruning expired
  collaboration replay events after advancing a durable scope-bound low-water
  mark. Default `60000`; values below `1000` are clamped.
- `COLLABORATION_REPLAY_PRUNE_BATCH_LIMIT`: maximum expired collaboration
  replay events removed in one transaction. Default `1000`; values above
  `10000` are clamped.
- `EMBEDDING_SERVICE_HOST_PORT`: host port mapped to the Embedding Service dependency container when using the Docker Compose starter. Default `3800`.
- `EMBEDDING_SERVICE_URL`: explicit Embedding Service URL consumed by `koed-server`, API, and Worker in external dependency mode. For the Docker Compose starter, use `http://localhost:${EMBEDDING_SERVICE_HOST_PORT}`.
- `KOED_MODELS_DIR`: optional shared model directory for bundled-local model install and Docker Compose model mounts. Defaults to `KOED_HOME/models`.
- `KOED_EMBEDDING_MODEL_URL` / `KOED_EMBEDDING_MODEL_SHA256`: optional custom artifact URL and expected SHA-256 used by `koed models install --kind embedding`. When unset, Koed installs the default pinned Qwen embedding model. Install writes to `KOED_MODELS_DIR`/`KOED_HOME/models` unless `KOED_EMBEDDING_MODEL_PATH` overrides the destination.
  The installer, Embedding Service and worker use the first non-empty checksum
  from `MODEL_ARTIFACT_SHA256`, `EMBEDDING_MODEL_ARTIFACT_SHA256` and
  `KOED_EMBEDDING_MODEL_SHA256`, in that order. They accept 64 hexadecimal
  characters and store the checksum in lowercase. Setting a checksum override
  disables automatic MLX selection.
- `KOED_BUNDLED_POSTGRES_MODE`: deprecated. Bundled-local Postgres is native-only; `compose` is ignored and missing native binaries report setup guidance.
- `KOED_POSTGRES_BIN_DIR`: directory containing native `initdb`, `pg_ctl`, `psql`, `pg_dump`, and `pg_restore` binaries for bundled-local Postgres. Defaults to `KOED_HOME/runtime/postgres/bin`, then packaged Desktop resources when running packaged Desktop, with source-checkout `vendor/postgres/bin` only as a development fallback. Individual startup binary overrides are also available with `KOED_POSTGRES_INITDB_BIN`, `KOED_POSTGRES_PG_CTL_BIN`, and `KOED_POSTGRES_PSQL_BIN`; hosted backup commands may use `PSQL_BIN`, `PG_DUMP_BIN`, and `PG_RESTORE_BIN` for external database operators.
- `KOED_POSTGRES_DATA_DIR`, `KOED_POSTGRES_RUN_DIR`, `KOED_POSTGRES_LOG_PATH`: optional native bundled-local Postgres data, socket/runtime, and log paths. Defaults live under `KOED_HOME`.
- `KOED_BUNDLED_EMBEDDING_MODE`: deprecated. Bundled-local Embedding Service is native-only; `compose` is ignored and missing native assets report setup guidance.
- `KOED_EMBEDDING_LLAMA_SERVER_BIN`: llama-server executable for the native bundled-local Embedding Service. Defaults to `KOED_HOME/runtime/llama.cpp/llama-server`, then packaged Desktop resources when running packaged Desktop, with source-checkout `vendor/llama.cpp/llama-server` only as a development fallback; the Docker default `EMBEDDING_LLAMA_SERVER_BINARY=/opt/llama.cpp/llama-server` is ignored for native auto-detection unless overridden with this setting.
- `KOED_EMBEDDING_ACCELERATION`: embedding acceleration policy: `auto`, `cpu`, `metal`, or `cuda`. Native bundled-local runs default to `auto`; CPU Docker Compose defaults to `cpu`. `auto` prefers Metal on Apple Silicon and CUDA on Linux/WSL when the selected llama-server reports a compatible device, then falls back visibly to CPU. Explicit GPU policies fail instead of falling back.
  The next stable release defaults to [Swift MLX](swift-mlx-qualification.md)
  for fresh bundled-local homes on native Apple silicon with macOS 26 or later
  when Metal and inference checks pass and no release exclusion applies.
  See [Mac setup](running-koed.md#swift-mlx-release-candidates).
  An existing native receipt takes priority over new-install defaults.
  MLX requires the pinned directory and Metal. A failed launch keeps that
  selection. To use the CPU with an existing MLX database,
  [review a switch to GGUF on CPU](running-koed.md#review-a-switch-between-gguf-and-mlx).
- `KOED_HARDWARE_ACCELERATION`: persisted local inference preference used by Koed Desktop. `auto` enables compatible local acceleration and `cpu` disables it. Service-specific `KOED_EMBEDDING_ACCELERATION` or `PRIVACY_RUNTIME_PROVIDER` environment values remain Operator overrides and make the Desktop control read-only.
  Desktop saves its preference in the local server configuration; an environment
  value remains authoritative. Generated root environment files leave these
  optional overrides unset so onboarding and Settings can manage the preference.
  For older generated `.env` files, remove copied `KOED_HARDWARE_ACCELERATION=auto`,
  `KOED_EMBEDDING_ACCELERATION=auto`, and `PRIVACY_RUNTIME_PROVIDER=auto` entries
  if Desktop should control processing. Keep them when an Operator intends to
  enforce the policy; explicit `auto` overrides remain authoritative.
  The Services Settings control shows the saved choice separately from
  authenticated live execution. Saving
  a preference leaves stopped services stopped. For an owned running runtime,
  Desktop confirms shutdown before saving and checks readiness after restart.
  External services and another installation's runtime remain read-only. Changing
  the preference neither installs Privacy Filter nor removes CUDA assets.
- `KOED_EMBEDDING_DEVICE`: optional exact llama-server device identifier, such as `CUDA0`. The device must match the requested backend.
- `KOED_EMBEDDING_GPU_IDLE_UNLOAD_SECONDS`: seconds of accelerator inactivity before llama-server unloads the embedding model or Koed stops the Swift MLX child. Defaults to `300`; `0` keeps it resident. CPU execution does not use this policy.
- `EMBEDDING_LLAMA_N_THREADS`: llama-server CPU threads for generation and batch work (`--threads` and `--threads-batch`). Defaults to half the logical CPUs, at least `1`. On machines with two hardware threads per core, this is the physical core count. On Apple Silicon base chips, it is the performance core count. Raise it for faster CPU-only embedding when Koed has the machine to itself.
- `EMBEDDING_LLAMA_N_CTX`, `EMBEDDING_LLAMA_N_BATCH`, and `EMBEDDING_LLAMA_N_UBATCH`: context, logical batch, and physical microbatch sizes. The defaults are 8192, 8192, and 512. The bounded context and microbatch avoid allocating accelerator buffers for unused 32K context or the entire logical batch while preserving the 4096-token embedding input contract.
- `KOED_PACKAGED_DESKTOP=1`: selects packaged Desktop resolver behavior. Packaged Desktop does not use source-checkout fallbacks. For packaged standalone `koed-server`, `KOED_JS_RUNTIME_ROOT`, `KOED_REPO_ROOT`, `KOED_PACKAGED_RESOURCES_PATH`, and `KOED_ALLOW_PACKAGED_SOURCE_FALLBACK` cannot select service code; startup and MCP setup require a compatible authenticated runtime generation. `resolveKoedAppRuntime` maps an already-selected generation to paths but does not authenticate or pin it. `status --json` and `doctor --json` report runtime artifact source diagnostics without launching service code from the current directory or checkout.
- `KOED_EMBEDDING_HOST`, `KOED_EMBEDDING_PORT`: host and port for the native bundled-local Embedding Service. Defaults to `127.0.0.1` and `EMBEDDING_SERVICE_HOST_PORT`/`3800`.
- `KOED_RESOURCE_PROFILE`, or `resourceProfile` in `~/.koed/config/server.json`: how much of the machine local `koed-server` services can use. The environment value wins over the file. Values are `low`, `balanced` (the default), and `full`. A profile fills in the settings below only where they are not set explicitly in the environment or the repository env file. Restart local services to apply a change.
- Desktop **Settings → Services → Performance** saves `resourceProfile` and
  `resourceOverrides` in `KOED_HOME/config/server.json`. Optional override fields
  are `backgroundNice` (integer `0`–`19`), `embeddingThreads` (positive integer),
  and `transcriptPollMs` (integer `1`–`60000`). The sliders offer 1 through the
  device's logical CPU count and 1–60 seconds. Explicit environment or repository
  env-file values win over these saved overrides; saved overrides win over the
  profile. `LLAMA_N_THREADS` is also an explicit embedding-thread override.
  Blank thread values count as unset. For example, `EMBEDDING_LLAMA_N_THREADS=`
  does not hide a value in `LLAMA_N_THREADS`.
  Selecting a profile in Desktop clears its individual saved overrides. Desktop
  preserves unrelated configuration fields and uses the same stopped-runtime
  ownership lock as other runtime configuration changes. The preferences take
  effect on the next service start; saving while stopped does not start services.

  | Profile    | `KOED_BACKGROUND_NICE` | `EMBEDDING_LLAMA_N_THREADS`                 | `MEMORY_CODEX_TRANSCRIPT_POLL_MS` |
  | ---------- | ---------------------- | ------------------------------------------- | --------------------------------- |
  | `low`      | `19`                   | a quarter of the logical CPUs, at least `1` | `15000`                           |
  | `balanced` | default (`10`)         | default (half the logical CPUs)             | default (`1000`)                  |
  | `full`     | `0`                    | all logical CPUs                            | default (`1000`)                  |

  `external` runtime mode ignores the profile.

- `KOED_BACKGROUND_NICE`: scheduling priority (nice value, `0`-`19`) for local `koed-server` services. Defaults to `10`. `0` keeps normal priority. The supervisor lowers its own priority before it starts services, so Postgres, the Embedding Service, llama-server, the API, the worker, the Local AI Runtime, and their child processes run at this value. Foreground apps then get the CPU first when the machine is busy. Koed still uses idle CPU. The supervisor never raises the priority, and an invalid value falls back to `10`. `external` runtime mode keeps normal priority.
- `KOED_PDS_LAN_PORT`: private HTTP endpoint for trusted-overlay Desktop
  pairing and local PDS relay gateway traffic. Defaults to `3310`. Koed binds
  one concrete available non-loopback private IPv4 interface for this listener;
  it does not bind a wildcard or public address. Tailscale addresses in
  `100.64.0.0/10` are supported for pairing. Keep it off the public internet;
  changing it is intended for a local port conflict, not as an authentication
  control.
- `PDS_LOCAL_CONTROL_URL`: optional exact loopback origin for the local API used
  by SSH-only `personal-sync join redeem`; when omitted, Koed derives it from
  local API port configuration. `PDS_CONTROL_URL` is never used for local
  reconciliation, and non-loopback origins are rejected.
- `koed runtime status --provider homebrew --json`: macOS, Linux, and WSL diagnostic command for Homebrew-backed native runtime assets. It does not install packages or mutate Homebrew state.
- `koed runtime install --provider homebrew --dependency-mode bundled-local --json`: explicit macOS, Linux, and WSL install command that may run Homebrew for missing `postgresql@17`, `pgvector`, and `llama.cpp`, links selected binaries under `KOED_HOME/runtime`, and writes metadata under `KOED_HOME/cache`.
- `koed-server` writes Desktop's app-provisioned local credential under `KOED_HOME/config/local-app-credential.json` without exposing the API Token in status output.
- `WORKER_NODE_ENV`: runtime environment for the worker service.
- `MEMORY_RAW_PROJECTION_BATCH_LIMIT`: maximum raw rows projected per actor on each worker catch-up pass. Default `1000`.
- `MEMORY_RAW_PROJECTION_ACTOR_LIMIT`: maximum memory owner scopes checked on each worker catch-up pass. Default `10`.
- `KOED_PROJECTION_PASS_TIMINGS=1` enables an info-level Worker event for each Projection pass. It reports elapsed time, time between passes, stage durations, projected row counts and admission waits. These events exclude source content and identities. Enable it for a bounded investigation and unset it afterwards.

- `MEMORY_HISTORICAL_IMPORT_BATCH_ROWS`: maximum raw rows selected for one historical Projection batch. Segments stay atomic: if the oldest pending segment alone is larger than this cap, Koed projects that segment by itself in its own batch, so it cannot block later segments. The same applies to the first segment after one still waiting for an agent seal. Default `500`; valid range `1`–`1000`.
- `MEMORY_HISTORICAL_IMPORT_BATCH_BYTES`: maximum raw payload bytes selected for one historical Projection batch. An oldest segment larger than this cap is projected by itself, as for the row cap. Default `4000000`; valid range `1`–`10000000`.
- `MEMORY_HISTORICAL_IMPORT_BATCH_RUNTIME_MS`: historical Projection runtime budget. Koed yields between segments after this budget expires. If segments waiting for an agent seal use up the budget, Koed still processes the first actionable segment before yielding. Default `15000`; valid range `100`–`60000`.
- `MEMORY_HISTORICAL_IMPORT_CONCURRENCY`: historical Projection worker slots. Must remain `1`; values outside `1`–`1` fail configuration validation.
- `MEMORY_HISTORICAL_IMPORT_LIVE_BACKLOG_MAX`: live raw-Projection rows permitted before historical admission pauses. Default `0`; valid range `0`–`10000`. Rows that a Projection pass left waiting for an agent seal do not count while their turn stays open. An open turn has no completion signal and activity within `MEMORY_AGENT_TURN_STALE_MS`. Rows that Projection has not scanned yet, including user, system and raw-only rows, still count. Diagnostics report these rows as `parkedLiveProjectionRows`. Once a turn completes or goes stale, its rows count again.
- `MEMORY_HISTORICAL_IMPORT_API_READY_URL`: optional worker-visible API readiness override for historical admission. When omitted, Koed derives `/ready` from `MEMORY_API_URL`; if neither URL is configured, historical batches fail closed.
- `MEMORY_HISTORICAL_IMPORT_API_READY_TIMEOUT_MS`: timeout for that API readiness probe. Default `1000`; valid range `100`–`10000`.
- `MEMORY_HISTORICAL_IMPORT_ENABLED`: set to `false` to disable automatic
  historical ingestion in the supervised Local AI Runtime. Independent
  provider-neutral coordinators run for each enabled supported AI Client
  (Codex, Claude Code, and Pi); one client's discovery or retry state does not
  block another. Candidate discovery retries transient failures before freezing
  a cohort. Raw production is nevertheless serialized by one shared runtime
  lease so separate providers cannot pass advisory admission concurrently.
- `MEMORY_HISTORICAL_IMPORT_LOOKBACK_DAYS` accepts `all`, a positive whole number of days before the first scan, or `none` for live Capture only. A non-empty value takes precedence over Desktop and makes the control read-only. With no environment override, Koed uses `historicalImportLookbackDays` in `$KOED_HOME/config/server.json` when set.
- On the first local start after an upgrade, Koed saves **30 days** for existing profiles with no saved range. This covers clients you connect later. Koed recognises a previously used profile by its client connections, watcher or import files, saved local ports, initialised local database, or successful setup verification. Koed records the check in `$KOED_HOME/config/history-range-migration-v1` so it runs only once.
- New Desktop installations ask you to choose a range before importing history. If neither the environment nor the profile sets a range, each importer keeps its recorded depth and a new import defaults to all available history.
- In **Settings → History**, use the slider or enter an exact day count for all connected AI Clients, including Antigravity CLI and App. If their inherited ranges differ, the field shows **Varies** until you choose a shared range. **Apply and restart** stops running local services, saves the preference, then restarts them. When services are stopped, **Save** leaves them stopped. A shorter range keeps previously imported Conversations. Choose **New** to stop automatic history imports while keeping live Capture. The shared range respects Capture Policy and any existing refusal to import Antigravity history.
- `MEMORY_HISTORICAL_IMPORT_WINDOW_DAYS` sets the width of each window in whole days, default 7. Each window can span several pages of 50 Conversations. Empty weeks advance immediately. Restart the Local AI Runtime to apply a change. Completed sources keep their outcomes and ongoing sources keep their registered frontiers.
- `MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_ROWS`: maximum canonical raw items in
  one Local AI Runtime historical upload. Default `500`; valid range `1`–`500`.
- `MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_BYTES`: maximum serialized canonical
  raw-item bytes in one Local AI Runtime historical upload. Default `3800000`;
  valid range `1024`–`3800000`. Codex historical import sends a single record
  that exceeds the row or byte limit in an upload of its own, up to the 1,000
  items and 4,000,000 bytes the API accepts. Codex writes such records, for
  example a subagent's compacted parent history. A larger record skips its
  Conversation with `historical_record_exceeds_batch_limit`, which the Local AI
  Runtime logs.
- `MEMORY_HISTORICAL_IMPORT_SOURCE_BATCH_RUNTIME_MS`: maximum parser runtime
  before the Local AI Runtime yields at a complete record. Default `15000`;
  valid range `100`–`60000`.
- `MEMORY_HISTORICAL_IMPORT_JOURNAL_BATCH_BYTES`: target complete source bytes
  appended to the Conversation Source Journal in one coordinator pass across
  every supported AI Client. One complete source record may exceed the target
  up to the source-record ceiling. Default `4194304`; valid range
  `1024`–`4194304`.
- Explicit batch limits in an existing environment still take precedence. Smaller
  batches can reduce peak memory and shorten individual transactions on busy
  or memory-constrained machines, at the cost of more requests.
- `MEMORY_RAG_ROLLUP_CANDIDATE_LIMIT`, `MEMORY_RAG_LEAF_CANDIDATE_LIMIT`, `MEMORY_RAG_FRESH_EVENT_CANDIDATE_LIMIT`, `MEMORY_RAG_RAW_FALLBACK_CANDIDATE_LIMIT`, `MEMORY_RAG_SCOPED_LEAF_CANDIDATE_LIMIT`: optional per-stage retrieval candidate limits. Leave blank to use code defaults derived from the requested result limit.
- `MEMORY_RAG_ROLLUP_RESULT_LIMIT`: optional cap on rollup results admitted into final recall evidence.
- `MEMORY_RAG_RAW_FALLBACK_ENABLED`: set `false` to disable raw fallback retrieval.
- Production recall uses semantic candidate generation plus narrowed exact
  checks. BM25 and lexical baselines exist only in the Retrieval Arena.
- `MEMORY_RAG_ROLLUP_MIN_SCORE`, `MEMORY_RAG_SCOPED_LEAF_MIN_SCORE`, `MEMORY_RAG_LEAF_MIN_SCORE`, `MEMORY_RAG_FRESH_EVENT_MIN_SCORE`, `MEMORY_RAG_RAW_FALLBACK_MIN_SCORE`: optional per-stage minimum score thresholds. Leave blank to use the default threshold of `0`.
- `MEMORY_EVENT_MAX_TOKENS`: soft token target for projected semantic Memory Event bundle rollover. Default `2048`; values above `32768` are clamped to the Qwen operational cap. Projection rolls over only between complete source items at this target.
- `MEMORY_AGENT_TURN_STALE_MS`: quiet-time fallback for sealing an incomplete agent-turn Memory Event during catch-up if no turn-complete Capture Hook or next user prompt arrives. Default `900000` (15 minutes). Set `0` only in tests or controlled recovery runs to seal any incomplete agent turn immediately.
- `SEMANTIC_MEMORY_REBUILD_DEBOUNCE_MS`: debounce before rebuilding and re-embedding semantic Memory Events after a display item is deleted. Default `300000` (5 minutes). Set `0` only in tests or controlled repair runs.
- `MEMORY_LCM_LEAF_EVENT_THRESHOLD`: event count threshold for creating LCM placeholders. Default `100`.
- `MEMORY_LCM_LEAF_TOKEN_THRESHOLD`: semantic `memory_event.content` token threshold for creating LCM placeholders. Default `32768`; values above `32768` are clamped to the Qwen operational cap. Provenance payload JSON is not counted.
- `MEMORY_LCM_FRESH_EVENT_TAIL`: recent event tail excluded from LCM placeholder creation. Default `10`.

  New LCM leaves may read the immediate next eligible Memory Event as a separately
  labelled context-only input. It can complete a statement or resolve a tool
  result at the leaf boundary; unrelated content is not summarised. This does not
  count that event as covered or remove it from the fresh tail. The event is a
  separate dependency for input revision checks and invalidation. No next event
  is invented or awaited indefinitely at force/finalize boundaries. Full context
  text participates in local worker prompt admission and is supplied only to the
  final source shard, not raw rollup/reduction inputs. Existing completed
  summaries are not automatically rewritten.

- `MEMORY_LCM_COMPACTION_MAX_EVENTS`: maximum eligible Memory Events admitted to one owner-scoped LCM compaction reconciliation batch. Default `1000`; maximum `10000`.
- `MEMORY_LCM_DEPTH1_FANOUT`: leaf fanout for depth-1 LCM placeholder creation. Default `20`.
- `EMBEDDING_MODEL_KEY`: supported embedding model key. The embedding service maps this key to an internal supported model definition and fails startup for unknown keys. Default and currently supported key: `qwen3-0.6b`.
- `EMBEDDING_SERVICE_TOKEN`: shared internal token required by embedding endpoints when configured. `pnpm env:setup` generates this for Docker Compose deployments.

The CUDA Docker starter is an explicit override and requires a working NVIDIA
Container Toolkit:

```bash
docker compose \
  -f examples/docker-compose/docker-compose.yml \
  -f examples/docker-compose/docker-compose.cuda.yml \
  up --build
```

Use the equivalent two files under `examples/server-compose` for a server
deployment. The CUDA image is pinned by digest and forced to `cuda`; a missing
container GPU therefore fails visibly. Do not set a backend-class label: Koed
derives the capacity backend from the supervised process.

The redistributable native Linux CUDA payload is built with pinned CUDA Toolkit
12.4 and requires NVIDIA Linux driver 550.54.14 or newer. Runtime compatibility
is still established by the packaged launcher and `llama-server --list-devices`;
the version floor alone never asserts that a device is usable.
Generated CUDA binaries are not committed to Git. The optional Linux native CI
job and trusted default-branch cache workflow build on GitHub-hosted Ubuntu
22.04 only when the content-addressed pinned recipe is missing. Releases consume
the validated cache and publish a versioned archive, SHA-256 sidecar, and
provenance manifest; ordinary CI and local setup do not compile CUDA.

- `EMBEDDING_SERVICE_HEALTH_TIMEOUT_MS`: timeout for API/worker embedding service health probes used by status and access-check routes. Default `1000`.
- `EMBEDDING_QUERY_INSTRUCTION_ENABLED`: whether semantic recall query embeddings use the Qwen-style `Instruct: ...\nQuery: ...` wrapper. Default `true` for Qwen3 embedding models. Set `false` to compare retrieval or benchmark behavior without query instructions. Stored Memory Event, Memory Node, message, and other source embeddings are not prefixed.
- `EMBEDDING_QUERY_INSTRUCTION`: optional instruction text for semantic recall query embeddings. Leave blank to use the Koed default instruction for retrieving relevant Memory Events, conversation items, and summaries.
- `EMBEDDING_LOG_LEVEL`: embedding service structured JSON log level. Default `info`; use `debug` for scheduler, chunking, and batching details.
- `EMBEDDING_BATCH_LIMIT`: embedding service batch limit.
- `EMBEDDING_REQUEST_TIMEOUT_MS`: maximum time the Worker allows an internal
  embedding request to run. Long LCM sources are submitted individually and
  retain their queue lease while this bounded request is active.
- `EMBEDDING_CAPACITY_REFINED_DELAY_MS`: delay after Worker startup before the
  longer refined capacity calibration runs. Default `1800000` (30 minutes);
  accepted values range from `1000` to `86400000` milliseconds.
- `KOED_EMBEDDING_POOL_KEY`: stable infrastructure identity for one equivalent
  embedding worker pool. Different CPU, Metal, CUDA, model, or execution pools
  must use different bounded keys so their profiles coexist. Default `default`
  for a single local pool.
- `EMBEDDING_MAX_TOKENS`: Koed adapter chunking limit and the hard cap for a single projected source item before forced split metadata is used. Default `4096`; values above `32768` are clamped by the embedding service and values above the configured llama context or batch envelope are reduced to that limit.
- `EMBEDDING_MAX_TEXT_CHARS`: transport and abuse guard for the maximum characters accepted for any single embedding text before model processing. The Worker divides a larger logical source into bounded transport segments without splitting Unicode characters, then restores one continuous source-level embedding chunk sequence from the responses. It is not a semantic chunking limit.
- `EMBEDDING_MAX_REQUEST_CHARS`: transport and abuse guard for the maximum total characters the Worker sends, and the Embedding Service accepts, in one embedding request before model processing. It is not a semantic chunking limit.
- `EMBEDDING_LLAMA_N_CTX`: llama.cpp context size for the embedding service. Default `8192`; values above `32768` are clamped by the embedding service. The default leaves headroom above the 4096-token embedding input limit without reserving an unused 32K accelerator context.
- `EMBEDDING_LLAMA_N_BATCH`: llama-server logical execution batch capacity. This is a runtime throughput and capacity knob, not Koed's semantic chunk size; keep it large enough for `EMBEDDING_MAX_TOKENS` plus batching/headroom.
- `EMBEDDING_LLAMA_N_UBATCH`: llama-server physical microbatch capacity. Current llama.cpp embedding servers reduce the effective logical batch to this value when it is lower than `EMBEDDING_LLAMA_N_BATCH`, so Koed uses the smaller capacity for chunking and batching. Switching between GGUF and MLX with an existing index requires the default of `512` for both this setting and its `LLAMA_N_UBATCH` alias.
  For MLX, Koed counts tokens in the trimmed text of each split chunk.
  Batches include one end token per row and must fit within 8,192 tokens
  before padding and 16,384 tokens after padding.
- `EMBEDDING_LLAMA_BATCH_TOKEN_HEADROOM`: token safety margin subtracted from `EMBEDDING_LLAMA_N_BATCH` when chunking and batching embedding texts. Default `8`; this avoids tokenizer boundary cases where a nominal 8192-token text becomes 8193 tokens at model execution time.

For Swift MLX, Koed also limits each batch to 512 inputs, 8192 tokens
including one end token per input, and 16384 tokens after padding every
input to the longest one. Koed sends smaller batches when needed and
keeps the inputs in order.

## Transcript Watcher Values

`koed-server` passes these local values to the provider Transcript Watchers
hosted by its supervised Local AI Runtime:

- `CODEX_HOME`: Codex state root. Transcript Watcher defaults to its `sessions` directory, or `~/.codex/sessions` when unset.
- `MEMORY_CODEX_TRANSCRIPT_ROOTS`: optional platform path-delimited list of explicit transcript roots. When non-empty, replaces the `CODEX_HOME/sessions` default; it never broadens scanning to arbitrary home directories.
- `MEMORY_CODEX_TRANSCRIPT_WATCHER_ENABLED`: watcher supervisor switch. Default `true` for developer/local-personal runtime modes. External runtime mode cannot enable the watcher; capture must run through a local-personal `koed-server`.
- `MEMORY_CLAUDE_TRANSCRIPT_WATCHER_ENABLED`: Claude watcher switch with the same runtime-mode boundary. Claude capture uses private Hook signals and provider source files under the configured Claude home rather than Codex transcript roots.
- `PI_CODING_AGENT_DIR`: custom Pi profile home. Koed preserves profile boundary for package setup, model authentication, and default session discovery.
- `PI_CODING_AGENT_SESSION_DIR`: explicit Pi persistent session root.
- `MEMORY_PI_TRANSCRIPT_WATCHER_ENABLED`: Pi watcher switch. Pi capture uses content-free extension signals plus periodic persistent-session filesystem discovery.
- `MEMORY_PI_TRANSCRIPT_MAX_BYTES_PER_BATCH`: maximum complete Pi JSONL bytes journaled and consumed per bounded page. Default `4194304`; minimum `1024`; maximum `16777216`.
- `MEMORY_CODEX_TRANSCRIPT_DEBOUNCE_MS`: coalescing delay for filesystem notifications and Capture Hook wake signals. Default `200`.
- `MEMORY_CODEX_TRANSCRIPT_MAX_ENTRIES_PER_SCAN`: maximum filesystem entries inspected per scan. Default `4000`.
- `MEMORY_CODEX_TRANSCRIPT_MAX_FILES_PER_SCAN`: maximum transcript files processed per scan. Default `200`.
- `MEMORY_CODEX_TRANSCRIPT_MAX_BYTES_PER_BATCH`: maximum sequential transcript bytes parsed per watcher page. Default `1048576`.

## AI Client Values

These values are copied into the AI Client configuration and are not consumed automatically by Docker Compose:

- `KOED_PROMPT_DIR`: optional directory containing Markdown prompt overrides
  for local/self-hosted Koed prompt surfaces. Override files must mirror the
  bundled root `prompts/` layout and keep matching frontmatter ids. A configured
  override directory must exist and be readable; individual files omitted from
  a valid directory fall back to bundled defaults. Malformed prompt files,
  wrong ids, empty files, missing required runtime placeholders, or unresolved
  template placeholders fail loudly. Prompt overrides can adjust wording and
  add optional content, but code still owns required placeholders, JSON schemas,
  parser validation, source serialization, authorization, redaction, and
  retrieval boundaries. LCM overrides must declare
  `output_schema: lcm-semantic-summary-v1` in frontmatter and produce that
  contract. The LCM Summary Service validates all four LCM prompt contracts
  before listing pending work or calling Codex. Overrides copied from an earlier
  build that produce `lcm-structured-summary-v1` output must be updated or
  removed; incompatible overrides fail with an actionable error. MCP builds
  carry the bundled defaults inside the deployed runtime. `pnpm codex:bootstrap` resolves relative override paths
  against the Koed checkout and writes an absolute directory into the persistent
  MCP environment, so opening Codex from a different Project does not change
  which prompts are loaded. LCM summaries, Memory Answer, and generated session
  titles persist the frontmatter version of the prompt that produced them.

- `MEMORY_API_URL`: API URL used internally by the `koed-server`-supervised Local AI Runtime. The MCP adapter and Supported Capture Hook do not receive it through MCP configuration.
- `KOED_EVAL_NO_LEXICAL_INDEX_MANIFEST` and
  `KOED_EVAL_NO_LEXICAL_INDEX_PROOF_SHA256`: Retrieval Arena-only settings for
  a separate no-anchor runtime. Both must be set together; the proof value is
  the SHA-256 of the exact local manifest bytes. The API validates the manifest
  against `MEMORY_API_URL`, the effective embedding model, and each document's
  summary-only input, generation, source hash, and vector checksum in the exact
  live isolated database/schema and document set before advertising the
  isolated-index capability. Leave both unset for normal production retrieval. The older
  `KOED_EVAL_RETRIEVAL_COMPOSITION` string is not trusted as a capability.
- `MEMORY_API_TOKEN`: User-owned Personal API Token provisioned for a supervised
  Local AI Runtime. `developer` and `local-personal` runtime modes require it
  before starting that runtime. `external` mode does not supervise a Local AI
  Runtime and does not require or receive this setting. The token does not grant
  Team administration; Team authority comes from verified identity, Team
  Membership, and roles. Operators can inspect and revoke local token records
  with `pnpm api-token:list` and `pnpm api-token:revoke`; it is not written into
  MCP configuration.
  When Hosted Personal Source Replication is explicitly enabled, the Worker
  uses this local API bridge to request an owner-bound encrypted embedding
  artifact from the enrolled upstream before local inference. Missing local
  bridge configuration fails closed; it does not silently spend local compute
  or create a second vector. When no hosted policy is active, one capable PDS
  device obtains the exact relay claim before embedding synchronized source.
  `getPdsLocalSyncStatus` and operator diagnostics expose only aggregate
  authority, lease, intent, and accepted-artifact counts.
- `MEMORY_RAW_INGEST_BATCH_BYTES`: target maximum request size for canonical conversation-item ingestion batches. Default `180000`. Oversized logical items use at most 64 transport chunks of 256 KiB each and fail before upload above the 16 MiB logical-item ceiling.
- `MEMORY_API_REQUEST_TIMEOUT_MS`: timeout for Local AI Runtime API calls. Default `60_000`.
- `KOED_AI_CLIENT_INSTANCE_REGISTRY`: explicit JSON registry of local AI Client instances probed by the Local AI Runtime. Default `KOED_HOME/config/ai-client-instances.json`; missing or empty registry publishes no instances. Setup commands register provider defaults.
- `MEMORY_EXPOSE_DIAGNOSTIC_MEMORY_TOOLS`: when `true`, exposes diagnostic MCP tools such as `memory_access_check`. Default `false`; use the MCP `doctor` CLI command for normal setup checks.
- `MEMORY_EXPOSE_LOW_LEVEL_MEMORY_TOOLS`: when `true`, exposes low-level diagnostic MCP retrieval tools such as `memory_search` and `memory_expand`. Default `false`; normal recall should use `memory_answer`.
- `MEMORY_CODEX_APP_SERVER_BINARY`: explicit Codex executable override for nonstandard installations. When unset or blank, Koed searches `PATH` and, on macOS, `~/.local/bin`, `/opt/homebrew/bin`, and `/usr/local/bin`.
- `KOED_CLAUDE_CODE_EXECUTABLE`: optional absolute path to a separately installed Claude Code executable. When unset or blank, Koed searches `PATH` and, on macOS, `~/.local/bin`, `/opt/homebrew/bin`, and `/usr/local/bin`. Koed validates the local installation; it never accepts an Anthropic API key or bundles Claude Code.
- `KOED_PI_EXECUTABLE`: optional absolute path to separately installed Pi `0.84.2+`. When unset or blank, Pi setup searches `PATH` and the [default macOS Pi search directories](pi-integration.md#requirements), including `~/.pi/agent/bin`. Koed canonicalizes and validates the installation, resolves Windows npm shims to a verified Node entry point, and reuses Pi-managed authentication; it never accepts Pi provider credentials or bundles Pi.
- `GROK_HOME` sets the profile directory for [Grok Build CLI](grok-build-integration.md). The default is `~/.grok`. If you use a custom profile, give Koed and Grok Build the same absolute path. In [WSL](grok-build-integration.md#linux-and-wsl), install the CLI and keep the profile inside Koed’s Linux distribution. On Apple silicon Macs, Grok Build Desktop shares `~/.cursor` with Cursor.
- `KOED_ANTIGRAVITY_EXECUTABLE`: optional absolute path to separately installed Antigravity CLI `1.5.21+`. Otherwise Koed searches the absolute entries in `PATH`, `~/.local/bin`, `/opt/homebrew/bin`, and `/usr/local/bin`. The integration runs natively on Linux/WSL or macOS and uses sign-in through the CLI. See [Antigravity CLI integration](antigravity-cli-integration.md).
- `KOED_ANTIGRAVITY_APP_EXECUTABLE`: optional absolute path to the separately installed Antigravity App executable. Use this for custom locations such as a Linux tarball extracted outside the searched directories. The same Antigravity connection covers the App and CLI on the same system and profile. See [Antigravity App integration](antigravity-app-integration.md).
- `KOED_CLAUDE_CODE_DISCOVERY_CACHE`: optional absolute local path for the owner-only confirmed installation record. Default `KOED_HOME/state/claude-code-installation.json`.
- `KOED_AI_CLIENT_INSTANCE_REGISTRY`: optional absolute path to the owner-only
  local AI Client instance registry. Default
  `KOED_HOME/config/ai-client-instances.json`. The version-1 JSON object has an
  `instances` array whose entries contain exactly `instanceId`, `driverId`,
  `displayName`, `executablePath`, and optional `configHome`. Paths must resolve
  to an executable file and directory respectively. This build accepts only
  `codex` and `claude` drivers. The file stays in the Local AI Runtime boundary;
  executable paths, configuration homes, and account details are never exposed
  through browser-visible instance descriptors.
- `KOED_MANAGED_CONVERSATION_CLAUDE_MODEL`: model used for Koed-managed Claude Conversations. Default `claude-haiku-4-5-20251001`.
- `MEMORY_ANSWER_PROVIDER`: AI Client provider for MCP Memory Answer synthesis. Supported values are `codex`, `claude`, `pi`, and `antigravity`; default `codex`. Pi requires the full provider/model ID. Antigravity requires an exact ID reported by `agy models`.
- `MEMORY_ANSWER_AI_CLIENT_INSTANCE`: selected local AI Client instance. Default `<provider>.default`.
- `MEMORY_ANSWER_MODEL`: provider model for MCP Memory Answer synthesis. The Codex default is `gpt-5.6-luna`; Claude uses `haiku` when unset, and Pi requires an explicit full provider/model ID.
- `MEMORY_ANSWER_REASONING_EFFORT`: provider-supported reasoning effort. Default `low`.
- `MEMORY_ANSWER_NO_PROGRESS_TIMEOUT_MS`: maximum time without a completed
  synthesis or retrieval progress milestone (default `300000`).
- `MEMORY_ANSWER_HARD_TIMEOUT_MS`: hard ceiling for one local Memory Answer
  execution regardless of progress (default `1800000`).
- `KOED_LOCAL_AI_RUNTIME_MAX_ACTIVE_ANSWERS`: shared maximum number of active
  Memory Answer executions across durable Personal tasks, durable Team tasks,
  and blocking Desktop work. Default `2`.
- `KOED_LOCAL_AI_RUNTIME_MAX_QUEUED_ANSWERS`: per-owner maximum accepted
  durable Personal backlog and maximum in-process blocking backlog. Default
  `16`. Idempotent retries return their existing durable task even at the
  limit.
- `KOED_LOG_ERROR_DETAIL`: set to `1` to add bounded error messages and
  stacks to MCP Server and Local AI Runtime logs for local debugging. Off by
  default. Those logs can contain Memory content, provider responses or
  credentials, so do not share them. See [observability](observability.md).
- `MEMORY_ANSWER_MAX_ATTEMPTS`: maximum local MCP Memory Answer synthesis attempts.
- `MEMORY_ANSWER_EVIDENCE_DELIVERY`: Codex Memory Answer worker only. The default `progressive` supplies a source list, inline evidence and on-demand reads. `direct` packs evidence into the prompt and subsequent tool results instead, with defaults of 6 searches and 5 expansions. Explicit limits override either preset. Direct delivery can consume more prompt tokens and large tool results can be truncated by the AI Client. Both modes enforce the same source permissions and require observed evidence for citations. Other providers retain progressive delivery.
- `MEMORY_ANSWER_MAX_SEARCHES`: maximum Koed retrieval searches per Memory Answer request. Default `12`.
- `MEMORY_ANSWER_MAX_EXPANSIONS`: maximum Koed evidence expansions per Memory Answer request. Default `10`.
- `MEMORY_ANSWER_MAX_CANDIDATES`: maximum candidate count used when planning Memory Answer retrieval. Default `50`; valid range `1`–`200`.
- `MEMORY_ANSWER_MAX_EVIDENCE_ITEMS`: maximum selected sources in a saved Memory Answer Evidence Bundle. Default `50`; valid range `1`–`200`.
- `MEMORY_ANSWER_MAX_EVIDENCE_TOKENS`: reference value used in Memory Answer diagnostics. Default `24000`. Evidence reads use per-page and per-request limits, and the saved Evidence Bundle has its own size limit. See [Evidence delivery](durable-memory-answer.md#evidence-delivery).
- `MEMORY_ANSWER_MAX_PROMPT_TOKENS`: local tokenizer limit for the initial prompt of each synthesis attempt. Default `48000`. Valid range `512`–`200000`. Worker evidence pages have separate limits. See [evidence admission](durable-memory-answer.md#complete-evidence-admission).
- `MEMORY_LCM_SUMMARY_PROVIDER`: AI Client provider for LCM Summary and session-title synthesis. Supported values are `codex`, `claude`, `pi`, and `antigravity`; default `codex`. Pi requires the full provider/model ID. Antigravity requires an exact ID reported by `agy models`.
- `MEMORY_LCM_SUMMARY_AI_CLIENT_INSTANCE`: selected local AI Client instance. Default `<provider>.default`.
- `MEMORY_LCM_SUMMARY_MODEL`: provider model for LCM Summary synthesis. The Codex default is `gpt-5.6-luna`; Claude uses `haiku` when unset, and Pi requires an explicit full provider/model ID.
- `MEMORY_LCM_SUMMARY_REASONING_EFFORT`: provider-supported reasoning effort. Default `low`.
- `MEMORY_LCM_SUMMARY_TIMEOUT_MS`: timeout for each local LCM Summary app-server turn.
- `MEMORY_LCM_SUMMARY_MAX_ATTEMPTS`: maximum local LCM Summary synthesis attempts.
- `MEMORY_LCM_SUMMARY_RETRY_DELAY_MS`: delay between local LCM Summary retry attempts.
- `MEMORY_LCM_SUMMARY_CONCURRENCY`: maximum concurrent local LCM Summary workers.
- `MEMORY_LCM_SUMMARY_MAX_PROMPT_TOKENS`: maximum prompt budget for selected local AI Client LCM Summary calls. Default `48000`.
- `MEMORY_LCM_BACKGROUND_INITIAL_DELAY_MS`: delay before the Local AI Runtime first checks for pending work.
- `MEMORY_LCM_BACKGROUND_PUSH_DELAY_MS`: delay used when the local service is nudged after capture or continues after a full batch that may have unlocked parent rollups. Nudges received during an active run are retained.
- `MEMORY_LCM_BACKGROUND_INTERVAL_MS`: periodic background check interval for pending summaries.
- `MEMORY_LCM_BACKGROUND_BATCH_LIMIT`: maximum pending LCM summaries processed in one background batch.
- `MEMORY_SESSION_TITLE_BACKGROUND_BATCH_LIMIT`: maximum pending captured-session titles processed in one local memory processing batch.
- `MEMORY_SESSION_TITLE_MIN_USER_EVENTS`: minimum user events before a captured session is eligible for local generated title processing. Default `3`.

`koed-server` supervises one Local AI Runtime after its startup readiness check
and local API Token resolution, and stops it before the API. The runtime owns
the Transcript Watchers for connected AI Clients, the LCM Summary Service, Curated Memory review, and fresh
Memory Answer workers. If the API is still recovering, bounded watcher rescans
keep retrying. Configure each supported AI Client to run its Supported Capture Hook for
`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`, `SubagentStart`, and
`SubagentStop`. The Hook supplies a low-latency content-free wake hint; Stop
events also record a timestamped boundary under hashed source-routing identities
so the matching transcript frontier can release a page-ending fallback
assistant record. Missing signals may delay that fallback but cannot create a
permanent gap; repeated signals do not duplicate capture. The watcher discovers
parent and child transcripts independently and preserves their provider
identities and linkage from journaled JSONL. [Antigravity CLI](antigravity-cli-integration.md)
uses content-free wake hints and resolves each Conversation's Folder using its native ACP session list.

Koed relies on the connected AI Client for Synthesis; backend LLM provider configuration and server-side synthesis are unsupported in this build.
The Local AI Runtime is enabled by default in this build. It generates
captured-session titles and LCM summaries through the selected local AI Client.
Failures are reported as diagnostics and pending summaries remain searchable as
degraded evidence. The API stores per-user Memory Answer, LCM Summary, session-title, and Curated Memory Review assignments independently; the Local AI Runtime reads them at execution time. `.env` values are bootstrap defaults only; precedence is API user setting, then `.env`, then code default. Desktop Advanced settings exposes only `mcp_memory_answer` (Memory Answer), `lcm_summary`, `session_title`, and `curated_memory_review`; `manual_memory_answer` is not a supported selector. Reset deletes one selected assignment and never changes other flows.

LCM summary prompt-version changes are forward-only. Existing completed
summaries are not automatically regenerated; new prompts apply to new or
naturally invalidated LCM nodes.

If the selected AI Client cannot be started or authenticated, local Synthesis
fails visibly instead of switching provider or falling back to a backend LLM
path.

Capture Policy state `ask` currently blocks automatic capture. It is reserved
for a future AI-client approval flow and is not an implemented backend prompt.

Semantic Projection selection is configured through the DB-backed
`projection_policy_rules` table, not `.env`. These rows define which transcript
item types create Memory Events and may contribute to embeddings and LCM.

Owned Conversation rendering is configured independently through
`conversation_presentation_policy_rules`. Its positive allowlist chooses a
bounded renderer and one of `expanded`, `collapsed`, `status`, or `hidden` for
each supported source-adapter item type. Managed runtime approvals, structured
input, and transient output are classified by the same table under
`managed_runtime` / `managed-runtime-v1`. Unknown and unclassified sensitive
types fail closed. Neither policy table changes whether complete source records
are retained in the Conversation Source Journal.

## Historical Import Scheduling

Work classes have fixed priorities across Postgres `local_work_queue` and
BullMQ: interactive Recall/Memory Questions (`1`), live Capture Projection
(`5`), normal embedding/LCM (`10`), and historical import/backfill (`20`).
Lower number runs first. Queue payloads contain identifiers and class only;
they never contain source content or local paths. Historical backlog is shown
only as redacted diagnostic counters in authenticated `/ops/status`; it is not
part of `/ready` and does not make Koed unavailable.

FIFO is currently only the within-class tie-breaker. These fixed classes and
bounded historical admission do not yet provide aging, token-cost fairness,
per-User/tenant shares, reserved interactive capacity, or dynamic dispatch
priority; KOE-355 owns that scheduler work.

A provider-neutral Local AI Runtime coordinator reuses the Transcript Watcher's
bounded discovery and current Project metadata. It selects by latest activity
within the configured lookback, pages through windows newest first,
processes the records within each selected source in order, and registers each with immutable fingerprint,
source-session identity, complete-record frontier offset, and bounded prefix sentinel hash.
Pre-frontier rows receive the historical class. Post-frontier rows, including
downtime catch-up, receive the live class. A source created after registration
has a zero frontier and is live from its first complete record. Never label
history from FIFO position, timestamp age, source path, or arbitrary metadata.

Historical import control/status routes are enabled only when
`KOED_DEPLOYMENT_PROFILE` resolves to `developer` or `local_personal`. They
accept owning User browser sessions or Personal API Tokens and grant no Team
authority. No separate configuration enables these routes on private VPS, Team
Self-Hosted, or Koed-managed cloud profiles.

The coordinator retains source paths only in transient local discovery state;
its restart-safe selection and source lookup use Conversation Source Artifact
identity.
Status and batch responses expose a redacted basename label and stable SHA-256
fingerprint, never raw path or path-like detected Project fields. A coordinator
must use the source Artifact's registered AI-client adapter version (the current
automatic adapter is `codex-transcript-v1`) and maintain its bounded historical
parser checkpoint/imported ranges separately from the live-tail/recovery cursor.
Neither stream may derive from or update the other. Source growth is allowed;
truncation, rotation/sentinel-covered prefix mutation, and stale checkpoints fail
explicitly. Exact retries return a read-only replay. Effective Capture Policy and
Capture Pause are rechecked under the same owner-scoped transaction lock as each
batch write.

## Data At Rest

Postgres is the source of truth for Users, API Tokens, Capture Policies, raw
`conversation_items`, messages, tool events, Memory Events, Memory Nodes,
embeddings, LCM placeholders, LCM summaries, Memory Questions, and related
evidence. The application hashes API Tokens with `API_TOKEN_PEPPER`. Local
personal developer deployments store operational Memory rows as normal database
rows. Team Self-Hosted, private VPS, and Koed-managed cloud profiles store new
raw conversation-item source fields, projected message/tool payloads, Memory
Event payloads, Memory Node text/source/structured-summary fields, embedding
source text, and Memory Question query/answer/evidence/worker payloads through
encrypted field companions and keep the operational source columns redacted.
Memory Question sensitive fields are the exception to the profile distinction:
their query, answer, error, evidence, citation, retrieval, worker, and response
payloads always use redacted operational columns plus encrypted companions in
every profile. History listing supports metadata filters and pagination only;
it never performs a broad decrypted text scan.
The encrypted retrieval payload includes caller retrieval hints and the bounded
internal retrieval trace; neither belongs in ordinary logs or diagnostics.
Paid Koed-managed cloud must use a KMS-backed envelope provider. Projection
hydrates raw conversation-item companions inside the trusted repository boundary
before deriving semantic rows. Authorized graph, embedding, retrieval, LCM, and
Memory Question paths hydrate encrypted companions after access checks.
Owner-private remote replicas use the separate
`OWNER_PRIVATE_REPLICA_*` envelope provider family. Team/general encryption
keys are not used as a fallback for owner-private replica reads or writes.

Exact Personal Conversation Source and Personal derived artifacts remain
unchanged and owner-only. Team-readable source, Memory Events, LCM summaries,
lexical anchors, Curated Memory, evidence, and embedding inputs are separately
sanitized and encrypted. The effective eight-label content policy is persisted,
versioned, and hashed; environment values may seed deployment defaults but do
not reinterpret existing Team representations. Encrypted classification
results, sanitized artifacts, Team vectors, and their wrapped keys participate
in retention, hard purge, backup expiry, and encryption rewrap.

Operators should treat the Postgres database and backups as sensitive memory data. Keep Postgres on a private network, restrict database credentials to Koed services and trusted administrators, use encrypted disks or managed-database storage encryption, encrypt backups, and rotate secrets if a backup or database role is exposed.

## Personal device request startup

A fresh `koed-server` defaults to `local-personal` with `bundled-local`
dependencies. Explicit environment and saved configuration retain precedence;
explicit `developer` or `external` runtime modes default to external dependencies
unless their dependency mode is also specified. Native local startup provisions
credentials in source checkouts as well as packaged installations, independently
of whether automatic ports were explicitly requested. Resolved runtime and
dependency modes are passed to child services.

The supervisor owns the joining-device request service. Its owner-only local
socket is separate from the narrow private-interface request listener; request
links carry that listener's allocated port. No additional flags are needed for
`koed pair`. `KOED_PDS_LAN_PORT` still configures the existing Desktop
Authority/Relay listener. Both private paths must be reachable; no public relay
or inbound-network traversal is provided. See [Connect Personal devices](device-pairing.md).

Automatic interface selection sorts available private IPv4 addresses and picks
the first one, which is not reachability-aware: on a device with both a LAN
address (`10.x`/`172.16-31.x`/`192.168.x`) and a Tailscale address
(`100.64.0.0/10`), sort order can pick an address the Authority device cannot
actually reach. Set `KOED_PDS_REQUEST_HOST` on the joining device to pin the
request listener to one explicit private IPv4 or Tailscale address, and
`KOED_PDS_LAN_HOST` on the Authority-hosting Desktop installation to do the
same for the Authority/Relay listener. Both reject a configured address that
is not a private IPv4 or Tailscale address.

### Upgrading an existing installation

Koed does not migrate secret state from a pre-capability-pairing installation
(see [ADR 0044](adr/0044-application-managed-pds-secret-storage.md)). At API
startup, `createPdsSecureRuntimeForApiStartup` refuses to mint a new Authority
key when no Authority secret is found in the current `KOED_HOME/secrets` store
but the local database already has a Personal Device Group — regardless of
where the prior secret lived (Electron `pds-secrets.json`, `keytar`, or
WSL/DPAPI). Local-personal deployments are single-tenant, so any existing
group row means this is not a fresh installation; minting a new key in that
situation would silently orphan the group under an Authority key the rest of
the group no longer recognizes. Personal Device Sync is disabled with a
console warning instead; Local Memory remains available. To move past this,
either restore the prior installation to recover the existing group, or accept
a fresh Personal Device Group and re-enroll every device by pointing at a
fresh `KOED_HOME` (a fresh database has no existing group row) before
relaunching.

## Optional desktop account configuration

Source builds disable WorkOS sign-in and hide the profile badge by default.
Local Personal Memory remains available without sign-in.
To enable accounts, set the five `DESKTOP_ACCOUNT_*` values in the root `.env`
after running `pnpm env:sync` and `pnpm env:setup`.

In source runs, nonempty `KOED_ACCOUNT_*` process values take precedence over `DESKTOP_ACCOUNT_*`
process values and values from the root file. Packaged apps do not read checkout
environment files. Local packaging reads the `KOED_ACCOUNT_*` process values
and includes public account configuration in the app.

In `forwarder` mode, WorkOS returns to an HTTPS page that opens the native
Desktop callback. Set `DESKTOP_ACCOUNT_FORWARDER_URL` to the full HTTPS callback
URL, with the path `/desktop/callback`. Package builds use
`KOED_ACCOUNT_FORWARDER_URL` and bundle the value. Installed apps ignore all
runtime account configuration overrides. Use `KOED_ACCOUNT_LOGIN_MODE=direct` to return from WorkOS
directly to Desktop. Both modes use the same encrypted session file within an
environment.

See [Desktop accounts](desktop-accounts.md#configuration-and-staging-setup) for
the variables, callback URLs, and developer setup instructions.
