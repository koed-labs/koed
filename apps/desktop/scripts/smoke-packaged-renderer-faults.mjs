/* global AbortSignal, clearTimeout, console, fetch, setTimeout, WebSocket */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { loadRendererValidation } from "./renderer-validation-assets.mjs";

const delay = (ms) =>
  new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

const childExited = (child) =>
  child.exitCode !== null || child.signalCode !== null;

const waitForChildExit = (child, timeoutMs) => {
  if (childExited(child)) return Promise.resolve(true);
  return new Promise((resolveExit) => {
    let settled = false;
    function finish(exited) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolveExit(exited);
    }
    function onExit() {
      finish(true);
    }
    const timer = setTimeout(
      () => finish(childExited(child)),
      Math.max(1, timeoutMs)
    );
    child.once("exit", onExit);
    if (childExited(child)) finish(true);
  });
};

export const terminateChild = async (child, graceMs = 2_000) => {
  if (childExited(child)) return;
  child.kill("SIGTERM");
  if (await waitForChildExit(child, graceMs)) return;
  child.kill("SIGKILL");
  if (!(await waitForChildExit(child, graceMs))) {
    throw new Error("Packaged Electron did not exit after SIGKILL.");
  }
};

export const waitForDevtoolsPort = async ({
  userDataDir,
  readChildExit,
  startupTimeoutMs = 30_000,
  now = Date.now,
  delayImpl = delay
}) => {
  const deadline = now() + startupTimeoutMs;
  // Chromium publishes the port chosen by the OS in this launch's profile.
  const portPath = resolve(userDataDir, "DevToolsActivePort");
  while (now() < deadline && !readChildExit()) {
    const contents = await readFile(portPath, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    // Wait for both lines so a partially written port is not used.
    const [raw, endpoint] = contents.split(/\r?\n/u);
    if (endpoint) {
      const port = Number(raw);
      if (
        !/^\d+$/u.test(raw) ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535 ||
        !endpoint?.startsWith("/devtools/browser/")
      ) {
        throw new Error("Chromium wrote an invalid DevToolsActivePort file.");
      }
      return port;
    }
    await delayImpl(Math.min(50, Math.max(0, deadline - now())));
  }
  return undefined;
};

export const waitForRendererTarget = async ({
  userDataDir,
  readChildExit,
  startupTimeoutMs = 30_000,
  requestTimeoutMs = 1_000,
  fetchImpl = fetch,
  now = Date.now,
  delayImpl = delay
}) => {
  const startupDeadline = now() + startupTimeoutMs;
  const debuggingPort = await waitForDevtoolsPort({
    userDataDir,
    readChildExit,
    startupTimeoutMs: Math.max(0, startupDeadline - now()),
    now,
    delayImpl
  });
  if (!debuggingPort) return undefined;

  while (now() < startupDeadline && !readChildExit()) {
    const remainingMs = startupDeadline - now();
    if (remainingMs > 0) {
      try {
        const targets = await fetchImpl(
          `http://127.0.0.1:${debuggingPort}/json/list`,
          {
            signal: AbortSignal.timeout(
              Math.max(1, Math.min(requestTimeoutMs, remainingMs))
            )
          }
        ).then((response) => response.json());
        const target = targets.find(
          (item) => item.type === "page" && item.webSocketDebuggerUrl
        );
        if (target) return target;
      } catch {
        // Chromium may not be listening yet, or a request may reach its bounded
        // timeout while the renderer starts.
      }
    }
    const delayMs = Math.min(50, startupDeadline - now());
    if (delayMs > 0) await delayImpl(delayMs);
  }
  return undefined;
};

const appendOutputTail = (current, chunk) =>
  `${current}${String(chunk)}`.slice(-32_768);

const redactLaunchOutput = (value) =>
  value
    .replace(/\bBearer\s+\S+/giu, "Bearer [REDACTED]")
    .replace(/\b(?:cmt|cms)_[A-Za-z0-9_-]+/gu, "[REDACTED_CREDENTIAL]")
    .replace(/\b(KOED_[A-Z0-9_]*(?:KEY|SECRET|TOKEN))=\S+/gu, "$1=[REDACTED]");

const connect = (url) =>
  new Promise((resolveConnect, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    let sequence = 0;
    const notifications = [];
    const timer = setTimeout(
      () => reject(new Error("Packaged renderer CDP connection timed out.")),
      10_000
    );
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      resolveConnect({
        call(method, params = {}) {
          sequence += 1;
          const id = sequence;
          return new Promise((resolveCall, rejectCall) => {
            const callTimer = setTimeout(() => {
              pending.delete(id);
              rejectCall(
                new Error(`Packaged renderer CDP ${method} call timed out.`)
              );
            }, 15_000);
            pending.set(id, {
              resolve: resolveCall,
              reject: rejectCall,
              timer: callTimer
            });
            socket.send(JSON.stringify({ id, method, params }));
          });
        },
        notifications,
        close: () => socket.close()
      });
    });
    socket.addEventListener("error", () =>
      reject(new Error("Packaged renderer CDP connection failed."))
    );
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data));
      if (!message.id) {
        notifications.push(message);
        return;
      }
      if (!pending.has(message.id)) return;
      const item = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) item.reject(new Error(message.error.message));
      else item.resolve(message.result);
    });
  });

