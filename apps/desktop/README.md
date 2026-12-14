# Koed Desktop

See [Desktop updates](../../docs/desktop-updates.md) for update notices and how to update.

Koed Desktop is the Electron control surface for Koed.

It wraps the same local `koed-server` command surface, shows service status,
runs client-neutral core setup, AI Client onboarding, and health checks, and provides
the local Project, Captured Session, and raw Conversation UI in one window.

The main Desktop experience uses a persistent sidebar with search, pinned
Conversations, and expandable Projects beside the Conversation pane. It includes
captured AI Client Conversations and those started in Desktop. On narrow
windows, the sidebar opens as a drawer. Project settings manages source rules,
Conversation memberships, and Personal Device sync. Drag and drop moves a
Conversation between Projects while retaining its Folder and Git Anchor
references by default. The Conversation header shows those references as tags.
See [Desktop UI](../../docs/desktop-ui.md) for the current interface and the
older full-interface baseline retained for validation.

Opening a Captured Session loads its Memory Events through an exact, typed
Electron IPC operation and renders the raw Conversation inside the Desktop.
The managed `koed-server` supervisor provisions and rotates the reusable
Personal API Token through the active runtime database and token pepper.
Electron main retains that supervisor-owned credential in memory, rereads it
after an unauthorized response, derives the loopback local API authority, and
performs the allowlisted Project graph, Memory Event page, and Captured Session
Project-assignment requests. Preload validates each operation and result in
both directions. The renderer receives domain data and typed loaders/callbacks
only; it never receives an API Token, Authorization header, API base URL,
generic request path, or remote authority for these Personal Memory operations.

The Conversation views share `VirtualizedTimeline` to render long histories and
keep the reader’s place when older events load. Team Chat uses `ChatTimeline`
to group messages, mark the first unread message, and report which messages
are visible so the Team Chat route can acknowledge them.

Persisted Project discovery metadata is merged with captured Memory activity
locally, so a discovered Project can
remain visible before its first Captured Session.
Settings includes a collapsed, optional Team Backend setup/readiness
disclosure. Users paste only a plain HTTP(S) Team Backend origin; URLs with
credentials, query strings, or fragments are rejected before invoking the
local bridge. Connect validates capabilities, enables local-edge Team route
families, starts browser approval, and stores reusable credentials only through
local secure credential storage.
Disconnect revokes local credential material and disables Team routing. API
Tokens remain Personal Memory credentials; they do not authorize Team Workspace
recall.

Captured Session previews prefer human-readable Conversation text and suppress
tool-call payloads as the primary summary. In the raw Conversation, User and AI
Client messages remain individually visible while consecutive tool calls are
collapsed into an expandable Agent activity group; expanding it preserves every
raw Memory Event and its captured content.

Conversation, Ask, Notes, and Team Chat render Markdown through
`SecureMarkdown`. It limits input size, suppresses raw HTML
and remote images, and allows absolute HTTP, HTTPS, and mailto links.
Views supply the Desktop callbacks for opening links and copying code.

Settings describes local readiness through the User outcomes of Capture,
Recall, and Memory processing. Degraded outcomes offer a relevant recovery
action in context, while service-level status and broad diagnostic actions stay
under Advanced diagnostics.
Separate Git worktrees keep distinct local records while sharing a device-local
Git common-directory signal. Current and historical network remote aliases are
stored only as future matching evidence; Desktop does not yet combine Personal
Memory from multiple devices or use those aliases to create Team Workspace
links.

The current client boundary is intentionally local-first. The Desktop selection
model includes stable Project and Captured Session identity, while backend scope
and authorization remain API concerns. Team Workspace routing remains separate
from Desktop Project selection and never encodes credentials in navigation
state.

## Run

```bash
pnpm --filter @koed-labs/server build
pnpm --filter @koed-labs/desktop start
```

Repo-script aliases:

```bash
pnpm desktop:start
pnpm desktop:dev
```

## Package A Local `.app`

Build an unsigned macOS app directory for local packaging smoke tests:

```bash
pnpm desktop:package
pnpm desktop:package:smoke:mac
open apps/desktop/release/mac/Koed.app
```

