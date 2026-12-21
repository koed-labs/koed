// The source renderer and main controller share the real stopped-installation
// management instance here. Electron IPC and packaged builds are separate gates.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, dirname } from "node:path";
import { mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import process from "node:process";

const desktop = resolve(import.meta.dirname, "../../../apps/desktop");
const load = createRequire(resolve(desktop, "package.json"));
function loadComponents() {
  const home = realpathSync(process.env.HOME);
  assert.equal(dirname(home), realpathSync(resolve(desktop, "../../scratch")));
  assert.match(home, /\/mlx-host-[a-zA-Z0-9]{6}$/);
  const output = mkdtempSync(resolve(home, "review-"));
  symlinkSync(
    resolve(desktop, "node_modules"),
    resolve(output, "node_modules"),
    "dir"
  );
  const outfile = resolve(output, "components.mjs");
  load("esbuild").buildSync({
    stdin: {
      contents: `
        export { createAccelerationController } from "./src/koed-server/acceleration-controller.ts";
        export { HardwareStep } from "./src/renderer/v1/onboarding/HardwareStep.tsx";
        export { AccelerationSettings } from "./src/renderer/v1/AccelerationSettings.tsx";
        export { createElement } from "react";
        export { createRoot } from "react-dom/client";`,
      resolveDir: desktop
    },
    platform: "node",
    format: "esm",
    banner: {
      js: 'import {createRequire} from "node:module"; const require=createRequire(import.meta.url);'
    },
    bundle: true,
    jsx: "automatic",
    loader: { ".css": "empty", ".svg": "dataurl" },
    external: ["@koed-labs/server"],
    define: { "process.env.NODE_ENV": '"production"' },
    outfile
  });
  return import(pathToFileURL(outfile).href);
}

export async function switchFromRenderer(management, plan, onboarding) {
  const { Window } = load("happy-dom");
  const window = new Window();
  for (const key of [
    "window",
    "document",
    "HTMLElement",
    "Element",
    "DocumentFragment",
    "Node",
    "ResizeObserver",
    "MutationObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "CSS"
  ])
    globalThis[key] = window[key];
  const {
    createAccelerationController,
    HardwareStep,
    AccelerationSettings,
    createElement,
    createRoot
  } = await loadComponents();
  const target = plan.destination;
  const engine = target === "mlx-metal" ? "MLX" : "GGUF";
  const name = engine + " on " + (target === "gguf-cpu" ? "CPU" : "Metal");
  let installation;
  const unexpected = () =>
    assert.fail("Unexpected lifecycle action on a stopped installation");
  const controller = createAccelerationController({
    inspect: (refresh) => management.inspect(refresh),
    save: unexpected,
    install: unexpected,
    stop: unexpected,
    start: unexpected,
    exclusive: (action) => action(),
    observe: () => ({ state: "stopped", epoch: "stopped" }),
    explicitStopGeneration: () => 0,
    assertAvailable: () => {},
    previewSwitch: (target) => management.previewSwitch(target),
    async switchEmbedding(consent, expectedRevision, signal, progress) {
      assert.deepEqual(consent, { target, planId: plan.planId });
      assert(!installation);
      installation = await management.install(
        {
          mode: "switch-embedding",
          expectedRevision,
          confirmEmbeddingSwitch: consent
        },
        signal,
        progress
      );
      return installation;
    }
  });
  window.koedDesktop = { acceleration: controller };
  const container = window.document.createElement("div");
  window.document.body.appendChild(container);
  const root = createRoot(container);
  async function waitFor(find) {
    const until = Date.now() + 30000;
    do {
      const value = find();
      if (value) return value;
      await delay(50);
    } while (Date.now() < until);
    assert.fail("Missing switch control. " + container.textContent.slice(-500));
  }
  const button = (label) =>
    waitFor(() =>
      [...container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === label && !b.disabled
      )
    );
  const review = async () => {
    if (onboarding) {
      (
        await waitFor(() =>
          container.querySelector('input[value="' + target + '"]')
        )
      ).click();
      (await button("Review")).click();
    } else {
      (
        await waitFor(() => container.querySelector('[role="combobox"]'))
      ).click();
      (
        await waitFor(() =>
          [...container.querySelectorAll('[role="option"]')].find(
            (option) => option.textContent?.trim() === name
          )
        )
      ).click();
      (await button("Apply")).click();
    }
    const submit = await button("Switch to " + engine);
    assert(
      container.textContent.includes("You’ll keep all your stored memories.")
    );
    assert(!container.textContent.includes("verified source"));
    return submit;
  };
  try {
    root.render(
      onboarding
        ? createElement(HardwareStep, {
            onBack: unexpected,
            onChoice: () => {},
            onContinue: (choice) => controller.applyForSetup(choice)
          })
        : createElement(AccelerationSettings, {
            api: controller,
            teamCollaborationEnabled: false
          })
    );
    await review();
    (await button("Cancel")).click();
    assert(!installation);
    (await review()).click();
    await waitFor(() => controller.isRunning() || installation);
    const { operation } = await controller.wait();
    assert.equal(operation.state, "complete", operation.message);
    assert(installation);
    return installation;
  } finally {
    root.unmount();
    await window.happyDOM.close();
  }
}
