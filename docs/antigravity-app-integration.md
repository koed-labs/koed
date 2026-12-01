# Antigravity App Integration

Connect the standalone Google Antigravity App to Koed for Capture and Recall on
the same native Linux/WSL or macOS system. Install the App separately and sign
in through Google in the App. Neither the Antigravity CLI nor a separate Google
sign-in to that CLI is required for App Capture or MCP configuration.

In Koed Desktop, select **Antigravity App** during onboarding or go to
**Settings > AI models > Antigravity App > Connect**. If Koed cannot find the
App executable, set `KOED_ANTIGRAVITY_APP_EXECUTABLE` to its absolute path
before starting Koed Desktop. On Linux, point it at the executable inside the
extracted App, not the downloaded archive. From a prepared source checkout:

```bash
pnpm koed setup antigravity-app --json
pnpm koed check antigravity-app --json
```

Use `koed` instead of `pnpm koed` with an installed Control Plane.
Connect adds a Capture Hook and registers Koed's MCP Server in Google's
shared local configuration. It does not grant tool permissions or change
your Google sign-in. Restart the App after connecting if it has not reloaded
the configuration. Approve tool use through the App's normal flow.

Capture starts with new eligible work in a single local Folder. The App
reports the Folder at the end of a completed turn; Koed reads only the
matching public transcript and applies the active Capture Policy. No-Folder
and multi-Folder Conversations are not captured in this version. Existing
history, App and Koed running on different operating systems, and the
standalone Antigravity IDE are not supported by this setup.

Use Koed's existing MCP Recall tools and a configured Koed Memory Model.
The App itself does not provide a Koed Memory Model or let Koed start a
managed Conversation. To select Antigravity for Memory synthesis, connect
the [Antigravity CLI](antigravity-cli-integration.md) separately.

Disconnect in Desktop or run `pnpm koed remove antigravity-app --json`.
This stops future App Capture and leaves your retained Memory and native
Conversations in place. If you also connected the CLI, its Capture setting
and the shared MCP registration stay in place.