`desktop:package`, `desktop:package:mac`, and `desktop:package:smoke:mac` are
macOS-only today. On Linux/WSL, `desktop:package:smoke` exits before launching
anything with a clear macOS-only message; set
`KOED_DESKTOP_PACKAGE_SMOKE_SKIP_NON_DARWIN=1` only in jobs that intentionally
skip this smoke.

Electron's production dependencies include the MCP command contract and `ws`
used by the main process. Renderer-only libraries, including xterm and its fit
addon, are build-time dependencies bundled into the renderer assets by Vite.

This local package bundles the Electron shell, packaged renderer assets, the
`@koed-labs/server` control-plane CLI, JS/service artifacts for API, Worker,
MCP Server, Supported Capture Hook, DB migrations, the built
Embedding Service, and runtime package dependencies under
`Contents/Resources/koed-runtime`. It can also stage native Postgres/pgvector
and llama-server assets from `KOED_NATIVE_RUNTIME_SOURCE_DIR`; when present,
packaging writes a platform/architecture `runtime-asset-manifest.json` so
`koed runtime install --provider packaged --dependency-mode
bundled-local --json` can verify and install them under `KOED_HOME/runtime`.
For local packaged-native smoke, `pnpm native-runtime:stage:homebrew -- --out
/tmp/koed-native-runtime --force` can create a staging directory from
Homebrew/Linuxbrew formulas; this helper is not a release-quality
redistributable runtime bundle. Python virtualenv files are no longer packaged
native runtime assets. If no native source is staged, missing native runtime assets
show as actionable `koed runtime status/install` diagnostics and
Homebrew remains the macOS/Linux fallback.
Packaged Desktop always resolves the control-plane CLI from its bundled
`@koed-labs/server` package. Packaged `KOED_REPO_ROOT`, `KOED_SERVER_CLI`, and
`KOED_NODE_COMMAND` overrides cause runtime resolution to fail closed; use an
unpackaged development build for checkout overrides.

Packaged Desktop bundled-local startup asks `koed-server` to allocate local
ports automatically. The first successful allocation is persisted under
`KOED_HOME/config/local-ports.json` so subsequent Desktop launches keep stable
API, Postgres, and Embedding Service ports while avoiding common
local development or Docker port collisions. First-run setup inspects package,
runtime, model, service, Koed core integration, and final verification state
before making changes. Core setup never selects or edits an AI Client. After
core completion, onboarding offers Codex, Claude Code, and Pi as independent
multi-select choices. Confirmed detected AI Clients are initially selected;
the User can change that selection. Discovery does not configure an integration.
**Connect** authorizes Koed profile, MCP Server, and Capture Hook configuration
for the selected AI Clients only. A queue reports each result independently;
failed connections can be retried without rerunning successful ones. A configured
profile that needs sign-in is shown with client-specific recovery guidance.
At least one currently ready, authenticated AI Client is required to continue.

The setup presentation uses the staged Pixelkin prototype design: a large Kin,
real setup progress, client discovery and connection, and a final celebration.
Desktop bundles the renderer, expressions, and accessory meshes from
`@koed-labs/kin-engine`. Reduced motion and a WebGL fallback preserve
usable status feedback. Onboarding follows the system appearance and does not
change the persisted theme preference.
Setup begins only after **Get Started** authorizes local installation. Desktop
runs only incomplete stages in order and stops at the first failure. The model
stage reports actual downloaded and total bytes before checksum verification.
Unknown stage durations do not advance progress using a timer. Retrying
re-inspects local state and resumes from the first incomplete stage. Reopening
while a run is active attaches to its current snapshot without restarting it.

**Let’s go** rechecks setup and AI Client readiness concurrently, saves onboarding completion,
and enters the app. Profile-save failures remain retryable. Old chat-onboarding
drafts enter live prerequisite inspection; saved identity and appearance are
retained. Agent customization stays in Settings, alongside **Run setup again**.
The onboarding transcript, mandatory agent maker, and memory demonstration are
replaced by this staged flow. Restarting setup preserves Personal Memory,
Projects, Conversations, and saved customization.

For isolated renderer checks, `pnpm --filter @koed-labs/desktop test:browser:v1`
builds the validation entry and runs Electron checks, including deterministic
bridge scenarios for setup failure/retry, client connection outcomes, completion,
and Settings restart. These fixtures are excluded from the production entry.
Validation artifacts are written under the repository's gitignored scratch area;
fixture success does not establish native installation success on a clean device.

