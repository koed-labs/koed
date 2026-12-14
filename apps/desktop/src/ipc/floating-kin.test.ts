import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import {
  createDesktopKinPreloadApi,
  createKinSurfacePreloadApi
} from "./desktop-kin-preload.js";
import { registerFloatingKinIpc } from "./floating-kin.js";
import { LocalApiRateLimitError } from "../local-api-errors.js";
import {
  floatingKinChannels as channels,
  type KinPlacement,
  type KinPresentation,
  type FloatingKinActivityState
} from "./floating-kin-protocol.js";

const pageSummaryState = {
  summary: null,
  hasNewEvidence: true,
  newEvidenceCount: 2,
  hasModelChanged: false
};

function pageSummaryMocks() {
  return {
    read: vi.fn(async () => pageSummaryState),
    refresh: vi.fn(
      (_id: string, signal: AbortSignal) =>
        new Promise<{ status: "no_evidence" }>((resolve) => {
          signal.addEventListener(
            "abort",
            () => resolve({ status: "no_evidence" }),
            { once: true }
          );
        })
    )
  };
}

function setup(placement: KinPlacement = "desktop", hasDesktopWindow = true) {
  const presentation: KinPresentation = { placement, revision: 0 };
  const url = "koed://app/#floating-kin";
  const frame = { url };
  const contents = { mainFrame: frame } as WebContents;
  const event = { sender: contents, senderFrame: frame } as IpcMainInvokeEvent;
  const invokes = new Map<
    string,
    (event: IpcMainInvokeEvent, value?: unknown, revision?: unknown) => unknown
  >();
  const sends = new Map<
    string,
    (event: IpcMainEvent, value: unknown, extra?: unknown) => void
  >();
  const activity = vi.fn(async (): Promise<FloatingKinActivityState> => ({
    state: "stopped"
  }));
  const summarize = vi.fn(
    (_: unknown, signal: AbortSignal) =>
      new Promise<{ status: "cancelled" }>((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ status: "cancelled" }),
          { once: true }
        );
      })
  );
  const interactive = vi.fn();
  const resize = vi.fn();
  const drag = vi.fn();
  const mainWindowFocused = vi.fn(() => false);
  const desktopFrame = { url: "koed://app/" };
  const desktopContents = { mainFrame: desktopFrame } as WebContents;
  const desktopEvent = {
    sender: desktopContents,
    senderFrame: desktopFrame
  } as IpcMainInvokeEvent;
  let shellVisible = false;
  const setShellVisible = vi.fn((value: boolean) => {
    shellVisible = value;
  });
  const overlayVisible = vi.fn(() => true);
  const confirmPresentation = vi.fn();
  const acknowledgeNavigation = vi.fn();
  const completeExit = vi.fn();
  const openDesktop = vi.fn();
  const openRecall = vi.fn();
  const openAiModels = vi.fn();
  const openSummarySettings = vi.fn();
  const openConversation = vi.fn();
  const preview = vi.fn<
    NonNullable<
      Parameters<typeof registerFloatingKinIpc>[0]["runtime"]["preview"]
    >
  >(async () => null);
  const latest = vi.fn(async () => ({ action: "conversation" as const }));
  const reopen = vi.fn(async () => null);
  const pageSummaries = {
    Conversation: pageSummaryMocks(),
    Project: pageSummaryMocks()
  };
  const readRecall = vi.fn<
    NonNullable<Parameters<typeof registerFloatingKinIpc>[0]["readRecall"]>
  >(async () => ({
    scope: "a".repeat(64),
    data: { ownerUserId: "owner", tasks: [] }
  }));
  const dismiss = registerFloatingKinIpc({
    readRecall,
    ipcMain: {
      handle: (channel, handler) => {
        invokes.set(channel, handler);
      },
      on: (channel, handler) => {
        sends.set(channel, handler);
        return null as never;
      }
    },
    getWebContents: () => contents,
    url,
    runtime: {
      activity,
      summarize,
      latest,
      reopen,
      preview,
      readConversationSummary: pageSummaries.Conversation.read,
      refreshConversationSummary: pageSummaries.Conversation.refresh,
      readProjectSummary: pageSummaries.Project.read,
      refreshProjectSummary: pageSummaries.Project.refresh
    },
    mainWindowFocused,
    overlayVisible,
    presentation: () => presentation,
    completeExit,
    openDesktop,
    openRecall,
    openAiModels,
    openSummarySettings,
    openConversation,
    interactive,
    resize,
    drag,
    desktop: {
      getWebContents: () => (hasDesktopWindow ? desktopContents : null),
      url: desktopFrame.url,
      isWindowHidden: () => !shellVisible,
      isShellVisible: () => shellVisible,
      setShellVisible,
      acknowledgeNavigation,
      confirmPresentation
    }
  });
  return {
    readRecall,
    desktopEvent,
    presentation,
    completeExit,
    openDesktop,
    openRecall,
    openAiModels,
    openSummarySettings,
    openConversation,
    latest,
    reopen,
    pageSummaries,
    preview,
    overlayVisible,
    setShellVisible,
    acknowledgeNavigation,
    confirmPresentation,
    event,
    frame,
    invokes,
    sends,
    activity,
    summarize,
    mainWindowFocused,
    interactive,
    resize,
    drag,
    dismiss
  };
}

