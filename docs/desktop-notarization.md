# Signed macOS Desktop releases

## Boundary and scope

The normal `.github/workflows/release.yml` path builds macOS arm64 DMG/ZIP
with `pnpm desktop:package:release`. electron-builder performs Developer ID
Application signing, built-in notarization, and app stapling. There is no custom
notarizer, isolated signing workflow, or manual asset recovery workflow for production releases. The separate [signed candidate testing path](signed-candidate-artifacts.md) does not promote artifacts to releases.

Release-only `mac.sign` delegates one signing pass to pinned `@electron/osx-sign`
`1.3.3`. Signing changes native bytes, so its per-file callback refreshes native
asset hashes then the Desktop runtime manifest after nested signing and before
outer app sealing. electron-builder `26.16.1` handles notarization and stapling.
This ordering is guarded by version and installed-loop tests, not a general
builder lifecycle guarantee. Upgrades must revalidate order and signed startup.
The adapter preserves signing options and has no automatic signing retries;
errors abort the job. Local/internal builds never select it.

The security boundary is reviewed `main` code plus protected-environment approval.
The `signed-desktop-release-assets` job checks out the immutable triggering SHA
and requires the `desktop-release` environment before any job step runs. Candidate
main build hooks execute in the same process that receives signing credentials.
Approval therefore trusts that code and its build dependencies; it does not isolate
credentials from approved main code. Unmerged PR workflows must not receive these
credentials.

## Administrator prerequisites

Before enabling releases, configure GitHub environment `desktop-release` with
required reviewers and deployment branches restricted to `main`. Review the
candidate SHA before approving the job. YAML names the environment but cannot
configure these repository settings. Do not store Apple signing credentials as
repository-level secrets.

Set these **environment secrets**:

| Name                                    | Value                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------- |
| `DESKTOP_MACOS_CSC_LINK`                | Base64-encoded Developer ID Application `.p12` containing its private key |
| `DESKTOP_MACOS_CSC_KEY_PASSWORD`        | Nonempty export password for that `.p12`                                  |
| `DESKTOP_MACOS_APPLE_API_KEY_P8_BASE64` | Single-line standard base64 of the Apple App Store Connect API `.p8` key  |
| `DESKTOP_MACOS_APPLE_API_KEY_ID`        | Apple API key ID                                                          |
| `DESKTOP_MACOS_APPLE_API_ISSUER`        | Apple API issuer ID                                                       |

Set environment **variable** `DESKTOP_MACOS_APPLE_TEAM_ID` to the expected Apple
Developer team ID. The certificate must be valid for Developer ID Application
signing, not Apple Distribution. The API key must have access to notarization.
Never commit or print credentials.

