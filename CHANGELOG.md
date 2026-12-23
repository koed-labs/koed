# Koed

## 1.12.0

### Minor Changes

- c253741: Memory Answers keep stable evidence references across follow-up searches. Project and Global Recall reuse search work, and Historical Import processes older conversations in batches while keeping live Capture and Recall responsive. Imported partial Agent responses stay open until their turn is complete.

### Patch Changes

- 1973952: Reduced the padding below History in the Desktop sidebar and kept the Home footer aligned with it. Select an AI Client on Home to see its action in the footer. Connect and Repair open the matching confirmation in Settings → AI models. Healthy clients show a settings icon.

- 3044ab0: Desktop builds can now offer Christmas and Halloween accessories for Project Kin independently. Set `DESKTOP_KIN_CHRISTMAS_ENABLED=true` or `DESKTOP_KIN_HALLOWEEN_ENABLED=true` in the root environment. Desktop maps these to `KOED_KIN_CHRISTMAS_ENABLED` and `KOED_KIN_HALLOWEEN_ENABLED`. Both are off by default.

## 1.11.0

### Minor Changes

- 19fe124: Koed Desktop now shows a progress bar and a single percentage in the update notice. Once Koed verifies the download, the notice offers **Restart to update**.

- ec996e3: Fresh installs on Apple silicon running macOS 26 or later now default to Swift MLX when Metal, model and inference checks pass. Desktop shows MLX and CPU download sizes. Existing installs keep their current engine. You can switch between MLX and GGUF on CPU or Metal from Desktop or the CLI without re-embedding verified local memories. Koed checks compatibility before each switch. Personal Device Sync checks signed peer results separately.

### Patch Changes

- c29fd98: Live Conversation badges show the summary above the last captured request and reply. Each excerpt has its own placeholder. Each preview ends with one ellipsis.

- c29fd98: During onboarding, Koed replaces its previous MCP Server entries and Capture Hooks in Grok Build and Codex. After Pi lists the new Koed package, Koed removes old registrations. Koed keeps unrelated configuration and hooks. Claude Code can report the entry even when the MCP Server responds slowly.

## 1.10.1

### Patch Changes

- 742f471: Fix macOS updates hanging when Floating Kin is enabled. After the new version opens, Koed Desktop shows startup progress while it restores local services instead of asking you to start them again.

## 1.10.0

### Minor Changes

- 0d39432: Connect Grok Build CLI on Linux, WSL and Apple silicon Macs, or the Grok Build Desktop editor on Apple silicon Macs. Koed can save new Conversations, import eligible history and recall evidence from the current Project. The signed-in CLI can also run your Memory Model.

- 2a9f891: Drag the divider between Projects and Anchors to resize the lists. Koed remembers the split. Settings and other Desktop pages use the same scrollbars as the sidebar.

  Claude Code setup shows one notice before it replaces an existing MCP Server entry. Haiku 4.5 shows “Default” for reasoning.

  With “New conversations only”, History shows idle AI Clients and excludes disconnected clients from Import status.

- f470728: Run memory benchmarks from one CLI with reproducible plans, bounded concurrency, progress reporting and token usage. LCM summaries now ask the AI Client to preserve who said what, the order of decisions and unresolved questions.

### Patch Changes

- 09ee8e5: Keep the setup message and Next button visible when the onboarding Kin loses its WebGL context.

## 1.9.0

### Minor Changes

- d73d898: Memory Answer now includes complete evidence inline when it fits and lets MCP
  callers read longer sources in bounded batches. Workers can open exact captured
  material before citing it. Each read uses the existing task authorization.

- a11ab0d: Home shows today’s activity and recent Conversation coins beneath each Project Kin. Throw a coin within its Project or select it to preview the Conversation and highlight its other Projects. New captures fly from the AI Client to their Kin. Faded piles show older activity. Select a Kin or AI Client to preview it in place. Home and the Project Anchor map pack older Conversations into rolls of 20 and treasure chests of 200.

- c9c6bb1: Project Kins react to live MCP recall on Desktop Home. Global searches bring the Chief of Staff onto the stage. The Chief stays in the rail when you switch apps. Minimise, hide or close the Koed window to see the floating widget. It spins into the recalled Project Kin or keeps the Chief for global searches. Each recall repeats one gesture and shows success or failure before the original Kin returns. Click an animated Kin to open its entry on the Recall page.

- d97e76c: Install verified Koed Desktop updates in the app on Apple silicon. Enable daemon mode to keep local services running after you quit Desktop and restore them after an update. The bundled CLI setup now asks before adding Koed to your shell PATH.

- 89aa58a: Use the same AI Client connection states in Settings and on Home. Show Memory Model availability in its own section. Put technical errors under View details.

### Patch Changes

- 0ab9498: Fix Pi onboarding and background execution when Koed starts from Finder and Pi needs a dependency such as Homebrew Node.js. Report a failed Pi version check separately from an unsupported Pi version.

- 4802f42: Center the update indicator in Settings → About and show a clear status while Desktop checks this device, before Get Started becomes available. Keep the sidebar from getting stuck on “Loading conversations…” during history imports and restore live activity indicators for Codex Conversations that use the newer transcript format.

- 01b4787: Hide Team Workspace discovery and Team recall fields from connected AI Clients when Team collaboration is off.

## 1.7.0

### Minor Changes

- de9f93b: Choose all history, a number of days, or new Conversations only in setup or in Settings → History. Historical Import waits for your choice during setup. Upgrades keep 30 days unless you saved another range. Antigravity CLI and App use the same range. Koed removes their 50-Conversation cap. The sidebar and History settings show searchable Conversations and pending summaries. Shorter ranges keep earlier imports. Existing permissions still apply.

- 05ff37a: AI models and Summaries now share one Memory Model page. Screen readers can announce the saved model and reasoning level. Koed saves your Antigravity reasoning level. If you need a private profile, Koed asks you to sign in when you save. Repair can replace old Koed entries in Antigravity. If a custom hook blocks repair, Koed keeps the existing connection. Desktop no longer focuses the main pane at startup. If Team is off and Privacy Filter is absent, Hardware Acceleration hides its row.

### Patch Changes

- 8512ce8: Keep Koed Desktop’s startup screen centered while the local profile loads. Find Pi in `~/.pi/agent/bin` during macOS setup and show providers in the Memory Model picker. Preserve Pi Capture when status cannot verify its executable. On Home, show indexed history separately from pending LCM Summaries.

- 7fcda40: Keep integration-supplied Conversation context out of the Memory Answer tool schema. A partial context hint no longer blocks recall when the integration already identifies the Conversation; conflicting identities still fail.

- 8c9983f: Give the Codex app-server more time to start and retry a timed-out handshake once before submitting any model work. This helps local workers recover from slow startup without retrying model turns.

- 7592128: Preserve Git Anchor assignment when the Codex Capture Hook finishes after the Transcript Watcher first sees a new Conversation. Keep subagent Captured Sessions out of the Chief of Staff Conversation chips. Resume Codex history import past copied parent headers and keep live capture moving when Codex records subagent activity.

- 9e5dd11: Fix macOS supervisor ownership checks so the Desktop command-line launcher recognizes the same running Koed instance across different terminal locales, time zones, and `PATH` settings.

## 1.6.0

### Minor Changes

- 06c26c7: Koed imports the most recent ready Conversations across Claude Code, Codex, and
  Pi. You can keep using Codex while Koed imports its history. Koed skips Claude
  Code request snapshots when it builds Conversation Items. Eligible Claude Code
  Conversations move from No anchor to their Git Anchor when the Project rule is
  ready.

- 228d43b: After setup, the Koed Desktop tour shows how to find Conversations, create a Project, and customize it. The tour shows how to add an Anchor or drag one Conversation into a Project. To replay the tour, choose **Run setup again** in Settings and finish setup. New Projects appear as soon as they are saved. Drag the sidebar edge to give Conversation titles more room. During a Conversation drag, its icon and title follow the pointer and the destination Project lights up.

