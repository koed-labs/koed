# Desktop updates

Koed Desktop can update itself on Apple silicon Macs when you run the released app from Applications.
It looks for newer stable versions in the [official releases](https://github.com/koed-labs/koed/releases).
Finding an update does not start a download or quit Koed.

## Install from the left rail

1. When an update appears, select the download arrow in the left rail or Download in the sidebar notice.
2. Keep working while Koed downloads the update. Check the progress bar in the sidebar notice or the ring around the arrow.
3. When the restart icon appears, finish any active work in your AI Clients.
4. Select **Restart to update**. Koed verifies the download before pausing any
   services. If setup or repair is running, wait for it to finish, then retry.
   Koed requires a clean shutdown before it installs the new version and reopens.

You can dismiss the notice or collapse the sidebar. The rail button remains available.
Quitting Koed before you select restart does not install the download.
The update replaces the app, not your Koed home, settings, or Personal Memory.

If the download fails, retry it or use the manual installer in Settings → About → Updates.
If Koed cannot verify ownership or confirm a clean shutdown, it postpones the
restart. Before checking for other processes using the app, Desktop shuts down
its own collaboration broker. If another process blocks the update, local
services keep running and Desktop can restart the broker on the next
collaboration request. Follow the message before you retry.

If Desktop does not reopen after the update, choose **Quit Koed** from the
menu bar icon if it is still available. Once the outgoing app quits, let macOS
finish the update, then open Koed from Applications if it does not reopen on
its own. Do not start services with the bundled CLI until the update finishes.
If the old version keeps reopening after an interruption, follow the recovery
procedure below.

## Keep local services running after quit

In **Desktop Settings → Services**, select **Enable daemon mode**. If local
services are linked to Desktop, they stop cleanly and restart as a detached
supervisor. Expect a brief interruption while Desktop reconnects. The daemon
owns the same Koed home, and services stay running when you quit Desktop normally.
Daemon mode is not the macOS Background Agent and does not start Koed at login.

For paired devices, Desktop reopens the same-network Personal Device Sync
relay after switching to daemon mode, restoring services after a canceled
update, or starting the replacement version. The relay runs in Desktop, not
the daemon, so keep Desktop open for same-network sync.

**Restart to update** temporarily pauses a running daemon only if Koed can
verify that this Desktop installation manages that daemon for the same Koed
home. After replacement, Desktop restores a healthy detached daemon without
requiring **Start Koed**. A running Desktop-linked runtime comes back linked;
services you explicitly stopped stay stopped until you start them. Desktop
shows a startup state while it verifies the replacement and restores services. The update
never stops an independently managed runtime, a runtime from another home or
installation, or a runtime whose ownership it cannot verify.

## Install manually

Versions that only open a browser need one more manual installation to acquire the in-app updater.
Use this procedure if you run Koed from a disk image or the release lacks a supported update ZIP.

1. Quit Koed.
2. Open the downloaded `.dmg` and drag Koed into Applications, replacing the existing app.
3. Open Koed again.

Koed homes, configuration and models live outside the app bundle and are kept.

### Recover an interrupted update

After the native handoff begins, macOS can still replace Koed even if Desktop
closes unexpectedly. Reopen Koed from Applications first. If Koed still asks you
to recover the update, restart your Mac so the pending native installer can no
longer run. If needed, install the requested version or a newer stable release
from its official macOS `.dmg` at the same Applications path. Open the replacement
with the same Koed home. Koed checks the replacement's version and Developer ID
signing team before resuming services. Do not remove the update reservation,
move the app, or start the old runtime to get around this check.

If service shutdown was interrupted before the native handoff, reopen Koed to
let it verify that the old supervisor released its runtime. If Desktop-linked
services are still stopping, Koed waits. Select **Stop Koed** if you want them
to stay stopped. An interrupted shutdown alone cannot authorize the update.
Once shutdown recovery finishes, you can retry **Restart to update**.

If you already replaced Koed manually before the native handoff, open it at
its original Applications path with the same `KOED_HOME` spelling. A matching
reservation with a different home path blocks startup. Desktop accepts only
the requested version or a newer stable release signed by the same Developer ID
team. It checks that the old supervisor and runtime have released ownership
before restoring the previous mode. An explicit **Stop Koed** stays in effect.

## Advanced: CLI-managed Koed homes

If another runtime blocks the update, Desktop postpones the restart and leaves
that runtime alone. Only stop a runtime you manage and can identify. For a
verified Desktop CLI-managed home, finish active work in connected AI Clients,
run `koed stop --json` with that home's own launcher, and verify `ok: true`
and `lifecycle.state: stopped` before retrying **Restart to update**. Do not
stop unrelated homes, terminate processes by PID, or edit ownership records.

## How Koed checks an in-app update

Koed downloads the macOS arm64 ZIP for the selected official release and
compares its size and SHA-256 digest with the official release metadata. It also
checks that the ZIP contains the expected Koed app with the matching bundle
identifier and version. A digest identifies the downloaded bytes. It does not
prove who signed the app.
Only after you choose restart does Koed give the ZIP to the native macOS updater.
The native updater checks the app signature before it replaces Koed.
Unsigned development builds and other platforms do not qualify for this installation flow.
