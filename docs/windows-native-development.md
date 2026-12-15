# Native Windows development

Windows uses the same Electron app, renderer, services and encrypted state
format as the other Desktop platforms. This unsigned Windows x64 build is
for local development only. Test installation in a disposable Windows account
or VM. Running Linux under WSL does not test Windows behavior.

## Build the workspace

Use native Windows x64 Node 24.13.1, pnpm 11.1.2 and Git in a short local
checkout. Run `pnpm install --frozen-lockfile` and `pnpm build` from the root.
The Windows CI job builds the workspace and runs selected tests. It does not
package the app or install the native services.

## Prepare the unsigned build

Use the x64 Visual Studio 2022 developer prompt with Windows SDK
10.0.26100.0 and MSVC 14.42.34433. Check `cl /Bv`: the pinned pgvector
build needs compiler **19.42.34435**. The 19.42.34436 servicing update
uses the same folder name but produces a different DLL. It is supported
for Koed's own helpers, not the pinned database build.

From the repository root in that prompt (cmd.exe):

```bat
node scripts\native-runtime\prepare-windows-desktop.mjs
set "KOED_NATIVE_RUNTIME_SOURCE_DIR=%CD%\scratch\windows-engines"
set "KOED_ACCOUNT_ENABLED=false"
pnpm --filter @koed-labs/desktop package:win:unsigned
pnpm --filter @koed-labs/desktop package:win:installer:unsigned
```

Stop if any command fails. Preparation downloads the pinned inputs below,
checks their hashes, builds pgvector and Koed's helpers, and verifies the
engine inventories. It does not install the app or modify system settings.
Use a fresh checkout or move existing `scratch/windows-native` and
`scratch/windows-engines` aside first. The next two sections describe
the individual steps for manual builds; skip them after successful preparation.

## Build the native helpers

Install the standalone Visual Studio 2022 C++ Build Tools (MSVC 14.42.34433)
and Windows SDK 10.0.26100.0 on the build machine. Neither the Visual Studio
IDE nor a developer account is required. App users need no compiler.

Koed links the C++ runtime statically into its native helpers. The two
third-party engines use app-local libraries so the per-user installer
does not need to modify the machine-wide runtime.

Use the official Node 24.13.1 header archive and Windows x64 import library,
the Electron 45.2.3 x64 import library, and the delay-load hook from the
workspace's node-gyp 12.4.0. The build checks local files against
[the input hashes](../scripts/windows-native-addon/build-inputs.json).
Do not substitute Node's library for Electron's.

```powershell
$hook = "node_modules/.pnpm/node-gyp@12.4.0/node_modules/node-gyp/src/win_delay_load_hook.cc"
node scripts/windows-native-addon/build.mjs $nodeHeaders $nodeLib $electronLib $hook
```

The command builds the CLI and Capture Hook launchers, the profile bindings
for Node and Electron, and the Electron bundle reader. It publishes the
complete set under `scratch/windows-native`. Move a previous build aside
before rebuilding. Packaging checks the Electron version, native sources
and binary hashes. These local checks detect mixed builds, not publisher
identity. The Node bindings are for source development only.

## Stage the engines

From an x64 developer prompt, prepare the three pinned PostgreSQL and pgvector
[inputs](../scripts/native-runtime/windows-postgres-stage.mjs). Use a fresh
output directory at each step. The UTF-8 manifest step modifies the vendor
executables to support non-ASCII paths. The resulting binaries and notices
require review before redistribution.

```powershell
node scripts/native-runtime/windows-postgres-stage.mjs $pgBinaryZip $pgSourceTarGz $pgvectorSourceTarGz $pgStage
node scripts/native-runtime/windows-utf8-manifest.mjs $pgStage $derivedPostgres $mtExe
```

Use the extracted b10514 Windows x64 CPU build (archive SHA-256
`8fe85957a2fcf783a9ded10699515632099b4648b419fa6f145c0cd7fb80f1e6`)
and the b10514 source tree pinned in `scripts/native-runtime/sources.linux-x64.json`
for license files.