- 36b6fe2: Close the Desktop window to hide it when the Koed icon is available. Open it again from the icon to see the same Projects and Conversations while Desktop loads updates.

- 77751a6: Connect Antigravity once on Linux, WSL, or macOS for Capture and Recall in the App and CLI. Koed detects either installation if you add it later. New connections import eligible history by default. Pending imports can finish without further activity.

  To use the CLI as a Memory Model, sign in to a private profile during onboarding, from Home, or in Settings. Antigravity still runs the Conversation.

  Personal Device Sync stops retrying long replies after it publishes them.

- cbc7f7c: Open a Project for its summary, Recall status, and scrolling Conversation list with pinned rows first. Use the chips to manage memberships or expand the Anchor map to preview Conversations and unroll coins. Select Projects in the sidebar to return to the Kin overview. Conversation pages show a newest-first transcript with sticky timestamps and Recall coverage details. Active Conversations share their summaries with the floating Kin. Choose Generate or Refresh to run the Memory Model.

### Patch Changes

- 59fb829: Keep Claude historical import moving when a record exceeds the journal's 16 MiB segment limit or the API cannot import it from the journal. Koed skips that source component, logs the reason, and continues importing the Conversation's other components and later Conversations. The Conversation stays open until its other components finish. If Koed stops during the skip, the next import pass resumes it.

- 59fb829: Include older parent and subagent transcripts when they belong to a recently active Codex Conversation. Koed finishes discovery before freezing the selection so those transcripts can be included.

- 59fb829: Capture Codex Conversations whose first message has a large inline image. The history metadata check accepts an oversized first page after Codex sends the complete response. If the helper stops partway through the response, the check fails.

- 59fb829: Codex historical import retries smaller batches when an upload is too large and uses a journal range if the smallest batch still fails. If the API also rejects the range, Koed logs `historical_record_exceeds_batch_limit`, skips the source, and continues with later Conversations. Interrupted skips resume on the next pass. A slow initial journal read leaves time to parse the first record, and further look-ahead shares one deadline.

- 9d482f0: Correct documentation that disagreed with the code: `AGENTS.md` now lists Pi as a supported AI Client and names the Transcript Watcher as the automatic capture path, the database guide describes the migrations after the baseline, and two guides use `koed upstream refresh` instead of the removed `koed-server` command.

- 12766e6: Speed up Recall by checking summary sources and repository details once per Memory Node. Fix searches that failed when text quoted an encryption placeholder. Give new matches priority and keep earlier evidence available when an overlapping result exceeds the limit.

- 59fb829: Keep historical import moving while a captured AI Client turn is still open. Koed schedules a follow-up pass when it first marks a historical turn as waiting for its end signal. A later user prompt can close a waiting assistant turn in the same Conversation while unrelated Conversations continue to make progress.

- 59fb829: Home's history pill reads Capturing live and turns green while new conversations are captured ahead of history.

- 59fb829: Home no longer offers Repair for every AI Client while Koed restarts. The clients stay dimmed until Koed reports their status.

- afcdaba: Fix Claude Code history import getting stuck on a large transcript record, such as a message with pasted screenshots. Koed now imports that record from the verified Conversation Source Journal and continues with later Conversations.

- 005a958: Import large Codex and Pi transcript records from the verified Conversation Source Journal during automatic history import. Codex imports such a record instead of skipping the rest of the Conversation, and no longer stalls when a pending assistant event and the record that resolves it fall into different journal segments. Pi imports the record instead of leaving a gap, unless the API cannot import it.

- 59fb829: Import historical Conversations newest first, so recent work becomes recallable soonest. Codex subagent threads now come in with their parent Conversation and no longer take places in the 50-Conversation limit, which before could leave only a few real Conversations selected.

- 052bcbc: Fix Codex history import losing track of a paginated history after its first batch. A subagent's inherited parent messages no longer become new Memory, and its approval reviews stay marked as reviews.

- 59fb829: Keep summary rollups in conversation order. Leaf summaries created in the same compaction share a creation time, so a rollup could take non-adjacent leaves and present them out of order. Rollups now select and order their leaves by the source time each leaf covers. This mostly affected historical import, which compacts a long conversation into many leaves at once.

- bb01350: Fix Project Kin in the sidebar stretching across the row when graphics acceleration is off. Each Kin keeps its size and the Project name gets its space back.

## 1.5.1

### Patch Changes

- 602a282: Koed now finds Codex inside the ChatGPT Mac app during setup, even without a separate Codex installation.

## 1.5.0

### Minor Changes

- 1e84461: Home and Settings now distinguish AI Client connection health from Memory Model availability. Selecting a client on Home opens its Settings row. Historical imports count terminal observations and wait for Projection, Embedding, and LCM progress to agree before completing.

- ca91f31: Home's Conversation coins are now drawn by kin-engine, with the same renderer as the Kin. Coins render at the display's density (or as crisp pixel art with the classic Kin resolution), carry their AI Client's mark, gleam when active today and tarnish after 30 days. A hovered coin stands up to face you. Without WebGL2, Home keeps the vector coin.

### Patch Changes

- 8f3f8be: Fix Memory Answers requested from Claude Code and Codex failing immediately with `personal_selection_incompatible`. Accepted tasks that carry the current Conversation binding now run instead of being rejected before retrieval.

- f919f61: Fix Codex Conversations never being captured when Koed Desktop is started from Finder and Codex is installed outside the inherited `PATH`, for example with Homebrew on Apple Silicon. The Transcript Watcher now reads history metadata through the Codex executable that setup registered.

- 8911c9c: Give npm up to 20 minutes to make a newly published release candidate visible before timing out, without relaxing release approval or integrity checks.

## 1.4.0

### Minor Changes

- bab3429: The live Chief of Staff Kin now sits atop the left rail, with live Conversation chips docked beneath it, and fades to the Koed logo when quiet. Chips and tracked sidebar rows show a green dot while a turn looks underway (reported by Pi, a best guess for Codex and Claude Code), otherwise their capture age. Home shows import progress above logo-only AI Client keycaps. Titles no longer show injected AI Client context, and quitting no longer shows an EPIPE error.

- 7227b2f: Desktop uses the published Kin engine for onboarding, avatars, and Floating Kin. Previously saved looks retain their accessories. The Project settings preview uses the same high-resolution rendering as Home.

  General settings now includes a Graphics page with three Kin resolution presets, a live preview, and the existing graphics acceleration switch.

  Project Kin settings adds a live accessory gallery for items that require no server unlock. Accessories stay on this device.

### Patch Changes

- 65ef40c: Fix live capture for Pi sessions whose tool-call IDs contain a pipe separator, including Pi sessions launched through Paseo.

## 1.3.0

### Minor Changes

- c41200c: Home now uses the two-tone colour logo. Conversation coins outside a Project carry their AI Client's mark, have no cap, and new ones are thrown from the client to bounce and rest in a tidy band. Kin spin coasts further after a flick, and drags keep their momentum on release, and a coin caught mid-air falls again when released.

- 1329d7d: Add Floating Kin, an opt-in macOS Desktop overlay for recent captured Personal Conversations. Open a Conversation chip to summarize its captured work or Project context through your assigned Codex or Pi client. Floating Kin shows captured activity, not live AI Client status, and never starts Koed or controls a Conversation.

- ae704ab: Suggest a Folder or Project for Conversations with no Folder, and record a Git Anchor automatically when the evidence proves it. Project settings › Conversations now groups Conversations by Folder and Git Anchor rule, with Added directly last and suggestions grouped by the rule they would join; nothing changes until you save. Project memberships and Move Conversation use the same rows, and sidebar Project rows show their Kin and a settings menu instead of counts.

### Patch Changes

- 736ce74: Use the environment file selected by `KOED_ENV_PATH` for the API, Worker, and
  Embedding Service, and read it with the same rules as Koed Server. Keep values
  already set in the process environment. `koed start --daemon` and
  `koed restart` now resolve a relative path from the directory where you run
  them.

## 1.2.0

### Minor Changes

