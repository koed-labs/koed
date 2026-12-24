import assert from "node:assert/strict";
import { once } from "node:events";
import { app, BrowserWindow, nativeTheme } from "electron";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import console from "node:console";

// This window stays hidden. Keep animation frames running while the checks
// wait for Kin to settle before taking a screenshot.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("disable-background-timer-throttling");

const run = async () => {
  const scratch = fileURLToPath(
    new URL("../../../scratch/onboarding/electron/", import.meta.url)
  );
  await mkdir(scratch, { recursive: true });
  app.setPath("userData", await mkdtemp(join(scratch, "profile-")));
  await app.whenReady();
  const window = new BrowserWindow({
    width: 1280,
    height: 720,
    useContentSize: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false
    }
  });
  const errors = [];
  window.webContents.on("console-message", (event) => {
    if (event.level === "error") errors.push(event.message);
  });
  const page = fileURLToPath(
    new URL("../dist-validation/v1-validation.html", import.meta.url)
  );
  const evaluate = (code) => window.webContents.executeJavaScript(code);
  const waitFor = async (expression, timeout = 10_000) => {
    const limit = Date.now() + timeout;
    while (!(await evaluate(expression))) {
      assert.ok(Date.now() < limit, `Timed out: ${expression}`);
      await delay(40);
    }
  };
  const click = async (name) => {
    assert.equal(
      await evaluate(
        `(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(name)});if(!b||b.disabled)return false;b.click();return true;})()`
      ),
      true,
      `Enabled button: ${name}`
    );
  };
  const key = (keyCode) => {
    window.webContents.sendInputEvent({ type: "keyDown", keyCode });
    if (keyCode === "Return" || keyCode === "Space")
      window.webContents.sendInputEvent({
        type: "char",
        keyCode: keyCode === "Return" ? "\r" : " "
      });
    window.webContents.sendInputEvent({ type: "keyUp", keyCode });
  };
  const chooseMemoryModel = async () => {
    await waitFor(
      "document.querySelector('[aria-label=\"AI Client\"]')?.disabled === false"
    );
    await evaluate(
      "document.querySelector('[aria-label=\"AI Client\"]').focus()"
    );
    key("Return");
    await waitFor(
      "document.activeElement?.matches('[role=option][data-highlighted]')"
    );
    key("Return");
    await waitFor(
      "[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Save and continue' && !b.disabled)"
    );
    await waitFor(
      "document.activeElement?.getAttribute('aria-label')==='AI Client'"
    );
  };
  const waitForKin = () =>
    waitFor(
      "document.querySelector('.lp-kin-scene')?.dataset.kinState === 'fallback' || document.querySelector('.lp-kin-scene')?.dataset.kinAnimating === 'false'",
      65_000
    );
  const capture = async (name) => {
    await waitForKin();
    await evaluate("document.fonts.ready");
    await evaluate(
      "Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(()=>{})))"
    );
    await evaluate(
      "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))"
    );
    await waitForKin();
    await writeFile(
      join(scratch, name + ".png"),
      (await window.webContents.capturePage()).toPNG()
    );
    assert.equal(
      await evaluate("document.documentElement.scrollWidth>innerWidth"),
      false,
      `${name}: horizontal overflow`
    );
  };
  const load = async (
    scene,
    theme = "light",
    outcome = "partial",
    device = "cpu",
    scenario = ""
  ) => {
    nativeTheme.themeSource = theme;
    await window.loadFile(page, {
      query: { onboarding: "1", scene, theme, outcome, device, scenario }
    });
    await waitFor(
      "!!document.querySelector('.lp-workspace') && document.querySelector('.lp-kin-scene')?.dataset.kinState !== 'loading'"
    );
    await waitFor("!document.body.innerText.includes('Checking local setup')");
  };
  const chooseHistory = async (screenshot) => {
    await click("Continue");
    await waitFor(
      "!!document.querySelector('.lp-history input[type=radio]:enabled')"
    );
    assert.equal(
      await evaluate(
        "document.querySelector('.lp-history .lp-primary-button').disabled"
      ),
      true
    );
    await evaluate(
      "document.querySelectorAll('.lp-history input[type=radio]')[1].click()"
    );
    await waitFor("!!document.querySelector('.lp-history input[type=number]')");
    await click("90 days");
    assert.equal(
      await evaluate(
        "document.querySelector('.lp-history input[type=number]').value"
      ),
      "90"
    );
    assert.ok(
      await evaluate(
        "document.querySelector('.lp-history input[type=number]').offsetWidth >= 100"
      )
    );
    if (screenshot) await capture(screenshot + "-history");
    await click("Import history");
  };
  try {
    await load("ready", "dark");
    // Exercise the real engine in Electron, including loss of its context.
    const kinState = await evaluate(
      "document.querySelector('.lp-kin-scene').dataset.kinState"
    );
    assert.equal(kinState, "ready", "Published Kin engine renders in Electron");
    await evaluate(
      "document.querySelector('.lp-kin-scene canvas').dispatchEvent(new Event('webglcontextlost'))"
    );
    await waitFor(
      "document.querySelector('.lp-kin-scene').dataset.kinState==='fallback'"
    );
    assert.equal(
      await evaluate(`(() => {
        const kin = document.querySelector('.lp-kin-fallback').getBoundingClientRect();
        const message = document.querySelector('.lp-message-window').getBoundingClientRect();
        const next = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Next');
        const rect = next.getBoundingClientRect();
        return kin.width > 0 && kin.height > 0 && kin.bottom <= message.top &&
          next.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })()`),
      true,
      "Fallback Kin leaves the setup message and Next button unobstructed"
    );
    await capture("desktop-dark-webgl-fallback");

    for (const [scenario, width, target] of [
      ["from-gguf", 875, "mlx-metal"],
      ["from-mlx", 559, "gguf-metal"],
      ["from-mlx", 960, "gguf-cpu"]
    ]) {
      window.setContentSize(width, 751);
      await load("hardware", "dark", "partial", "mlx", scenario);
      await waitFor(
        "!!document.querySelector('.lp-hardware-options input:checked')"
      );
      const current = scenario === "from-mlx" ? "mlx-metal" : "gguf-metal";
      const selected =
        "document.querySelector('.lp-hardware-options input:checked').value";
      assert.equal(await evaluate(selected), current);
      await capture("switch-" + target);
      assert.equal(
        await evaluate(`(()=>{const [a,b]=document.querySelector('.lp-hardware-summary').children;
        return a.offsetTop===b.offsetTop && Math.abs(a.offsetWidth-b.offsetWidth)<2})()`),
        true
      );
      const actionWidth =
        "document.querySelector('.lp-client-actions .lp-primary-button').offsetWidth";
      const before = await evaluate(actionWidth);
      await evaluate(
        `document.querySelector('input[value="${target}"]').click()`
      );
      await waitFor("document.body.innerText.includes('Review')");
      assert.equal(await evaluate(actionWidth), before);
      await click("Review");
      await waitFor("document.body.innerText.includes('free space required')");
      assert.equal(
        await evaluate("document.body.innerText.includes('verified source')"),
        false
      );
      await capture("review-" + target);
      await click("Cancel");
      await waitFor(
        "!!document.querySelector('.lp-hardware-options input:checked')"
      );
      assert.equal(await evaluate(selected), current);
    }

    for (const [size, width, height] of [
      ["desktop", 1280, 720],
      ["compact", 960, 640]
    ]) {
      window.setContentSize(width, height);
      for (const theme of ["light", "dark"]) {
        for (const device of ["cpu", "metal", "cuda"]) {
          await load("hardware", theme, "partial", device);
          await waitFor(
            "!document.body.innerText.includes('Checking your device')"
          );
          assert.equal(
            await evaluate(
              "document.activeElement === document.querySelector('h1')"
            ),
            true
          );
          assert.equal(
            await evaluate(
              "window.onboardingValidation.calls().some(c=>c.command==='setup_run')"
            ),
            false
          );
          assert.equal(
            await evaluate(
              "document.body.innerText.includes('Your embedding model runs on this device.')"
            ),
            false
          );
          assert.equal(
            await evaluate(
              "document.body.innerText.includes('Downloads the optional CUDA runtime to this device.')"
            ),
            false
          );
          if (device === "cuda") {
            await evaluate(
              "document.querySelector('input[value=cpu]').focus()"
            );
            key("Down");
            await waitFor(
              "document.querySelector('input[value=auto]').checked"
            );
          }
          await capture(`${size}-${theme}-hardware-${device}`);
          assert.equal(
            await evaluate(
              "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Continue').getBoundingClientRect().bottom <= innerHeight"
            ),
            true,
            `${size}-${device}: Continue is visible`
          );
          await click("Continue");
          await waitFor(
            "window.onboardingValidation.calls().some(c=>c.command==='setup_run')"
          );
          assert.equal(
            await evaluate(
              "window.onboardingValidation.calls().find(c=>c.command==='setup_run').args.acceleration.installCuda"
            ),
            device === "cuda"
          );
          if (device === "cuda") {
            await evaluate(
              "window.onboardingValidation.stage('acceleration', .5)"
            );
            await waitFor(
              "document.body.innerText.includes('Cancel CUDA setup')"
            );
            await capture(`${size}-${theme}-cuda-download`);
            await click("Cancel CUDA setup");
            await waitFor(
              "document.body.innerText.includes('Continue with CPU')"
            );
            await capture(`${size}-${theme}-cuda-recovery`);
            await click("Continue with CPU");
          }
          await evaluate("window.onboardingValidation.completeSetup()");
          await waitFor(
            "document.body.innerText.includes('Your Koed is ready.')"
          );
          await waitFor(
            `document.body.innerText.includes('Using ${device === "metal" ? "METAL" : "CPU"}')`
          );
        }
        await load("ready", theme);
        await waitFor(
          "document.body.innerText.includes('Your Koed is ready.')"
        );
        await capture(`${size}-${theme}-ready`);
        await click("Next");
        await waitFor(
          "!!document.querySelector('input[aria-label=\"Enable Pi\"]:checked')"
        );
        await capture(`${size}-${theme}-clients`);
        await click("Connect");
        await waitFor("document.body.innerText.includes('Retry failed')");
        await capture(`${size}-${theme}-partial`);
        await click("Retry failed");
        await waitFor(
          "document.body.innerText.includes('Everyone’s connected.')"
        );
        await chooseHistory(`${size}-${theme}`);
        await chooseMemoryModel();
        await capture(`${size}-${theme}-memory-model`);
        await click("Save and continue");
        await waitFor("document.body.innerText.includes('You’re all set.')");
        await capture(`${size}-${theme}-complete`);
        await click("Let’s go");
        await waitFor(
          "window.onboardingValidation.complete && !!document.querySelector('.v1-app')"
        );
        assert.equal(
          await evaluate("window.onboardingValidation.savedAgent.name"),
          "Koed"
        );
        assert.equal(
          await evaluate(
            "document.querySelectorAll('.lp-kin-scene canvas').length"
          ),
          0
        );
        await load("setup-error", theme);
        await waitFor("document.body.innerText.includes('Retry step')");
        await capture(`${size}-${theme}-setup-error`);
        await click("Retry step");
        await waitFor(
          "window.onboardingValidation.calls().some(c=>c.command==='setup_run')"
        );
        await evaluate("window.onboardingValidation.stage('model',.5)");
        await capture(`${size}-${theme}-running`);
        await evaluate("window.onboardingValidation.completeSetup()");
        await waitFor(
          "document.body.innerText.includes('Your Koed is ready.')"
        );
      }
    }
    for (const device of [
      "unknown",
      "driver",
      "managed",
      "external",
      "cuda-installed",
      "checking"
    ]) {
      await load("hardware", "light", "partial", device);
      if (device === "checking") {
        assert.equal(
          await evaluate(
            "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Continue').disabled"
          ),
          true
        );
        await capture("compact-light-hardware-checking");
        await evaluate(
          "window.onboardingValidation.acceleration.finishDetection()"
        );
      }
      await waitFor(
        "!document.body.innerText.includes('Checking your device')"
      );
      await capture(`compact-light-hardware-${device}`);
    }
    window.setContentSize(540, 720);
    await load("hardware", "light", "partial", "cuda");
    await capture("narrow-light-hardware-cuda");
    await evaluate(
      "document.querySelector('.lp-workspace').scrollTop = document.querySelector('.lp-workspace').scrollHeight"
    );
    assert.equal(
      await evaluate(
        "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Continue').getBoundingClientRect().bottom <= innerHeight"
      ),
      true,
      "Narrow Continue is reachable"
    );
    window.setContentSize(960, 640);
    await load("clients", "dark", "details");
    await click("Connect");
    await waitFor("!!document.querySelector('.lp-client-details')");
    assert.equal(
      await evaluate("document.querySelector('.lp-client-details').open"),
      false
    );
    await capture("compact-dark-error-details-closed");
    await evaluate(
      "document.querySelector('.lp-client-details summary').focus()"
    );
    key("Return");
    await waitFor("document.querySelector('.lp-client-details').open");
    await capture("compact-dark-error-details-open");
    nativeTheme.themeSource = "light";
    await waitFor(
      "getComputedStyle(document.querySelector('.lp-workspace')).colorScheme==='light'"
    );
    await capture("compact-light-error-details-open");
    await click("Retry failed");
    await waitFor("document.body.innerText.includes('Everyone’s connected.')");
    assert.equal(
      await evaluate("document.querySelectorAll('.lp-client-details').length"),
      0
    );
    const verifyScrollableRecovery = async (label) => {
      assert.equal(
        await evaluate(`(() => {
        const workspace = document.querySelector('.lp-workspace');
        workspace.scrollTop = 0;
        return workspace.clientHeight <= innerHeight &&
          workspace.scrollHeight > workspace.clientHeight &&
          document.querySelector('.lp-loader').getBoundingClientRect().top >= 0;
      })()`),
        true,
        `${label}: bounded scrolling with reachable top`
      );
      assert.equal(
        await evaluate(`(() => {
        const workspace = document.querySelector('.lp-workspace');
        const button = [...workspace.querySelectorAll('button')].find(b => b.textContent.trim().startsWith('Retry'));
        button.scrollIntoView({ block: 'center' });
        const bounds = button.getBoundingClientRect();
        return workspace.scrollTop > 0 && bounds.top >= 0 && bounds.bottom <= innerHeight;
      })()`),
        true,
        `${label}: recovery button reachable by scrolling`
      );
      await capture(label);
    };
    await load("clients", "dark", "long-details");
    await click("Connect");
    await waitFor("!!document.querySelector('.lp-client-details')");
    await evaluate("document.querySelector('.lp-client-details').open = true");
    await verifyScrollableRecovery("compact-dark-long-client-details");
    await click("Retry failed");
    await waitFor("document.body.innerText.includes('Everyone’s connected.')");
    await load("setup-error");
    await evaluate(
      `window.onboardingValidation.fail('Download failed. Check the connection and retry. '.repeat(60))`
    );
    await verifyScrollableRecovery("compact-light-long-setup-error");
    await click("Retry step");
    await waitFor(
      "window.onboardingValidation.calls().some(c=>c.command==='setup_run')"
    );
    window.setContentSize(1280, 720);
    await load("clients", "dark", "failure");
    await waitFor(
      "!!document.querySelector('input[aria-label=\"Enable Pi\"]:checked')"
    );
    await click("Connect");
    await waitFor("document.body.innerText.includes('Retry connections')");
    assert.equal(
      await evaluate(
        "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Continue')"
      ),
      false
    );
    await capture("desktop-dark-full-failure");
    await load("pending");
    await waitFor(
      "!!document.querySelector('.lp-primary-button:not(:disabled)')"
    );
    assert.equal(
      await evaluate(
        "window.onboardingValidation.calls().some(c=>c.command==='setup_run')"
      ),
      false
    );
    assert.equal(
      await evaluate(
        "document.querySelector('h1, [role=progressbar], .lp-theme-toggle')"
      ),
      null
    );
    assert.equal(
      await evaluate(
        "document.querySelector('.lp-workspace .lp-primary-button').innerText.trim()"
      ),
      "Get Started"
    );
    await capture("desktop-light-consent");
    nativeTheme.themeSource = "dark";
    await waitFor(
      "getComputedStyle(document.querySelector('.lp-workspace')).colorScheme==='dark'"
    );
    await capture("desktop-dark-consent");
    await click("Get Started");
    await waitFor("!document.body.innerText.includes('Checking your device')");
    await click("Continue");
    await evaluate("window.onboardingValidation.stage('model',.5)");
    await waitFor(
      "Math.floor(Number(document.querySelector('[role=progressbar]').getAttribute('aria-valuenow')))===41"
    );
    await waitFor("document.body.innerText.includes('256 MB of 512 MB')");
    await capture("desktop-dark-download-progress");
    await evaluate("window.onboardingValidation.stage('model',.505)");
    await waitFor(
      "parseFloat(document.querySelector('[data-slot=progress-indicator]').style.width) > 100 * 2.5 / 6"
    );
    await evaluate("window.onboardingValidation.fail()");
    await waitFor("document.body.innerText.includes('Retry step')");
    await click("Retry step");
    await evaluate("window.onboardingValidation.completeSetup()");
    await waitFor("document.body.innerText.includes('Your Koed is ready.')");
    nativeTheme.themeSource = "dark";
    await waitFor(
      "getComputedStyle(document.querySelector('.lp-workspace')).colorScheme==='dark'"
    );
    assert.equal(
      await evaluate(
        "getComputedStyle(document.querySelector('.lp-workspace')).colorScheme"
      ),
      "dark"
    );
    // Use real Electron pointer input: direct tracking, flick reaction and click suppression.
    await load("pending", "dark");
    const bounds = await evaluate(`(() => {
      const r = document.querySelector('.lp-kin-button').getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
    const originalSkin = await evaluate(
      "document.querySelector('.lp-kin-scene').dataset.kinSkin"
    );
    window.webContents.sendInputEvent({
      type: "mouseDown",
      ...bounds,
      button: "left",
      clickCount: 1
    });
    for (let i = 1; i <= 6; i++) {
      window.webContents.sendInputEvent({
        type: "mouseMove",
        x: bounds.x + i * 28,
        y: bounds.y,
        button: "left"
      });
      await delay(12);
    }
    await waitFor(
      "document.querySelector('.lp-kin-scene').dataset.kinMood==='startled'"
    );
    window.webContents.sendInputEvent({
      type: "mouseUp",
      x: bounds.x + 168,
      y: bounds.y,
      button: "left",
      clickCount: 1
    });
    await waitFor(
      "document.querySelector('.lp-kin-button').dataset.dragging==='false'"
    );
    // Capture the reaction as Kin turns back toward the user.
    await waitFor(`(() => {
      const e = document.querySelector('.lp-kin-scene');
      const yaw = Number(e.dataset.kinYaw);
      return e.dataset.kinMood === 'startled' && Math.abs(Math.atan2(Math.sin(yaw), Math.cos(yaw))) < 0.3;
    })()`);
    await writeFile(
      join(scratch, "desktop-dark-kin-fast-spin.png"),
      (await window.webContents.capturePage()).toPNG()
    );
    await waitFor(
      "document.querySelector('.lp-kin-scene').dataset.kinAnimating==='false'"
    );
    assert.equal(
      await evaluate("document.querySelector('.lp-kin-scene').dataset.kinSkin"),
      originalSkin,
      "Dragging must not trigger the click trick"
    );
    // Full application: durable completion, relaunch, and Settings restart.
    const reachSetupCompletion = async () => {
      await waitFor("document.body.innerText.includes('Your Koed is ready.')");
      await click("Next");
      await waitFor(
        "!!document.querySelector('input[aria-label=\"Enable Pi\"]:checked')"
      );
      await click("Connect");
      await waitFor(
        "document.body.innerText.includes('Everyone’s connected.')"
      );
      await chooseHistory();
      await chooseMemoryModel();
      await click("Save and continue");
      await waitFor("document.body.innerText.includes('You’re all set.')");
    };
    await window.loadFile(page, {
      // A clean Koed home can still use an existing Electron profile.
      query: {
        onboarding: "1",
        full: "1",
        scene: "ready",
        outcome: "success",
        existingProfile: "1"
      }
    });
    await reachSetupCompletion();
    await evaluate("window.onboardingValidation.failCompletionWrites=1");
    await click("Let’s go");
    await waitFor("document.body.innerText.includes('Profile save failed')");
    assert.equal(
      await evaluate(
        "window.onboardingValidation.profile().onboarding.homeTour"
      ),
      "dismissed"
    );
    assert.equal(
      await evaluate("localStorage.getItem('onboarding-backend-complete')"),
      null
    );
    await click("Let’s go");
    await waitFor(
      "!!document.querySelector('.v1-app') && !document.querySelector('.lp-workspace')"
    );
    assert.equal(
      await evaluate(
        "window.onboardingValidation.profile().onboarding.completed"
      ),
      true
    );
    assert.equal(
      await evaluate("window.onboardingValidation.profile().onboarding.draft"),
      undefined
    );
    const savedLook = await evaluate(
      "window.onboardingValidation.profile().agentLook"
    );
    assert.equal(
      await evaluate(
        "window.onboardingValidation.profile().onboarding.homeTour"
      ),
      "pending",
      "finishing first-run setup makes the Home tour available"
    );
    const reloaded = once(window.webContents, "did-finish-load");
    window.reload();
    await reloaded;
    await waitFor(
      `!!document.querySelector('.v1-home-onboarding[data-phase="ready"]')`
    );
    await click("Start tour");
    await waitFor("!!document.querySelector('[data-home-tour=\"1\"]')");
    await click("Next");
    await waitFor("!!document.querySelector('[data-home-tour=\"2\"]')");
    await click("Skip tour");
    await waitFor(
      "window.onboardingValidation.profile().onboarding.homeTour === 'dismissed'"
    );
    await evaluate(
      "document.querySelector('button[aria-label=\"Settings\"]').click()"
    );
    await waitFor("document.body.innerText.includes('Settings')");
    await waitFor("document.body.innerText.includes('Run setup again')");
    await click("Run setup again");
    await waitFor("document.body.innerText.includes('Your Koed is ready.')");
    assert.equal(
      await evaluate("window.onboardingValidation.profile().agentLook"),
      savedLook
    );
    await capture("full-app-restarted-setup");
    await reachSetupCompletion();
    await click("Let’s go");
    await waitFor(
      `!!document.querySelector('.v1-home-onboarding[data-phase="ready"]')`
    );
    assert.equal(
      await evaluate(
        "window.onboardingValidation.profile().onboarding.homeTour"
      ),
      "pending-replay"
    );
    await click("skip tour");
    await waitFor(
      "window.onboardingValidation.profile().onboarding.homeTour === 'dismissed' && !document.querySelector('.v1-home-onboarding')"
    );
    assert.equal(
      await evaluate("!!document.querySelector('[data-home-tour]')"),
      false
    );
    // Emulate the accessibility preference through Chromium's supported protocol.
    window.webContents.debugger.attach("1.3");
    await window.webContents.debugger.sendCommand(
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }
    );
    await load("running", "dark", "success");
    assert.equal(
      await evaluate(
        "getComputedStyle(document.querySelector('[data-slot=progress-indicator]')).transitionDuration"
      ),
      "0s"
    );
    await load("ready", "dark", "success");
    await capture("desktop-dark-reduced-motion");
    assert.equal(
      await evaluate(
        "getComputedStyle(document.querySelector('.lp-scrolling-message')).animationName"
      ),
      "none"
    );
    // Keyboard activation follows the visible tab order from the first control.
    await evaluate("document.querySelector('.lp-kin-button').focus()");
    for (let i = 0; i < 1; i++) {
      window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Tab" });
      window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Tab" });
    }
    await waitFor("document.activeElement?.textContent.trim()==='Next'");
    window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
    window.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
    window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
    await waitFor(
      "document.activeElement?.textContent.trim()==='Choose your AI Clients.'"
    );
    await waitFor(
      "!!document.querySelector('input[aria-label=\"Enable Pi\"]:checked')"
    );
    key("Tab");
    await waitFor(
      "document.activeElement?.matches('[data-provider=codex] input')"
    );
    key("Space");
    await waitFor(
      "!document.querySelector('[data-provider=codex] input').checked"
    );
    key("Space");
    await waitFor(
      "document.querySelector('[data-provider=codex] input').checked"
    );
    const checkedClients = await evaluate(
      "document.querySelectorAll('.lp-client-card input:enabled').length"
    );
    // From the first client, tab through the remaining clients and Scan again.
    for (let i = 0; i < checkedClients + 1; i++) key("Tab");
    await waitFor("document.activeElement?.textContent.trim()==='Connect'");
    key("Return");
    await waitFor("document.body.innerText.includes('Everyone’s connected.')");
    await waitFor("document.activeElement?.tagName==='H1'");
    key("Tab");
    key("Tab");
    await waitFor("document.activeElement?.textContent.trim()==='Continue'");
    key("Return");
    await waitFor(
      "document.activeElement?.textContent.trim()==='What can Koed remember?'"
    );
    key("Tab");
    await waitFor("document.activeElement?.matches('input[type=radio]')");
    key("Space");
    await waitFor("!!document.querySelector('input[type=radio]:checked')");
    key("Tab");
    key("Tab");
    await waitFor(
      "document.activeElement?.textContent.trim()==='Import history'"
    );
    key("Return");
    await chooseMemoryModel();
    for (let i = 0; i < 4; i++) key("Tab");
    await waitFor(
      "document.activeElement?.textContent.trim()==='Save and continue'"
    );
    key("Return");
    await waitFor(
      "document.activeElement?.textContent.trim()==='You’re all set.'"
    );
    await capture("desktop-dark-reduced-motion-complete");
    assert.equal(
      await evaluate(
        "document.querySelector('.lp-celebration canvas').getContext('2d').getImageData(0,0,1,1).data[3]"
      ),
      0
    );
    key("Tab");
    await waitFor("document.activeElement?.textContent.trim()==='Let’s go'");
    key("Return");
    await waitFor(
      "window.onboardingValidation.complete && !!document.querySelector('.v1-app')"
    );
    await window.webContents.debugger.sendCommand(
      "Emulation.setEmulatedMedia",
      { features: [] }
    );
    window.webContents.debugger.detach();
    assert.deepEqual(errors, []);
    await writeFile(
      join(scratch, "report.json"),
      JSON.stringify(
        {
          checkedAt: new Date().toISOString(),
          engine: kinState,
          sizes: [
            [1280, 720],
            [960, 640]
          ],
          themes: ["light", "dark"],
          scenarios: [
            "ready",
            "clients",
            "history",
            "partial",
            "retry",
            "memory-model",
            "complete",
            "finish",
            "setup-error",
            "long-client-details-scroll",
            "long-setup-error-scroll",
            "running",
            "full-failure",
            "consent",
            "theme",
            "webgl-fallback",
            "full-app-profile-save-retry",
            "relaunch",
            "settings-restart",
            "sidebar-tour-replay",
            "keyboard",
            "drag-spin",
            "reduced-motion"
          ],
          rendererErrors: errors
        },
        null,
        2
      ) + "\n"
    );
    console.log("Onboarding Electron checks passed. Evidence:", scratch);
  } finally {
    window.destroy();
    app.quit();
  }
};
void run().catch((error) => {
  console.error(error);
  app.exit(1);
});