it.each([
  [
    "Conversation",
    channels.readConversationSummary,
    channels.refreshConversationSummary
  ],
  ["Project", channels.readProjectSummary, channels.refreshProjectSummary]
] as const)(
  "reads and refreshes %s summaries only in the visible Desktop shell",
  async (kind, readChannel, refreshChannel) => {
    const { desktopEvent, event, invokes, sends, pageSummaries } = setup();
    const id = "803c2792-c18b-4484-a699-b33c7d8a7576";
    const read = invokes.get(readChannel)!;
    const refresh = invokes.get(refreshChannel)!;
    const summary = pageSummaries[kind];

    const subframe = {
      ...desktopEvent,
      senderFrame: {
        url: desktopEvent.senderFrame!.url
      } as IpcMainInvokeEvent["senderFrame"]
    };
    for (const untrusted of [event, subframe]) {
      expect(() => read(untrusted, id)).toThrow("Untrusted");
      expect(() => refresh(untrusted, id)).toThrow("Untrusted");
    }
    expect(read(desktopEvent, id)).toBeNull();
    expect(refresh(desktopEvent, id)).toEqual({ status: "unavailable" });
    sends.get(channels.setShellVisible)!(desktopEvent as IpcMainEvent, true);
    for (const invalidId of ["invalid", { id }]) {
      expect(read(desktopEvent, invalidId)).toBeNull();
      expect(refresh(desktopEvent, invalidId)).toEqual({
        status: "unavailable"
      });
    }
    expect(await read(desktopEvent, id.toUpperCase())).toEqual(
      pageSummaryState
    );
    expect(summary.read).toHaveBeenCalledExactlyOnceWith(
      id,
      expect.any(AbortSignal)
    );
    const pending = refresh(desktopEvent, id.toUpperCase());
    expect(summary.refresh).toHaveBeenCalledExactlyOnceWith(
      id,
      expect.any(AbortSignal)
    );
    sends.get(channels.setShellVisible)!(desktopEvent as IpcMainEvent, false);
    expect(await pending).toEqual({ status: "cancelled" });
  }
);

it("cancels Kin surfaces on placement changes without cancelling a visible page", async () => {
  const {
    desktopEvent,
    event,
    invokes,
    sends,
    pageSummaries,
    dismiss,
    summarize
  } = setup();
  const id = "803c2792-c18b-4484-a699-b33c7d8a7576";
  sends.get(channels.setShellVisible)!(desktopEvent as IpcMainEvent, true);
  const refresh = invokes.get(channels.refreshProjectSummary)!;
  const page = refresh(desktopEvent, id);
  void invokes.get(channels.summarize)!(
    event,
    { action: "conversation", sessionId: id },
    0
  );
  dismiss("kin");
  expect(summarize.mock.calls[0]?.[1].aborted).toBe(true);
  expect(pageSummaries.Project.refresh.mock.calls[0]?.[1].aborted).toBe(false);
  dismiss("all");
  expect(await page).toEqual({ status: "cancelled" });
});