Set `$redist` to the downloaded [Microsoft x64 CRT archive](https://download.visualstudio.microsoft.com/download/pr/a424e95b-20f6-4af6-844f-9d9a806080a7/a4ab48822362df6e478eb4ed33bf825a07a6faacd6879c1e3d59929cd38b984b/Microsoft.VC.14.50.18.0.CRT.Redist.X64.base.vsix)
(14.50.35719). Do not install or unpack it. Staging checks its SHA-256,
extracts only the release versions of `msvcp140.dll`, `vcruntime140.dll`
and `vcruntime140_1.dll` beside each engine, and verifies both complete
inventories. Review the [Microsoft redistribution terms](https://learn.microsoft.com/en-us/visualstudio/releases/2026/redistribution)
before distribution. With [app-local deployment](https://learn.microsoft.com/en-us/cpp/windows/deployment-in-visual-cpp),
Koed must service these copies; update the runtime inputs and both engine
pins together, then repeat clean-host testing.

```powershell
node scripts/native-runtime/stage-windows-desktop-engines.mjs $derivedPostgres $cpu $llamaSource $redist $newOutput
$env:KOED_NATIVE_RUNTIME_SOURCE_DIR = (Resolve-Path $newOutput).Path
$env:KOED_ACCOUNT_ENABLED = "false"
pnpm --filter @koed-labs/desktop package:win:unsigned
node apps/desktop/scripts/inspect-desktop-artifact.mjs --app apps/desktop/release/win-unpacked
```

The packaged provider checks the Windows x64 inventory before installing
the engines. It copies each to a temporary sibling, verifies the copy and
renames it into place. Preserve conflicting or incomplete installs for
inspection. No embedding model, CUDA or Privacy Filter payload is bundled.
On compatible NVIDIA devices, Desktop can download the two pinned
[llama.cpp b10514 Windows CUDA 12.4 archives](https://github.com/ggml-org/llama.cpp/releases/tag/b10514)
(642,335,930 bytes total). The installer uses Windows System32 tar.exe and
the CPU engine's app-local C++ runtime. It checks the extracted files and
compares CPU and GPU embeddings with the installed model before promoting
the directory under `KOED_HOME/runtime/cuda`. Automatic mode checks the
inventory again at startup and retains the CPU engine for fallback.
See [configuration](configuration.md) for the separate Operator override.

## Install Privacy Filter from local files

`package:win:unsigned` checks Privacy Filter's two native add-ons and six
DLLs against [build-time hashes](../scripts/native-runtime/windows-desktop-privacy-x64.json).
Update those hashes alongside the locked ONNX and Sharp dependencies.
The build freezes Base and Privacy archives in a fresh directory under
`apps/desktop/release/windows-components-*`. Keep the exact directory printed
as `windowsComponentsDir` with the corresponding unpacked app or installer.
Desktop embeds that build's Windows x64 manifest pins in its control plane,
checks them in `app.asar`, and bundles only the catalog-less Base runtime.
These local pins do not establish publisher identity or enable Windows releases.

In onboarding or **Settings > Optional tools > Privacy Filter**, select
**Install from files**. Choose `koed-privacy-<version>-windows-x64.tar.gz`,
then the matching `.tar.gz.manifest.json` from that directory. Do not select
the Base archive or the catalog. This imports the runtime without a GitHub
release. The model is verified separately and still requires a download
unless it is already cached. The cache compares full file IDs when reusing
NTFS hard links. Bundled-local Team operation requires both the verified
runtime and model.

## Check component compatibility

Set `$out` to the printed `windowsComponentsDir` and run this check from
the repository root. The smoke test requires a copy outside the checkout.
These unsigned archives are for local development only.

```powershell
$copy = Join-Path $env:TEMP ("koed-components-" + [guid]::NewGuid())
Copy-Item -LiteralPath $out -Destination $copy -Recurse
try {
  node scripts/component-runtime-compatibility-smoke.mjs --release-dir $copy --electron-bin apps/desktop/release/win-unpacked/Koed.exe
  if ($LASTEXITCODE) { throw "Windows component smoke failed" }
} finally {
  Remove-Item -LiteralPath $copy -Recurse -Force
}
```

The command extracts the archives and checks native dependencies in
Node and the packaged Electron executable in Node mode. It skips inference
unless supplied with `--privacy-transformers-cache` pointing to a verified
model cache. The optional inference check uses CPU. DirectML requires a
separate run of `scripts/validate-packaged-privacy-runtime.mjs` with
`--runtime-root $extractedPrivacy --transformers-cache $cache --provider dml`,
where `$extractedPrivacy` is a fresh directory containing the extracted
Privacy archive.

## Local unsigned installer

Accounts default to off. For [staging sign-in](desktop-accounts.md#local-packages),
set `KOED_ACCOUNT_ENABLED=true`, `KOED_ACCOUNT_ENVIRONMENT=staging` and
`KOED_ACCOUNT_CLIENT_ID` to the public staging Client ID **before** packaging
the app. Direct mode uses `ai.koed.desktop.auth.dev://callback`. For forwarder
mode, also set the login mode and HTTPS forwarder URL. Use the same settings
for both packaging commands. Unsigned builds reject production accounts.

After validating the x64 directory with both CPU engines,
run `pnpm --filter @koed-labs/desktop package:win:installer:unsigned`
on Windows. It rechecks the unpacked directory before passing it to NSIS.
It does not rebuild the app, sign, publish or install it. The output under
`apps/desktop/release` is a per-user installer with automatic launch disabled.
The first build may download the installer toolchain. Do not distribute it.
Use a short local checkout path: the NSIS compiler can fail to open long
pnpm template paths. If an interrupted build leaves an x64 NSIS archive
in `release`, inspect and move it aside before retrying. The installer
command rejects such archives to prevent reuse of a stale payload.
Test installation, upgrades and removal in a disposable Windows account or VM.

The installer and Desktop use the same PATH operation. The installer input
check compares the scripts in the app archive against those embedded by
NSIS. The installation GUID retains the existing electron-builder default
for this app ID. PATH ownership is recorded under the current user's
`Software\Koed\Desktop` key, separate from the installation key that NSIS
replaces during an upgrade. Only the normal installed Desktop profile can
request PATH changes. Unpacked builds cannot.

Launch at startup uses Electron's per-user login setting with `--background`.
An existing Desktop stays in the background on another login launch.
Upgrades keep the setting. Uninstall removes the login item only when its
command matches the executable in this installation and the background flag.

## First launch and storage

The unsigned build uses a per-account directory on the Windows system
volume. The native directory opener checks its permissions and identity.
Desktop and its child processes use the same stores and encrypted state
format. If the directory cannot be reopened, Koed stops rather than
switching locations or creating another home.

The Windows Desktop bundle retains the installed profile loader for the API,
Worker and local AI runtime. Each service reopens the registered home using
the installation's pinned bindings. Standalone service archives do not ship
that loader, and no service archive ships the development loader.

The bundled secret provider also reopens the installed profile. Its restricted
child environment carries the home path, and a fixed command-line selector
requests the installed profile check. The selector alone cannot create a
profile or select a different home. Custom providers keep their own commands.

Open `Koed.exe` directly to begin setup. Only a confirmed missing profile
under the verified system drive permits the one-time **Set up Koed** prompt.
Choosing No exits without creating a profile. Yes requests exclusive creation
of an independent profile for this Windows account. Older locations are not
imported, changed or assumed empty. The prompt runs before Electron selects
its user data directory. A competing creation, incomplete profile or failed
reopen stops startup without attempting to repair or replace data.

Later launches reopen the committed profile. Background launches, protocol
links, the Desktop CLI and supervisor cannot create one. The latter two
reopen the exact same runtime home before using its stores. Do not supply
a custom `KOED_HOME`, override Electron user data, or use a development
selector with this build. This build does not migrate existing profiles.

The native adapter holds the installation directories open and checks their
identity during storage transactions. DPAPI protects the installation marker
and the separate device proof in the Desktop profile outside `KOED_HOME`,
not the portable state key. Credentials and Personal Device Sync retain the
shared JSON and base64 key files. Do not share a live home between Windows
and WSL: their locks do not coordinate. See [Codex setup](codex-integration.md)
for the packaged Capture Hook and MCP Server.

## Runtime differences

The Windows lifecycle lock uses process start ticks from the system copy
of Windows PowerShell, independent of the application's PATH. A missing
identity still stops the operation. Before changing an inactive runtime,
the same stopped-runtime check uses Windows CIM instead of Unix `ps` to
look for processes using the installation's runtime or database paths.
The PowerShell query returns only a matching PID or zero. A failed query
leaves the state uncertain and prevents the change.

The managed terminal uses the pinned ConPTY DLL and OpenConsole already
shipped with node-pty. This allows Stop to close the session directly
without racing a console process lookup against shell exit. The system
shell receives PowerShell's `-NoLogo` option only for PowerShell. Windows
adds system, profile and app-data paths and PATHEXT to the shared terminal
environment allowlist. Run the API's `terminal-runtime.test.ts` for a real
shell, checkout, input, resize, reconnect, replay and exit check.

The Windows-only patch for node-pty 1.1.0 closes the input socket and
disposes the output worker on natural shell exit. Without this, a finished
shell could leave the host running. Run
`node --test scripts/native-runtime/windows-terminal.test.mjs` on Windows
to verify final output, exit status and host shutdown after exit or Stop. Recheck the
patch when upgrading node-pty; the native binary pins are unchanged.

## Release limits

The Windows installer is unsigned and intended for local development only.
Local hashes verify file contents, not publisher identity. The Windows
build does not publish artifacts or configure signing.
