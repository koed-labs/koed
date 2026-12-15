// @vitest-environment happy-dom
import { act, useMemo, useSyncExternalStore } from "react";
import { Storage } from "happy-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { PersonalFolderHint } from "@koed-labs/shared";
import {
  createProjectManagementValidationApi,
  validationId
} from "../../../project-management-validation-api.js";
import { mergeProjectSources } from "../../../project-memory-ui.js";
import { PersonalMemoryStore } from "../../state/personal-memory.js";
import { ProjectAnchorChips } from "../project-page/ProjectAnchorChips.js";
import {
  buildProjectSidebar,
  NO_PROJECT_ID,
  showSidebarDrops,
  type SidebarProject
} from "../project-sidebar-model.js";
import { INFERRED_GIT_ANCHOR_CHECKS } from "./infer-git-anchor.js";
import { useProjectManagement } from "./use-project-management.js";
import { withLocalProjectKinItems } from "./project-kin-preferences.js";

it("shows a confirmed drag before the inventory reload without publishing partial membership", async () => {
  const fixture = createProjectManagementValidationApi();
  const source = validationId(1),
    destination = validationId(4);
  const sessionId = fixture.threads[8]!.sessionId!;
  const child = fixture.threads[7]!;
  child.threadKind = "subagent";
  child.parentSessionId = sessionId;
  await fixture.api.manageProject!({
    action: "add_session",
    projectId: source,
    expectedVersion: fixture.projects.get(source)!.meta.version,
    sessionId
  });
  const store = new PersonalMemoryStore(fixture.api);
  const initial = await store.loadProjects();
  const projects = [...initial.projectsById.values()];
  const sidebarProjects = buildProjectSidebar(projects, [], new Map());
  const row = sidebarProjects
    .find(({ id }) => id === source)!
    .conversations.find(
      (conversation) => conversation.sessionId === sessionId
    )!;
  const before = fixture.inventory();
  const reads: Array<(projects: typeof before) => void> = [];
  vi.spyOn(fixture.api, "listProjects").mockImplementation(
    () => new Promise((resolve) => reads.push(resolve))
  );
  const catalog = vi.spyOn(fixture.api, "listNamedProjects");
  const stale = store.loadProjects({ silent: true });
  const completed = vi.fn();
  const onOrganized = vi.fn();
  const onConversationDropped = vi.fn();
  const manage = vi.spyOn(fixture.api, "manageProject");
  let sidebar: readonly SidebarProject[] = [];
  function Screen() {
    const { projectsById } = useSyncExternalStore(
      store.subscribe,
      store.current
    );
    const projects = useMemo(() => [...projectsById.values()], [projectsById]);
    const { management, sidebarDrops, openSettings, overlays } =
      useProjectManagement({
        api: fixture.api,
        scopeKey: "drag-test",
        store,
        projects,
        onConversationDropped,
        onOrganized
      });
    sidebar = showSidebarDrops(
      buildProjectSidebar(projects, [], new Map()),
      sidebarDrops
    );
    return (
      <>
        <button
          onClick={() =>
            void management!.onDrop(row, destination).then(completed)
          }
        >
          Drop
        </button>
        <button onClick={() => openSettings(destination, "conversations")}>
          Settings
        </button>
        {overlays}
      </>
    );
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<Screen />));
    await act(async () => host.querySelector("button")!.click());
    expect(catalog).toHaveBeenCalledExactlyOnceWith({ catalogOnly: true });
    expect(completed).toHaveBeenCalledWith(true);
    expect(onConversationDropped).toHaveBeenCalledExactlyOnceWith(
      destination,
      row
    );
    expect(onOrganized).not.toHaveBeenCalled();
    const hasMembership = (id: string, session = sessionId) =>
      store
        .current()
        .projectsById.get(id)
        ?.threads.some((thread) => thread.sessionId === session);
    const showsConversation = (id: string) =>
      sidebar
        .find((project) => project.id === id)
        ?.conversations.some(
          (conversation) => conversation.sessionId === sessionId
        );
    expect(showsConversation(source)).toBe(false);
    expect(showsConversation(destination)).toBe(true);
    expect(hasMembership(source)).toBe(true);
    expect(hasMembership(destination)).toBe(false);
    expect(hasMembership(destination, child.sessionId!)).toBe(true);
    expect(store.current().inventory.unresolved).toBe(
      initial.inventory.unresolved
    );
    await act(async () => host.querySelectorAll("button")[1]!.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Loading…"
    );
    expect(
      manage.mock.calls.some(([input]) => input.action === "list_exclusions")
    ).toBe(false);
    await act(async () => {
      reads[0]!(before);
      await stale;
    });
    expect(showsConversation(destination)).toBe(true);
    expect(hasMembership(destination)).toBe(false);
    // The authoritative inventory hides the child now that its parent is present.
    const refreshed = fixture.inventory();
    const destinationProject = refreshed.find(
      (project) => project.id === destination
    )!;
    destinationProject.threads = destinationProject.threads.filter(
      (thread) => thread.sessionId !== child.sessionId
    );
    await act(async () => reads[1]!(refreshed));
    expect(hasMembership(source)).toBe(false);
    expect(hasMembership(destination)).toBe(true);
    expect(hasMembership(destination, child.sessionId!)).toBe(false);
    expect(manage.mock.calls).toContainEqual([
      expect.objectContaining({
        action: "explain_sessions",
        projectId: destination,
        sessionIds: expect.arrayContaining([sessionId])
      })
    ]);
    expect(manage.mock.calls).not.toContainEqual([
      expect.objectContaining({
        action: "explain_sessions",
        projectId: destination,
        sessionIds: expect.arrayContaining([child.sessionId])
      })
    ]);
    expect(onOrganized).toHaveBeenCalledWith(
      sessionId,
      expect.any(Array),
      destination
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["historical_unresolved", "missing"] as const)(
  "records an imported Git Anchor with a %s original when its Project rule arrives during the hint scan",
  async (reason) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    const fixture = createProjectManagementValidationApi();
    const conversation = fixture.threads[8]!;
    const sessionId = conversation.sessionId!;
    const projectId = validationId(2);
    const scopeKey = "anchor-inference-test";
    const hint: PersonalFolderHint = {
      sessionId,
      kind: "repository",
      tier: "medium",
      score: 4,
      repositoryKey: "gr_validation_0",
      recordingDeviceProvenance: "assumed-local-import",
      gitInferenceEligibility: true,
      gitRevision: 1,
      reasons: INFERRED_GIT_ANCHOR_CHECKS.map((code) => ({
        code,
        outcome: code === "origin-device" ? "unavailable" : "agrees"
      }))
    };
    const folderHints = vi
      .fn()
      .mockResolvedValueOnce([hint])
      .mockResolvedValue([]);
    const manageSourceContext =
      vi.fn<NonNullable<typeof fixture.api.manageSourceContext>>();
    const api = { ...fixture.api, folderHints, manageSourceContext };
    const store = new PersonalMemoryStore(api);
    const withRule = mergeProjectSources(fixture.inventory(), [])
      .filter(
        (project) =>
          project.namedProject || project.repository?.key !== hint.repositoryKey
      )
      .map((project) =>
        project.id === "unassigned"
          ? {
              ...project,
              threads: [
                ...project.threads,
                ...Array.from({ length: 50 }, (_, index) => ({
                  ...conversation,
                  sessionId: validationId(300 + index)
                }))
              ]
            }
          : project
      );
    const withoutRule = withRule.map((project) =>
      project.id === projectId ? { ...project, inclusionRules: [] } : project
    );
    const root = createRoot(document.createElement("div"));
    function Screen({ projects }: { projects: typeof withRule }) {
      useProjectManagement({
        scopeKey,
        api,
        store,
        projects,
        onOrganized: () => {}
      });
      return null;
    }
    manageSourceContext.mockImplementation(async (input) => {
      if (input.action === "apply")
        return fixture.api.manageSourceContext!({ action: "get", sessionId });
      const result = await fixture.api.manageSourceContext!(input);
      if (input.action === "get")
        return {
          ...result,
          context: {
            ...result.context,
            git: {
              ...result.context.git,
              original: { state: "unresolved", reason }
            }
          }
        };
      if (input.action === "preview" && result.preview)
        return {
          ...result,
          preview: {
            ...result.preview,
            inferenceIntent: "assumed-local-import"
          }
        };
      return result;
    });
    try {
      await act(async () => root.render(<Screen projects={withoutRule} />));
      await act(async () => vi.advanceTimersByTimeAsync(2500));
      expect(folderHints).toHaveBeenCalledTimes(1);
      expect(manageSourceContext).not.toHaveBeenCalled();

      await act(async () => root.render(<Screen projects={withRule} />));
      expect(folderHints).toHaveBeenCalledTimes(1);
      expect(
        manageSourceContext.mock.calls.map(([input]) => input.action)
      ).toEqual(["get", "preview", "apply"]);
      expect(manageSourceContext).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "apply",
          sessionId,
          expectedScopeKey: scopeKey
        })
      );
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(folderHints).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }
);