it("uses the Project summary channels from the Desktop preload", async () => {
  const invoke = vi.fn(async () => null);
  const ipc = {
    invoke,
    send: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn()
  };
  const projectId = "d861e091-bbd9-45c3-9907-463cb3c42744";
  const bridge = createDesktopKinPreloadApi(ipc);
  await bridge.projectSummary!.read(projectId);
  await bridge.projectSummary!.refresh(projectId);
  expect(invoke.mock.calls).toEqual([
    [channels.readProjectSummary, projectId],
    [channels.refreshProjectSummary, projectId]
  ]);
  expect(createKinSurfacePreloadApi(ipc)).not.toHaveProperty("projectSummary");
});

it("shares page summaries with the active Kin surface only for recent Conversations", async () => {
  const {
    invokes,
    event,
    desktopEvent,
    presentation,
    preview,
    overlayVisible,
    pageSummaries,
    sends,
    openSummarySettings
  } = setup();
  const id = "d861e091-bbd9-45c3-9907-463cb3c42744";
  const read = invokes.get(channels.readRecentConversationSummary)!;
  const refresh = invokes.get(channels.refreshRecentConversationSummary)!;
  expect(read(event, id, 1)).toBeNull();
  expect(read(desktopEvent, id, 0)).toBeNull();
  expect(await read(event, id, 0)).toBeNull();
  expect(await refresh(event, id, 0)).toEqual({ status: "unavailable" });
  expect(pageSummaries.Conversation.read).not.toHaveBeenCalled();
  expect(pageSummaries.Conversation.refresh).not.toHaveBeenCalled();
  preview.mockResolvedValue({
    title: "Captured work",
    projectName: null,
    request: null,
    reply: null
  });
  expect(await read(event, id, 0)).toEqual(pageSummaryState);
  const pending = refresh(event, id, 0);
  await Promise.resolve();
  expect(pageSummaries.Conversation.refresh).toHaveBeenCalledExactlyOnceWith(
    id,
    expect.any(AbortSignal)
  );
  expect(refresh(event, id, 0)).toEqual({ status: "busy" });
  invokes.get(channels.cancel)!(event, 0);
  expect(await pending).toEqual({ status: "cancelled" });
  const settings = sends.get(channels.openSummarySettings)!;
  settings(desktopEvent as IpcMainEvent, 0);
  settings(event as IpcMainEvent, 1);
  settings(event as IpcMainEvent, 0);
  overlayVisible.mockReturnValue(false);
  settings(event as IpcMainEvent, 0);
  expect(read(event, id, 0)).toBeNull();
  expect(openSummarySettings).toHaveBeenCalledTimes(1);
  presentation.placement = "sidebar";
  expect(read(desktopEvent, id, 0)).toBeNull();
  sends.get(channels.setShellVisible)!(desktopEvent as IpcMainEvent, true);
  expect(await read(desktopEvent, id, 0)).toEqual(pageSummaryState);
});

it("rejects all overlay channels from another window, a subframe, or a different document", () => {
  const {
    event,
    frame,
    invokes,
    sends,
    activity,
    summarize,
    interactive,
    resize,
    drag
  } = setup();
  const foreign = {
    ...event,
    sender: { mainFrame: event.senderFrame } as WebContents
  };
  const subframe = {
    ...event,
    senderFrame: { url: event.senderFrame!.url } as IpcMainEvent["senderFrame"]
  };
  for (const untrusted of [foreign, subframe, event]) {
    if (untrusted === event) frame.url = "koed://app/#settings";
    for (const handler of invokes.values())
      expect(() => handler(untrusted)).toThrow("Untrusted");
    sends.get(channels.setInteractive)!(untrusted as IpcMainEvent, true);
    sends.get(channels.setSize)!(untrusted as IpcMainEvent, {
      width: 440,
      height: 200
    });
    sends.get(channels.drag)!(untrusted as IpcMainEvent, {
      phase: "start",
      x: 30,
      y: 20
    });
  }
  expect(drag).not.toHaveBeenCalled();
  expect(activity).not.toHaveBeenCalled();
  expect(summarize).not.toHaveBeenCalled();
  expect(interactive).not.toHaveBeenCalled();
  expect(resize).not.toHaveBeenCalled();
});

