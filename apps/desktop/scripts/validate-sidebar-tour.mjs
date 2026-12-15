import assert from "node:assert/strict";

// Exercise real hit testing, pointer capture and portal layout on a populated Home.
export async function validateSidebarTour({
  window,
  page,
  evaluate,
  waitFor,
  paint,
  click,
  pointerClick,
  capture
}) {
  await window.loadFile(page, { query: { projects: "1", tour: "1" } });
  const point = async (selector) =>
    evaluate(`(() => {
      const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    })()`);
  const mouse = async (type, position) => {
    window.webContents.sendInputEvent({
      type,
      ...position,
      button: "left",
      ...(type === "mouseMove"
        ? { modifiers: ["leftButtonDown"] }
        : { clickCount: 1 })
    });
    await paint();
  };
  const separator = '[role="separator"][aria-orientation="vertical"]';
  const tour = "[data-home-tour]";
  const pauseInventory = () =>
    evaluate(`(() => {
    const api = window.koedDesktop.personalMemory;
    const listProjects = api.listProjects;
    const pending = new Promise((resolve) => {
      window.resumeTourInventory = () => {
        api.listProjects = listProjects;
        resolve();
      };
    });
    api.listProjects = async () => {
      await pending;
      return listProjects();
    };
  })()`);
  const fill = async (selector, value) => {
    await evaluate(`(() => {
      const field = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await paint();
  };
  const waitForStep = (step, description) =>
    waitFor(
      `!!document.querySelector('[data-home-tour="${step}"]')`,
      description
    );
  const checkCornerCard = async () =>
    assert.equal(
      await evaluate(`(() => {
      const card = document.querySelector('${tour}');
      const rect = card.getBoundingClientRect();
      return Math.abs(rect.left - 12) < 1 &&
        Math.abs(innerHeight - rect.bottom - 12) < 1 &&
        !card.querySelector('.v1-home-tour-arrow');
    })()`),
      true,
      "the card sits in the bottom left corner"
    );
  const startTour = async () => {
    await waitFor(
      `!!document.querySelector('.v1-home-onboarding[data-phase="ready"]')`,
      "the prompt to start or skip the tour"
    );
    assert.equal(await evaluate(`!!document.querySelector('${tour}')`), false);
    await click(".v1-home-onboarding-actions button", "Start tour");
    await waitForStep(1, "the introduction to conversation search");
    await checkActions(["Skip tour", "Next"]);
    await checkCornerCard();
    await click(`${tour} button`, "Next");
  };
  const checkActions = async (actions) =>
    assert.deepEqual(
      await evaluate(
        `[...document.querySelectorAll('${tour} button')].map(button => button.textContent.trim())`
      ),
      actions
    );
  const tourBack = `${tour} .v1-home-tour-actions > div > button:first-child`;
  const tourNext = `${tour} .v1-home-tour-actions > div > button:last-child`;
  const checkDialogTip = (side) =>
    waitFor(
      `(() => {
      const tip = document.querySelector('${tour}');
      const dialog = tip?.closest('[data-home-tour-dialog]');
      const button = tip?.querySelector('button');
      if (!dialog || !button) return false;
      const card = tip.getBoundingClientRect();
      const popup = dialog.getBoundingClientRect();
      dialog.removeAttribute('data-home-tour-dialog');
      const normal = dialog.getBoundingClientRect();
      dialog.setAttribute('data-home-tour-dialog', '');
      if (popup.x !== normal.x || popup.y !== normal.y ||
        popup.width !== normal.width || popup.height !== normal.height) return false;
      const action = button.getBoundingClientRect();
      const hit = document.elementFromPoint(action.left + action.width / 2, action.top + action.height / 2);
      const aligned = '${side}' === 'right' ? Math.abs(card.left - popup.right - 12) < 2 :
        Math.abs(card.left - 12) < 2 && Math.abs(innerHeight - card.bottom - 12) < 2;
      return aligned && card.right <= innerWidth && card.bottom <= innerHeight && button.contains(hit);
    })()`,
      `the clickable ${side} tip without moving or resizing the dialog`
    );
  const tipAligned = (side, section = "anchors") => `(() => {
    const tip = document.querySelector('${tour}');
    const arrow = tip?.querySelector('.v1-home-tour-arrow[data-side="${side}"]');
    const highlight = document.querySelector('[data-home-tour-highlight]') ??
      document.querySelector('[data-home-tour-target="${section}"]');
    if (!arrow || !highlight || getComputedStyle(arrow).visibility !== 'visible') return false;
    const card = tip.getBoundingClientRect();
    const pointer = arrow.getBoundingClientRect();
    const target = highlight.getBoundingClientRect();
    const near = (a, b) => Math.abs(a - b) <= 2;
    if ('${side}' === 'bottom') {
      return near(card.top - target.bottom, 12) &&
        near(pointer.top + pointer.height / 2, card.top) &&
        near(pointer.left + pointer.width / 2, target.left + target.width / 2);
    }
    const anchor = ['recall','history-details'].includes(highlight.dataset.homeTourTarget) || highlight.closest('.v1-nav-rail') ? target :
      document.querySelector('.v1-navigation-sidebar').getBoundingClientRect();
    return near(card.left - anchor.right, 20) &&
      near(pointer.left + pointer.width / 2, card.left) &&
      near(pointer.top + pointer.height / 2, target.top + target.height / 2);
  })()`;
  const width = () =>
    evaluate(
      "document.querySelector('.v1-navigation-sidebar').getBoundingClientRect().width"
    );
  const buttonStyles = new Map();
  const checkButtonStyles = async () => {
    window.webContents.sendInputEvent({ type: "mouseMove", x: 2, y: 2 });
    await paint();
    const buttons =
      await evaluate(`[...document.querySelectorAll('${tour} .v1-home-tour-actions button')].map(button => {
      const { fontFamily, fontSize, fontWeight, lineHeight, paddingInlineStart,
        paddingInlineEnd, color, backgroundColor, borderColor, borderRadius } = getComputedStyle(button);
      return { label: button.textContent.trim(), styles: { fontFamily, fontSize, fontWeight,
        lineHeight, paddingInlineStart, paddingInlineEnd, color, backgroundColor, borderColor,
        borderRadius, height: button.getBoundingClientRect().height } };
    })`);
    assert.ok(buttons.length >= 2, "the tour shows navigation buttons");
    for (const { label, styles } of buttons) {
      const { fontFamily, fontSize, fontWeight, height } = styles;
      assert.match(fontFamily, /^Geist\b/);
      assert.equal(fontSize, "12px");
      assert.equal(fontWeight, "500");
      assert.ok(height >= 28, "the button has room around its text");
      const variant = ["Next", "Finish", "Save and continue"].includes(label)
        ? "primary"
        : "ghost";
      if (buttonStyles.has(variant))
        assert.deepEqual(
          styles,
          buttonStyles.get(variant),
          `${label} matches its tour button style`
        );
      else buttonStyles.set(variant, styles);
    }
  };
  await waitFor(
    `!!document.querySelector('${separator}')`,
    "the sidebar divider"
  );
  await startTour();
  await waitFor(tipAligned("right"), "the tip and arrow beside the sidebar");
  const initialWidth = await width();
  const start = await point(separator);
  const end = { x: start.x + 88, y: start.y };
  await mouse("mouseDown", start);
  await mouse("mouseMove", end);
  await waitFor(tipAligned("right"), "the aligned tip while resizing");
  await mouse("mouseUp", end);
  assert.equal(await width(), initialWidth + 88);
  await pointerClick('[aria-label="Toggle sidebar"]');
  await waitFor(tipAligned("bottom"), "the tip beneath the navigation toggle");
  await pointerClick('[aria-label="Toggle sidebar"]');
  assert.equal(await width(), initialWidth + 88);
  await waitFor(tipAligned("right"), "the aligned tip after reopening");

  await waitFor(
    `document.querySelector('${tour}')?.textContent.includes('Find your conversations')`,
    "the Anchors tip"
  );
  assert.equal(
    await evaluate(
      "document.querySelector('[data-home-tour-target=anchors]').hasAttribute('data-home-tour-highlight')"
    ),
    false,
    "the Anchors tip has no outline"
  );
  await checkButtonStyles();
  await capture("sidebar-tour-anchors");
  assert.equal(
    await evaluate(
      `document.querySelector('${tour}').getBoundingClientRect().left >= document.querySelector('${separator}').getBoundingClientRect().right`
    ),
    true,
    "the Anchors tip leaves the divider accessible"
  );
  await click(`${tour} button`, "Next");
  await waitForStep(3, "the Manage Projects step");
  assert.equal(
    await evaluate(`!!document.querySelector('[data-home-tour-highlight]')`),
    false
  );
  await waitFor(
    tipAligned("right", "projects"),
    "the tip pointing to the Projects section"
  );
  await checkActions(["Skip tour", "Back", "Next"]);
  await capture("sidebar-tour-manage-projects");
  await pointerClick('[aria-label="Toggle sidebar"]');
  await waitFor(
    tipAligned("bottom", "navigation"),
    "the Projects tip with the sidebar closed"
  );
  assert.equal(
    await evaluate(`!!document.querySelector('[data-home-tour-highlight]')`),
    false
  );
  await pointerClick('[aria-label="Toggle sidebar"]');
  await waitFor(
    tipAligned("right", "projects"),
    "the Projects tip after reopening the sidebar"
  );
  await click(`${tour} button`, "Next");
  await waitForStep(4, "the Create Project step");
  await waitFor(tipAligned("right"), "the aligned Create Project tip");
  await checkActions(["Skip tour", "Back"]);
  const createProject = '[aria-label="Create Project"]';
  await pointerClick(createProject);
  await waitForStep(5, "the tip for the Create Project dialog");
  await checkActions(["Skip tour", "Back"]);
  await checkDialogTip("corner");
  await checkButtonStyles();
  const focusTrail = [];
  for (let count = 0; count < 6; count++) {
    const focus = await evaluate(
      "document.activeElement?.id || document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent?.trim().slice(0, 40)"
    );
    focusTrail.push(focus);
    if (focus === "Back") break;
    window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Tab" });
    window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Tab" });
    await paint();
  }
  assert.equal(
    await evaluate(
      `document.activeElement === document.querySelector('${tourBack}')`
    ),
    true,
    `the floating Back button is in the dialog's tab order (${focusTrail.join(", ")})`
  );
  await capture("sidebar-tour-create-project");
  window.setContentSize(740, 720);
  await waitFor("innerWidth === 740", "the narrow window width");
  await checkDialogTip("corner");
  await pointerClick(tourBack);
  await waitForStep(
    4,
    "Back closes Create Project and returns to the plus button"
  );
  assert.equal(
    await evaluate("!!document.querySelector('#v1-pm-create-name')"),
    false
  );
  window.setContentSize(1440, 1000);
  await waitFor(
    tipAligned("right"),
    "the Create Project tip beside the expanded sidebar"
  );
  await pointerClick(createProject);
  await waitForStep(5, "the reopened Project name step");
  await waitFor(
    "document.activeElement?.id === 'v1-pm-create-name'",
    "the Project name field"
  );
  await window.webContents.insertText("Sidebar tour example");
  await pauseInventory();
  await pointerClick('form button[type="submit"]');
  await waitForStep(
    6,
    "the new Project's settings while inventory is still loading"
  );
  await checkActions(["Skip tour", "Back"]);
  await checkDialogTip("right");
  const projectPicker = '[aria-label="Select Project"]';
  const selectedOption = '[data-slot="select-item"][data-selected]';
  const projectChoiceAligned = (selector) => `(() => {
    const row = document.querySelector(${JSON.stringify(selector)});
    const kin = row?.querySelector('.v1-pixelkin');
    const label = row?.querySelector('.v1-pm-select-label');
    if (!kin || !label) return false;
    const center = (element) => {
      const { top, height } = element.getBoundingClientRect();
      return top + height / 2;
    };
    return Math.abs(center(kin) - center(row)) <= 1 &&
      Math.abs(center(label) - center(row)) <= 1;
  })()`;
  await waitFor(
    projectChoiceAligned(projectPicker),
    "the centered Project picker"
  );
  await pointerClick(projectPicker);
  await waitFor(
    projectChoiceAligned(selectedOption),
    "the centered Project option"
  );
  await pointerClick(selectedOption);
  await pointerClick(tourBack);
  await waitForStep(5, "Back returns to the saved Project name");
  assert.equal(
    await evaluate("document.querySelector('#v1-pm-create-name').value"),
    "Sidebar tour example"
  );
  await pointerClick('form button[type="submit"]');
  await waitForStep(6, "settings reopen for the same Project");
  await checkDialogTip("right");
  await checkButtonStyles();
  assert.equal(
    await evaluate(
      "window.koedDesktop.personalMemory.listNamedProjects().then(items => items.filter(p => p.name === 'Sidebar tour example').length)"
    ),
    1
  );
  const conversations = ".v1-pm-settings-nav button[data-home-tour-highlight]";
  assert.match(
    await evaluate(`document.querySelector('${conversations}').textContent`),
    /Conversations/
  );
  await capture("sidebar-tour-project-settings");
  await evaluate("window.resumeTourInventory()");
  const projectName = "Sidebar tour custom example";
  await fill("#v1-pm-project-name", projectName);
  await click(".v1-pm-settings-footer button", "Save changes");
  await waitFor(
    `document.querySelector('#v1-pm-project-name')?.value === ${JSON.stringify(projectName)} &&
      document.querySelector('.v1-pm-settings-footer button:last-child')?.disabled`,
    "saved customization with Project Settings still open"
  );
  await waitForStep(6, "saving a customization keeps the Settings step");
  await click(".v1-pm-settings-nav button", "Kin");
  await click(".v1-pm-kin-catalogue button", "Classic bowler hat");
  await click(".v1-pm-settings-footer button", "Save changes");
  await waitFor(
    `!!document.querySelector('[aria-label="Remove Classic bowler hat"]') &&
      document.querySelector('.v1-pm-settings-footer button:last-child')?.disabled`,
    "the saved hat with the Kin tab still open"
  );
  await waitForStep(6, "saving a hat keeps the Settings step");
  await pointerClick(conversations);
  await waitForStep(7, "the Add Anchor tip on Conversations");
  await waitFor(
    "document.querySelector('button[data-home-tour-highlight]')?.textContent.includes('Add Anchor')",
    "the highlighted Add Anchor button"
  );
  await checkActions(["Skip tour", "Back", "Next"]);
  window.setContentSize(960, 720);
  await waitFor("innerWidth === 960", "the minimum desktop width");
  await checkDialogTip("corner");
  await checkButtonStyles();
  assert.match(
    await evaluate(
      "document.querySelector('button[data-home-tour-highlight]').textContent"
    ),
    /Add Anchor/
  );
  await capture("sidebar-tour-add-anchor");
  await pointerClick(tourBack);
  await waitForStep(6, "Back returns to the Project settings sidebar step");
  await pointerClick(conversations);
  await waitForStep(7, "the Add Anchor step returns");
  await checkDialogTip("corner");
  window.setContentSize(1440, 1000);
  await waitFor("innerWidth >= 1400", "the restored window width");
  await checkDialogTip("right");
  await checkButtonStyles();
  const addAnchor = "button[data-home-tour-highlight]";
  await pointerClick(addAnchor);
  await click('.v1-pm-rule-menu [role="menuitem"]', "koed-voice");
  await checkActions(["Skip tour", "Back", "Save and continue"]);
  await checkButtonStyles();
  await pointerClick(tourNext);
  await waitForStep(
    8,
    "Save and continue closes Settings and opens the drag step"
  );
  await checkActions(["Back", "Next"]);
  await checkButtonStyles();
  assert.equal(
    await evaluate("!!document.querySelector('.v1-pm-settings')"),
    false
  );
  await click(`${tour} button`, "Back");
  await waitForStep(7, "Back reopens Project settings on Conversations");
  await checkDialogTip("right");
  await pointerClick(tourNext);
  await waitForStep(8, "the drag step after closing Project settings again");
  const sidebarSearch = '[aria-label="Find Projects or Conversations"]';
  await fill(sidebarSearch, "Desktop experience");
  await waitFor(tipAligned("right"), "the aligned Project drop tip");
  const source = ".v1-nav-anchors .v1-nav-conversation[data-home-tour-source]";
  await waitFor(
    `!!document.querySelector('${source}')`,
    "a source Conversation during search"
  );
  const title = await evaluate(
    `document.querySelector('${source} .v1-nav-copy').textContent.trim()`
  );
  const target = await evaluate(
    `document.querySelector('[data-home-tour-target="project"][data-home-tour-highlight]')?.closest('[data-project-drop]')?.dataset.projectDrop`
  );
  const destination = `[data-project-drop="${target}"]`;
  assert.match(
    await evaluate(
      `document.querySelector('${destination} .v1-nav-project')?.textContent`
    ),
    new RegExp(projectName),
    "search keeps the tutorial Project as the highlighted destination"
  );
  await waitFor(
    `window.koedDesktop.personalMemory.listProjects().then(items => items.some(p => p.id === ${JSON.stringify(target)} && p.inclusionRules?.some(rule => rule.target.kind === 'repository' && rule.target.repository.key === 'gr_validation_1')))`,
    "the saved Git Anchor on the tutorial Project"
  );
  const from = await point(source);
  const to = await point(`[data-project-drop="${target}"] .v1-nav-project`);
  await mouse("mouseDown", from);
  await mouse("mouseMove", to);
  const preview = ".v1-pm-drag-ghost";
  const bounds = await evaluate(`(() => {
    const preview = document.querySelector('${preview}');
    const rect = preview?.getBoundingClientRect();
    return rect && { title: preview.textContent.trim(), icon: !!preview.querySelector('svg'), x: rect.x, y: rect.y };
  })()`);
  assert.ok(
    bounds?.icon && bounds.title === title,
    "the preview carries the dragged Conversation"
  );
  assert.ok(
    Math.abs(bounds.x - to.x) < 32 && Math.abs(bounds.y - to.y) < 32,
    "the preview follows the pointer in the viewport"
  );
  assert.equal(
    await evaluate(
      "document.querySelector('.v1-pm-drop-target')?.dataset.projectDrop"
    ),
    target
  );
  const isMember = `window.koedDesktop.personalMemory.listProjects().then(items => items.some(p => p.namedProject?.projectId === ${JSON.stringify(target)} && p.threads?.some(t => t.name === ${JSON.stringify(title)})))`;
  window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
  await waitFor(
    `!document.querySelector('${preview}')`,
    "Escape to cancel the drag"
  );
  await mouse("mouseUp", to);
  assert.equal(
    await evaluate(isMember),
    false,
    "a canceled drag leaves membership alone"
  );
  assert.equal(await evaluate(`!!document.querySelector('${tour}')`), true);
  await pauseInventory();
  await mouse("mouseDown", from);
  await mouse("mouseMove", to);
  await capture("sidebar-tour-drag");
  await mouse("mouseUp", to);
  await waitFor(
    `document.body.textContent.includes(${JSON.stringify(`Added ${title} to ${projectName}`)})`,
    "the confirmed drop"
  );
  await waitFor(
    `document.querySelector('${destination} .v1-nav-project-disclosure')?.getAttribute('aria-expanded') === 'true' &&
      [...document.querySelectorAll('${destination} .v1-nav-conversation')].some(row => row.textContent.includes(${JSON.stringify(title)}))`,
    "the destination opening and showing the Conversation while inventory is paused"
  );
  await evaluate("window.resumeTourInventory()");
  await waitFor(isMember, "the new Project to include the Conversation");
  assert.equal(await evaluate(`!!document.querySelector('${preview}')`), false);
  await click(`${tour} button`, "Next");
  const historyButton = '[data-home-tour-target="history"]';
  const historyPopup = '[data-home-tour-target="history-details"]';
  await waitForStep(9, "the capture and history tip");
  await checkActions(["Skip tour", "Back"]);
  await waitFor(
    tipAligned("right", "history"),
    "the tip pointing to the history panel"
  );
  assert.equal(
    await evaluate(
      `getComputedStyle(document.querySelector('${historyButton}')).outlineStyle`
    ),
    "solid"
  );
  assert.equal(
    await evaluate(`[...document.querySelectorAll('${tour} button')].every(button => {
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  })`),
    true,
    "the Project confirmation leaves Skip and Back clickable"
  );
  await capture("sidebar-tour-history");
  await pointerClick(tourBack);
  await waitForStep(8, "Back returns to the Project step");
  await pointerClick(tourNext);
  await waitForStep(9, "Next highlights history again");
  await pointerClick(historyButton);
  await waitForStep(10, "the open history popup tip");
  await checkActions(["Skip tour", "Back", "Next"]);
  await waitFor(
    tipAligned("right", "history-details"),
    "the tip beside the open history popup"
  );
  await checkButtonStyles();
  await capture("sidebar-tour-history-details");
  await pointerClick(tourBack);
  await waitForStep(9, "Back closes history and points to the panel again");
  await waitFor(
    `!document.querySelector('${historyPopup}')`,
    "history to close on Back"
  );
  await waitFor(
    tipAligned("right", "history"),
    "the restored history tip after closing the popup"
  );
  await pointerClick('[aria-label="Toggle sidebar"]');
  await waitFor(
    tipAligned("right", "history"),
    "the tip pointing to the compact history button"
  );
  await waitFor(
    `document.activeElement === document.querySelector('${historyButton}')`,
    "keyboard focus on compact history"
  );
  window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
  window.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
  await waitForStep(10, "the compact history details");
  await waitFor(
    `document.activeElement === document.querySelector('${tour} h2')`,
    "keyboard focus on the history explanation"
  );
  await waitFor(
    tipAligned("right", "history-details"),
    "the tip beside the compact history popup"
  );
  await capture("sidebar-tour-history-compact");
  await pointerClick(tourNext);
  await waitForStep(11, "Next moves to Recall");
  await waitFor(
    `!document.querySelector('${historyPopup}')`,
    "Next closes the history popup"
  );
  await waitFor(
    "document.activeElement?.dataset.homeTourTarget === 'recall'",
    "keyboard focus on Recall after Next"
  );
  await click(`${tour} button`, "Back");
  await waitForStep(10, "Back from Recall reopens the history popup");
  await pointerClick(tourNext);
  await pointerClick('[aria-label="Toggle sidebar"]');
  await waitForStep(11, "the Recall activity tip");
  await checkActions(["Skip tour", "Back"]);
  const recallButton = '[data-home-tour-target="recall"]';
  assert.equal(
    await evaluate(
      `document.querySelector('${recallButton}').hasAttribute('data-home-tour-highlight')`
    ),
    true
  );
  await waitFor(tipAligned("right"), "the tip pointing to Recall activity");
  await pointerClick(recallButton);
  await waitFor(
    "!!document.querySelector('#recall-title')",
    "the Recall activity page"
  );
  await waitForStep(12, "the recall requests card");
  await checkCornerCard();
  await checkActions(["Skip tour", "Back", "Next"]);
  await capture("sidebar-tour-recall-requests");
  await click(`${tour} button`, "Back");
  await waitForStep(
    11,
    "Back returns to Home and points to Recall activity again"
  );
  assert.equal(
    await evaluate("!!document.querySelector('#recall-title')"),
    false
  );
  await pointerClick(recallButton);
  await waitForStep(12, "the recall walkthrough resumes");
  await click(`${tour} button`, "Next");
  await waitForStep(13, "the final recall card");
  await checkCornerCard();
  await checkActions(["Back", "Finish"]);
  await checkButtonStyles();
  await click(`${tour} button`, "Back");
  await waitForStep(12, "Back returns to the recall requests card");
  await click(`${tour} button`, "Next");
  await click(`${tour} button`, "Finish");
  await waitFor(
    "window.koedDesktop.v1State.readProfile().then(p => p.onboarding.homeTour === 'dismissed')",
    "tour completion to be saved"
  );
  await waitFor(
    "!!document.querySelector('.v1-home[data-mood=projects]') && !document.querySelector('[data-home-tour]')",
    "Finish to return to Home and close the tour"
  );
  await window.loadFile(page, { query: { projects: "1" } });
  await waitFor(
    `!!document.querySelector('${separator}')`,
    "the sidebar after relaunch"
  );
  assert.equal(await width(), initialWidth + 88);
  assert.equal(await evaluate(`!!document.querySelector('${tour}')`), false);

  window.setContentSize(880, 720);
  await window.loadFile(page, { query: { projects: "1", tour: "1" } });
  await startTour();
  await waitFor(tipAligned("bottom"), "the compact navigation tip");
  await pointerClick('[aria-label="Open navigation"]');
  await waitFor(
    "!!document.querySelector('[data-mobile=true] .v1-home-tour-inline')",
    "the inline tour in the compact sidebar"
  );
  await checkButtonStyles();
  await capture("sidebar-tour-compact");
  window.setContentSize(1440, 1000);
}
