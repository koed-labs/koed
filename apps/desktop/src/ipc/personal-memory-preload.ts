import {
  PERSONAL_DESKTOP_CONTRACT_VERSION,
  recallActivityListInputSchema,
  recallActivityOverviewInputSchema,
  recallActivityDetailInputSchema,
  personalDesktopChangeSchema,
  personalDesktopLocalFolderPrepareInputSchema,
  personalDesktopFolderHintInputSchema,
  personalDesktopProjectCreateInputSchema,
  personalProjectCommandSchema,
  personalMembershipSyncCommandSchema,
  personalSourceContextCommandSchema,
  personalDesktopAskListInputSchema,
  personalDesktopAskSubmitInputSchema,
  personalDesktopAskThreadInputSchema,
  personalDesktopConversationRecallInputSchema,
  personalDesktopConversationRecentListInputSchema,
  personalDesktopEventPageInputSchema,
  personalDesktopNoteCreateInputSchema,
  personalDesktopNoteListInputSchema,
  personalDesktopNoteLoadInputSchema,
  personalDesktopNoteRenameInputSchema,
  personalDesktopNoteUpdateInputSchema,
  personalDesktopRequestSchema,
  personalDesktopResultSchema,
  personalDesktopSessionTitleInputSchema,
  personalDesktopSessionPresentationInputSchema,
  type PersonalDesktopApi,
  type RecommendationInput,
  type PersonalDesktopRequest,
  type PersonalDesktopResult
} from "@koed-labs/shared/personal-desktop";

import {
  personalMemoryCommandChannel,
  personalMemoryEventChannel
} from "./protocol.js";

type Invoke = (channel: string, value: unknown) => Promise<unknown>;
type On = (
  channel: string,
  listener: (_event: unknown, value: unknown) => void
) => void;
type RemoveListener = On;

const invokePersonalMemory = async (
  invoke: Invoke,
  request: PersonalDesktopRequest
): Promise<PersonalDesktopResult> => {
  const parsedRequest = personalDesktopRequestSchema.parse(request);
  const result = personalDesktopResultSchema.parse(
    await invoke(personalMemoryCommandChannel, parsedRequest)
  );
  if (result.operation !== parsedRequest.operation) {
    throw new Error("Invalid Personal Memory operation correlation.");
  }
  return result;
};

const requireSuccess = <Result extends PersonalDesktopResult>(
  result: Result
): Extract<Result, { ok: true }> => {
  if (!result.ok)
    throw Object.assign(new Error(result.error.message), {
      code: result.error.code,
      retryable: result.error.retryable,
      retryAfterMs: result.error.retryAfterMs
    });
  return result as Extract<Result, { ok: true }>;
};