- 1ac1461: Add optional WorkOS sign-in from the Desktop account menu with profile pictures, encrypted sessions, cancellation, and browser sign-out. Recover cached sessions after outages. Keep source accounts disabled by default, with root .env opt-in. Validate and bundle fixed account configuration during packaging. Use one session SDK, async OS encryption, and V2 icons. Local Personal Memory remains available without an account. No remote Koed backend or bundled WorkOS API key is required.

### Patch Changes

- f08fa99: Show Privacy Filter under Optional tools in Desktop Settings only when Team collaboration is enabled.

- 3130215: Show Projects sooner when Desktop opens. Desktop loads Projects as soon as the local service is ready and runs its full health checks in the background.

## 1.1.0

### Minor Changes

- 46d42fe: Reduce Koed's impact on foreground apps. Local services run at lower scheduling priority (nice 10; `KOED_BACKGROUND_NICE`, `0` keeps normal priority). llama-server defaults to half the logical CPUs (`EMBEDDING_LLAMA_N_THREADS` overrides). New `resourceProfile` in `server.json` or `KOED_RESOURCE_PROFILE`: `low`, `balanced` (default), or `full` sets priority, embedding threads, and Codex transcript polling. `external` runtime mode is unchanged.

- 571e22a: Align Personal Project recall with the calling Conversation's canonical Project
  memberships, retaining accepted scope through retrieval and history. Preserve
  reliable source-time attribution during import and delayed capture. Return each
  authorized LCM Summary once with matched references and full token accounting,
  and retain scoped-leaf parent references. Keep retrieval budgets and Global
  repository reservation unchanged.

- be15930: Prevent earlier summaries and duplicated metadata from crowding complete sources
  out of Memory Answers. Report omitted evidence and remaining budgets, allow
  targeted recovery through authorized expansion, and record delivered expansion
  counts accurately. Double the default evidence allowance to 24,000 tokens and
  the prompt budget to 48,000 tokens while preserving configurable limits and
  source-access boundaries.

- 89ddb41: Add desktop Recall activity with a live overview, date-range charts, detailed timelines, recorded token usage, saved Kins, and themed filters with resolved Project names. Move Recall above Settings and retain calling AI Client identity, including Codex, in activity rows. Preserve pagination, access checks, and usage coverage.

  Keep usage coverage accurate across retries, preserve late usage, bound question previews, and refresh filter choices and preset dates.

- 00a549c: Show accepted Project scope, execution budgets and source delivery in Desktop Recall activity. Project filters count each answer once. Add compact outcome labels and a short guide. Keep unknown measurements explicit and provider usage separate. Add Caller details with record metadata and the full question. Cap the header and keep tabs visible while content scrolls. Show five conversations per expanded Project, with Load More for older entries.

### Patch Changes

- 571e22a: Keep Personal Memory score scans within their one-pass contract and align
  Memory Answer retrieval planning, request allowances and charged search passes.
  Preserve the configured request budgets and current-repository reservation for
  ordinary multi-result Global searches.
  Keep Global repository preference unknown when the caller's directory is unknown.

- 46d42fe: Stop llama-server together with the Embedding Service in source runtimes on macOS and Linux. Previously, llama-server could keep running after the Embedding Service exited without a clean shutdown, and hold its port and memory until it was stopped by hand.

- 46d42fe: Reduce background CPU use. With Personal Device Sync enabled, secret reads no longer block the API or worker. The worker reuses a missing-secret result for up to 15 seconds and refreshes it after pairing. `/v1/capabilities` reuses recent readiness results. Desktop reuses package status between refreshes and pauses animations and its Kin companion while another app has focus.

- 8a426a0: Fix false embedding backend warnings in source checkouts by matching startup token selection. Keep packaged status checks isolated from incidental .env files. Replace the onboarding progress bar with shadcn Progress and retain confirmed progress during verification.

- 22aa26e: Stop the API and Worker from repeatedly launching the Personal Device Sync secret provider while `KOED_PERSONAL_DEVICE_SYNC_ENABLED` is off, which is the default. Existing Personal Device Groups and stored data are unchanged, but they sync only when the switch is `true` for the supervisor, API, and Worker.

- 46d42fe: Keep the koed MCP server from timing out its client's connect when the Local AI Runtime is busy. The stdio server now waits at most 2 seconds for runtime capabilities before it answers `initialize`. Capability-gated tools register later and the client receives `notifications/tools/list_changed`.

- a81fc99: Bundle a checksum-verified private libatomic library alongside the installer's Linux Node runtime so installation on minimal Linux hosts does not require sudo or a system libatomic1 package.

## 1.0.0

### Major Changes

- 567b3f6: Stable database setup now starts from a single fresh-install schema. Existing pre-release and alpha database histories are not supported as in-place upgrade sources, and no alpha-to-stable conversion is provided. The old database is left untouched; Operators must retain a backup separately and initialize a fresh database for the stable release.

- 74eeb0a: Align Koed workspace package names under the `@koed-labs` namespace. Update integrations and tooling that reference the former `@koed` package names.

### Minor Changes

- 07a1a00: Preserve complete Personal Memory Events around retrieval matches, including
  authorised neighbouring events, with whole-window token admission and distinct
  source citations. Give new LCM leaves one context-only next event to complete
  boundary statements or tool results without advancing summary coverage.

  Track context dependencies through summary claims, invalidation, device sync,
  cross-identity sync and Team sharing boundaries. Add a database migration and
  regression coverage without changing existing embeddings or rewriting completed
  summaries.

  Upgrade the API and local summary workers together: context-aware revisions and
  compatibility hashes fence pre-upgrade work, and different leaf algorithm
  versions do not share derived leaf artifacts. Interrupted work uses normal
  claim/retry handling; completed summaries are retained.

- f514fb7: Recover recorded Desktop CLI launchers after app relocation with explicit consent, support cancellation of absent pending installs, disable Linux launcher installation until durable paths can be verified, and migrate managed PATH blocks when the launcher directory or shell changes.

- 69d7729: Add hardware detection during Desktop setup and CPU/GPU controls under Services → Hardware Acceleration. Support Metal and optional CUDA with verified switching, CPU fallback, and restart recovery.

- f514fb7: Upgrade Desktop to Electron 45 and update its measured component runtime identity. Require macOS 14 or later for packaged Desktop. Report native clipboard failures in the renderer.

- 624e5e9: Publish Koed Desktop for Linux x64 as an AppImage with a SHA-256 checksum on each GitHub Release. Verify the download with `sha256sum --check koed-desktop-linux-x64.sha256`, make the AppImage executable, and run it in a graphical session; direct launch also needs FUSE 2.

- f514fb7: Support standalone Node 24 through 26 with newly built N-API component releases. Existing components retain their original compatibility constraints and may need reinstalling from a compatible release.

- f514fb7: Add a versioned standalone Server installer for macOS arm64 and Linux x64, published with each release as `install-koed-server.sh`. It installs the matching `@koed-labs/server` package with a compatible or private Node, provisions Base, the native runtime and the embedding model through the release provider, starts the server and verifies readiness without Homebrew, `sudo` or AI Client configuration. The release provider now supports macOS arm64 native runtime assets.

### Patch Changes

- 774417a: Move Desktop Settings to the shared sidebar layout for General, AI models, Services, About, and their detail pages. Use theme-matched Koed logos in Desktop navigation and Settings. Hide the unused profile button in the sidebar. Let users choose one Memory Model during onboarding or in Settings for Memory Answers, LCM summaries, captured-session titles, and Curated Memory reviews.

  Fix an issue where a clean Desktop setup from a checkout could reject its own API Token during final checks.

  Preselect the first ready AI Client and a named Memory Model during onboarding. Prefer GPT-6 Luna for Codex and Haiku 5.5 for Claude Code with Medium reasoning. Restore recognizable Koed settings when Codex reorders its configuration during setup.

- 74eeb0a: Remove the obsolete `db:migrate:reconcile-projects` root command, which pointed to a nonexistent migration script.

- 9f8e8d3: Bump resolution of kins on home page. Implement clean loading screen whilst koed-server backend initialises.