export const waitFor = async (
  evaluate,
  expression,
  label,
  diagnosticExpression = undefined,
  { timeoutMs = 5000, now = Date.now, delayImpl = delay } = {}
) => {
  let last;
  let lastError;
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    try {
      last = await evaluate(expression);
      if (last) return last;
      lastError = undefined;
    } catch (error) {
      // Navigation briefly replaces the renderer execution context. Retry until
      // the destination document is ready, but retain the last failure for a
      // useful timeout diagnostic.
      lastError = error;
    }
    await delayImpl(Math.min(25, Math.max(0, deadline - now())));
  }
  let diagnostic = "";
  if (diagnosticExpression) {
    try {
      diagnostic = ` Diagnostic: ${JSON.stringify(
        await evaluate(diagnosticExpression)
      )}`;
    } catch (error) {
      diagnostic = ` Diagnostic collection failed: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  }
  throw new Error(
    `Timed out waiting for packaged renderer ${label}.${
      lastError instanceof Error ? ` Last error: ${lastError.message}` : ""
    }${diagnostic}`
  );
};

export const trustedClick = async ({ cdp, evaluate, locator }) => {
  await cdp.call("Page.bringToFront");
  const center = await evaluate(`(() => {
    const element = (${locator});
    if (!(element instanceof HTMLElement)) return null;
    element.scrollIntoView({ block: "center", inline: "center" });
    const bounds = element.getBoundingClientRect();
    return bounds.width > 0 && bounds.height > 0
      ? { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 }
      : null;
  })()`);
  if (!center) {
    throw new Error(
      `Packaged renderer element was not interactable: ${locator}`
    );
  }
  await cdp.call("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: center.x,
    y: center.y
  });
  await cdp.call("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: center.x,
    y: center.y,
    button: "left",
    clickCount: 1
  });
  await cdp.call("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: center.x,
    y: center.y,
    button: "left",
    clickCount: 1
  });
};

export const smokePackagedRendererFaults = async ({
  executable,
  env,
  koedHome
}) => {
  const userDataDir = mkdtempSync(resolve(tmpdir(), "koed-renderer-faults-"));
  const launchEnvironment = { ...env, KOED_HOME: koedHome };
  delete launchEnvironment.ELECTRON_RUN_AS_NODE;
  let stdoutTail = "";
  let stderrTail = "";
  let childExit;
  const child = spawn(
    executable,
    [
      "--use-mock-keychain",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run"
    ],
    {
      env: launchEnvironment,
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  child.stdout.on("data", (chunk) => {
    stdoutTail = appendOutputTail(stdoutTail, chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderrTail = appendOutputTail(stderrTail, chunk);
  });
  child.on("exit", (code, signal) => {
    childExit = { code, signal };
  });
  let cdp;
  let validationAssets;
  try {
    const target = await waitForRendererTarget({
      userDataDir,
      readChildExit: () => childExit
    });
    if (!target) {
      const exitDetail = childExit
        ? ` Electron exited with code ${String(childExit.code)} and signal ${String(childExit.signal)}.`
        : " Electron remained running.";
      const output = redactLaunchOutput(
        [stdoutTail, stderrTail].filter(Boolean).join("\n")
      );
      throw new Error(
        `Packaged renderer CDP target was unavailable after 30 seconds.${exitDetail}${
          output ? `\nPackaged Electron output:\n${output}` : ""
        }`
      );
    }
    cdp = await connect(target.webSocketDebuggerUrl);
    await cdp.call("Runtime.enable");
    await cdp.call("Page.enable");
    const evaluate = async (expression) => {
      const response = await cdp.call("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true
      });
      if (response.exceptionDetails) {
        throw new Error(
          response.exceptionDetails.exception?.description ??
            response.exceptionDetails.text
        );
      }
      return response.result.value;
    };
    console.error("[packaged-renderer] setup surface started");
    await waitFor(
      evaluate,
      `[...document.querySelectorAll('.lp-workspace button')].some((button) => button.textContent?.trim() === 'Get Started' && !button.disabled)`,
      "setup surface",
      `(() => ({
        title: document.querySelector('h1')?.textContent ?? null,
        body: document.body.innerText.slice(0, 1000),
        buttons: [...document.querySelectorAll('.lp-workspace button')].map(button => ({ text: button.textContent?.trim(), disabled: button.disabled }))
      }))()`,
      // Cold package/model/status inspection can exceed a normal UI transition.
      // Keep the exact enabled-control assertion, with a bounded startup budget.
      { timeoutMs: 30_000 }
    );
    console.error("[packaged-renderer] setup surface finished");
    const openProductChannel = async (suffix = "") => {
      const productControl = `[...document.querySelectorAll('.desktop-sidebar-nav-item')].find((item) => item.textContent?.trim() === 'product')`;
      await waitFor(
        evaluate,
        `Boolean(document.querySelector('[title="Electron Team App"]'))`,
        `Team control${suffix}`
      );
      await evaluate(
        `document.querySelector('[title="Electron Team App"]')?.click()`
      );
      await waitFor(
        evaluate,
        `Boolean(document.querySelector('.desktop-workspace-heading')) || Boolean(${productControl})`,
        `Workspace navigation${suffix}`
      );
      await evaluate(
        `if (!${productControl}) document.querySelector('.desktop-workspace-heading')?.click()`
      );
      await waitFor(
        evaluate,
        `Boolean(${productControl})`,
        `message channel control${suffix}`
      );
      await evaluate(`${productControl}?.click()`);
      await waitFor(
        evaluate,
        `Boolean(document.querySelector('textarea[aria-label="Message product"]'))`,
        `message channel${suffix}`
      );
    };
    validationAssets = await loadRendererValidation(cdp, {
      view: "collaboration-interactions",
      actor: "alice"
    });
    console.error("[packaged-renderer] collaboration fixture started");
    await waitFor(
      evaluate,
      `document.documentElement.dataset.browserValidationReady === "true" && Boolean(window.__koedCollaborationInteractions)`,
      "fault fixture"
    );
    await openProductChannel();

    const replayBody = "Packaged renderer replay sentinel";
    await evaluate(
      `window.__koedCollaborationInteractions.suspendAcknowledgements()`
    );
    await evaluate(
      `window.__koedCollaborationInteractions.emitMessage("channel", ${JSON.stringify(replayBody)}, "bob")`
    );
    await waitFor(
      evaluate,
      `document.body.innerText.includes(${JSON.stringify(replayBody)}) && window.__koedCollaborationInteractions.commands().some((item) => item.command === "collaboration.acknowledge_delivery")`,
      "application before suspended acknowledgement"
    );
    await validationAssets.reload();
    await waitFor(
      evaluate,
      `document.documentElement.dataset.browserValidationReady === "true" && Boolean(window.__koedCollaborationInteractions)`,
      "renderer restart"
    );
    await openProductChannel(" after restart");
    await evaluate(
      `window.__koedCollaborationInteractions.emitMessage("channel", ${JSON.stringify(replayBody)}, "bob")`
    );
    await waitFor(
      evaluate,
      `[...document.querySelectorAll(".collab-message")].filter((item) => item.textContent?.includes(${JSON.stringify(replayBody)})).length === 1 && window.__koedCollaborationInteractions.commands().some((item) => item.command === "collaboration.acknowledge_delivery")`,
      "redelivery after renderer restart"
    );
    console.error("[packaged-renderer] collaboration fixture finished");

    console.error("[packaged-renderer] Personal Memory navigation started");
    await evaluate(
      `document.querySelector('[aria-label="Personal"]')?.click()`
    );
    await waitFor(
      evaluate,
      `[...document.querySelectorAll('.desktop-sidebar-nav-item')].some((item) => item.textContent?.trim() === 'Projects')`,
      "Personal Projects navigation"
    );
    await evaluate(
      `[...document.querySelectorAll('.desktop-sidebar-nav-item')].find((item) => item.textContent?.trim() === 'Projects')?.click()`
    );
    await waitFor(
      evaluate,
      `Boolean(document.querySelector('.personal-memory-workspace [data-project-id="00000000-0000-4000-8000-000000000500"]'))`,
      "Personal Memory Projects surface",
      `({body: document.body.innerText.slice(0, 2000), projects: [...document.querySelectorAll('[data-project-id]')].map(item => item.dataset.projectId)})`
    );
    await evaluate(
      `document.querySelector('[data-project-id="00000000-0000-4000-8000-000000000500"]')?.click()`
    );
    await waitFor(
      evaluate,
      `Boolean(document.querySelector('[data-session-id] .personal-session-row-select'))`,
      "Personal Memory Captured Session list"
    );
    await evaluate(
      `document.querySelector('[data-session-id] .personal-session-row-select')?.click()`
    );
    await waitFor(
      evaluate,
      `document.querySelectorAll('.native-event-wrap').length > 0 && document.querySelector('.native-event-content h1')?.textContent === 'Formatting parity'`,
      "Personal Memory Captured Session timeline",
      `({body: document.body.innerText.slice(0, 3000), events: document.querySelectorAll('.native-event-wrap').length})`
    );
    console.error("[packaged-renderer] Personal Memory navigation finished");
    await evaluate(
      `document.querySelector('[aria-label="Personal"]')?.click()`
    );
    await waitFor(
      evaluate,
      `[...document.querySelectorAll('.desktop-sidebar-nav-item')].some((item) => item.textContent?.trim() === 'Shares')`,
      "Personal Shares navigation"
    );
    await evaluate(
      `[...document.querySelectorAll('.desktop-sidebar-nav-item')].find((item) => item.textContent?.trim() === 'Shares')?.click()`
    );
    await waitFor(
      evaluate,
      `document.body.innerText.includes('Packaged asynchronous sharing') && document.body.innerText.includes('Packaged revocation fixture')`,
      "owner-wide Shares surface"
    );
    await evaluate(
      `(() => { const card = [...document.querySelectorAll('.collab-share-row')].find((item) => item.textContent?.includes('Packaged asynchronous sharing')); card?.focus(); card?.click(); })()`
    );
    await waitFor(
      evaluate,
      `document.querySelector('.collab-manage-share-modal')?.textContent?.includes('Packaged asynchronous sharing')`,
      "continuous Share selection"
    );
    await waitFor(
      evaluate,
      `[...document.querySelectorAll('button')].some((item) => item.textContent?.trim() === 'Pause updates')`,
      "Shares management controls"
    );
    await trustedClick({
      cdp,
      evaluate,
      locator: `[...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Pause updates')`
    });
    await waitFor(
      evaluate,
      `[...document.querySelectorAll('button')].some((item) => item.textContent?.trim() === 'Resume updates') && document.querySelector('.collab-manage-share-modal')?.textContent?.includes('Packaged asynchronous sharing')`,
      "Shares pause state",
      `(() => ({
        activeElement: document.activeElement?.outerHTML ?? null,
        pauseButton: [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Pause updates')?.outerHTML ?? null,
        resumeButton: [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Resume updates')?.outerHTML ?? null,
        detailText: document.querySelector('.collab-manage-share-modal')?.textContent ?? null
      }))()`
    );
    await waitFor(
      evaluate,
      `document.activeElement?.textContent?.trim() === 'Resume updates'`,
      "stable Shares focus",
      `(() => ({
        hasFocus: document.hasFocus(),
        visibilityState: document.visibilityState,
        activeElement: document.activeElement?.outerHTML ?? null,
        resumeButton: [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Resume updates')?.outerHTML ?? null
      }))()`
    );
    await evaluate(
      `[...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Close')?.click()`
    );
    await evaluate(
      `(() => { const card = [...document.querySelectorAll('.collab-share-row')].find((item) => item.textContent?.includes('Packaged revocation fixture')); card?.focus(); card?.click(); window.__koedCollaborationInteractions.emitPendingShareNeedsAttention(); })()`
    );
    await waitFor(
      evaluate,
      `document.querySelector('.collab-manage-share-modal')?.contains(document.activeElement) && document.querySelector('.collab-manage-share-modal')?.textContent?.includes('Packaged revocation fixture') && [...document.querySelectorAll('[role="status"][aria-live="polite"]')].some((item) => item.textContent?.includes('Packaged asynchronous sharing: Needs attention'))`,
      "packaged Shares live announcement"
    );
    await cdp.call("Emulation.setEmulatedMedia", {
      media: "screen",
      features: [{ name: "prefers-reduced-motion", value: "reduce" }]
    });
    await waitFor(
      evaluate,
      `matchMedia('(prefers-reduced-motion: reduce)').matches && Number.parseFloat(getComputedStyle(document.querySelector('.collab-share-row')).transitionDuration) <= 0.001`,
      "packaged Shares reduced motion"
    );
    await trustedClick({
      cdp,
      evaluate,
      locator: `document.querySelector('.collab-sharing-footer [aria-label="More sharing actions"]')`
    });
    await waitFor(
      evaluate,
      `[...document.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent?.trim() === 'Revoke')`,
      "Share revocation menu"
    );
    await trustedClick({
      cdp,
      evaluate,
      locator: `[...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent?.trim() === 'Revoke')`
    });
    await waitFor(
      evaluate,
      `document.body.innerText.includes('Your Personal Memory will not be deleted.')`,
      "packaged Shares destructive confirmation"
    );
    await evaluate(
      `[...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Cancel')?.click()`
    );
    await waitFor(
      evaluate,
      `!document.body.innerText.includes('Your Personal Memory will not be deleted.') && !window.__koedCollaborationInteractions.commands().some((item) => item.command === 'collaboration.revoke_shared_memory')`,
      "packaged Shares canceled destructive confirmation"
    );
    await trustedClick({
      cdp,
      evaluate,
      locator: `document.querySelector('.collab-sharing-footer [aria-label="More sharing actions"]')`
    });
    await waitFor(
      evaluate,
      `[...document.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent?.trim() === 'Revoke')`,
      "Share revocation menu"
    );
    await trustedClick({
      cdp,
      evaluate,
      locator: `[...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent?.trim() === 'Revoke')`
    });
    await evaluate(
      `[...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Revoke Share')?.click()`
    );
    await waitFor(
      evaluate,
      `[...document.querySelectorAll('.collab-share-section')].some((item) => item.querySelector('h2')?.textContent?.trim() === 'Revoked' && item.textContent?.includes('Packaged revocation fixture')) && window.__koedCollaborationInteractions.commands().some((item) => item.command === 'collaboration.revoke_shared_memory')`,
      "packaged Shares confirmed revocation"
    );
    await evaluate(
      `[...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Close')?.click()`
    );
    await waitFor(
      evaluate,
      `!document.querySelector('.collab-manage-share-modal')`,
      "closed Share management"
    );
    console.error("[packaged-renderer] Personal Shares finished");
    await openProductChannel(" after Shares validation");

    const accessibleText = `(() => {
      const attributes = ["aria-label", "aria-description", "title", "alt", "placeholder"];
      return [document.body.innerText, ...[...document.querySelectorAll("body *")].flatMap((node) =>
        attributes.map((name) => node.getAttribute(name) ?? "")
      )].join("\\n");
    })()`;
    const consoleText = () =>
      cdp.notifications
        .filter(
          (item) =>
            item.method === "Runtime.consoleAPICalled" ||
            item.method === "Runtime.exceptionThrown"
        )
        .map((item) => JSON.stringify(item.params))
        .join("\n");
    const assertRedacted = async (family, sentinels, expectedMessage) => {
      await waitFor(
        evaluate,
        `${accessibleText}.includes(${JSON.stringify(expectedMessage)})`,
        `${family} safe UI failure`
      );
      const exposed = `${await evaluate(accessibleText)}\n${consoleText()}`;
      for (const sentinel of sentinels) {
        if (exposed.includes(sentinel)) {
          throw new Error(
            `Packaged renderer exposed ${family} failure sentinel: ${sentinel}`
          );
        }
      }
    };
    cdp.notifications.length = 0;
    console.error("[packaged-renderer] redacted failure checks started");

    const apiSentinels = [
      "api-secret-7H2K",
      "API_STACK_FRAME_X91",
      "api_internal_01842",
      "https://api.private.invalid/v1/team",
      "set KOED_API_TOKEN=do-not-render"
    ];
    const privateDetail = apiSentinels.join(" | ");
    await evaluate(
      `window.__koedCollaborationInteractions.failNextApiRequest(${JSON.stringify(privateDetail)}); (() => { const input = document.querySelector('textarea[aria-label="Message product"]'); const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; setter.call(input, "Packaged failure probe"); input.dispatchEvent(new Event("input", { bubbles: true })); })()`
    );
    await waitFor(
      evaluate,
      `document.querySelector('button[aria-label="Send message"]')?.disabled === false`,
      "enabled failure probe"
    );
    await evaluate(
      `document.querySelector('button[aria-label="Send message"]')?.click()`
    );
    await assertRedacted(
      "API",
      apiSentinels,
      "Collaboration is temporarily unavailable."
    );

    const brokerSentinels = [
      "broker-secret-4P8M",
      "BROKER_STACK_FRAME_B72",
      "broker_internal_77291",
      "wss://broker.private.invalid/socket",
      "run koed broker --unsafe-debug"
    ];
    await evaluate(
      `window.__koedCollaborationInteractions.failNextBrokerRequest(${JSON.stringify(brokerSentinels.join(" | "))}); document.querySelector('button[title="Cloud Memory Platform"]')?.click()`
    );
    await assertRedacted(
      "broker",
      brokerSentinels,
      "Collaboration is temporarily unavailable."
    );

    const enrollmentSentinels = [
      "enrollment-secret-2Q6V",
      "ENROLL_STACK_FRAME_E33",
      "device_internal_99012",
      "https://enroll.private.invalid/device",
      "set KOED_ENROLLMENT_KEY=do-not-render"
    ];
    await evaluate(
      `window.__koedCollaborationInteractions.failNextEnrollment(${JSON.stringify(enrollmentSentinels.join(" | "))}); document.querySelector('[aria-label="Preferences"]')?.click()`
    );
    await waitFor(
      evaluate,
      `[...document.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Teams")`,
      "Teams preference"
    );
    await evaluate(
      `[...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Teams")?.click()`
    );
    await waitFor(
      evaluate,
      `Boolean(document.querySelector('.koed-connection-form input[type="url"]'))`,
      "Team Backend URL field"
    );
    await evaluate(
      `(() => { const input = document.querySelector('.koed-connection-form input[type="url"]'); const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; setter.call(input, "https://team.example.test"); input.dispatchEvent(new Event("input", { bubbles: true })); input.form.requestSubmit(); })()`
    );
    await assertRedacted(
      "enrollment",
      enrollmentSentinels,
      "Collaboration is temporarily unavailable."
    );

    const realtimeSentinels = [
      "realtime-secret-5N1R",
      "REALTIME_STACK_FRAME_R44",
      "delivery_internal_66103",
      "wss://realtime.private.invalid/events",
      "enable REALTIME_TRACE=private"
    ];
    await evaluate(
      `window.__koedCollaborationInteractions.emitRealtimeFailure(${JSON.stringify(realtimeSentinels.join(" | "))})`
    );
    await assertRedacted("realtime", realtimeSentinels, "Unavailable");
    console.error("[packaged-renderer] redacted failure checks finished");
    return {
      setupSurface: true,
      personalMemoryNavigation: true,
      preferencesNavigation: true,
      crashAfterApplyBeforeAcknowledgement: true,
      redeliveryAppliedOnceAfterRestart: true,
      ownerWideSharesAccessibility: true,
      representativeUiFailuresRedacted: [
        "api",
        "broker",
        "enrollment",
        "realtime"
      ]
    };
  } finally {
    await validationAssets?.dispose().catch(() => {});
    cdp?.close();
    await terminateChild(child);
    // Electron's own helper/GPU processes can briefly outlive the main
    // process and still hold file handles in userDataDir, racing this
    // recursive delete with ENOTEMPTY; retry to absorb that.
    rmSync(userDataDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200
    });
  }
};