it("lets the main renderer see the activity and report shell visibility, but not control the panel", async () => {
  const { desktopEvent, event, invokes, sends, resize, setShellVisible } =
    setup("sidebar");
  expect(await invokes.get(channels.activity)?.(desktopEvent, 0)).toEqual({
    state: "stopped"
  });
  expect(invokes.get(channels.presentation)?.(desktopEvent)).toMatchObject({
    placement: "sidebar"
  });
  expect(await invokes.get(channels.activity)?.(event, 0)).toEqual({
    state: "unavailable"
  });
  sends.get(channels.setShellVisible)?.(event as IpcMainEvent, true);
  sends.get(channels.setShellVisible)?.(desktopEvent as IpcMainEvent, "yes");
  sends.get(channels.setShellVisible)?.(desktopEvent as IpcMainEvent, true);
  sends.get(channels.setSize)?.(desktopEvent as IpcMainEvent, {
    width: 440,
    height: 200
  });
  expect(setShellVisible).toHaveBeenCalledExactlyOnceWith(true);
  expect(resize).not.toHaveBeenCalled();
});

it("accepts navigation acknowledgements only from the current Desktop main frame", () => {
  const { desktopEvent, event, sends, acknowledgeNavigation } =
    setup("desktop");
  const acknowledge = sends.get(channels.acknowledgeNavigation)!;
  acknowledge(event as IpcMainEvent, 1);
  acknowledge(desktopEvent as IpcMainEvent, "1");
  acknowledge(
    { ...desktopEvent, senderFrame: { url: "koed://app/" } } as IpcMainEvent,
    1
  );
  acknowledge(desktopEvent as IpcMainEvent, 1);

  expect(acknowledgeNavigation).toHaveBeenCalledExactlyOnceWith(1);
});

it("lets Desktop read activity while the Kin floats, but not preview it", async () => {
  const { desktopEvent, invokes, preview } = setup("desktop");
  expect(await invokes.get(channels.activity)?.(desktopEvent, 0)).toEqual({
    state: "stopped"
  });
  expect(await invokes.get(channels.activity)?.(desktopEvent, 1)).toEqual({
    state: "unavailable"
  });
  expect(
    await invokes.get(channels.preview)?.(
      desktopEvent,
      { sessionId: "803c2792-c18b-4484-a699-b33c7d8a7576" },
      0
    )
  ).toBeNull();
  expect(preview).not.toHaveBeenCalled();
});

it("accepts a presentation confirmation only for the current revision from Desktop", () => {
  const { event, desktopEvent, sends, presentation, confirmPresentation } =
    setup();
  const send = sends.get(channels.confirmPresentation)!;
  presentation.revision = 3;
  send(event as IpcMainEvent, 3);
  send(desktopEvent as IpcMainEvent, 2);
  send(desktopEvent as IpcMainEvent, 3);
  expect(confirmPresentation).toHaveBeenCalledExactlyOnceWith(3);
});

it("accepts exit completion only from the overlay for the pending sidebar revision", () => {
  const { event, desktopEvent, sends, presentation, completeExit } = setup();
  const send = sends.get(channels.completeExit)!;
  Object.assign(presentation, {
    placement: "sidebar",
    revision: 3,
    sidebarPending: true
  });
  send(desktopEvent as IpcMainEvent, 3);
  send(event as IpcMainEvent, 2);
  send(event as IpcMainEvent, 3);
  presentation.sidebarPending = false;
  send(event as IpcMainEvent, 3);
  expect(completeExit).toHaveBeenCalledExactlyOnceWith(3);
});

it("opens Desktop only for the current visible overlay revision", () => {
  const { event, desktopEvent, frame, sends, presentation, openDesktop } =
    setup();
  const send = sends.get(channels.openDesktop)!;
  presentation.revision = 3;
  send(desktopEvent as IpcMainEvent, 3);
  send({ ...event, senderFrame: { ...frame } } as IpcMainEvent, 3);
  send(event as IpcMainEvent, 2);
  send(event as IpcMainEvent, "3");
  send(event as IpcMainEvent, 3);
  presentation.placement = "sidebar";
  send(event as IpcMainEvent, 3);
  expect(openDesktop).toHaveBeenCalledTimes(1);
});

it("gates AI models requests on the current visible overlay revision", () => {
  const { event, desktopEvent, sends, presentation, openAiModels } = setup();
  const send = sends.get(channels.openAiModels)!;
  send(desktopEvent as IpcMainEvent, 0);
  send(event as IpcMainEvent, 1);
  send(event as IpcMainEvent, 0);
  presentation.placement = "sidebar";
  send(event as IpcMainEvent, 0);
  expect(openAiModels).toHaveBeenCalledTimes(1);
});