- 5e32bd9: Make `koed pair` and `koed personal-sync` opt-in for this single-device release. They are hidden from `koed --help` and refuse to run unless `KOED_PERSONAL_DEVICE_SYNC_ENABLED=true` is set. Existing Personal Device Groups and stored data are unchanged.

## 0.11.1

### Patch Changes

- dbbb72b: Correct solo desktop onboarding readiness, Project chat and folder navigation, and Settings controls. Keep window graphics preferences separate from local inference settings and reuse existing service and AI-client commands.

- dbbb72b: Add the solo V1 desktop presentation with Chief of Staff customization, local onboarding, model and reasoning selection, and new-chat and Project navigation. Preserve existing managed execution and Personal Memory integrations; imported conversations remain memory sources without appearing in the new chat history.

- dbbb72b: Replace the desktop home composer with a Home stage; there is no new-chat composer. Every state shares one layout: AI Client keycaps above a stage where Kin stand in a spotlight that scales with the window. Projects gather around the most recently active one, a quiet stage shows before there are any, recent history processing shows as a hatching stage with its progress, and a full-screen attention state appears only when Koed cannot load Projects. Clicking a Project opens its most recent conversation. Keycaps use the same health as Settings and offer Connect or Repair, with the same consent step as Settings.

- ebe3105: Recover idle Project Kin spins and animate newly discovered Conversations toward their Project Kin or the No Project floor.

- dbbb72b: Introduce the V1 desktop experience with streamlined onboarding, project navigation, Home, and settings.

## 0.11.0

### Minor Changes

- dbbb72b: Add a notify-only Desktop update notice: an app-wide sidebar card and About panel that download the official installer for the running platform.

- dbbb72b: Koed now reads an AI Client's conversations only while you have connected it. A client that is detected but not connected is no longer captured or imported, and connecting or disconnecting takes effect within seconds, without a restart. Automatic history import no longer stalls: a Conversation that fails the same way on every pass is skipped and logged instead of holding back newer ones, a closed import run is replaced with a new one, failures record the Memory API's error code, and a restart no longer marks history as stuck.

- dbbb72b: Only setting up or repairing an AI Client now connects it for capture, and only after Koed verifies the integration for the current `KOED_HOME`. Status checks no longer connect clients. Removing a client disconnects it before its integration is changed, so a removal that fails or is interrupted still stops capture, and a setup that was running when the client was removed can no longer reconnect it. Headless remote runtimes no longer reconnect clients when they start. Existing installations must connect each AI Client again, through Koed Desktop or `koed setup <client>`; no Memory is deleted.

- 5e31d33: Add an optional Linux CUDA package to each product release. The CLI installs the CPU core by default. Use `koed runtime install --provider release --dependency-mode bundled-local --with-cuda` to add CUDA while Koed is stopped.

- dbbb72b: Support a saved Chief of Staff name for Koed-created conversations and retry-safe Personal Project creation. Existing callers can continue without supplying either optional field.

### Patch Changes

- a55a62a: Avoid repeatedly polling pending Personal Device Sync outbox entries so other deliveries can make progress.

- b7063ab: Harden release promotion against npm registry visibility delays and reduce temporary disk use during published asset verification.

## 0.10.3

### Patch Changes

- 69065f0: Fix npm provenance verification by including the source repository in the published server package.

## 0.10.2

### Patch Changes

- 16d6621: Include Server changes in product release notes and keep Desktop changelog versions aligned with product releases.

## 0.10.1

## 0.10.0

### Minor Changes

- 0af257c: Redesign Desktop General Preferences with grouped appearance, device settings, and optional tools. Simplify Privacy Filter installation and combine command-line installation with PATH setup, with progress, retry, and partial failure details. Make Preferences navigation responsive to its available window space. Keep optional tool setup in Preferences instead of initial setup.
- 0808d1a: Improve recall for Projects across Personal Memory and Team-shared Memory.
  Simplify Desktop Project navigation, creation, and Conversation moves.
  Improve assignment consistency across capture, Personal Device Sync, sharing, and database upgrades.

## 0.9.2

## 0.9.1

## 0.9.0

### Minor Changes

- 9565818: AI Clients can continue to work while a Personal Memory Answer runs and receive
  the result in the same Conversation without another prompt. Pi and Codex do
  this by default; Codex can opt out with
  `koed-server setup codex --blocking-recall`. Claude Code turns it on with
  `koed-server setup claude --background-recall`, because that setting applies
  to every MCP Server in Claude Code.
- c618bcf: Add AI Client-aware slash-command suggestions to Chat and Project composers. Discover file-backed commands and skills for the selected client, showing global entries without a Project and adding Project-scoped entries when a Project is selected.
- ff5c7e1: Add capability-based Personal Device pairing with one-time invitation links,
  automatic enrollment, and no human-facing short-code or ordinary approval step.
  Preserve private/Tailscale HTTP transport, encrypted local PDS storage, and
  stdin/FD-only input for headless joining devices. Desktop paste/scan remains
  preferred; registered OS protocol activation has platform-specific argv caveats.
- fc263da: Support legacy and paginated Codex histories, including bounded Zstandard
  decoding and verified native migration and revert source generations. Preserve
  admitted evidence, Capture Policy, conversation identity and encrypted source
  replication without duplicating previously processed Memory. Ambiguous rewrites
  and missing ancestry remain pending rather than silently advancing capture.

  Scope Projection replay identities to each User and visibility boundary so
  independent Users can capture the same native history without losing data.

- 248feca: Add explicit non-blocking Memory Answer submission and result collection over
  the existing local task runtime, with cancellation tools and guidance for doing
  independent work before collecting an answer. Preserve blocking recall and
  replace Codex answer-delivery Stop hooks with ordinary tool results.
  Both delivery modes support requested citations and evidence.
  Retry interrupted Privacy Filter model downloads with bounded attempts and
  strict verification, and report privacy-service startup stages for diagnosis.
- 564e63b: Add opt-in remote MCP with User-approved, resource-bound OAuth PKCE grants and
  a headless local helper for capture, durable Personal and Team Memory Answers, and LCM
  Summaries. Connect to the existing backend without Electron or local database,
  API, or embedding services. Preserve current Team recall authorization and
  AI-client-only synthesis; remote capture starts at a persisted future-only
  consent frontier and does not automatically upload historical transcripts.
  Report Pi provider authentication failures clearly without exposing raw provider
  errors, while retaining retries for transient provider failures.
- ff5c7e1: Let a joining headless or Electron installation create a device request link,
  then review and accept it in the existing Authority-hosting Electron app.
  Add `koed-server pair`, shared supervisor-owned request state, and native
  Personal startup defaults without required environment flags. Remove the
  mandatory recovery-file and recovery-code steps from device-group setup.
  LAN or Tailscale connectivity is required; an internet pairing relay is not
  included. Existing invitation redemption remains available for compatibility.

  Allow the empty device overview before Authority configuration and identify the
  local member as This device, with an explicit message when no other devices have
  joined.

  Remember reviewed device names and allow installation-local nicknames in Devices
  and device selectors. Simplify the AI Client setup copy and CLI help, and let
  Personal Sync status authenticate automatically on local SSH installations.

  Show a computer icon and local device nickname on received sessions, and use
  consistent computer icons in Devices instead of alternating laptop/phone icons.

  Automatically publish completed-turn checkpoints from supported AI Client
  capture, keeping source conversations resumable and received sessions read-only.
  Preserve source client identity and append later checkpoints to the same local
  session. Show pairing separately from local sync progress. Both devices need
  this checkpoint-capable version; existing closed-session packages remain valid.

  Refuse to mint a new PDS Authority key over undetected legacy pre-upgrade
  secret state, instead of silently orphaning an existing Personal Device Group;
  Personal Device Sync is disabled with a warning until the installation is
  explicitly reset. Add `KOED_PDS_REQUEST_HOST` and `KOED_PDS_LAN_HOST` to pin
  the pairing/request listener to one explicit private interface on devices
  reachable over more than one (for example LAN plus Tailscale), where automatic
  selection is not reachability-aware.

