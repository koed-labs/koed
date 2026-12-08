# Desktop updates

Koed Desktop can update itself on Apple silicon Macs when you run the released app from Applications.
It looks for newer stable versions in the [official releases](https://github.com/koed-labs/koed/releases).
Finding an update does not start a download or quit Koed.

## Install from the left rail

1. When an update appears, select the download arrow in the left rail or Download in the sidebar notice.
2. Keep working while the arrow shows download progress.
3. When the restart icon appears, finish any active work in your AI Clients.
4. Select Restart to update. Koed stops its local services, installs the new version, and reopens.

You can dismiss the notice or collapse the sidebar. The rail button remains available.
Closing Koed before you select restart does not install the download.
The update replaces the app, not your Koed home or your stored account.

If the download fails, retry it or use the manual installer in Settings → About → Updates.
If Koed cannot stop local services safely, it keeps the app open. Follow the message before you retry.
If macOS accepts the update but cannot reopen Koed, quit Koed and open it again from Applications.
Do not start another Koed CLI session from this installation until the update finishes.

## Install manually

Versions that only open a browser need one more manual installation to acquire the in-app updater.
Use this procedure if you run Koed from a disk image or the release lacks a supported update ZIP.

1. Quit Koed.
2. Open the downloaded `.dmg` and drag Koed into Applications, replacing the existing app.
3. Open Koed again.

Koed homes, configuration and models live outside the app bundle and are kept.

## Advanced: CLI-managed Koed homes

If you also run Koed homes from the CLI, stop them safely before replacing the app:

1. Pause activity in every connected AI Client and stop active Koed CLI work.
2. For each Koed home on this machine, use that installation's existing Desktop CLI launcher to run `koed stop --json`.
3. Require the result to report `ok: true`, then recheck status and require `lifecycle.state: stopped` before proceeding.
4. If ownership of a home or its services is unclear, stop. Do not guess, terminate processes, or replace files.
5. Download the appropriate macOS arm64 release artifact from the official release page and follow that release's published instructions. Preserve each existing Koed home, configuration, and models.
6. Start Koed with the newly installed Desktop and verify its status before resuming AI Client activity.

## How Koed checks an in-app update

Koed downloads the ZIP for the selected release and compares its size and SHA-256 digest with the official release metadata.
A digest identifies the downloaded bytes. It does not prove who signed the app.
Only after you choose restart does Koed give the ZIP to the native macOS updater.
The native updater checks the app signature before it replaces Koed.
Unsigned development builds and other platforms do not qualify for this installation flow.
