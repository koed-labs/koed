# Signed macOS candidate artifacts

This is a manually dispatched, opt-in maintainer testing path for a same-repository
PR. It does not create a GitHub Release, tag, npm package, update feed, or
production promotion. The workflow must first be reviewed and merged to protected
`main`; its unmerged copy cannot safely sign itself. **Do not configure the
candidate environment or supply credentials until the workflow and its security
review have been approved.** A real Developer ID/notarization run and a clean-Mac
acceptance test remain separate qualification gates.

## Trust boundary

The build job checks out and executes the requested PR **without Apple signing or
notarization credentials**. A fresh GitHub-hosted trusted-main inspector downloads the run's
unsigned artifact, checks its archive and bundle, independently hashes it, and
posts a tuple to the workflow summary. A protected environment requires an
independent reviewer to inspect the exact tuple and candidate changes before
approval. The fresh GitHub-hosted signer checks the tuple, current PR head, protected main,
environment policy, artifact ID, and digest again before signing. It processes
candidate files as hostile data and does not run candidate executables, scripts,
hooks, entitlements, packaging configuration, or dependencies.

The signer uses a temporary keychain and trusted-main signing code and
entitlements. If Background Agent testing was requested, it adds the reviewed
LaunchAgent plist from `main` before signing; it never accepts LaunchAgents from
the PR bundle. It refreshes runtime manifests after nested signing and before
sealing the app, then notarizes and staples an app ZIP and a DMG. It uploads an
explicitly **UNVERIFIED** intermediate. A separate job without Apple signing
secrets verifies hashes, Team ID, signatures, Gatekeeper and stapling, then runs
trusted-main smoke of the candidate-reported CLI version and Desktop ready/quit
lifecycle.
A final GitHub-hosted job re-downloads the original signed bytes,
checks their hashes, and uploads a tester-ready artifact only after smoke succeeds.
The intermediate can still be downloaded by people with Actions access; it is not
a passed candidate. Artifacts are retained for 14 days and are not confidential.

The candidate controls its own app and can fabricate smoke responses; this basic
smoke does not check service health. Passing it and receiving a Developer ID
signature do **not** establish that the
candidate is trustworthy or safe. A digest binds the reviewed run's bytes; it does
not prove those bytes were faithfully built from the displayed commit, because the
candidate controls its own build. Test only reviewed candidates on a disposable
Mac or a separate macOS user without personal data. `KOED_HOME` alone does not
isolate all macOS registration, login items, Electron user data, or device proofs.

GitHub environment approval applies to the **run**, not a cryptographic signature
by a reviewer over the tuple. The inspector displays the tuple before the job waits
for approval, and the signer revalidates it, but a reviewer must manually compare
the run, tuple and source. Each run keeps the exact trusted workflow commit from
dispatch. `main` may advance while a candidate is building or waiting for approval;
the workflow commit must still be in protected `main` history. The job fails if
that ancestry cannot be verified or if the PR head, artifact, Team ID, or required
environment policy no longer matches. Dispatch a new run and review it again.

A merge to `main` does not refresh or revoke the signing code in a queued run.
If a change fixes a trust or signing issue, cancel outstanding runs using the
affected workflow commit and dispatch new ones from the fixed `main`. Maintainers
with repository/environment administration authority can change these controls,
so restrict that authority and monitor changes.

## Administrator setup — separate authorization required

1. Review the implementation, independent security review and ad-hoc feasibility
   evidence. Verify this workflow and the trusted signer are on protected `main`.
2. Create the separate `desktop-candidate-signing` environment. Set required
   reviewers, **prevent self-review**, and disallow administrator bypass. Set
   custom deployment-branch policies to exactly the `main` branch; do not allow
   tags or wildcard branches. Ensure `main` is protected. The workflow checks
   these settings through the GitHub API and fails closed if it cannot verify them.
   GitHub plan or permission restrictions can prevent these controls; do not use
   this path if they cannot be established.
3. Only after explicit approval, configure the following **environment secrets**;
   do not use repository-level secrets or send them to PR workflows:

   | Secret                              | Value                                                       |
   | ----------------------------------- | ----------------------------------------------------------- |
   | `CANDIDATE_P12_BASE64`              | Standard single-line base64 Developer ID Application `.p12` |
   | `CANDIDATE_P12_PASSWORD`            | Nonempty `.p12` export password                             |
   | `CANDIDATE_APPLE_API_KEY_P8_BASE64` | Standard single-line base64 App Store Connect `.p8`         |
   | `CANDIDATE_APPLE_API_KEY_ID`        | Apple API key ID                                            |
   | `CANDIDATE_APPLE_API_ISSUER`        | Apple API issuer UUID                                       |

4. Set repository variable `DESKTOP_MACOS_APPLE_TEAM_ID` to the expected ten-character
   Team ID so the uncredentialed build and inspector can see it. The environment
   may also define it, but the signer rejects a value different from the reviewed
   tuple. Use a dedicated testing signing identity/account where possible. Never
   commit or print credential material.