- 8c85a9a: AI Clients can choose how each Memory Answer is delivered with the new
  `delivery_mode` option on `memory_answer`. Use `blocking` to wait for the
  answer, or `non_blocking` to continue independent work while it runs where
  deferred delivery is available. Leaving it out keeps the configured default.
- 5292e19: Publish Koed Server as `@koed-labs/server` with the `koed` command. Packaged service startup uses only a version-matched, verified, pinned component generation and fails closed without downloading or falling back to checkout files. The old `koed-server` executable alias is removed; native runtime and model provisioning remain explicit setup steps, with privacy components provisioned when required.

  Headless releases use canonical manifests with v2 domain-separated SHA-256 digest signatures compatible with managed Ed25519 signing, payload-relative archives and explicit Node 24 ABI metadata. The public npm bundle includes its runtime helpers; promotion streams large assets and uses npm-valid candidate tags. The approved KMS public root and authenticated signing service support production component verification; publication remains gated pending release acceptance and explicit authorization.

- 18d95c0: Remove the dedicated reranker. Recall keeps the previous disabled-reranker semantic retrieval behavior and existing embedding models and budgets.

  Breaking alpha changes: delete reranking response fields, the reranking health flag and retrieval-mode literal, reranker environment settings, model installation and CLI choices, the rerank HTTP endpoint, model process and port, Compose wiring, packaging metadata, benchmarks, and reranker-only evaluation arms. No compatibility shims are provided.

  Preserve complete observed evidence references when searched and expanded candidates merge, and retain distinct selected parent summaries alongside partial children within existing evidence budgets. Recovered traces distinguish lost observed aliases from invalid model selections; conflicting parent-node/child-chunk combinations still fail closed.

- aa7a654: Maintain enabled upstream capability caches in the local Server supervisor so Team recall does not depend on Desktop collaboration being open. Refresh before expiry, retry failed checks, and bound network requests while preserving fail-closed routing.
- 3030a65: The `koed` launcher installed from Koed Desktop now manages Desktop's own
  instance: `status`, `doctor`, `setup`, client repair, `start`, `stop`, and
  `restart` work whether Desktop is open or closed, and Desktop reconnects to a
  supervisor started by the launcher without starting a duplicate. Desktop shows
  an externally stopped instance as stopped with a Start action. An independently
  installed CLI keeps its own instance. Local API Token checks retry one short,
  locally rate-limited access check and expose retry metadata when still blocked.
  Reinstall the launcher from Desktop to upgrade an existing one.
- 06cea06: Gate macOS arm64 Desktop releases on Developer ID signing, electron-builder notarization, signature/staple verification, packaged smoke, and checksums after protected release approval. Disable manual Desktop asset recovery; rebuild old releases through patch releases.
- 7162f7c: AI Clients can discover authorized Team Workspaces through `memory_workspaces`
  and recall shared memory using the existing Koed enrollment. MCP can resolve
  an explicitly selected Workspace's backend without manual backend configuration.
  Desktop and headless `koed-server` use the same credential custody. Personal
  Memory remains the default, and ambiguous or unavailable Team routes fail closed.

  MCP detects support for the new Team features before calling a running runtime.
  Workspace matching accepts equivalent UUIDs with different letter case.

  Malformed Memory Answer worker output is reported as a validation failure
  instead of a resource-limit message when retries are exhausted.
  Saved structured diagnostics report the same validation failure.

- ff0eb4b: Admit Base and Privacy components using versioned manifest pins embedded in trusted control planes. Acquire archive and manifest without detached signature inputs; reject legacy installed component records with reinstall guidance. Preserve external standalone launchers across restart, bind Desktop readiness to required catalog pins, and verify packaged catalog consistency before release promotion.
- ff0eb4b: Support pinned component generation upgrades across versions while preserving the prior generation's component presence in upgrade status. Release promotion now verifies candidates against protected reviewed-build identity before any publication: the npm package is inspected statically (archive safety, ESM package scope, and generated CLI admission bindings), downloaded assets must match the protected build bytes before they are read, and candidate code is never executed in the credential-bearing verifier.
- e94eb96: Add opt-in WorkOS Agent Registration for the existing remote MCP endpoint,
  supporting Personal and Team Memory through the current authorization and
  local-execution pipeline. Confine WorkOS Team credentials to their mapped Team,
  retain Koed OAuth, and provide hosted-registration discovery with bounded online
  credential validation. Require explicit Operator enablement and entitlement
  confirmation. Add User-owned connection management with durable per-registration
  disconnect, explicit reauthorisation and a 30-day absolute authorisation lifetime
  independent of WorkOS credential renewal. Verify JWT signatures before upstream
  validation, enforce verified User and registration quotas, and bound public-key
  refreshes. Use atomic shared Redis rate-limit counters for multi-instance limits.

### Patch Changes

- 39dd6db: Treat Claude Code setup and repair as a reinstall: replace any existing
  user-scoped MCP Server under the configured Koed name. Correctly capture pi runtime in onboarding flow.
- b078fac: Keep Codex history capture moving when one paginated Conversation returns a
  very large native metadata page, for example because of inline images. The
  metadata line limit rises from 256 KiB to 1 MiB. A larger response now fails
  only its own Conversation with `codex_history_response_oversized` and retries
  with backoff, instead of stopping metadata reads for every Conversation in the
  same Codex home. Discarded bytes stay bounded, and unattributable oversized
  output still fails closed.
- 5fe0c92: Keep Memory Answer replies compact by default. Remove internal worker diagnostics from public replies and omit Evidence Bundles from Team routing errors. Clarify that implementation and debugging recall uses answer_only unless source attribution or evidence inspection is requested.
- aa77c30: Keep renderer-only terminal libraries in Desktop build dependencies and correct
  the artifact policy check for the Electron runtime dependencies.
- 34d39b0: Show Embedding Service status under Preferences → Services in Koed Desktop: backlog, throughput, drain estimate, queue counts, Projection backlog, and historical import admission. `koed status` now includes this snapshot as `embeddingState`.
- b078fac: Keep historical Projection moving during real use.
  - A single turn larger than the historical batch row or byte cap is now
    projected by itself, instead of blocking every later imported turn.
  - Live rows that are only waiting for an open agent turn to finish no longer
    pause historical import and Projection. Completed and stale turns still give
    live capture priority.
  - Historical-import 409 responses now carry machine-readable codes. Importers
    retry only a pending completion, accept an already-applied one, and report
    other conflicts without stopping work on later sources.

- c2acccd: Report Memory Answers as not found, not a resource limit, when every allowed search ran without a match.
- 5fe0c92: Fix Pi Team Memory recall compatibility by exposing authorized Workspace discovery and explicit backend selection, with older-runtime capability checks.
- 8b628e9: Fix Pi Memory Answer workers by supplying scoped retrieval tools, validating structured results before completion, and feeding validation errors into retries. Allow insufficient answers to retain relevant partial evidence and identify missing evidence consistently across providers.
- c618bcf: Include bundled MCP prompt assets in standalone API Docker images and verify deployed route imports during the image build. Fix slash-command autocomplete keyboard acceptance while preserving newline insertion, focus navigation, IME composition, and normal submission when no suggestion is selectable.
- 3030a65: Serialize Desktop lifecycle operations to prevent concurrent Team Privacy status checks and daemon starts from contending for the generation lock.
- 7959e0a: Keep previously shown Memory Answer evidence references valid during later retrieval in the same request, without preventing candidate replacement or relaxing evidence selection limits.
- c618bcf: Fix Claude slash suggestions dropping synced skills with long storage paths. Preserve the CLI secure-storage identity across managed Conversation config canonicalization and SDK SessionStore resume relocation. Add regression coverage for version-qualified Claude model labels without changing model identifiers.

  Bound file-backed slash discovery by visited entries, including non-command files and directories, and cancel all root scans when the adapter deadline expires.

## 0.8.1

### Patch Changes

- eed0ffa: Prune standalone server terminal runtimes to the target platform and architecture, verify the packaged PTY, and run release artifact inspection during pull request CI.

## 0.8.0

