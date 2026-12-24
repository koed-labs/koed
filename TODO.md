# Implementation backlog

## Retire Koed-managed Conversation execution

- [ ] Inventory execution-dependent ADRs and operational documentation; update
      their scoped requirements in line with ADR 0065 while preserving independent
      capture, Memory, source-access, and realtime decisions.
- [ ] Design and implement retirement of managed Conversation UI, routes, and
      runtime work, including safe handling of persisted and in-flight executions,
      handoffs, retained Memory, and compatibility.
- [ ] Review replica source-authority enforcement and existing data against the
      remaining capture, source-generation, import, and PDS V1 paths before
      introducing a migration or changing synchronization behavior.

## Combined Oxfmt and Oxlint migration

- [x] Pin both Oxc packages and the typed engine. Replace the formatter and lint
      scripts, preserve formatting options and ignores, and configure the editor.
- [x] Preserve typed-rule scopes, globals, and suppression policy. Keep native
      optional-chain checks under the User-approved retirement of three rules.
- [x] Apply the TypeScript 7-compatible configuration while retaining TypeScript 6
      and existing checks. Add the MCP test project for native project discovery.
- [x] Return the Fastify reply from the hijacked async OAuth callback. Preserve
      terminal cleanup with one explained native false-positive suppression.
- [x] Pass repository lint, the 104 retained safety cases, and the source-policy test.
- [x] Complete production/test/browser/Electron checks and DB-backed route tests
      on the PR runner. Probe all 1,754 executable typed files and restore them.
- [x] Measure the earlier bridge implementation against Oxfmt plus ESLint, with all plugin workers
      included. Measure complete static jobs with declaration prerequisites and
      dependency installation. Record remaining TypeScript memory costs.
      Five pairs show 80.6% less time and 34.1% less peak memory. The complete
      static sequence also passes. Those measurements cover the earlier bridge
      policy, not the current native-only simplification.
- [x] Remove the four-rule ESLint bridge under the User-approved simpler policy.
      Retire duplicate-argument, legacy-octal, and useless-assignment checks. Keep
      native optional-chain checking and repair the affected test expressions.
      Keep the typed-safety cases and enforce the `.mjs`/`.tsx` source policy.
- [x] Validate the native-only setup on the PR runner, including the five affected
      application test files and complete typed coverage. All 158 affected tests,
      49 route tests, compiler checks, and 1,754 probes pass without skipped tests.
- [ ] Reevaluate the native `Promise.finally` exception when upstream parity is
      available, using the committed safety suite before removing its suppression.

## Optional Privacy runtime release gates

The optional runtime implementation and development qualification are complete.
Retain candidate-bound development evidence with the PR and protected build artifacts.
Publication remains a separate decision.

- [ ] Bind all native reports, frozen components, and the complete embedded catalog to the final reviewed release candidate.
- [ ] Complete signed/notarized clean-Mac launch and downloaded native-code acceptance using the final signed artifacts.
- [ ] Complete required release CI and exact public runtime-URL installation against that candidate.
- [ ] Define when release candidates require separate GPU qualification.
      The hosted Linux release job checks the CUDA Privacy archive's CPU fallback.
      Track actual CUDA execution against the candidate's digests when a
      compatible GPU host is available.
- [ ] Before publishing a resumed draft release, verify that its tag and target
      commit match the commit the release assets were built from.
- [ ] Stop the MCP Server's `tsc -b --force` from recompiling the Server, which
      overwrites its embedded release catalog and bypasses the Server's staged
      build. Add coverage that a full build keeps the catalog, with and without
      `KOED_COMPONENT_MANIFEST_CATALOG`.