Desktop verifies that the supported Codex MCP block points at the thin adapter
with the active `KOED_HOME`, and separately checks the credential-free Capture
Hook configuration in `~/.codex/config.toml` and `~/.koed/config.json`. The MCP
block contains no API URL or token. If those user-owned files are stale, the AI Client Integration and Capture Path cards show explicit mismatches and
offer client-specific setup or repair actions. Codex retains a Codex-specific
recovery card when its own integration is unhealthy; unrelated core failures
use core recovery instead. Client setup preserves unrelated profile settings
and removal deletes only Koed-owned blocks or packages. Restart Codex and trust
updated hooks if prompted before expecting new captures.

## Packaged First-Run

Source builds disable optional WorkOS sign-in and hide the account badge.
To enable it locally, set the five `DESKTOP_ACCOUNT_*` values in the root `.env`
after running `pnpm env:setup`. Packaged apps read their bundled account
configuration instead of checkout environment files. The forwarder URL comes
from build configuration. The complete account configuration stays fixed in
the installed app. See
[Desktop accounts](../../docs/desktop-accounts.md) for developer setup and local
package configuration.
Local Personal Memory remains available without sign-in.

Desktop uses the color Koed mark in the Dock and taskbar.
Navigation, Settings, and setup use the positive mark in light mode and the
negative mark in dark mode. The source artwork is in
`assets/koed-mark-{positive,negative,color}.svg`.
The app artwork in `assets/koed-app-icon.svg` supplies `koed-icon.png` and the
macOS `icon.icns` sizes. The macOS menu-bar icon uses a monochrome template.

First run starts bundled-local
`koed-server`, allocates ports, and verifies runtime/model assets under
`KOED_HOME` before the main window reports healthy. Production release signing
uses electron-builder's built-in Developer ID Application and notarization flow
in `release.yml`, gated by protected `desktop-release` environment approval.
Administrator credential/environment setup and first-release clean-Mac acceptance
remain operational prerequisites; see `docs/desktop-notarization.md`.
`desktop:package` and `desktop:package:smoke:mac` remain unsigned/ad-hoc local smoke
builds for iteration. Native Windows packaged app support is not shipped here;
Linux/WSL use is limited to smoke and unpacked-artifact testing.

Packaged builds expose **Launch Koed at startup** in General settings. When
enabled, an operating-system login launch starts the managed runtime in the
background and keeps Koed available through the macOS menu bar or Linux/Windows
system tray without opening the main window. Normal launches still open the
window first. Closing the window leaves Koed running until **Quit Koed** is
selected from the indicator menu. Linux targets XDG-autostart desktop
environments. The Windows-compatible registration and tray code is covered by
platform-injected tests, but this repository still does not ship native Windows
packaging, signing, runtime distribution, or packaged smoke support.

## Notes

- Electron 45.2.3's macOS app declares macOS 13.0 as its minimum; Koed's
  source-built native runtime targets macOS 14.0. A complete packaged install
  therefore requires macOS 14 or later. The minimum OS itself still requires
  native release qualification.
- `desktop:start` builds the app and launches Electron in source-checkout mode.
- `desktop:dev` runs the renderer dev server only.
- `desktop:package` (`desktop:package:mac`) builds `apps/desktop/release/mac/Koed.app` with
  `electron-builder --mac dir`. Local builds use ad-hoc integrity signing rather
  than Developer ID/notarization; the normal `release.yml` pipeline uses
  `desktop:package:release` for signed DMG/ZIP output.