function settingsScreen(
  f: ReturnType<typeof createProjectManagementValidationApi>,
  scopeKey = "settings-test"
) {
  const projectId = validationId(2);
  // Deliberately keep the parent inventory fixed. Only the explicit refresh
  // should replace the dialog's reviewed Project version.
  const projects = mergeProjectSources(f.inventory(), []);
  const store = new PersonalMemoryStore(f.api);
  function Screen() {
    const management = useProjectManagement({
      scopeKey,
      api: f.api,
      store,
      projects: withLocalProjectKinItems(projects, scopeKey),
      onOrganized: () => {}
    });
    return (
      <>
        <button onClick={() => management.openSettings(projectId)}>
          Open settings
        </button>
        {management.overlays}
      </>
    );
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const button = (text: RegExp) =>
    [...document.querySelectorAll("button")].find((b) =>
      text.test(b.textContent?.trim() ?? "")
    )!;
  const click = (el: HTMLElement) => act(async () => el.click());
  const rowAction = (label: string) =>
    document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  // Groups start closed; open each one so its rows can be used.
  const openGroups = async () => {
    for (const toggle of document.querySelectorAll<HTMLElement>(
      '.v1-pm-group-toggle[aria-expanded="false"]'
    ))
      await click(toggle);
  };
  return {
    button,
    click,
    rowAction,
    openGroups,
    store,
    open: async () => {
      await act(async () => root.render(<Screen />));
      await click(button(/^Open settings$/));
    },
    cleanup: async () => {
      await act(async () => root.unmount());
      host.remove();
    }
  };
}

it("opens the matching Git, Folder or direct group in Project settings from its chip", async () => {
  const f = createProjectManagementValidationApi();
  const projectId = validationId(2);
  const entry = f.projects.get(projectId)!;
  const folder = f
    .inventory()
    .find(
      (source) => source.folder?.normalizedPath === "/code/koed-voice"
    )?.folder;
  if (!folder) throw new Error("Expected a Folder in the fixture inventory");
  await f.api.manageProject!({
    action: "add_folder",
    projectId,
    expectedVersion: entry.meta.version,
    folder: folder.reference
  });
  const rule = entry.rules.find(
    (candidate) => candidate.target.kind === "folder"
  )!;
  rule.folderContext = folder;
  // This Conversation also matches the Git Anchor and stays in its group.
  entry.direct.set(validationId(100), {
    id: validationId(503),
    revision: validationId(504)
  });
  entry.direct.set(validationId(108), {
    id: validationId(501),
    revision: validationId(502)
  });
  const projects = mergeProjectSources(f.inventory(), []);
  const project = projects.find(({ id }) => id === projectId)!;
  const store = new PersonalMemoryStore(f.api);
  function Screen() {
    const management = useProjectManagement({
      scopeKey: "project-anchor-chip-test",
      api: f.api,
      store,
      projects,
      onOrganized: () => {}
    });
    return (
      <>
        <ProjectAnchorChips
          project={project}
          onOpen={(anchorId, opener) =>
            management.openAnchor(projectId, anchorId, opener)
          }
        />
        {management.overlays}
      </>
    );
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const activeToggle = () =>
    document.querySelector<HTMLElement>(
      '.v1-pm-group-toggle[aria-expanded="true"]'
    );
  const close = () =>
    document.querySelector<HTMLButtonElement>(
      'button[aria-label="Close Project settings"]'
    );
  try {
    await act(async () => root.render(<Screen />));
    const git = host.querySelector<HTMLButtonElement>(
      'button[title="github.com/koed-labs/koed"]'
    )!;
    const folderChip = host.querySelector<HTMLButtonElement>(
      'button[title="/code/koed-voice"]'
    )!;
    expect(git.textContent).toContain("Git Anchor");
    expect(folderChip.textContent).toContain("Folder");
    await act(async () => git.click());
    expect(document.querySelector(".v1-pm-page-heading")?.textContent).toBe(
      "Conversations"
    );
    expect(activeToggle()?.textContent).toContain("github.com/koed-labs/koed");
    expect(document.activeElement).toBe(activeToggle());
    await act(async () => close()!.click());
    await act(async () => folderChip.click());
    expect(activeToggle()?.textContent).toContain("/code/koed-voice");
    expect(document.activeElement).toBe(activeToggle());
    expect(
      document.querySelectorAll('.v1-pm-group-toggle[aria-expanded="true"]')
    ).toHaveLength(1);
    await act(async () => close()!.click());
    const directChip = host.querySelector<HTMLButtonElement>(
      'button[title="1 Conversation added directly"]'
    )!;
    await act(async () => directChip.click());
    expect(activeToggle()?.textContent).toContain("Added directly");
    expect(document.activeElement).toBe(activeToggle());
    expect(
      document.querySelectorAll('.v1-pm-group-toggle[aria-expanded="true"]')
    ).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

const conversationSearch = () =>
  document.querySelector<HTMLInputElement>(
    '[aria-label="Search Project Conversations"]'
  )!;

const setInput = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

it("keeps Kin Settings open when saving local accessories without writing Project history", async () => {
  vi.stubGlobal("localStorage", new Storage());
  const f = createProjectManagementValidationApi();
  const projectId = validationId(2);
  const scopeKey = "accessory-test";
  const manage = vi.spyOn(f.api, "manageProject");
  const ui = settingsScreen(f, scopeKey);
  const tile = () =>
    document.querySelector<HTMLButtonElement>(
      '.v1-pm-kin-catalogue [aria-label="Beanie"]'
    )!;
  const save = async () => ui.click(ui.button(/^Save changes$/));
  try {
    await ui.open();
    await ui.click(ui.button(/^Kin$/));
    await ui.click(tile());
    await save();
    expect(
      manage.mock.calls.some(([input]) => input.action === "apply_sources")
    ).toBe(false);
    expect(f.projects.get(projectId)!.meta.version).toBe(1);

    const inventory = mergeProjectSources(f.inventory(), []);
    expect(
      withLocalProjectKinItems(inventory, scopeKey).find(
        ({ id }) => id === projectId
      )?.kinItems
    ).toEqual(["beanie"]);
    expect(
      withLocalProjectKinItems(inventory, "another-owner").find(
        ({ id }) => id === projectId
      )?.kinItems
    ).toBeUndefined();

    expect(ui.button(/^Kin$/).getAttribute("aria-current")).toBe("page");
    expect(tile().getAttribute("aria-pressed")).toBe("true");
    await ui.click(ui.rowAction("Remove Beanie"));
    await save();
    expect(tile().getAttribute("aria-pressed")).toBe("false");
    expect(
      withLocalProjectKinItems(inventory, scopeKey).find(
        ({ id }) => id === projectId
      )?.kinItems
    ).toBeUndefined();
  } finally {
    await ui.cleanup();
    vi.unstubAllGlobals();
  }
});

it("keeps Conversations open and uses the refreshed Project version on the next save", async () => {
  const f = createProjectManagementValidationApi();
  const projectId = validationId(2);
  const sessionId = validationId(100);
  await f.api.manageProject!({
    action: "exclude_session",
    projectId,
    expectedVersion: 1,
    sessionId
  });
  const manage = vi.spyOn(f.api, "manageProject");
  const ui = settingsScreen(f);
  try {
    await ui.open();
    await ui.click(ui.button(/^Conversations/));
    await ui.openGroups();
    await ui.click(ui.rowAction("Remove Refine the settings popup"));
    await ui.openGroups();
    await setInput(conversationSearch(), "sidebar");
    await ui.click(ui.button(/^Save changes$/));
    expect(f.projects.get(projectId)!.meta.version).toBe(3);
    expect(
      document.querySelector('[role="dialog"] h2:last-child')?.textContent
    ).toBe("Conversations");
    expect(conversationSearch().value).toBe("sidebar");
    expect(ui.button(/^Save changes$/).disabled).toBe(true);

    await ui.click(ui.rowAction("Add back A calmer sidebar for Koed"));
    await ui.click(ui.button(/^Save changes$/));
    expect(f.projects.get(projectId)!.meta.version).toBe(4);
    expect(manage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "apply_sources",
        projectId,
        expectedVersion: 3
      })
    );
    expect(conversationSearch().value).toBe("sidebar");
    expect(ui.rowAction("Add back A calmer sidebar for Koed")).toBeNull();
    expect(ui.button(/^Save changes$/).disabled).toBe(true);
  } finally {
    await ui.cleanup();
  }
});

it("uses authoritative versions even when a background refresh supersedes the save refresh", async () => {
  const f = createProjectManagementValidationApi();
  const ui = settingsScreen(f);
  await ui.store.loadProjects();
  const saveRefresh = deferredInventory(f);
  const backgroundRefresh = deferredInventory(f);
  try {
    await ui.open();
    await ui.click(ui.button(/^Conversations/));
    await ui.openGroups();
    await ui.click(ui.rowAction("Remove Refine the settings popup"));
    vi.spyOn(f.api, "listProjects")
      .mockReturnValueOnce(saveRefresh.promise)
      .mockReturnValueOnce(backgroundRefresh.promise);
    await ui.click(ui.button(/^Save changes$/));
    const background = ui.store.loadProjects({ silent: true });
    await act(async () => saveRefresh.resolve());
    expect(document.body.textContent).not.toContain("Project changed");
    await ui.openGroups();
    await ui.click(ui.rowAction("Add back Refine the settings popup"));
    await ui.click(ui.button(/^Save changes$/));
    expect(f.projects.get(validationId(2))!.meta.version).toBe(3);
    await act(async () => {
      backgroundRefresh.resolve();
      await background;
    });
  } finally {
    await ui.cleanup();
  }
});

function deferredInventory(
  f: ReturnType<typeof createProjectManagementValidationApi>
) {
  let resolve!: (projects: ReturnType<typeof f.inventory>) => void;
  const promise = new Promise<ReturnType<typeof f.inventory>>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve(f.inventory()) };
}

it.each(["sidebar inventory", "authoritative inventory", "draft"])(
  "recovers from a failed %s refresh without replaying committed edits",
  async (failure) => {
    const f = createProjectManagementValidationApi();
    const projectId = validationId(2);
    const ui = settingsScreen(f);
    try {
      await ui.open();
      await ui.click(ui.button(/^Conversations/));
      await ui.openGroups();
      await ui.click(ui.rowAction("Remove Refine the settings popup"));
      await ui.openGroups();
      await setInput(conversationSearch(), "settings");
      const original = f.api.manageProject!;
      const manage = vi.spyOn(f.api, "manageProject");
      if (failure !== "draft") {
        const originalList = f.api.listProjects;
        const list = vi.spyOn(f.api, "listProjects");
        if (failure === "authoritative inventory")
          list.mockImplementationOnce(originalList);
        list.mockRejectedValueOnce(new Error("Inventory unavailable"));
      } else {
        manage.mockImplementation(async (input) => {
          if (input.action === "list_exclusions") {
            manage.mockImplementation(original);
            throw new Error("Draft unavailable");
          }
          return original(input);
        });
      }
      await ui.click(ui.button(/^Save changes$/));
      expect(f.projects.get(projectId)!.meta.version).toBe(2);
      expect(document.body.textContent).toContain(
        failure === "draft" ? "Draft unavailable" : "Inventory unavailable"
      );
      expect(ui.button(/^Conversations/)?.getAttribute("aria-current")).toBe(
        "page"
      );
      expect(ui.button(/^Save changes$/).disabled).toBe(true);
      expect(ui.rowAction("Undo for Refine the settings popup")).toBeNull();
      const retry = ui.button(/^Retry refresh$/);
      if (failure === "sidebar inventory") {
        expect(retry).toBeUndefined();
      } else {
        expect(retry).toBeDefined();
        await ui.click(retry);
      }
      expect(conversationSearch().value).toBe("settings");
      expect(ui.rowAction("Add back Refine the settings popup")).not.toBeNull();
      expect(ui.button(/^Save changes$/).disabled).toBe(true);
      expect(
        manage.mock.calls.filter(([input]) => input.action === "apply_sources")
      ).toHaveLength(1);
      expect(f.projects.get(projectId)!.meta.version).toBe(2);
    } finally {
      await ui.cleanup();
    }
  }
);

it("blocks row menu edits during save without disabling search or filters", async () => {
  const f = createProjectManagementValidationApi();
  const ui = settingsScreen(f);
  const inventory = deferredInventory(f);
  try {
    await ui.open();
    await ui.click(ui.button(/^Conversations/));
    await ui.openGroups();
    await ui.click(ui.rowAction("Remove Refine the settings popup"));
    const more = ui.rowAction("More for A calmer sidebar for Koed");
    await ui.click(more);
    const keep = document.querySelector<HTMLElement>(
      '[role="menuitemcheckbox"]'
    )!;
    expect(keep.textContent).toContain("Keep if rules change");
    vi.spyOn(f.api, "listProjects").mockReturnValueOnce(inventory.promise);
    await ui.click(ui.button(/^Save changes$/));
    expect(more.disabled).toBe(true);
    expect(
      keep.isConnected && keep.getAttribute("aria-disabled") !== "true"
    ).toBe(false);
    expect(conversationSearch().disabled).toBe(false);
    await ui.openGroups();
  } finally {
    await act(async () => inventory.resolve());
    await ui.cleanup();
  }
});

it.each(["General", "Conversations"])(
  "keeps the current %s tab open when the post-save refresh finishes",
  async (panel) => {
    const f = createProjectManagementValidationApi();
    const projectId = validationId(2);
    const ui = settingsScreen(f);
    try {
      await ui.open();
      await setInput(
        document.querySelector<HTMLInputElement>("#v1-pm-project-name")!,
        "Renamed Koed"
      );
      const inventory = deferredInventory(f);
      vi.spyOn(f.api, "listProjects").mockReturnValueOnce(inventory.promise);
      await ui.click(ui.button(/^Save changes$/));
      expect(f.projects.get(projectId)!.meta.version).toBe(2);
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      if (panel === "Conversations")
        await ui.click(ui.button(/^Conversations/));
      await ui.openGroups();
      await act(async () => inventory.resolve());
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      expect(
        ui.button(new RegExp(`^${panel}`)).getAttribute("aria-current")
      ).toBe("page");
      expect(ui.button(/^Save changes$/).disabled).toBe(true);
      if (panel === "General")
        expect(
          document.querySelector<HTMLInputElement>("#v1-pm-project-name")?.value
        ).toBe("Renamed Koed");
    } finally {
      await ui.cleanup();
    }
  }
);

it.each([
  { receipt: "matching", scope: "a", error: null },
  { receipt: "mismatched", scope: "b", error: "another Project" },
  {
    receipt: "rejected by main",
    scope: "c",
    error: "Local Personal Memory returned an invalid response."
  }
])(
  "handles a scoped suggestion rejection when the receipt is $receipt",
  async ({ receipt, scope, error }) => {
    const f = createProjectManagementValidationApi();
    const projectId = validationId(2);
    const sessionId = validationId(108);
    const scopeKey = scope.repeat(64);
    f.api.folderHints = vi.fn(async () => [
      {
        sessionId,
        kind: "repository" as const,
        tier: "medium" as const,
        score: 4,
        repositoryKey: "gr_validation_0",
        gitRevision: 1,
        reasons: []
      }
    ]);
    const manage = vi.spyOn(f.api, "manageProject");
    const ui = settingsScreen(f, scopeKey);
    vi.useFakeTimers();
    try {
      await ui.open();
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      await ui.click(ui.button(/^Conversations/));
      await ui.openGroups();
      await ui.click(ui.rowAction("More for Notes on personal knowledge"));
      const reject = [
        ...document.querySelectorAll<HTMLElement>("[role=menuitem]")
      ].find((item) => item.textContent?.trim() === "Not this one")!;
      await ui.click(reject);
      if (receipt === "mismatched") {
        manage.mockResolvedValueOnce({
          project: f.projects.get(validationId(1))!.meta
        });
      } else if (receipt === "rejected by main") {
        manage.mockRejectedValueOnce(new Error(error!));
      }
      await ui.click(ui.button(/^Save changes$/));
      expect(manage).toHaveBeenCalledWith({
        action: "apply_sources",
        projectId,
        expectedVersion: 1,
        expectedScopeKey: scopeKey,
        changes: [{ action: "exclude_session", sessionId }]
      });
      const undo = ui.rowAction("Undo for Notes on personal knowledge");
      if (error) {
        expect(ui.button(/^Save changes$/).disabled).toBe(false);
        expect(undo).not.toBeNull();
        expect(document.body.textContent).toContain("Will be excluded");
        expect(document.body.textContent).toContain(error);
        expect(document.body.textContent).not.toContain(
          "Project settings saved"
        );
      } else {
        expect(ui.button(/^Save changes$/).disabled).toBe(true);
        expect(undo).toBeNull();
        expect(ui.rowAction("More for Notes on personal knowledge")).toBeNull();
        expect(document.body.textContent).toContain("Project settings saved");
      }
    } finally {
      await ui.cleanup();
      vi.useRealTimers();
    }
  }
);

it.each([
  "same account and backend",
  "account changed",
  "backend changed",
  "inventory failed"
])("saves a rename and guards suggested Add: %s", async (scenario) => {
  const f = createProjectManagementValidationApi();
  const projectId = validationId(2),
    sessionId = validationId(108);
  f.api.folderHints = vi.fn(async () => [
    {
      sessionId,
      kind: "repository" as const,
      tier: "medium" as const,
      score: 4,
      repositoryKey: "gr_validation_0",
      gitRevision: 1,
      reasons: []
    }
  ]);
  const manage = vi.spyOn(f.api, "manageSourceContext");
  const projects = mergeProjectSources(f.inventory(), []);
  const store = new PersonalMemoryStore(f.api);
  const replacement = createProjectManagementValidationApi().api;
  function Screen({ scopeKey = "test-account", api = f.api } = {}) {
    const management = useProjectManagement({
      scopeKey,
      api,
      store,
      projects,
      onOrganized: vi.fn()
    });
    return (
      <>
        <button onClick={() => management.openSettings(projectId)}>
          Open settings
        </button>
        {management.overlays}
      </>
    );
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const click = (el: HTMLElement) => act(async () => el.click());
  const button = (text: RegExp) =>
    [...document.querySelectorAll("button")].find((b) =>
      text.test(b.textContent?.trim() ?? "")
    )!;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<Screen />));
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    await click(button(/^Open settings$/));
    const name = document.querySelector<HTMLInputElement>(
      "#v1-pm-project-name"
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )!.set!.call(name, "Renamed Koed");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button(/^Conversations/));
    for (const toggle of document.querySelectorAll<HTMLElement>(
      '.v1-pm-group-toggle[aria-expanded="false"]'
    ))
      await click(toggle);
    await click(
      document.querySelector<HTMLElement>(
        '[aria-label="Add Notes on personal knowledge"]'
      )!
    );
    const list = vi.spyOn(f.api, "listProjects");
    let resolveInventory!: (inventory: ReturnType<typeof f.inventory>) => void;
    const pending = new Promise<ReturnType<typeof f.inventory>>((resolve) => {
      resolveInventory = resolve;
    });
    if (scenario === "inventory failed")
      list.mockRejectedValueOnce(new Error("Inventory unavailable"));
    else if (scenario !== "same account and backend")
      list.mockReturnValueOnce(pending);
    await click(button(/^Save changes$/));
    expect(f.projects.get(projectId)!.meta).toMatchObject({
      name: "Renamed Koed",
      version: 2
    });
    expect(list).toHaveBeenCalled();
    if (scenario !== "same account and backend") {
      if (scenario === "inventory failed") {
        expect(document.body.textContent).toContain(
          "Project settings saved. No suggested conversations added."
        );
        expect(document.body.textContent).toContain("Inventory unavailable");
      } else {
        await act(async () =>
          root.render(
            scenario === "account changed" ? (
              <Screen scopeKey="new-account" />
            ) : (
              <Screen api={replacement} />
            )
          )
        );
        await act(async () => resolveInventory(f.inventory()));
        expect(document.body.textContent).not.toContain(
          "Project settings saved"
        );
      }
      expect(manage).not.toHaveBeenCalled();
      return;
    }
    expect(manage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "organize",
        sessionId,
        edit: expect.objectContaining({
          memberships: [],
          reviewedProjects: expect.arrayContaining([
            { projectId, expectedVersion: 2 }
          ])
        })
      })
    );
    expect(document.body.textContent).toContain(
      "Project settings saved. Added 1 conversation."
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("accepts consecutive Home drops into the same Project while inventory refresh is pending", async () => {
  const fixture = createProjectManagementValidationApi();
  const destination = validationId(4);
  // Give a second capture the same unresolved source state as the loose one.
  const context = fixture.contexts.get(fixture.threads[5]!.sessionId!)!;
  const loose = fixture.contexts.get(fixture.threads[8]!.sessionId!)!;
  context.git = structuredClone(loose.git);
  context.folder = structuredClone(loose.folder);
  const store = new PersonalMemoryStore(fixture.api);
  const projects = [...(await store.loadProjects()).projectsById.values()];
  const rows = buildProjectSidebar(projects, [], new Map()).find(
    (group) => group.id === NO_PROJECT_ID
  )!.conversations;
  expect(rows).toHaveLength(2);
  const full = vi.spyOn(fixture.api, "listProjects");
  const named = fixture.api.listNamedProjects!;
  const reads: Array<() => void> = [];
  vi.spyOn(fixture.api, "listNamedProjects").mockImplementation(
    async (options) => {
      const captured = await named(options);
      if (!options?.catalogOnly)
        await new Promise<void>((resolve) => reads.push(resolve));
      return captured;
    }
  );
  const manage = vi.spyOn(fixture.api, "manageProject");
  const completed = vi.fn();
  function Screen() {
    const { management, overlays } = useProjectManagement({
      api: fixture.api,
      scopeKey: "consecutive-drops",
      store,
      projects,
      onOrganized: vi.fn()
    });
    return (
      <>
        {rows.map((row) => (
          <button
            key={row.key}
            data-drop
            onClick={() =>
              void management!.onDrop(row, destination).then(completed)
            }
          >
            Drop
          </button>
        ))}
        {overlays}
      </>
    );
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<Screen />));
    const buttons = host.querySelectorAll<HTMLButtonElement>("[data-drop]");
    await act(async () => {
      for (const button of buttons) button.click();
    });
    expect(
      manage.mock.calls.map(
        ([input]) => input.action === "explain_session" && input.expectedVersion
      )
    ).toEqual([1, 2]);
    expect(completed.mock.calls).toEqual([[true], [true]]);
    expect(full).not.toHaveBeenCalled();
    expect(reads).toHaveLength(1);
    // The first refresh only saw one write. The second starts after it finishes.
    await act(async () => reads.shift()!());
    expect(reads).toHaveLength(1);
    await act(async () => reads.shift()!());
    const updated = store.current().projectsById.get(destination)!;
    expect(updated.namedProject?.version).toBe(3);
    for (const row of rows) {
      expect(
        fixture.projects.get(destination)!.direct.has(row.sessionId!)
      ).toBe(true);
      expect(updated.threads.some((t) => t.sessionId === row.sessionId)).toBe(
        true
      );
    }
  } finally {
    await act(async () => {
      for (const resolve of reads) resolve();
    });
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