### Minor Changes

- f6d438d: Allow Claude Code and Pi capture setup before execution authentication is
  available. Keep automatic capture readiness separate from authenticated Recall,
  Local Synthesis, and Managed Conversation capabilities.

  Add clickable AI Client status details with recovery guidance and a copyable
  Claude Code login command. Clear superseded sign-in guidance, avoid redundant
  capability scans, and explain inspection timeouts without assuming repair is
  required.

  Label previously observed readiness and its timestamp when a new check fails,
  keeping verification warnings separate from confirmed capability failures.

  Keep AI Client status updates available during capture/import bursts by giving
  status and settings requests a separate bounded rate limit. Explain throttled
  capability publication instead of showing a generic refresh failure.

  Use the same Pi model discovery for startup status and execution. Keep usable
  models available after individual model failures, avoid duplicate catalog
  queries, and show a pending state while discovery has not yet completed.

  Keep all refresh failures unverified, including registration and network errors.
  Show sign-in requirements and capability failures consistently in client cards
  and details, with check errors scoped to the affected client.

- e1a9b62: Run Personal Memory Answer as durable, encrypted PostgreSQL tasks owned by the
  Local AI Runtime. Keep MCP, Claude Code, and Pi adapters stateless while they
  wait for host-delivered completion, add fenced leases, cancellation, recovery,
  progress-aware watchdogs, and replace the former single answer timeout with
  separate no-progress and hard execution ceilings.
- 375455c: Add managed Projects for Codex, Claude Code, and Pi with model and
  permission controls, streaming, approvals, protected drafts, native resume,
  handoff, and fork. Full access is the launch default; Pi approval modes use
  Koed tool gates rather than an OS sandbox.

  Add runner-owned Git worktrees, checkpoints, diff/restore, file browsing and
  mentions, terminals, isolated development previews, and credential-scoped source
  control for GitHub, GitLab, Bitbucket, and Azure DevOps. Add Conversation
  presentation controls, child-Agent grouping, and provider-attributed usage.

  Unify durable realtime delivery with bounded reconnect/replay, retain SSE, and
  add opt-in HTTP/3/WebTransport. Add portable client state and peer-assisted
  Personal Device Sync with encrypted delivery and durable relay fallback.

  Verify native completion before managed Projection, fix capture and Restore
  consistency, and reconcile streaming output and optimistic prompts across all
  three clients. Preserve current Desktop startup and Shared Memory behavior,
  add the combined coding Project migration, and isolate native container builds.

  Harden checkpoint and terminal content handling, authenticated Git transport,
  and scoped checkout actions. Preserve prior presentation choices during upgrade;
  legacy managed executions require an explicit reset before migration.

### Patch Changes

- e1342ab: Turn Ask into a managed agent Conversation launcher with Project and Independent contexts, native folder selection, and unified recent Conversation history.

## 0.7.5

### Patch Changes

- 337ae9e: Trigger a fresh release after release publication validation fixes.

## 0.7.4

### Patch Changes

- 3c92fa5: Reconcile displayed Personal Memory Projects with local metadata so repository presentation is available on fresh installs.

## 0.7.3

### Patch Changes

- d63f2b0: Restore release publication metadata validation.

## 0.7.2

### Patch Changes

- 0f3e462: Remove duplicated native shared-library payloads from release archives.

## 0.7.1

### Patch Changes

- c604e52: Print Linux native runtime artifact gate reports in release-job logs.

## 0.7.0

### Minor Changes

- eb84cba: Use WorkOS/AuthKit as the sole browser sign-in provider when it is enabled on a Team Self-Hosted deployment, and reject local setup, registration, and password login on WorkOS-only deployments.
- 6d43f3c: Redesign the Team People page as a single roster. Members, disabled members, and pending invites now share one aligned table instead of three stacked sections, with search and role filters. Workspace Access moves from a grid of selects on every row into a per-member popover, so the page no longer renders one control per member per Workspace. Team role edits stage alongside Access edits and commit together from a pending-change bar, and Archive, Restore, Disable, and Revoke move into overflow menus. Your own Team presence is now a page-level control rather than a row in the roster.
- 219cf56: Reduce standalone and Desktop package sizes. Use shared runtime staging, target-specific Privacy Filter assets, deterministic manifests, bounded extraction, and stricter release validation.

  Package manifests now require schema 2. Rebuild packages that use the earlier manifest schema before installation.

- fa0d441: Allow externally managed Team and private-VPS servers to become healthy without a Personal API Token. Personal API Token problems remain visible as non-blocking diagnostics, while startup timeout errors now identify the required components that are preventing readiness.

### Patch Changes

- 8ab7332: Keep Desktop About, MCP Server initialization, and packaged release metadata synchronized with the Koed product release version.
- 6d43f3c: Fix Back and Forward navigation so the displayed Team content follows the selected history entry.
- 6d43f3c: Fix Codex, Claude Code, and Pi discovery for packaged macOS apps by searching common installation directories, storing stable absolute launcher paths, and safely invoking their current Node-based CLI targets without relying on an interactive-shell `PATH`. Codex is now shown as detected before setup, with its version when available, even when it already has an unconfigured `config.toml`. AI client cards now consistently display the semantic version rather than raw client-specific version output, and onboarding shows static supported capabilities until each AI Client is configured.
- 99acf89: Hide every Team collaboration surface in Desktop when the shared Team switch is disabled.

## 0.6.2

### Patch Changes

- d574c76: Trigger a patch release after fixing draft release publication.

## 0.6.1

### Patch Changes

- c158536: Update CI to fix binary release.

## 0.6.0

### Minor Changes

- 55b9d83: Reduce the default embedding context from 32K to 8K tokens and migrate legacy local accelerator allocation defaults to reduce Metal memory pressure while preserving the 4K embedding input contract.
- c3f3b1c: Make Shared Memory privacy classification bounded and durable with chunked manifests, resumable work claims, deterministic scheduling, fail-closed publication, runtime diagnostics, and shared accelerator coordination.
- eef5c0d: Automatically discover and import bounded recent history from every supported
  AI Client. Claude Code and Pi now use independent resumable historical
  coordinators alongside Codex, preserve live-capture admission priority, and
  recover safely from provider-specific source conflicts and oversized records.
- 56f8a8b: Move the Git remote inline with each Project's session/event counts instead of a collapsed "Project details" disclosure, and let each Captured Session open its Git remote and reveal its local Project path directly.
- 5dd6baf: Add a General preference to launch packaged Koed at operating-system sign-in.
  Closed Desktop windows remain available from the menu bar or system tray.

  The MCP Server now starts when Koed is unavailable and reconnects without a
  Codex restart. Memory tools return a clear connection error until Koed is
  available.

- 924d813: Add the Personal Ask welcome page, durable Ask conversations and Recents, and
  the Personal Notes master-detail workspace. Project newly created Notes into
  Personal Memory so they are embedded and available to Ask. Keep Memory Answer
  synthesis in the Local AI Runtime and preserve the protected Desktop boundary.
- 924d813: Add sharing of immutable Personal Note snapshots to authorized Team Workspaces,
  including fixed review, Pending Share activation, Team recall, evidence,
  companion discussion, and revocation flows.
- 7bfbd11: Improve initial setup of client onboarding.
- 56f8a8b: Show each local Project's normalized Git remote in the Desktop Project list and details. Desktop now starts Personal-only by default; set `KOED_TEAM_COLLABORATION_ENABLED=true` to explicitly enable Team collaboration and Privacy Filter provisioning.

### Patch Changes

- ab336d9: Build the bundled Linux pgvector extension for portable x64 CPUs and preserve native runtime validation diagnostics when release checks fail.
- 8635cac: Improve server startup, desktop ready polling.

## 0.5.0

### Minor Changes

- 569285d: Add agent-directed hybrid Memory retrieval, exact-grounded LCM lexical anchors,
  Team-safe semantic evidence and expansion, and a reproducible Retrieval Arena
  covering quality, cost, performance, encryption, and resource behavior.