it("opens a Conversation only for the visible overlay revision and a plausible session id", () => {
  const { event, desktopEvent, sends, presentation, openConversation } =
    setup();
  const send = sends.get(channels.openConversation)!;
  send(desktopEvent as IpcMainEvent, 0, "session-1");
  send(event as IpcMainEvent, 1, "session-1");
  send(event as IpcMainEvent, 0, 42);
  send(event as IpcMainEvent, 0, "");
  send(event as IpcMainEvent, 0, "x".repeat(513));
  send(event as IpcMainEvent, 0, "session-1");
  presentation.placement = "sidebar";
  send(event as IpcMainEvent, 0, "session-2");
  expect(openConversation).toHaveBeenCalledExactlyOnceWith("session-1");
});

it("restricts captured previews to the visible revision and discards pending replies on handoff", async () => {
  const {
    event,
    desktopEvent,
    presentation,
    invokes,
    sends,
    overlayVisible,
    preview,
    dismiss
  } = setup();
  const read = invokes.get(channels.preview)!;
  const input = { sessionId: "00000000-0000-4000-8000-000000000001" };
  expect(await read(desktopEvent, input, 0)).toBeNull();
  expect(await read(event, input, 1)).toBeNull();
  expect(await read(event, { ...input, text: "not allowed" }, 0)).toBeNull();
  overlayVisible.mockReturnValueOnce(false);
  expect(await read(event, input, 0)).toBeNull();
  expect(preview).not.toHaveBeenCalled();
  let finish = () => {};
  preview.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({
            title: "Captured",
            projectName: null,
            request: null,
            reply: null
          });
      })
  );
  const pending = read(event, input, 0);
  const signal = preview.mock.calls[0]?.[1];
  dismiss("overlay");
  expect(signal?.aborted).toBe(true);
  finish();
  expect(await pending).toBeNull();
  Object.assign(presentation, { placement: "sidebar", revision: 1 });
  sends.get(channels.setShellVisible)!(desktopEvent as IpcMainEvent, true);
  expect(await read(desktopEvent, input, 1)).toBeNull();
  expect(preview).toHaveBeenCalledTimes(2);
});

it("withholds pending preview content when the Desktop dock is hidden", async () => {
  const {
    desktopEvent,
    presentation,
    invokes,
    sends,
    setShellVisible,
    preview
  } = setup("sidebar");
  const read = invokes.get(channels.preview)!;
  const setVisible = (value: boolean) =>
    sends.get(channels.setShellVisible)!(desktopEvent as IpcMainEvent, value);
  const input = { sessionId: "00000000-0000-4000-8000-000000000001" };
  expect(await read(desktopEvent, input, 0)).toBeNull();
  setVisible(true);
  presentation.sidebarPending = true;
  expect(await read(desktopEvent, input, 0)).toBeNull();
  expect(preview).not.toHaveBeenCalled();
  presentation.sidebarPending = false;
  let finish = () => {};
  preview.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({
            title: "Captured",
            projectName: null,
            request: null,
            reply: null
          });
      })
  );
  const pending = read(desktopEvent, input, 0);
  const signal = preview.mock.calls[0]?.[1];
  setVisible(false);
  expect(setShellVisible).toHaveBeenLastCalledWith(false);
  expect(signal?.aborted).toBe(true);
  finish();
  expect(await pending).toBeNull();
});

it("gates latest and reopen by surface, revision and exact target shape", async () => {
  const { event, desktopEvent, invokes, presentation, latest, reopen } =
    setup();
  const target = {
    sessionId: "00000000-0000-4000-8000-000000000001",
    projectId: null
  };
  const peek = invokes.get(channels.latest)!;
  const open = invokes.get(channels.reopen)!;
  expect(await peek(desktopEvent, target, 0)).toEqual({ action: null });
  expect(await peek(event, { ...target, prompt: "invalid" }, 0)).toEqual({
    action: null
  });
  expect(await open(event, target, 1)).toBeNull();
  expect(latest).not.toHaveBeenCalled();
  expect(reopen).not.toHaveBeenCalled();
  expect(await peek(event, target, 0)).toEqual({ action: "conversation" });
  presentation.placement = "sidebar";
  await open(desktopEvent, target, 0);
  expect(reopen).toHaveBeenCalledExactlyOnceWith(
    target,
    expect.any(AbortSignal)
  );
});