export const createPersonalMemoryPreloadApi = (
  invoke: Invoke,
  events: { on: On; removeListener: RemoveListener },
  recommendationsEnabled = false
): PersonalDesktopApi =>
  Object.freeze({
    recallActivityOverview: async (
      value: Parameters<
        NonNullable<PersonalDesktopApi["recallActivityOverview"]>
      >[0]
    ) => {
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.recall.overview",
          input: recallActivityOverviewInputSchema.parse(value)
        })
      );
      if (result.operation !== "personal.recall.overview")
        throw new Error("Invalid Recall overview result.");
      return result.data;
    },
    loadRecallActivity: async (value: { questionId: string }) => {
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.recall.detail",
          input: recallActivityDetailInputSchema.parse(value)
        })
      );
      if (result.operation !== "personal.recall.detail")
        throw new Error("Invalid Recall detail result.");
      return result.data;
    },
    ...(recommendationsEnabled && {
      recommendations: async (
        expectedScopeKey: string,
        request: RecommendationInput
      ) => {
        const result = requireSuccess(
          await invokePersonalMemory(invoke, {
            contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
            operation: "personal.recommendations",
            input: { expectedScopeKey, request }
          })
        );
        if (result.operation !== "personal.recommendations")
          throw new Error("Invalid recommendation result.");
        return result.data;
      }
    }),
    liveRecall: async (expectedScopeKey: string, taskId?: string) => {
      const response = await invokePersonalMemory(invoke, {
        contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
        operation: "personal.recall.live",
        input: {
          expectedScopeKey,
          ...(taskId === undefined ? {} : { taskId })
        }
      });
      // Carry Retry-After as data across the context bridge.
      if (!response.ok && response.error.retryAfterMs !== undefined)
        return { retryAfterMs: response.error.retryAfterMs };
      const result = requireSuccess(response);
      if (result.operation !== "personal.recall.live")
        throw new Error("Invalid live recall result.");
      return result.data;
    },
    listRecallActivity: async (
      value: Parameters<
        NonNullable<PersonalDesktopApi["listRecallActivity"]>
      >[0]
    ) => {
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.recall.list",
          input: recallActivityListInputSchema.parse(value)
        })
      );
      if (result.operation !== "personal.recall.list")
        throw new Error("Invalid Recall activity result.");
      return result.data;
    },
    projectStatus: async () => {
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.status",
          input: {}
        })
      );
      if (result.operation !== "personal.projects.status")
        throw new Error("Invalid Project status result.");
      return result.data;
    },
    listLocalFolders: async () => {
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.folders.local.list",
          input: {}
        })
      );
      if (result.operation !== "personal.folders.local.list")
        throw new Error("Invalid local Folder result.");
      return result.data.folders;
    },
    prepareLocalFolder: async (
      value: Parameters<
        NonNullable<PersonalDesktopApi["prepareLocalFolder"]>
      >[0]
    ) => {
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.folders.local.prepare",
          input: personalDesktopLocalFolderPrepareInputSchema.parse(value)
        })
      );
      if (result.operation !== "personal.folders.local.prepare")
        throw new Error("Invalid prepared Folder result.");
      return result.data.folder;
    },
    folderHints: async (
      value: Parameters<NonNullable<PersonalDesktopApi["folderHints"]>>[0]
    ) => {
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.folders.hints",
          input: personalDesktopFolderHintInputSchema.parse(value)
        })
      );
      if (result.operation !== "personal.folders.hints")
        throw new Error("Invalid Folder hint result.");
      return result.data.hints;
    },
    confirmFolderHint: async (
      value: Parameters<NonNullable<PersonalDesktopApi["confirmFolderHint"]>>[0]
    ) => {
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.folders.hints.confirm",
          input: value
        })
      );
      if (result.operation !== "personal.folders.hints.confirm")
        throw new Error("Invalid Folder confirmation result.");
      return result.data;
    },
    manageMembershipSync: async (
      value: Parameters<
        NonNullable<PersonalDesktopApi["manageMembershipSync"]>
      >[0]
    ) => {
      const input = personalMembershipSyncCommandSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.sync",
          input
        })
      );
      if (result.operation !== "personal.projects.sync")
        throw new Error("Invalid Project sync result.");
      return result.data;
    },
    manageSourceContext: async (
      value: Parameters<
        NonNullable<PersonalDesktopApi["manageSourceContext"]>
      >[0]
    ) => {
      const input = personalSourceContextCommandSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.sources.manage",
          input
        })
      );
      if (result.operation !== "personal.sources.manage")
        throw new Error("Invalid source context result.");
      return result.data;
    },
    manageProject: async (
      value: Parameters<NonNullable<PersonalDesktopApi["manageProject"]>>[0]
    ) => {
      const input = personalProjectCommandSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.manage",
          input
        })
      );
      if (result.operation !== "personal.projects.manage")
        throw new Error("Invalid Personal Project result.");
      return result.data;
    },
    listRecentConversations: async (
      value: Parameters<
        NonNullable<PersonalDesktopApi["listRecentConversations"]>
      >[0]
    ) => {
      const input =
        personalDesktopConversationRecentListInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.conversations.recent.list",
          input
        })
      );
      if (result.operation !== "personal.conversations.recent.list") {
        throw new Error("Invalid recent Conversations result.");
      }
      return result.data;
    },
    loadConversationRecall: async (
      value: Parameters<
        NonNullable<PersonalDesktopApi["loadConversationRecall"]>
      >[0]
    ) => {
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.conversations.recall",
          input: personalDesktopConversationRecallInputSchema.parse(value)
        })
      );
      if (result.operation !== "personal.conversations.recall")
        throw new Error("Invalid Conversation Recall result.");
      return result.data;
    },
    listAskThreads: async (
      value: Parameters<NonNullable<PersonalDesktopApi["listAskThreads"]>>[0]
    ) => {
      const input = personalDesktopAskListInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.ask.threads.list",
          input
        })
      );
      if (result.operation !== "personal.ask.threads.list") {
        throw new Error("Invalid Personal Ask threads result.");
      }
      return result.data;
    },
    loadAskThread: async (
      value: Parameters<NonNullable<PersonalDesktopApi["loadAskThread"]>>[0]
    ) => {
      const input = personalDesktopAskThreadInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.ask.thread.load",
          input
        })
      );
      if (result.operation !== "personal.ask.thread.load") {
        throw new Error("Invalid Personal Ask thread result.");
      }
      return result.data.turns;
    },
    submitAsk: async (
      value: Parameters<NonNullable<PersonalDesktopApi["submitAsk"]>>[0]
    ) => {
      const input = personalDesktopAskSubmitInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.ask.submit",
          input
        })
      );
      if (result.operation !== "personal.ask.submit") {
        throw new Error("Invalid Personal Ask submit result.");
      }
      return result.data.question;
    },
    listNotes: async (
      value: Parameters<NonNullable<PersonalDesktopApi["listNotes"]>>[0]
    ) => {
      const input = personalDesktopNoteListInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.notes.list",
          input
        })
      );
      if (result.operation !== "personal.notes.list") {
        throw new Error("Invalid Personal Notes list result.");
      }
      return result.data;
    },
    loadNote: async (
      value: Parameters<NonNullable<PersonalDesktopApi["loadNote"]>>[0]
    ) => {
      const input = personalDesktopNoteLoadInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.notes.load",
          input
        })
      );
      if (result.operation !== "personal.notes.load") {
        throw new Error("Invalid Personal Note result.");
      }
      return result.data.note;
    },
    createNote: async (
      value: Parameters<NonNullable<PersonalDesktopApi["createNote"]>>[0]
    ) => {
      const input = personalDesktopNoteCreateInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.notes.create",
          input
        })
      );
      if (result.operation !== "personal.notes.create") {
        throw new Error("Invalid Personal Note create result.");
      }
      return result.data.note;
    },
    renameNote: async (
      value: Parameters<NonNullable<PersonalDesktopApi["renameNote"]>>[0]
    ) => {
      const input = personalDesktopNoteRenameInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.notes.rename",
          input
        })
      );
      if (result.operation !== "personal.notes.rename") {
        throw new Error("Invalid Personal Note rename result.");
      }
      return result.data.note;
    },
    updateNote: async (
      value: Parameters<NonNullable<PersonalDesktopApi["updateNote"]>>[0]
    ) => {
      const input = personalDesktopNoteUpdateInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.notes.update",
          input
        })
      );
      if (result.operation !== "personal.notes.update") {
        throw new Error("Invalid Personal Note update result.");
      }
      return result.data.note;
    },
    createProject: async (
      value: Parameters<NonNullable<PersonalDesktopApi["createProject"]>>[0]
    ) => {
      const input = personalDesktopProjectCreateInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.create",
          input
        })
      );
      if (result.operation !== "personal.projects.create")
        throw new Error("Invalid Project creation result.");
      return result.data;
    },
    listNamedProjects: async (
      options?: Parameters<
        NonNullable<PersonalDesktopApi["listNamedProjects"]>
      >[0]
    ) => {
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.named.list",
          input: options ?? {}
        })
      );
      if (result.operation !== "personal.projects.named.list")
        throw new Error("Invalid named Project inventory result.");
      return result.data.projects;
    },
    listProjects: async () => {
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.list",
          input: {}
        })
      );
      if (result.operation !== "personal.projects.list") {
        throw new Error("Invalid Personal Memory Projects result.");
      }
      return result.data.projects;
    },
    listProjectMetadata: async () => {
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.projects.metadata.list",
          input: {}
        })
      );
      if (result.operation !== "personal.projects.metadata.list") {
        throw new Error("Invalid Personal Memory Project metadata result.");
      }
      return result.data.projects;
    },
    loadEventPage: async (
      value: Parameters<PersonalDesktopApi["loadEventPage"]>[0]
    ) => {
      const input = personalDesktopEventPageInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.events.load_page",
          input
        })
      );
      if (result.operation !== "personal.events.load_page") {
        throw new Error("Invalid Personal Memory Events result.");
      }
      return result.data.events;
    },
    updateSessionTitle: async (
      value: Parameters<PersonalDesktopApi["updateSessionTitle"]>[0]
    ) => {
      const input = personalDesktopSessionTitleInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.sessions.update_title",
          input
        })
      );
      if (result.operation !== "personal.sessions.update_title") {
        throw new Error("Invalid Personal Memory title result.");
      }
      return result.data;
    },
    updateSessionPresentation: async (
      value: Parameters<PersonalDesktopApi["updateSessionPresentation"]>[0]
    ) => {
      const input = personalDesktopSessionPresentationInputSchema.parse(value);
      const result = requireSuccess(
        await invokePersonalMemory(invoke, {
          contractVersion: PERSONAL_DESKTOP_CONTRACT_VERSION,
          operation: "personal.sessions.update_presentation",
          input
        })
      );
      if (result.operation !== "personal.sessions.update_presentation") {
        throw new Error("Invalid Personal Memory presentation result.");
      }
      return result.data;
    },
    subscribe: (listener: Parameters<PersonalDesktopApi["subscribe"]>[0]) => {
      if (typeof listener !== "function") {
        throw new TypeError("Personal Memory change listener is required.");
      }
      let active = true;
      const wrapped = (_event: unknown, value: unknown) => {
        if (!active) return;
        const change = personalDesktopChangeSchema.safeParse(value);
        if (change.success) listener(change.data);
      };
      events.on(personalMemoryEventChannel, wrapped);
      return () => {
        active = false;
        events.removeListener(personalMemoryEventChannel, wrapped);
      };
    }
  });