- bdf3b16: Decouple Koed core readiness from AI Clients: `setup core --json` now bootstraps the database, embedding runtime, and Personal API Token without requiring any AI Client, and zero configured AI Clients is a healthy state. Add a typed AI Client capability and readiness contract shared across the MCP Server, API, koed-server, worker, and Desktop, with per-instance capability snapshots, fail-closed assignment revalidation, and no cross-client fallback. Desktop onboarding is now client-neutral with optional multi-select AI Client setup (Codex, Claude Code, Pi), per-client consent, safe repair and removal, and snapshot-backed per-client readiness. Preferences gains per-flow AI Client and model selectors for Memory Answer, LCM Summary, session titles, and Curated Memory Review. Managed Conversations now bind to an explicit AI Client instance with capability-gated admission and config-identity binding; Pi managed Conversations remain explicitly unsupported.
- d4b3ea6: Add staged Shared Memory creation and representation changes with owner-visible
  progress, recovery controls, authorized candidate previews, and durable status
  updates. Exclude Approval Activity from Projection-derived semantic memory and
  sharing while retaining its exact-source audit display.
- 108fbc1: Automatically discover and import bounded recent Codex history during local onboarding with resumable progress and live-safe capacity admission.
- 0bd556a: Calibrate embedding capacity and expose authorized semantic backlog, throughput, coverage, and completion estimates for local and hosted operations.
- c76eeca: Add clone-safe local deployment and device identity with redacted inspection, explicit rotation, and fail-closed remote-operation gating.
- 00a2aaa: Add supervised continuous Codex transcript watching with durable live recovery, bounded rescans, Capture Policy enforcement, and Hook-independent Personal Memory capture.
- 5c1d845: Add Claude Code as a supported local AI Client, including transcript capture,
  managed Conversation resume, provider-selectable Memory workflows, and
  multi-component Conversation Source replication. Add independently authorized
  Team sharing for encrypted Conversation Source journals, including redacted
  manifests, exact segment access, durable live streams, revocation, and verified
  fork snapshots.
- 56c2e0f: Add policy-gated historical import with durable provenance, idempotent progress, and bounded backpressure that prioritizes interactive and live capture work across local and BullMQ queues.
- 7ca1b65: Add a reproducible Terminal-Bench 3.0 experience-replay benchmark covering
  canonical Memory ingestion, product Recall, isolated replay conditions,
  security controls, cost admission, and publication-safe reporting.
- 6e2e9f0: License Koed and its repository history under the Apache License 2.0.
- 01c62d2: Add Pi as a supported AI Client Integration with isolated RPC synthesis, Koed memory tools, persistent-session transcript capture, historical import, setup diagnostics, Pi-sourced Project threads in Desktop, and compact AI Client source marks on Captured Sessions. Improve Desktop first-run setup by detecting installed Claude Code and Pi profiles, showing every detected AI Client, and offering optional explicit per-client selection and consent for capture and recall alongside Codex; detection never configures a client automatically. Refresh Advanced Diagnostics whenever it opens so startup health does not remain stale after services become ready.
- 171dc13: Add toolbar koed-server status badge.
- 7a38929: Add push-based Team member presence with automatic activity levels and manual availability controls.
- 3153645: Use GPT-5.6 Luna with low reasoning by default for local Memory Answer, LCM Summary, session-title, and Curated Memory synthesis.
- d702b30: Install and diagnose managed Codex global guidance for proactive Personal and Team Memory recall.
- 18cda8d: Add authoritative collaboration unread counts and scalable aggregate sent,
  delivered, and read receipts with durable realtime updates.
- e4ea6c7: Move browser-mediated Step-up actions and device enrollment onto dedicated
  approval pages served by the existing Koed API.

  Operators upgrading from an Explorer deployment must remove the retired
  Explorer service and its health checks, then point `BROWSER_PUBLIC_URL` (or the
  `API_BROWSER_PUBLIC_URL` Compose setting) at the public origin of the existing
  Koed API. Approval pages, authentication, and approval JSON are now served from
  that same API origin; no separate browser service is required.

- e4ab0d5: Add selective PII protection for Team-shared transcripts, Memory Events, LCM
  summaries, semantic embeddings, evidence, and exports while preserving exact
  Personal Memory for its owner.
- b1999c8: Add independently authorized Team sharing for encrypted Conversation Source
  journals, including redacted manifests, exact segment access, durable live
  streams, revocation, and verified fork snapshots.
- 02d2b04: Adopt the MCP 2026-07-28 protocol with a stateless Codex adapter backed by a
  supervised Local AI Runtime. Keep transcript capture, LCM summaries, Curated
  Memory review, and Memory Answer execution in the local runtime, make Memory
  Questions terminal-owned, and remove the legacy asynchronous question bridge.
- 4b346ec: Add tiered approval flow across platform.
- a69b856: Add encrypted Personal and Team collaboration, durable realtime messaging,
  Shared Memory representations with companion discussions, and the Electron
  collaboration experience with guided setup and resilient recovery flows.
  Introduce verified source replication, managed Conversation continuation,
  development workspace snapshots, cross-platform protected Personal Device
  Sync, portable Memory Event, embedding, and LCM artifact reuse, and explicit
  same-network device pairing with one-use encrypted QR links.
- a7a3f4c: Add verified automatic CPU, Apple Metal, and NVIDIA CUDA acceleration for
  embedding and reranking, including pinned native runtime variants, independent
  resource policies, five-minute idle model unloading, a persistent Desktop
  acceleration control, reproducible CPU/GPU performance evidence, truthful
  capacity telemetry, and a CUDA Compose deployment path.

### Patch Changes

- de715fc: Update CI for fast fail, migrate cold build to version release.
- b22d28d: Prevent the retention purge worker from repeatedly querying an empty queue while preserving immediate processing for queued purge work.
- 108fbc1: Fix two historical-onboarding correctness bugs found in review: a recently active Conversation whose final JSONL record exceeds the transcript-activity scan window no longer gets wrongly excluded by the 30-day cutoff (it read the transcript's creation time instead of the record's own timestamp), and a trailing agent_message with no response_item yet in view is now deferred across historical batches instead of being committed as its own item, preventing a duplicate projected representation of the same assistant turn once the response_item arrives.
- 108fbc1: Fix Curated Memory Review assignment being permanently unsavable for Claude models (e.g. Haiku) that report no explicit reasoning-effort support: the "none" sentinel is now resolved consistently by the Claude capability publisher, the default assignment, and the Desktop settings UI instead of leaving the field stuck on an unsatisfiable value.
- 093b98f: Cleanup desktop UI components.
- 108fbc1: Allowlist historical-import resume state before persisting it: only the fields real Codex/Claude adapters actually produce for mid-parse resume are stored, so arbitrary or oversized content passed as parser state can no longer be written to or read back from the historical import cursor.
- 2f0659f: Harden Personal Device Sync governance retries, certificate repair, and final-device recovery Key Bundle access.
- 108fbc1: Fix bounded historical onboarding getting permanently stuck when a single Codex JSONL record cannot fit within the historical batch byte/row limits: the source is now marked skipped instead of retried forever, so newer Conversations in the cohort continue to import.
- 3ae1802: Harden collaboration selection reconciliation and Team Presence realtime event
  validation.
- 92ef240: Keep CPU embedding capacity identities valid when llama-server reports a generic device listing.
- 6d3bd83: Keep open Personal Memory conversations visible while realtime updates refresh their latest events.

## 0.4.4

### Patch Changes

- 2a8db88: Fix macOS Desktop release artifacts with bundled native runtime files so they retain valid code signatures and can be verified before publication.
- 93d8924: Accept current upstream capability metadata, route explicit Team Workspace recall through matching Project links, and recover supervisor locks safely after process reuse.

## 0.4.3

### Patch Changes

- d84b818: Fix unsigned macOS Desktop artifacts so their app bundles have a valid sealed code signature instead of being reported as damaged by macOS.

## 0.4.2

### Patch Changes

- c1cba29: Make packaged Desktop stop/reopen wait for the previous supervisor to exit and preserve actionable smoke diagnostics when startup fails.