- `desktop:package:smoke:mac` builds the unsigned app and verifies the packaged
  renderer, bundled `koed-server`, and `koed-runtime` JS/service artifact layout
  can run without checkout overrides. The smoke launches the real packaged
  Desktop manager with a temporary `KOED_HOME`, unsets `KOED_REPO_ROOT`, verifies
  the setup surface, Personal Memory navigation, collaboration, preferences,
  and renderer fault handling, and verifies daemon
  start/status/reconnect/stop through a private inherited IPC harness. The
  manager retains sole supervisor authority; environment flags do not grant it.
  Personal/Base smoke installs only embedding assets. A separate Team launch
  proves missing verified Privacy assets fail closed; positive Team provisioning
  remains a release gate until pin-verified Privacy assets pass packaged Team validation.
  The focused `--missing-assets` mode checks
  packaged-CLI status and actionable `doctor --json` output without launching
  Electron services. Add `--mask-native-assets` to temporarily hide and then
  restore `postgres` and `llama.cpp` in an already-built packaged app. Set
  `KOED_NATIVE_RUNTIME_SOURCE_DIR` to stage native assets into the package
  manifest for packaged-provider runtime install tests. For deterministic
  offline smoke, pass `--embedding-model-source <gguf>`; the packaged CLI still
  verifies pinned hashes before starting services. Privacy pre-seeding is not
  supported by Base smoke and cannot bypass the Team verification gate.
  `pnpm native-runtime:stage:homebrew -- --out /tmp/koed-native-runtime --force`
  can produce a local Homebrew-backed staging directory for those smoke tests.
  `desktop:package:smoke` currently aliases the macOS smoke and guards
  non-Darwin platforms before package execution, though Linux smoke can be
  pointed at unpacked artifacts with `KOED_DESKTOP_PACKAGE_SMOKE_APP_PATH`,
  `KOED_DESKTOP_PACKAGE_SMOKE_RESOURCES_PATH`, and
  `KOED_DESKTOP_PACKAGE_SMOKE_EXECUTABLE` when a Linux packaged build is
  available.
- `desktop:package:internal:mac` builds unsigned macOS `dmg` and `zip`
  artifacts for internal testing, including packaged native runtime assets when
  `KOED_NATIVE_RUNTIME_SOURCE_DIR` is set. CI may build these candidates for
  validation but does not publish them as signed releases; see
  `docs/desktop-internal-artifacts.md` for internal install/open, Gatekeeper-warning,
  runtime status/doctor, and cleanup steps.
- Release DMG/ZIP packaging uses one approved-main path and electron-builder's
  built-in signing/notarization/stapling flow; see `docs/desktop-notarization.md`.
  Signature/staple verification, packaged smoke, composition policy, and checksums
  gate release upload/publication. Manual asset recovery is disabled; old rebuilds
  require patch releases.
- macOS packaging uses `assets/icon.icns` plus hardened-runtime entitlement
  templates in `build/` for signed release artifacts.
- The packaged desktop shell resolves the bundled
  `node_modules/@koed-labs/server/dist/cli.js`; packaged `KOED_REPO_ROOT`,
  `KOED_SERVER_CLI`, and `KOED_NODE_COMMAND` overrides fail closed. Desktop
  generation ownership still requires a validated private manager channel;
  Desktop does not assert ownership through renderer data, environment
  variables, or public CLI flags. See [Desktop CLI launcher](../../docs/desktop-cli.md)
  for opt-in installation and PATH management. Linux launcher installation is
  disabled until durable executable and CLI paths can be verified.
- Update the Kin engine by changing the pinned `@koed-labs/kin-engine` version
  in Desktop's package manifest and refreshing the workspace lockfile. Vite
  bundles the engine, its mesh assets, and its license with the renderer.
- Run `pnpm start` in [Pixelkin Lab](https://github.com/koed-labs/pixelkin-lab#preview-kin-reactions)
  and choose **Animation** below Personality in
  [Create your Kin](http://127.0.0.1:4323/kin-generator.html#animationSelect)
  to preview each gesture or result on a loop. **Resolution** works independently.
  Desktop picks Thinking, Puzzled, or Concentrating for each recall and plays
  Success or Failure when the result arrives. For a global search the Chief of
  Staff spins into an open spot on Home, or briefly takes a Project’s place on a
  full stage.
  With Desktop minimised, the floating widget shows the Chief for global searches
  and spins into the first targeted Kin for Project searches. The original Kin
  returns after the ending. Choose **Spin** in the Lab to preview the transition.

### Privacy asset management before startup

The private stopped management child supports Privacy status and first installation
before Team services are ready. It verifies the Base bundle and hash-pinned Privacy assets;
it never grants authority through renderer arguments or environment flags. Running
installations stage assets, stop services, activate, and restart with rollback on failure.
Claude Code/Pi setup and repair also use private IPC, including while services are stopped.
Complete version-matched manifest pins, compatible Electron artifacts and positive packaged
Team validation remain release/acceptance gates; this flow does not enable publication.
