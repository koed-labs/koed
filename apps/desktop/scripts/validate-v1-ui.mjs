import assert from "node:assert/strict";
import { app, BrowserWindow } from "electron";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import { join } from "node:path";
import console from "node:console";
import { setTimeout } from "node:timers";
import { validateSidebarTour } from "./validate-sidebar-tour.mjs";
const run = async () => {
  const scratch = fileURLToPath(
    new URL("../../../scratch/v1-ui-validation/", import.meta.url)
  );
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(join(scratch, "profile-"));
  app.setPath("userData", profile);
  await app.whenReady();
  const window = new BrowserWindow({
    width: 1440,
    height: 1000,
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
  const paint = () =>
    evaluate(
      "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))"
    );
  const click = async (selector, label) => {
    const clicked = await evaluate(`(() => {
      const button = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find((candidate) => candidate.textContent.includes(${JSON.stringify(label)}));
      button?.click();
      return !!button;
    })()`);
    assert.ok(clicked, `${label} is present in ${selector}`);
    await paint();
  };
  const capture = async (name) => {
    await paint();
    await writeFile(
      join(scratch, name + ".png"),
      (await window.webContents.capturePage()).toPNG()
    );
  };
  try {
    await window.loadFile(page);
    await evaluate("document.fonts.ready");
    await paint();
    assert.equal(
      await evaluate("document.querySelectorAll('.v1-navigation').length"),
      1
    );
    assert.equal(
      await evaluate("document.documentElement.scrollWidth>innerWidth"),
      false
    );
    await capture("home-light");
    await evaluate("document.querySelector('.v1-mode-button').click()");
    await paint();
    assert.ok(
      await evaluate("document.body.innerText.includes('Example model')")
    );
    await capture("model-picker-light");
    await evaluate(
      "document.documentElement.classList.remove('light');document.documentElement.classList.add('dark')"
    );
    await capture("model-picker-dark");
    await window.loadFile(page, { query: { sidebar: "1" } });
    await paint();
    assert.equal(
      await evaluate("!!document.querySelector('.v1-nav-projects')"),
      true
    );
    assert.equal(
      await evaluate("!!document.querySelector('.v1-nav-conversations')"),
      false
    );
    const sidebarColumns = (section) =>
      evaluate(`(() => {
      const disclosure = document.querySelector('.v1-nav-${section} :is(.v1-nav-project, .v1-nav-project-disclosure)[aria-expanded="true"]');
      const group = disclosure?.closest('.v1-pm-project-row')?.querySelector('.v1-nav-project');
      const conversation = group?.closest('li')?.querySelector('.v1-nav-conversation');
      if (!conversation) return null;
      const center = (element) => {
        const { left, width } = element.getBoundingClientRect();
        return left + width / 2;
      };
      return {
        icon: center(group.querySelector('.v1-nav-group-icon').firstElementChild),
        title: group.lastElementChild.getBoundingClientRect().left,
        conversationIcon: center(conversation.querySelector('.v1-nav-client-mark svg')),
        conversationTitle: conversation.querySelector('.v1-nav-copy').getBoundingClientRect().left
      };
    })()`);
    const projectColumns = await sidebarColumns("projects");
    assert.ok(projectColumns, "an expanded Project has a conversation");
    const assertScrollbar = async (selector) => {
      if (await evaluate("matchMedia('(forced-colors: active)').matches"))
        return;
      const scrollbar = await evaluate(`(() => {
        const list = document.querySelector(${JSON.stringify(selector)});
        const thumb = getComputedStyle(list, "::-webkit-scrollbar-thumb");
        return {
          mode: getComputedStyle(list).scrollbarWidth,
          width: getComputedStyle(list, "::-webkit-scrollbar").width,
          height: getComputedStyle(list, "::-webkit-scrollbar").height,
          border: thumb.borderLeftWidth,
          minHeight: thumb.minHeight
        };
      })()`);
      assert.deepEqual(
        scrollbar,
        {
          mode: "auto",
          width: "10px",
          height: "10px",
          border: "3px",
          minHeight: "32px"
        },
        `${selector} uses the shared scrollbar style`
      );
    };
    await assertScrollbar(".v1-nav-projects");
    await assertScrollbar(".v1-nav-anchors");
    const sectionSizes = () =>
      evaluate(`(() => {
        const rect = name => document.querySelector(".v1-nav-" + name).getBoundingClientRect();
        const divider = rect("divider");
        return {
          projects: rect("projects").height, anchors: rect("anchors").height,
          total: rect("scroll").height - divider.height,
          x: Math.round(divider.x + divider.width / 2), y: Math.round(divider.y + divider.height / 2)
        };
      })()`);
    const initial = await sectionSizes();
    assert.ok(Math.abs(initial.projects - initial.total / 2) < 1);
    assert.ok(Math.abs(initial.anchors - initial.projects) < 1);
    const moveDivider = async (type, y, clickCount = 1) => {
      window.webContents.sendInputEvent({
        type,
        x: initial.x,
        y,
        button: "left",
        clickCount,
        modifiers: type === "mouseMove" ? ["leftButtonDown"] : []
      });
      await paint();
    };
    await moveDivider("mouseDown", initial.y);
    await moveDivider("mouseMove", initial.y + 80);
    await moveDivider("mouseUp", initial.y + 80);
    const resized = await sectionSizes();
    assert.ok(Math.abs(resized.projects - initial.projects - 80) < 1);
    await window.loadFile(page, { query: { sidebar: "1" } });
    await paint();
    assert.equal((await sectionSizes()).projects, resized.projects);
    const ratio = resized.projects / resized.total;
    window.setContentSize(1440, 720);
    await paint();
    const shorter = await sectionSizes();
    assert.ok(shorter.total < resized.total);
    assert.ok(Math.abs(shorter.projects - shorter.total * ratio) < 1);
    await click(".v1-nav-anchors .v1-nav-heading-toggle", "Anchors");
    const collapsed = await sectionSizes();
    assert.equal(collapsed.anchors, 42);
    assert.equal(collapsed.projects, collapsed.total - collapsed.anchors);
    assert.equal(
      await evaluate(`document.querySelector(".v1-nav-scroll").getBoundingClientRect().bottom -
        document.querySelector(".v1-nav-anchors .v1-nav-section-heading").getBoundingClientRect().bottom`),
      10
    );
    await capture("sidebar-anchors-collapsed");
    await click(".v1-nav-projects-disclosure", "");
    const bothCollapsed = await sectionSizes();
    assert.equal(bothCollapsed.projects, 32);
    await moveDivider("mouseDown", bothCollapsed.y);
    await moveDivider("mouseMove", bothCollapsed.y + 80);
    await moveDivider("mouseUp", bothCollapsed.y + 80);
    assert.deepEqual(await sectionSizes(), bothCollapsed);
    await click(".v1-nav-anchors .v1-nav-heading-toggle", "Anchors");
    assert.equal((await sectionSizes()).anchors, collapsed.total - 32);
    await click(".v1-nav-projects-disclosure", "");
    assert.equal((await sectionSizes()).projects, shorter.projects);
    await click(".v1-nav-projects-disclosure", "");
    const projectsCollapsed = await sectionSizes();
    await moveDivider("mouseDown", projectsCollapsed.y);
    await moveDivider("mouseMove", projectsCollapsed.y + 120);
    assert.ok(Math.abs((await sectionSizes()).projects - 152) < 1);
    await moveDivider("mouseUp", projectsCollapsed.y + 120);
    assert.ok(Math.abs((await sectionSizes()).projects - 152) < 1);
    await click(".v1-nav-anchors .v1-nav-heading-toggle", "Anchors");
    await moveDivider("mouseDown", collapsed.y);
    await moveDivider("mouseMove", collapsed.y - 120);
    assert.ok(
      Math.abs((await sectionSizes()).anchors - collapsed.anchors - 120) < 1
    );
    await moveDivider("mouseUp", collapsed.y - 120);
    const reopened = await sectionSizes();
    assert.ok(Math.abs(reopened.anchors - collapsed.anchors - 120) < 1);
    await moveDivider("mouseDown", reopened.y, 2);
    await moveDivider("mouseUp", reopened.y, 2);
    assert.ok(
      Math.abs((await sectionSizes()).projects - shorter.total / 2) < 1
    );
    window.setContentSize(1440, 1000);
    await paint();
    await click(".v1-nav-anchors .v1-nav-project", "No anchor");
    const anchorColumns = await sidebarColumns("anchors");
    assert.deepEqual(
      anchorColumns,
      projectColumns,
      "Projects and Anchors share icon and title columns"
    );
    assert.equal(
      anchorColumns.conversationIcon,
      anchorColumns.icon,
      "conversation icons align with their parent icons"
    );
    assert.equal(
      anchorColumns.conversationTitle,
      anchorColumns.title,
      "conversation titles align with their parent titles"
    );
    await click(".v1-nav-anchors .v1-nav-load-more", "Load More");
    await click(".v1-nav-anchors .v1-nav-conversation", "The second notebook");
    assert.equal(
      await evaluate(`document.querySelector('.v1-nav-anchors [aria-current="page"]')
      ?.textContent.includes('The second notebook')`),
      true
    );
    await paint();
    assert.ok(
      await evaluate(`(() => {
        const code = document.querySelector('.v1-conversation-message.is-user pre');
        if (!code) return false;
        const bubble = code.closest('[data-slot="bubble"]').getBoundingClientRect();
        const column = code.closest('[data-slot="message-content"]').getBoundingClientRect();
        code.scrollLeft = code.scrollWidth;
        return bubble.left >= column.left - 1 && bubble.right <= column.right + 1 && code.scrollLeft > 0;
      })()`),
      "Wide code scrolls inside the user message without pushing the bubble outside its column"
    );
    await assertScrollbar(".v1-conversation-scroll");
    await assertScrollbar(".v1-conversation-message.is-user pre");
    // Hovering a tracked row swaps its live marker for the Actions button in
    // the same place, as a row's time does.
    await window.loadFile(page, { query: { sidebar: "1", kin: "1" } });
    await paint();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (
        await evaluate(
          "!!document.querySelector('.v1-nav-projects .fk-row-live')"
        )
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const hoverState = async () =>
      evaluate(`(() => {
        const marker = document.querySelector('.v1-nav-projects .fk-row-live');
        const wrap = marker.closest('.v1-nav-conversation-wrap');
        const menu = wrap.querySelector('.v1-pm-row-menu');
        const m = marker.getBoundingClientRect();
        const b = menu.getBoundingClientRect();
        const row = wrap.getBoundingClientRect();
        return {
          marker: getComputedStyle(marker).visibility,
          menu: getComputedStyle(menu).opacity,
          sameSpot: Math.abs((m.left + m.right) / 2 - (b.left + b.right) / 2) < 16,
          x: Math.round(row.left + row.width / 3),
          y: Math.round(row.top + row.height / 2)
        };
      })()`);
    const resting = await hoverState();
    assert.equal(resting.marker, "visible", "marker shows at rest");
    assert.equal(resting.menu, "0", "Actions hidden at rest");
    assert.ok(resting.sameSpot, "marker sits where the Actions button appears");
    window.webContents.sendInputEvent({
      type: "mouseMove",
      x: resting.x,
      y: resting.y
    });
    await paint();
    const hovered = await hoverState();
    assert.equal(hovered.marker, "hidden", "marker gives way on hover");
    assert.equal(hovered.menu, "1", "Actions show on hover");
    await capture("kin-row-hover");
    window.webContents.sendInputEvent({ type: "mouseMove", x: 1400, y: 900 });
    await paint();

    // A Kin row's panel in the modal sidebar must take real pointer clicks:
    // click Summarize at its screen position, without scrolling it into view.
    // 640 CSS px wide matches a 960px window at 150% zoom.
    window.setContentSize(640, 640);
    await window.loadFile(page, { query: { sidebar: "1", kin: "1" } });
    await paint();
    const pointerClick = async (selector) => {
      const box = await evaluate(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element) return null;
        const { left, top, width, height } = element.getBoundingClientRect();
        const x = Math.round(left + width / 2);
        const y = Math.round(top + height / 2);
        const hit = document.elementFromPoint(x, y);
        return { x, y, hits: !!hit && (hit === element || element.contains(hit)) };
      })()`);
      assert.ok(box, `${selector} is rendered`);
      assert.ok(
        box.hits,
        `${selector} is the topmost element at its centre: ${JSON.stringify(box)}`
      );
      for (const type of ["mouseDown", "mouseUp"])
        window.webContents.sendInputEvent({
          type,
          x: box.x,
          y: box.y,
          button: "left",
          clickCount: 1
        });
      await paint();
    };
    await pointerClick('button[aria-label="Open navigation"]');
    const waitFor = async (code, label) => {
      for (let attempt = 0; attempt < 50; attempt++) {
        if (await evaluate(code)) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.fail(`timed out waiting for ${label}`);
    };
    await waitFor(
      `!!document.querySelector('[data-mobile="true"] .fk-row-live')`,
      "the Kin marker in the modal sidebar"
    );
    // Open the panel the way a pointer user does: the row's Actions menu,
    // then Show captured context.
    await evaluate(`document
      .querySelector('[data-mobile="true"] .v1-nav-conversation-wrap[data-live] .v1-pm-row-menu')
      .setAttribute('data-validation-actions', '')`);
    await pointerClick("[data-validation-actions]");
    await waitFor(
      `[...document.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent.includes('Show captured context'))`,
      "Show captured context in the row's Actions"
    );
    await evaluate(`[...document.querySelectorAll('[role="menuitem"]')]
      .find((item) => item.textContent.includes('Show captured context'))
      .setAttribute('data-validation-show', '')`);
    await pointerClick("[data-validation-show]");
    await waitFor(
      `[...document.querySelectorAll('[data-mobile="true"] [data-fk-placement="anchored"] button')].some((b) => b.textContent.includes('Summarize conversation'))`,
      "the Summarize button inside the modal sidebar"
    );
    await evaluate(`(() => {
      const button = [...document.querySelectorAll('[data-fk-placement="anchored"] button')]
        .find((b) => b.textContent.includes('Summarize conversation'));
      button.setAttribute('data-validation-summarize', '');
    })()`);
    await capture("kin-panel-modal-sidebar");
    await pointerClick("[data-validation-summarize]");
    assert.equal(
      await evaluate("window.__kinSummaryRequests ?? 0"),
      1,
      "a pointer click on Summarize starts one summary"
    );
    window.setContentSize(1440, 1000);
    await window.loadFile(page, { query: { projects: "1" } });
    await waitFor(
      `!!document.querySelector('button[aria-label="Settings"]')`,
      "Settings"
    );
    await waitFor(
      "!!document.querySelector('.v1-home-today strong')",
      "the Today footer"
    );
    const checkHomeFooter = async () => {
      await paint();
      const offsets = await evaluate(`(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const centre = box => box.top + box.height / 2;
        const history = rect('.sidebar-history');
        const footer = rect('.v1-home-inspector');
        const home = document.querySelector('.v1-home');
        const bounds = home.getBoundingClientRect();
        const stage = rect('.v1-home-stage');
        return [
          stage.top - bounds.top + home.scrollTop,
          stage.left - bounds.left,
          bounds.left + home.clientWidth - stage.right,
          innerHeight - footer.bottom,
          innerHeight - history.top - 65,
          innerHeight - rect('.history-trigger').bottom - 9,
          history.top - footer.top,
          history.bottom - footer.bottom,
          centre(rect('.history-copy')) - centre(rect('.v1-home-today'))
        ];
      })()`);
      assert.ok(
        offsets.every((offset) => Math.abs(offset) < 1),
        `Home should fill the pane, with History and Today aligned 65px from the bottom and 9px below the History button (offsets ${offsets})`
      );
    };
    await checkHomeFooter();
    window.setContentSize(960, 640);
    await checkHomeFooter();
    await evaluate(`(() => {
      const home = document.querySelector('.v1-home');
      home.scrollTop = home.scrollHeight;
    })()`);
    await checkHomeFooter();
    await click(".v1-home-kin", "");
    assert.ok(
      await evaluate(`(() => {
        const footer = document.querySelector('.v1-home-inspector');
        return !!footer.querySelector('.v1-home-overview-copy') &&
          footer.scrollHeight === footer.clientHeight;
      })()`),
      "The selected Project should fit in the narrow Home footer without scrolling"
    );
    await click('.v1-home-keycap[data-client="codex"]', "");
    await pointerClick('.v1-home-overview [aria-label="Connect Codex"]');
    await waitFor(
      `document.querySelector('.v1-settings-confirm')?.textContent.includes('Connect Codex?')`,
      "the Codex connection confirmation in Settings"
    );
    await click(".v1-settings-confirm button", "Cancel");
    await waitFor(
      `document.activeElement === document.querySelector('.client-row[data-client="codex"] [data-connection-action="Connect"]')`,
      "focus back on the Codex row action"
    );
    await click('button[aria-label="Close settings"]', "");
    await waitFor(
      `document.activeElement === document.querySelector('.v1-home-overview button')`,
      "focus back on the Home footer"
    );
    window.setContentSize(1440, 1000);
    await paint();
    await click('button[aria-label="Recall activity"]', "");
    await waitFor(
      "!!document.querySelector('.recall-page-footer')",
      "the Recall activity footer"
    );
    assert.ok(
      await evaluate(`(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const divider = rect('.sidebar-history').top;
        return ['.recall-activity-card', '.recall-chart-card'].every(
          selector => Math.abs(rect(selector).bottom - divider) < 1
        );
      })()`),
      "Both Recall activity cards should end at the History divider"
    );
    // The validation profile starts with no clients. Give History a list to scroll.
    await evaluate(`(() => {
      const api = window.koedDesktop;
      const invoke = api.invoke;
      api.invoke = async (command, args) => {
        const result = await invoke(command, args);
        if (command === "status") result.codex = { state: "healthy", configured: true };
        return result;
      };
    })()`);
    await click('button[aria-label="Settings"]', "");
    await assertScrollbar(".settings-scroll");
    await click("#v1-settings-tab-history", "History");
    await waitFor(
      "!!document.querySelector('.history-settings .choose')",
      "History clients"
    );
    await assertScrollbar(".history-settings .choose");
    await click("#v1-settings-tab-services", "Services");
    await click('[data-settings-page="performance"]', "Performance");
    await assertScrollbar(".performance-scroll");
    await validateSidebarTour({
      window,
      page,
      evaluate,
      waitFor,
      paint,
      click,
      pointerClick,
      capture
    });
    await window.loadFile(page, { query: { onboarding: "1" } });
    await paint();
    assert.ok(await evaluate("!!document.querySelector('.lp-workspace')"));
    assert.equal(
      await evaluate(
        "(()=>{const b=document.querySelector('.lp-primary-button');return getComputedStyle(b).color!==getComputedStyle(b).backgroundColor;})()"
      ),
      true
    );
    await capture("onboarding-ready");
    assert.deepEqual(errors, []);
    console.log("V1 Electron presentation checks passed; captures:", scratch);
  } finally {
    // Chromium can still write caches until process exit. Keep this isolated
    // scratch profile for inspection; deleting it here races those writes.
    window.destroy();
    app.quit();
  }
};
void run().catch((error) => {
  console.error(error);
  app.exit(1);
});