it("reads the main Desktop focus snapshot only from the trusted overlay", () => {
  const { event, invokes, mainWindowFocused } = setup();
  const read = invokes.get(channels.mainWindowFocused);
  expect(read).toBeTypeOf("function");
  expect(read?.(event)).toBe(false);
  mainWindowFocused.mockReturnValue(true);
  expect(read?.(event)).toBe(true);
});

it("allows only fixed summary inputs and cancels in-flight work on request or dismissal", async () => {
  const { event, invokes, summarize, dismiss } = setup();
  const input = {
    sessionId: "803c2792-c18b-4484-a699-b33c7d8a7576",
    action: "conversation"
  };
  const run = invokes.get(channels.summarize)!;
  expect(run(event, { ...input, prompt: "free text" }, 0)).toEqual({
    status: "unavailable"
  });
  expect(summarize).not.toHaveBeenCalled();
  const pending = run(event, input, 0);
  expect(run(event, input, 0)).toEqual({ status: "busy" });
  await invokes.get(channels.cancel)!(event, 0);
  expect(await pending).toEqual({ status: "cancelled" });
  const next = run(event, input, 0);
  dismiss();
  expect(await next).toEqual({ status: "cancelled" });
});

it("invalidates a coalesced activity read on dismissal or authority change", async () => {
  const { event, invokes, activity, dismiss } = setup();
  let finish!: (value: FloatingKinActivityState) => void;
  activity.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const read = invokes.get(channels.activity)!;
  const first = read(event, 0);
  expect(read(event, 0)).toBe(first);
  dismiss();
  const latest = read(event, 0);
  expect(latest).not.toBe(first);
  expect(await latest).toEqual({ state: "stopped" });
  finish({ state: "running", conversations: [], overflowCount: 0 });
  expect(await first).toEqual({ state: "unavailable" });
});

it("rejects delayed activity, summary and cancellation from a previous handoff", async () => {
  const {
    event,
    desktopEvent,
    invokes,
    presentation,
    activity,
    summarize,
    dismiss
  } = setup();
  const input = {
    sessionId: "803c2792-c18b-4484-a699-b33c7d8a7576",
    action: "conversation"
  };
  const run = invokes.get(channels.summarize)!;
  const read = invokes.get(channels.activity)!;
  dismiss("all");
  Object.assign(presentation, { placement: "sidebar", revision: 1 });
  expect(run(event, input, 0)).toEqual({ status: "unavailable" });
  expect(read(event, 0)).toEqual({ state: "unavailable" });
  expect(activity).not.toHaveBeenCalled();
  expect(summarize).not.toHaveBeenCalled();
  const pending = run(desktopEvent, input, 1);
  await invokes.get(channels.cancel)!(desktopEvent, 0);
  expect(run(desktopEvent, input, 1)).toEqual({ status: "busy" });
  await invokes.get(channels.cancel)!(desktopEvent, 1);
  expect(await pending).toEqual({ status: "cancelled" });
});

it("ignores malformed geometry and non-boolean interactivity", () => {
  const { event, sends, resize, interactive } = setup();
  const send = event as IpcMainEvent;
  sends.get(channels.setSize)!(send, { width: Infinity, height: 200 });
  sends.get(channels.setSize)!(send, { width: 440, height: 200, x: 40 });
  sends.get(channels.setSize)!(send, { width: 440, height: 200 });
  expect(resize.mock.calls).toEqual([[{ width: 440, height: 200 }]]);
  sends.get(channels.setInteractive)!(send, "true");
  sends.get(channels.setInteractive)!(send, true);
  expect(interactive.mock.calls).toEqual([[true]]);
});