The macOS `security` tool receives the transient keychain password and `.p12`
password as process arguments. Restrict runner and job diagnostics access. Cleanup
failure fails the job and prevents artifact upload.

Candidate build, inspection, signing, and smoke jobs each run on a separate fresh
GitHub-hosted `xcode-27` macOS runner. Production release and trusted cache jobs
also use GitHub-hosted runners. The candidate workflow disables cache access with
`cache-mode: none` so candidate code cannot poison shared Actions caches. These
controls isolate the runner and Actions cache, not the network, artifact transfers,
or other shared services; they do not make candidate artifacts trustworthy.

Self-hosted runners registered separately with the public repository remain
available to other eligible workflows, including potentially modified PR workflows.
Removing them from this workflow does not restrict their access. See GitHub's
self-hosted runner security guidance.

## Dispatch and review

1. Choose an open PR whose head repository is `koed-labs/koed` and whose base is
   `main`; fork PRs are not accepted. Resolve and review its **full 40-character
   head SHA**. The candidate can contain arbitrary code even if the PR is trusted.
2. In Actions, choose **Signed macOS candidate artifact**, select `main`, and
   dispatch with the PR number and exact head SHA. Never select an unmerged branch
   as the workflow ref. To test the Background Agent on a branch that packages
   its native bridge (such as PR #537), turn on `include_background_agent`.
   This option is off by default and does not change the uncredentialed build.
3. Open the run summary after inspection and compare repository, PR number, head
   SHA, workflow SHA, run ID/attempt, unsigned artifact ID and SHA-256, expected
   Team ID, version, and `backgroundAgent` option with the intended reviewed
   candidate. Check the PR diff and confirm the requester is not the approver.
   Approve the protected job
   only if every value is correct. Approval does not itself authenticate the tuple.
4. Wait for signing, platform verification and smoke to finish. Download only the
   `koed-macos-candidate-pr…` artifact from that successful run; an `UNVERIFIED-…`
   intermediate is not equivalent. The artifact contains `Koed.zip`, `Koed.dmg`,
   and `provenance.json` with the input tuple and both output SHA-256 values.
   Check downloaded file hashes against that provenance and the run before use.
5. On an isolated test Mac, install `Koed.app` in `/Applications`, preserve
   quarantine, and launch normally. Record the candidate SHA, output digest,
   macOS version, signature/Team ID, and Desktop and Background Agent results.
   For an opted-in run, verification checks the exact LaunchAgent plist and
   the native bridge's `arm64` Mach-O header in both the ZIP and DMG. It does not
   load the bridge or register or launch the Agent.

   For #537, use the installed candidate's CLI as the same macOS user and with
   the same `KOED_HOME` as Desktop and the Agent. The status command below
   queries an existing host without starting it or changing lifecycle state.
   Define this helper again in the new Terminal session after logging back in:

   ```bash
   koed_candidate() {
     local app=/Applications/Koed.app
     ELECTRON_RUN_AS_NODE=1 "$app/Contents/MacOS/Koed" \
       "$app/Contents/Resources/app.asar/node_modules/@koed-labs/server/dist/desktop-cli-entrypoint.js" \
       "$@"
   }
   ```

   1. Turn off **Open Koed at login** in Desktop Settings so that it cannot mask
      the Agent's login behavior. With Desktop open and Koed running, run
      `koed_candidate __control-plane-startup-status --json` from your normal
      terminal locale and confirm `snapshot.state` is `ready`. Run
      `koed_candidate stop --json`, then query startup status again and confirm
      `snapshot.state` is `stopped` and `snapshot.stopIntent` is `true`.
      On a fresh registration, Desktop's menu bar menu should offer
      **Background Agent… → Enable** even if macOS hasn't seen the Agent before.
      Choose **Enable**, then choose **Start Koed** from the Agent's menu.
      Enabling the Agent does not clear an explicit Stop.
   2. Quit Desktop without stopping Koed or quitting the Agent. Confirm the
      Agent stays running and the status command returns `snapshot.state: ready`.
      Record `snapshot.instanceId`.
   3. Log out and back in. **Do not reopen Desktop or choose Start Koed.** Confirm
      the Agent launched at login. Run the same status command until it returns
      `ready` with a different `snapshot.instanceId`. Seeing the Agent alone
      or observing the same runtime instance is not a pass.
   4. Choose **Quit Koed** from the Agent's menu. This stops Koed and unregisters
      the Agent. Log out and back in once more to verify the Agent does not
      relaunch.

   A successful Actions run is not a substitute for clean-Mac acceptance or for
   the separate production release gates.

If the workflow fails or a tuple changes, do not work around the gate or manually
promote the intermediate. Inspect redacted job diagnostics, fix the cause, and
dispatch a fresh run. If cleanup or ownership is uncertain, preserve diagnostic
evidence without uploading secrets or personal Memory. Never print private keys,
passwords, tokens, or presigned artifact URLs in logs or support reports.