The [MLX release job](release-promotion.md#swift-mlx-candidates-for-apple-silicon)
uses the same protected environment. Only its assembly step receives the
certificate, password and team ID. It imports one matching Developer ID
Application identity into a temporary keychain, signs the Swift executable
with a secure timestamp and verifies its team before freezing the files.
It deletes the keychain and temporary credentials on success or failure.
This job does not receive the notarization API key or submit an artifact.

The Desktop preparation helper requires the complete set before packaging, decodes the
API key to an exclusive owner-readable runner-temporary file, and exports only its
path. Only preparation/packaging steps receive signing secrets. Cleanup runs even
on failure. electron-builder manages its signing keychain lifecycle. Shared
`mac.notarize` stays unset so local/internal unsigned or ad-hoc packaging remains
unchanged; release credentials activate the built-in flow.

## Publication gates and failures

The job cold-builds and validates the native runtime, packages production assets,
and verifies the output app, the app mounted from the DMG, and the app extracted from the update ZIP:

- strict deep code-signature integrity and expected bundle/renderer version;
- Developer ID Application authority and exact expected team;
- Gatekeeper execution assessment and `stapler validate`.

Packaged native smoke and artifact-composition/size policy must then pass before
SHA-256 checksums and immutable release upload. Outputs are
`Koed-<version>-arm64.dmg`, `Koed-<version>-arm64.zip`,
`koed-desktop-macos-arm64.sha256`, and the Desktop size report. Existing server,
complete version-matched component-pin catalog, metadata, protected reviewed-build
identity, read-only candidate verification and approved promotion gates remain required before the
GitHub draft can become public. Failed or skipped signing blocks publication.

On failure, fix the issue and rerun the normal pipeline. Existing release assets
are immutable: identical bytes are accepted, differing bytes are rejected rather
than overwritten. A signing rerun can produce different bytes; resolve such a
conflict through a new patch release, not asset replacement. Rebuild old releases
as patch releases. There is no alternate-source or manual recovery path.

## First signed release: clean-Mac acceptance

This check requires an actual authorized signed release; unit tests do not replace
it. Record the release version, asset, macOS version, and result:

1. Download the published DMG or ZIP and checksum file through a browser on a clean
   Mac without development trust overrides.
2. Check `shasum -a 256 -c koed-desktop-macos-arm64.sha256` with both named archives
   downloaded, or verify the downloaded archive against its corresponding line.
3. Open the DMG and drag Koed to Applications, or extract the ZIP. Launch normally,
   preserving download quarantine; do not use Control-click Open or remove xattrs.
4. Confirm Gatekeeper accepts the app without an unidentified-developer bypass,
   and packaged startup/setup reaches the expected local runtime state.
5. Keep the acceptance result with release evidence. A failure is a release blocker,
   not justification for asking Users to disable Gatekeeper.

Internal unsigned builds have a separate trust model; see
[Desktop internal artifacts](desktop-internal-artifacts.md).

## In-app update acceptance

Use an isolated Apple silicon Mac or macOS VM with test data and a test User.
Use a forward pair of Developer ID Application builds from the same Apple team.
The source must support in-app updates and daemon mode; the target must be a
newer compatible build that supports restoring daemon mode. Use Finder to install
Koed into Applications and launch with quarantine and Gatekeeper intact. Take a
pre-update VM snapshot or prepare separate clean test installations for the
cases below. Never reopen an upgraded Koed home with an older binary.

Use the normal official release source and leave ZIP size, SHA-256, bundle
identity/version, and native signature verification in place. If using a
[signed candidate](signed-candidate-artifacts.md) as the source, use only the
final verified artifact and check its provenance and digest. The candidate
workflow does not provide an update feed. If no suitable official target is
available, record signed QA as pending and agree on an approved rehearsal before
sign-off. Do not renumber a newer source to force a downgrade, bypass Gatekeeper
or package verification, or modify runtime ownership records.

Before each case, record the installed version, Koed home, signed-in User, a
setting value, and an existing test Conversation in Personal Memory. Record the
supervisor mode, PID, command, parent PID, and health when services are running.

1. **Ordinary quit after download.** Download from the left rail and wait until
   the update is ready. Quit without choosing **Restart to update**, then reopen
   from Applications. Confirm About still shows the source version.
2. **Desktop-linked update.** With healthy linked services, download and choose
   **Restart to update**. Confirm active setup or repair is allowed to finish
   before services stop. Verify clean shutdown before replacement and healthy
   linked services after relaunch without choosing **Start Koed**. Run this
   case with Floating Kin enabled and the main window open. Verify the panel
   does not hold the outgoing app open, the replacement opens its main window,
   clicking the Dock icon restores it after closing it to the menu bar, and
   Floating Kin still follows the saved preference.
3. **Desktop-enabled daemon update.** With linked services running, select
   **Desktop Settings → Services → Enable daemon mode**. Verify the linked
   supervisor exits cleanly, only one supervisor owns the home, and Desktop
   reconnects to a healthy detached daemon from this installation. Quit Desktop
   normally and verify the same daemon PID remains healthy; then reopen. Download
   the update and confirm the restart notice says local services will pause.
   Choose **Restart to update** and verify the daemon releases ownership cleanly
   before replacement. After relaunch, verify a healthy detached supervisor from
   the target app for the same home without choosing **Start Koed**. Its PID can
   change across replacement. Quit normally again and verify the same restored
   daemon PID and health persist.
4. **Explicit Stop.** Enable daemon mode, then explicitly stop services using
   the same installation's CLI. Verify stopped status, then choose **Restart to
   update**. After relaunch, confirm services remain stopped and automatic
   capture does not resume. Verify they start only after an explicit start.
5. **Runtime outside the update's control.** Establish a healthy independently
   managed or other-home runtime that blocks replacement. Prove its ownership
   and PID before clicking **Restart to update**; an `already_running` response
   is not proof. Verify **Restart postponed** gives an actionable reason, About
   still shows the source version, and the same blocking PID remains healthy.
   Stop it through its own verified controls, confirm it stopped, and retry
   without changing ownership records or force-killing processes. Test an
   independently managed runtime and a different-home runtime using the same app
   executable on separate clean setups.

Keep failed or unconfirmed stops separate from clean deferrals in the evidence.
An unconfirmed shutdown must not reach native replacement. Once macOS has staged
replacement, the outgoing Desktop and CLI must not restart local services.

For every successful replacement, confirm Desktop reopens without a browser,
DMG, or manual quit. Verify About shows the target version, the same User is
signed in, the setting is unchanged, and existing Personal Memory is available.
In running cases, verify new Conversation capture through a configured AI Client.
From a fresh shell, verify the installed Desktop CLI resolves to the same
Applications app and reports the target version after replacement.

Record source and target versions, artifact names and digests, signature and
Team ID results, macOS version, runtime observations, and login, settings,
Personal Memory, and capture results. Keep signed acceptance evidence separate
from unit tests and unsigned or ad-hoc smoke. Missing or failed signed
acceptance blocks release sign-off.