it("forwards only bounded, well-formed drag events from the overlay", () => {
  const { event, sends, drag } = setup();
  const send = (value: unknown) =>
    sends.get(channels.drag)!(event as IpcMainEvent, value);
  send({ phase: "start", x: Infinity, y: 0 });
  send({ phase: "move", x: 1_000_000, y: 2 });
  send({ phase: "move", x: 12, y: 30, extra: true });
  send({ phase: "end", x: 12, y: 30 });
  send({ phase: "start", x: -100, y: 30 });
  send({ phase: "move", x: -120, y: 60 });
  send({ phase: "end" });
  expect(drag.mock.calls).toEqual([
    [{ phase: "start", x: -100, y: 30 }],
    [{ phase: "move", x: -120, y: 60 }],
    [{ phase: "end" }]
  ]);
});

it("uses only matching Project looks and keeps recall clicks during catalog refreshes", async () => {
  const t = setup();
  const read = t.invokes.get(channels.liveRecall)!;
  const publish = t.sends.get(channels.setRecallCatalog)!;
  const scope = "a".repeat(64);
  const project = {
    id: "p",
    kin: { shape: "cube", colour: "#123456", personality: "neutral" },
    kinItems: ["bowler"]
  };
  const catalog = { scope, projects: [project] };
  publish(t.event as unknown as IpcMainEvent, catalog);
  expect(await read(t.event, 0)).toEqual({ ownerUserId: "owner", tasks: [] });
  t.readRecall.mockClear();
  const desktop = t.desktopEvent as unknown as IpcMainEvent;
  publish(desktop, catalog);
  expect(() => read(t.desktopEvent, 0)).toThrow("Untrusted");
  expect(await read(t.event, 1)).toBeNull();
  t.setShellVisible(true);
  expect(await read(t.event, 0)).toBeNull();
  t.setShellVisible(false);
  expect(t.readRecall).not.toHaveBeenCalled();
  const global = { id: "g", projectIds: null, outcome: null };
  const task = { id: "t", projectIds: ["p", "q"], outcome: null };
  t.readRecall.mockResolvedValue({
    scope,
    data: { ownerUserId: "owner", tasks: [task, global] }
  });
  expect(await read(t.event, 0)).toEqual({
    ownerUserId: "owner",
    tasks: [{ ...task, projectIds: ["p"], widgetProject: project }, global]
  });
  expect(t.readRecall).toHaveBeenCalledWith();
  const open = t.sends.get(channels.openRecall)!;
  const overlayEvent = t.event as unknown as IpcMainEvent;
  open(desktop, 0, task.id);
  open(overlayEvent, 1, task.id);
  open(overlayEvent, 0, "another-task");
  expect(t.openRecall).not.toHaveBeenCalled();
  open(overlayEvent, 0, task.id);
  expect(t.openRecall).toHaveBeenCalledExactlyOnceWith(task.id, scope);
  publish(desktop, null);
  publish(desktop, { ...catalog, projects: [] });
  open(overlayEvent, 0, task.id);
  expect(t.openRecall).toHaveBeenCalledTimes(2);
  publish(desktop, { ...catalog, scope: "b".repeat(64) });
  expect(await read(t.event, 0)).toEqual({
    ownerUserId: "owner",
    tasks: [{ ...task, projectIds: ["p"], widgetProject: { id: "p" } }, global]
  });
  const stale = read(t.event, 0);
  t.dismiss("all");
  expect(await stale).toBeNull();
  open(overlayEvent, 0, task.id);
  expect(t.openRecall).toHaveBeenCalledTimes(2);
});

it("reads and opens the authoritative recall without a Desktop window", async () => {
  const t = setup("desktop", false);
  const read = t.invokes.get(channels.liveRecall)!;
  const open = t.sends.get(channels.openRecall)!;
  const task = { id: "t", projectIds: ["p"], outcome: null };
  const scope = "b".repeat(64);
  t.readRecall.mockResolvedValueOnce({
    scope,
    data: { ownerUserId: "owner", tasks: [task] }
  });
  expect(await read(t.event, 0)).toEqual({
    ownerUserId: "owner",
    tasks: [{ ...task, widgetProject: { id: "p" } }]
  });
  open(t.event as unknown as IpcMainEvent, 0, task.id);
  expect(t.openRecall).toHaveBeenCalledExactlyOnceWith(task.id, scope);
  t.readRecall.mockRejectedValueOnce(new LocalApiRateLimitError(15));
  expect(await read(t.event, 0)).toEqual({ retryAfterMs: 15_000 });
});