## 0.4.1

### Patch Changes

- 2ee0b35: Make macOS native runtime builds independent of Homebrew OpenSSL and publish releases only after required artifacts pass validation.

## 0.4.0

### Minor Changes

- ede1237: Add a Project-first Koed Desktop experience that combines local Project identity metadata with captured memory activity, progressively opens Projects, sessions, and raw conversations, and condenses local Personal Memory settings.
- 3bf29ac: Add production Cross-Identity Sync for explicitly selected Captured Sessions with encrypted resumable transfer, target-side processing, lifecycle controls, and operational diagnostics.
- 639f3a7: Add personal Curated Memory intake with source-linked proposals, asynchronous local-agent review, normal recall integration, and semantic benchmark coverage.
- 3dd600f: Redesign Koed Desktop Project inspection as a responsive master-detail workspace, increase Project and Captured Session information density, move technical metadata into secondary disclosures, and keep the UI focused on shipped local memory flows.
- ede1237: Automatically organize Captured Sessions by detected Personal Project while allowing persistent User moves, reset to automatic placement, and explicit Unassigned organization.
- 37f50f8: Add browser-based local-edge device enrollment approval UI and session-auth challenge approval APIs so Team Backend device enrollment can be approved without exposing reusable credential material.
- a6b54f9: Add a Koed-managed Codex app-server ingestion path that reconciles persisted transcript evidence into canonical conversation items before Projection, embedding, and LCM processing.
- 962efa7: Replace the embedded Explorer session view with a native Koed Desktop Conversation surface, share long-Conversation virtualization with Explorer, and refine the Project, Captured Session, Settings, and responsive Desktop layouts.
- bba555e: Remove the Embedding Service Python virtualenv and Python runtime files from bundled-local packaged native runtime procurement, staging, validation, and Desktop packaging.
- b4b5e72: Retire the legacy Python Embedding Service source, development tooling, and CI checks now that bundled-local supervision uses the TypeScript Embedding Service.
- 409c50d: Switch bundled-local Embedding Service supervision to the TypeScript implementation while preserving the existing HTTP contract and keeping Python runtime assets in place until the follow-up removal.
- 6a21dbe: Improve Desktop first-run reliability for bundled-local setup by enabling automatic local ports for source Desktop, repairing Codex setup to use active runtime URLs, avoiding blocking health on missing setup verification, and clarifying the README quickstart.
- 0397ffb: Add standalone `koed-server` app-runtime package build, install, Desktop first-run resolution, release publishing, and provenance verification support.
- 6d67a25: Add Team SaaS foundation hardening for koed-server Docker builds, upstream trust-boundary resets, local-edge credential isolation, restore-smoke target safety, and encrypted source redaction during backfill.
- 0a52f4a: Add Project-to-Team Workspace mapping, Captured Session sharing, and opt-in Team Workspace recall from the MCP Server.
- 37f50f8: Add local `koed-server` upstream enrollment orchestration commands for starting, checking, canceling, and disconnecting Team Backend device enrollment with fail-closed capability and route-policy checks.
- 9d904d2: Add Team Backend enrollment from Desktop through local koed-server, encrypted local upstream credentials, and project-linked Team Workspace recall through MCP memory_answer.

### Patch Changes

- 7c02ed7: Add a TypeScript Embedding Service implementation that preserves the existing local embedding and reranking HTTP contract ahead of the bundled-local runtime switch.
- 379ee7f: Use the active bundled-local Postgres connection when setting up the supported AI Client, even when the checkout `.env` has a different database port.
- 5bac071: Ship editable Koed prompt files with packaged MCP runtimes and preserve prompt override configuration and LCM prompt-version provenance.
- 962efa7: Prevent concurrent local supervisors from reallocating ports or stopping another daemon's Postgres, recover stale Desktop API Tokens, keep Codex verification state aligned, redact setup token output, and distinguish Project loading failures from empty Personal Memory.
- 6d55ffd: Fix packaged macOS DMG startup when the mounted volume path contains spaces.
- cb87540: Isolate Team launch validation from deployment configuration and run destructive repository gates in a separate disposable database.
- 4a0f018: Make LCM leaves and rollups compact semantic indexes while retaining detailed source evidence for drill-down.
- 7327d65: Fix remote Team Backend enrollment approval URLs, preserve local Desktop API routing, automatically reconcile approved device credentials, and show the approval URL when system browser opening is delayed or unavailable.

## 0.3.1

### Patch Changes

- 11ca885: Add Team Workspace storage and request-time access primitives for Team SaaS.
- d196ad6: Ensure Stop and SubagentStop hooks queue transcript catch-up even when earlier catch-up is active, preserving final turn sealing after existing token-limit rollover.

## 0.3.0

### Minor Changes

- 5a84477: Add explicit bundled-local embedding and reranker model installers with SHA-256 verification before writing model assets.
- 5a84477: Add an isolated bundled-local smoke workflow for validating local runtime startup and model installer wiring.
- 6b1bd28: Add a public backend capabilities contract for clients that target self-hosted or cloud Koed deployments.
- 5b8590c: Install the default bundled-local embedding model without requiring manual model URL and checksum configuration.
- 5a84477: Added external dependency mode for `koed-server` so Koed can connect to Operator-managed Postgres, Redis/BullMQ, and Embedding Service resources without starting or stopping Docker Compose dependencies.
- 5a84477: Finalize bundled-local readiness gates and smoke coverage, including migration, pgvector, Postgres version, queue, embedding model checks, native full personal smoke, and stop-based smoke cleanup.
- e42d50b: Added guided client bootstrap commands for Koed, including a single end-to-end bootstrap path, a separate Explorer token bootstrap, and clearer setup output for first-time Codex integration.
- 5a84477: Introduced Koed Desktop and the `koed-server` local control plane for starting services, reporting setup status, running doctor checks, and wrapping Codex setup while keeping Docker Compose focused on local dependencies.
- 3106a50: Add the Team SaaS launch validation command and checklist for fixture-backed
  release readiness checks.
- 5a84477: Add optional native bundled-local Postgres runtime resolution and startup under KOED_HOME.
- 5a84477: Improve Koed Desktop status surfaces with dependency-graph cards for startup and sidebar health, including compact status summaries, expandable live output, and remediation actions.
- 427bb9e: Add Team retention state foundations and hard-delete safeguards for retained Team memory.
- 1d58887: Add deterministic Team SaaS synthetic memory fixture commands for reset, seed, and validation.
- c8fcb69: Add Team-visible summary source-boundary checks to prevent shared summaries from including unshared private memory.
- 7439e5c: Use Codex transcript JSONL as the source of truth for capture Projection, with signal-only hooks, DB-backed projection policy rules, detached catch-up, and API defaults aligned to port 3000.
- 9631d2a: Enforce Team Workspace authorization across recall, graph, and memory expansion surfaces.

### Patch Changes

- 6b516ab: Track question data for memory_answer MCP calls, add question.origin field.
- 6772c03: Bound embedding service health probes so access-check and status routes fail fast when the embedding service is unreachable.
- a8e6f4c: Tighten hosted tenant-boundary coverage by rejecting Team scope on deprecated memory browser routes and documenting tracked launch gaps.
- d476c11: Add LCM summary benchmark coverage and harden LCM summary prompts around secret redaction, conflict handling, field placement, and noisy output compression.
- 274cbdb: Fix semantic projection so agent turns seal as bundled memory events, preserve whole transcript items across token-limit rollover, record token counts, and suppress duplicate hook fallback semantic events.
- fd9a277: Filter Team Workspace memory expansion supporting context through the same shared-session boundary as the expanded memory source.
- 19c3c51: Add Qwen query instruction embeddings

## 0.2.0

### Minor Changes

- a987246: Integrate drizzle-orm for DB type safety
- 6c68e41: Migrate local embedding serving to supervised llama-server and remove the legacy direct llama-cpp-python embedding benchmark path.

## 0.1.1

### Patch Changes

- 3e0028a: Explorer rename to remove history language
- 460051c: Add single-tag release automation for Koed.