- [ ] Investigate macOS host-memory exhaustion during packaged Privacy startup
      on a 16 GB Mac. The settings candidate tested with official v0.10.3 pins
      passed download, model verification, synthetic filtering, and activation;
      the automatic-provider startup was interrupted by a User restart. A later
      CPU-only recovery hit the conservative 5 GiB process-RSS cutoff. A
      User-approved retry with a 6.5 GiB cutoff and system-pressure guards passed
      native service and nested-page readiness: peak aggregate RSS 6,449 MiB,
      system memory availability at least 55%, and normal kernel pressure.
      Measure memory by service during model loading and provider calibration
      before attributing the original exhaustion. The CPU result does not qualify
      automatic-provider behavior; shared RSS pages are not physical pressure.

The [installation guide](docs/optional-privacy-installation.md) defines compatibility selection, filtering readiness, and CPU fallback.

## Conversation inspector

- [x] Make startup Project inventory resilient to concurrent capture. Inspection
      uses a bounded owner-scoped membership snapshot and retries discarded reads
      after membership changes. Generic selection consumers retain their
      owner-wide fence. See [Personal inventory](docs/personal-inventory.md).
- [ ] Hide the unavailable prompt composer for captured conversations when no
      supported continuation action exists, so the inspector gets that space.
      Keep the composer for Conversations that can be continued.
- [ ] Make collapsed activity more informative using recorded tool names and
      file/command context where available; preserve the original source and do
      not infer successful outcomes from missing status.
- [ ] Add unobtrusive date separators for Conversations spanning multiple days.
      Preserve stable virtualized row keys and pagination anchors.

## Personal recommendations

The [local pilot](docs/recommendations.md#running-the-local-pilot) is opt-in.
The [design](docs/recommendations.md#decision) adds a shared base and three
detectors. Work in order. Each step depends on the preceding gates.

- [x] Extract pure matching and evidence checks shared with the offline
      evaluator. Add synthetic regressions and compare bounded incremental
      updates with full recomputation, including retractions and late imports.
- [x] Implement owner-scoped discovery and invalidation in the local Personal
      deployment. Test lifecycle, overlapping Projects, protected storage,
      export, purge and recovery before exposing any cards.
- [x] Add the Desktop feed, evidence view and reversible feedback through
      typed Personal IPC. Verify zero model calls and no automatic application.
- [ ] Build the [shared base](docs/recommendations.md#shared-comparison-base).
      Key state by owner and detector, revise the unreleased migration and move
      the existing pilot onto the contract with unchanged results. Measure the
      row triggers during a large Historical Import.
- [ ] Add [Project assignment](docs/recommendations.md#project-assignment).
      Test it offline against hidden memberships and User-labelled unassigned
      Conversations before building the Desktop flow. Exclude Projects used by
      an active sharing rule.
- [ ] Add clustering for [patterns and issues](docs/recommendations.md#patterns-and-issues).
      Compare it with the fixed catalogue in the study package. Validate
      drafted text before displaying it.
- [ ] Extract tool outcomes and usage from retained Claude Code records in
      Projection. Then evaluate [agent evaluation](docs/recommendations.md#agent-evaluation)
      offline against blind User labels.
- [ ] Evaluate additional local matches against unseen history, including
      ambiguous copy edits, contradictory instructions and coverage by skills.
      Measure refresh latency during ongoing capture before enabling polling.
- [x] Prototype one-time Codex review through the Local AI Runtime with
      explicit confirmation, durable reservations and stale-result rejection.
- [ ] Qualify the Desktop path against a disposable study using a live AI
      Client. Check measured costs, unseen support, opposing requests, loss
      of authority during dispatch and recovery after interrupted claims.
      Keep scheduling disabled.
- [ ] Run blinded comparisons on unseen history before considering scheduled
      review. Require a separate authority and portability design before
      enabling replicated or hosted deployments.

## Floating Kin

- [ ] Support first-time Memory Answer assignment for a Codex profile signed in
      through Keychain, without asking the User to sign in a second time.
- [ ] Recover the overlay automatically after its renderer fails, without
      reopening during Quit Desktop or starting a stopped Local AI Runtime.

## Project Kin accessory sync

Keep accessory saves device-local while `KOED_PERSONAL_DEVICE_SYNC_ENABLED`
is off. Qualify sync with the flag enabled before general rollout.

- [ ] Sync equipped accessories as a separate signed, encrypted Project
      preference. Send additions and removals once the relay and all active
      paired devices support them. Retry accessory requests independently so
      Project renames and deletions continue during a mixed-version rollout.
- [ ] Ship a rollback-compatible release before enabling new storage writes.
      Verify that the previous release can start and read the same database
      after an accessory save.
- [ ] Import a device's saved outfit when the Project has no synced outfit.
      Let the User choose if devices already have different outfits. Test
      import, removal, retries, and rename and delete sync with an older peer.

## Desktop Preferences design

- [ ] Restart services after a Privacy rollback compare-and-swap conflict
      (`apps/desktop/src/koed-server/privacy-install.ts`). Recovery currently
      leaves Koed stopped and says so. Restart only if no explicit stop or
      other lifecycle operation intervened, for example by passing a token
      captured after the install's own stop to `requestDaemonStart`. Apply the
      same rule to the activation-conflict restart.

- [ ] Establish and document a supported location for manually downloaded
      Privacy Filter component files. The current component installer downloads
      into temporary `runtime/components/.stage-*` directories and does not
      discover archives placed there manually. Keep this out of the Preferences
      UI. Verify matching release manifests and archives through the normal
      installer before activation; document the stable location only once this
      workflow is supported.

## Production sharing follow-ups

- [ ] Investigate switching backends when the previous backend is offline.
      Connecting to the new remote backend was blocked by pending revocation
      of its device credential on the stopped local fixture and surfaced only
      “Collaboration is temporarily unavailable.” Assess separating new-backend
      connection from durable old-backend revocation, with clear status and
      recovery controls. Preserve identity isolation, credential and route
      fencing, and pending revocation; do not report old remote access as ended
      until the old backend acknowledges it. Reproduce with backend A offline
      while connecting to backend B, then bring A online and verify cleanup.

- [ ] Investigate the remaining initial Git Anchor admissions in the remote
      manual trial. The approved selection contains 15 initial native-eligible
      Conversations, but only two reached remote admission; 13 have no remote
      receipt or outstanding admission mutation. Four of those are repeatedly
      deferred and nine have not been attempted. Inspect candidate-admission
      failures and source scheduling fairness without widening eligibility,
      replacing ambiguous writes, or changing the approved selection. Two later
      Conversations have already completed. Keep this separate from recovery of
      the two existing Pending Shares and the destination-specific sync fix.

- [ ] Bound Privacy transport work, persist partial chunk results, cancel
      abandoned inference, and expose owner-only progress. Verify the six
      existing Git Anchor publications complete with their original approvals.

- [ ] Reassemble and verify packaged candidates after sharing-review corrections.
      Preserve selection scope, fixed snapshots, consent, Privacy, publication,
      complete membership, and fresh removal-proof checks during capture.

## Asynchronous Memory Answer adapters

Ordinary MCP and the Pi extension use explicit non-blocking submission and
result collection over the existing durable tasks. Blocking remains available;
completion does not automatically wake the agent. See `docs/async-memory-answer.md`.

Follow-ups:

- Validate default stdio negotiation and installation upgrades with modern MCP
  on supported host releases. The conditional-delivery native fixtures require
  explicit Codex 2026-07-28 selection and Claude v2/auto negotiation; their
  successful delivery does not prove legacy-profile transport migration.
- Repeat the conditional-delivery Claude matrix in the interactive TUI. The
  2.1.267 native print matrix used an explicit noninteractive background opt-in;
  normal setup does not enable that option.

- Extend agent-behavior evaluation across supported harness versions and models,
  including task-ID retention across context compaction and deliberate collection
  after reconnect. Keep deterministic contract tests separate from model scores.
- Preserve redacted owner cancellation after Team access revocation through the
  model-facing cancellation tool. Its current authorized-read preflight can deny
  cleanup that the backend allows; do not bypass backend task ownership or disclose
  an answer to solve this.
- Test repeated Claude Code recalls in one Conversation and delivery after
  reopening.
- Update AI Client capability snapshots (`host_task_notifications`,
  `model_continuation_during_tool`). They still report Claude Code as
  `unsupported` and Codex/Pi as `requires_bridge`, which does not reflect the
  explicit model collection or the opt-in Claude route. Report these per mode
  and setup state rather than per driver; do not equate a prompt receipt with
  automatic background completion delivery.
- Bind a maintained TypeScript MCP Tasks runtime to the existing execution owner
  when its SDK and supported AI Clients provide the required extension.
- Defer managed Codex and Claude Agent SDK presentation adapters until the
  independent-client work has been addressed.
- Reassess automatic native completion when supported hosts provide a maintained
  receiver mechanism. Preserve current authorized collection as the portable
  path; do not revive Stop-hook feedback or add another execution queue.

## Personal Device pairing and session publication

Current behavior is documented in `docs/device-pairing.md` and ADR-0045.

Follow-ups:

- Internet-accessible relay and restricted-network traversal.
- Approval from joined replicas that do not host the Authority.
- Moving the existing Authority relay listener into the supervisor.
- Validate physical Studio-to-Electron capture, later-turn updates, and offline
  catch-up on the updated runtime.

## Public distribution and manifest-pin release gates

- [ ] Complete native Personal and Team build/install/start/restart/shutdown
      acceptance with frozen Base/Privacy artifacts and a complete version-matched
      catalog embedded in the trusted npm/Desktop control planes. Include online
      and offline acquisition, tamper rejection, and the actual read-only candidate
      verifier without publication. Bind reports to protected, independently
      reviewed build identity.
- [ ] Exercise a fresh global install from the packed npm artifact outside the
      checkout. Verify `koed --help` needs no downloads, paths with spaces work,
      dependency and license inventories are complete, and no workspace dependency,
      external symlink, checkout fallback, or `koed-server` executable alias remains.
      Preserve standalone distribution and Node 24 support. Qualify Electron's
      embedded runtime separately from Node.
- [ ] Verify Base-only Personal, local Team Privacy, external Privacy, and
      external-to-local Privacy transitions. Include missing, corrupt, wrong-version,
      and wrong-target components, cancellation/retry, failed-download recovery,
      stopped installation, integration setup/repair, and state-preserving atomic
      upgrade and recovery without mixed versions.
- [ ] Complete signed/notarized clean-Mac launch, downloaded native-code acceptance,
      relocation, failure-injection rollback, uninstall, and helper/fuse checks.
      Verify the final packaged catalog. Treat whole-release rollback separately
      from same-version generation recovery.
- [ ] Qualify supported Linux targets, the declared glibc baseline, and actual
      WSL2 on a Windows host. Container results do not establish WSL2 behavior or
      native performance. Keep CUDA reports tied to their exact candidate.
- [ ] Qualify the packaged Linux CUDA add-on on an NVIDIA RTX A2000 (6 GB) or
      GeForce RTX 3070 (8 GB). Run the default embedding model through the shipped
      CLI, compare its vectors with the CPU results, and record peak VRAM, driver
      version, GPU model, and artifact digests before claiming support at that size.
- [ ] Stop fully rehashing release-managed native payloads (up to about 1.6 GB
      with CUDA) on every `koed start` and `runtime status`. Keep full verification
      for install and explicit `runtime validate`, and decide whether start and status
      may rely on a bounded identity check instead.
- [ ] Pass the install's phase-1 CUDA host result into staged GPU validation so
      one `--with-cuda` install does not run `nvidia-smi` and the libcuda probe twice.
- [ ] Share one helper for the `runtime/<name>` → `native/current/<name>` entry-link
      check used by release-runtime detection, start, and selection admission.
- [ ] Qualify opt-in Desktop Install CLI: launcher validity, PATH checks,
      conflict handling, repair/removal, relocation, npm coexistence, and execution
      through the bundled runtime without system Node. Preserve User state on uninstall.
- [ ] Verify coordinated product, npm, component, standalone, Desktop, and
      release-note versions. Call out the removed executable alias in release notes.
      Confirm npm organization/package ownership, publication credentials,
      authentication/provenance, immutable asset handling, npm SRI, dist-tag policy,
      and recovery after partial npm/GitHub/Desktop publication.
- [ ] Run required database-backed suites against an explicitly configured
      disposable database and complete CI for the reviewed candidate. Record fresh
      results rather than inheriting old test counts.
- [ ] Run the authorized release rehearsal before separately authorized promotion
      with `KOED_NPM_PUBLICATION_AUTHORIZED` and `KOED_RELEASE_PROMOTION_APPROVED`.
      Preserve protected candidate review and external environment approval controls.

Keep Apple Developer ID signing/notarization, unrelated hosted/encryption KMS,
and legacy app-runtime provenance. Component signer provisioning is not a release
prerequisite. Broader database compatibility/restoration, CLI IPC replacement,
filesystem simplification, precomputed bundle identity, and broad benchmarking
remain deferred. Preserve the coordinated product version policy.

## Sharing staging acceptance

These criteria remain unresolved until candidate-bound evidence establishes a pass
or they are tracked as release blockers. Local automated results do not establish
recovery across two hosts.

- [ ] Run staged two-User Pending Share activation for all three semantic
      representations, revocation, exact Conversation Source Access, and recovery
      after a two-host network interruption. Use current matching components.
- [ ] Obtain comparable before/after encrypted package-byte and record-count
      measurements for the original reported Captured Session. The retained
      baseline is 38 Memory Events, one LCM leaf, a 3.84 MB encrypted package,
      and about 412 KB of Approval Activity display projection. The original
      source fixture is unavailable in this checkout. The synthetic measurement
      command cannot establish an equivalent result.
- [ ] Run staged capacity validation and measure frame time under target load.
      Retain the existing 100 ms frame-time limit.
- [ ] Complete real WorkOS-backed enrollment and Step-up acceptance where supported.
      Developer-profile or local-session checks do not establish provider acceptance.
      Exercise the current one-review sharing flow through normal Desktop controls.

The [collaboration launch guide](docs/collaboration-launch-validation.md) defines
approval checks and content-safe sharing measurements.

## Local status control-request amplification

- Measure and reduce duplicate authenticated control requests during startup and
  diagnostics. Supervisor readiness collects status every 500ms; renderer/tray
  status, MCP doctor, and background task claims share the 120-per-minute local
  AI Client control bucket. Reproduce slow startup with request accounting before
  choosing caching, coalescing, or cadence changes. Preserve authentication and
  production rate limits; smoke-only bounded doctor recovery is not this fix.

- Find why `/v1/access/check` exceeded 5s during the packaged Desktop release
  smoke (Release run 41324692913). Doctor now allows 15s for the API Token
  check; confirm whether the slow path is token lookup or embedding status.

## Memory Answer evidence-selection follow-ups

Recall now preserves complete observed references when candidates with the same
canonical source merge. It also retains distinct selected parent summaries and
expanded children within the existing evidence budgets. A parent and its
children share lineage and must not count as independent corroboration.

- Reconcile the historical reference-failure count. The investigation summary
  reported eight failed calls, while the retained audit contains nine call
  records with unresolved-reference errors. Determine whether the difference
  is a counting or classification error. The records show two distinct cases:
  valid expanded references discarded when their canonical source was already
  present under a searched node reference, and invalid model selections that
  combine a parent node ID with a nonzero expanded-child position. The former
  is repaired; the latter must continue to fail closed. If the counts cannot be
  reconciled, retain the uncertainty rather than claiming every historical
  failure has been fixed.
- Investigate completeness of the model's selected supporting evidence. In a
  synthetic Harbor archive readiness question, the answer correctly required
  restoring a backup, replaying exactly 120 retained items with zero missing
  IDs within 90 seconds, checking that the persisted byte cursor equals the
  final source byte offset, and obtaining both Store owner and Capture owner
  approval before moving traffic. However, its selected evidence omitted the
  available backup-restoration source. Determine why the model omitted that
  source and improve selection while preserving strict reference validation
  and evidence budgets. Do not silently append unselected evidence or add
  backend LLM synthesis to mask the omission.
- Preserve the validation boundary for selected parent summaries. A
  deterministic final-bundle regression selects a complete rollout summary
  alongside partial children and checks that the deadline, byte-cursor check,
  and both approval-owner facts survive. Five live questions exercised searched
  references, expanded references at nonzero positions, and a deduplicated
  expansion alias, but none selected the complete summary together with partial
  children. Those calls therefore do not establish live coverage of that
  specific case. Retain the deterministic regression and this limitation; do
  not add extra live runs or a harness solely to force coverage.
- Diagnose recurring embedding model checksum failures. During native deployment
  validation, the first download failed SHA-256 verification and was rejected;
  one retry verified the same pinned 639,150,592-byte artifact successfully.
  The transport cause was not established. If the failure recurs, record HTTP
  status, expected and received byte counts, and expected and computed digests
  to distinguish an incomplete or corrupted transfer from an artifact identity
  change. Keep checksum enforcement; do not accept a mismatched artifact or
  change the pinned model merely to make installation succeed.

## Project release follow-ups

- [ ] Add a Desktop notification when historical ingestion finishes, once
      notification permission and platform support are verified.
- [ ] Report ingested message counts for historical ingestion. Each importer
      counts differently today, so Home shows finished Conversations only.
- [ ] Stop completion reconciliation from closing an automatic historical run
      while the coordinator still has selections to add. Providers now start a
      new run when that happens, which works but leaves one run per batch of
      Conversations; a run needs a record of pending selections to fix it.
- [ ] Release the Project cutover as one coordinated change. Preserve coordinated
      product versions and integrate branch-preference behavior after that
      cutover. PDS branch preference must use verified captured observations and
      check the local effective assignment.

## Commander CLI follow-ups

- Investigate the Desktop revocation wrapper. It sends device metadata without
  the signed transition file descriptors required by the advanced CLI. Preserve
  protected-input validation and existing authority boundaries.

## Standalone Server installer qualification

- [ ] Qualify `install-koed-server.sh` from a published release on clean macOS 14+
      arm64 and Linux x64 glibc 2.35+ hosts: existing Node and private Node
      fallback, fresh install, same-version rerun, interruption and recovery,
      conflicting installation, and persistence across restart. Then remove the
      "candidate" wording from `docs/running-koed.md`.
- [ ] Reproduce the Node 26.13.0 release-signature verification behind the pinned
      archive digests and record its provenance before the first installer release.
- [ ] Qualify the macOS arm64 native runtime payload produced by the first full
      release run; the installer cannot complete on macOS until one is published.

## LCM graph event query planning

- [ ] Make `listLcmGraphEvents` fast without planner statistics. On a fresh or
      truncated database, its `cursor_order` query takes 7–11 seconds per call
      on near-empty tables. After `ANALYZE`, it takes milliseconds. Capture
      `EXPLAIN (ANALYZE, BUFFERS)` with and without statistics. Then restructure
      the query or add an index so that the plan does not depend on statistics.
- [ ] Find out if new native Desktop installs hit this before autovacuum runs
      `ANALYZE`. If they do, decide if the runtime must analyze after migrations.
- [ ] Remove the `analyze` workaround from `personal-membership.test.ts` after the
      fix. The test must pass on a fresh database that has no statistics.
