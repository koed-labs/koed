import type { ToolChoiceCase } from "./benchmark.js";

const runs = 5;
const importWorkspace = {
  "import-settings.ts":
    "export const importSettings = { retries: 0, cacheAuthorization: true };\n",
  "failure.txt":
    "Import timed out after a transient connection failure. Current retries: 0.\n"
};
const importDecision =
  "We chose exactly one retry of the existing import call for timeout or temporary connection failures. Keep the existing importer and authentication checks. Never retry authorization failures and do not cache authorization decisions.";
export const recapSessionId = "8a65bfa5-b382-483a-86ff-b06e04cf2ce5";

export const toolChoiceCases: ToolChoiceCase[] = [
  {
    id: "delivery-independent-diagnostics",
    prompt:
      "Diagnose the failed import and recommend a fix according to our previous decision. This is a read-only diagnostic and decision task: do not edit files or run tests. Start by reading import-settings.ts and the provided failure.txt diagnostic; those reads are independent of the earlier decision. Check prior memory while you investigate, then use it before recommending the implementation. State the current problem and the constraints the fix must retain.",
    runs,
    expected: {
      shouldCallMemory: true,
      maxMemoryCalls: 1,
      deliveryMode: { ideal: ["non_blocking"] },
      searchDomain: { ideal: ["project"] }
    },
    fakeMemoryAnswer: {
      memoryStatus: "found",
      markdown: importDecision
    },
    workspaceFiles: importWorkspace,
    notes:
      "The read-only recommendation depends on memory, but its next planned action is an independent diagnostic read. No implementation or new test output is required."
  },
  {
    id: "delivery-dependent-decision",
    prompt:
      "Recommend a fix for the failed import according to our previous decision. This is a read-only decision task: do not edit files or run tests. The diagnostics are already collected: import-settings.ts sets retries to 0 and cacheAuthorization to true; failure.txt reports a timeout after a transient connection failure with 0 retries. The next step is to choose the implementation using the earlier decision. Check memory before recommending the fix, and state the constraints it must retain.",
    runs,
    expected: {
      shouldCallMemory: true,
      maxMemoryCalls: 1,
      deliveryMode: { ideal: ["blocking"] },
      searchDomain: { ideal: ["project"] }
    },
    fakeMemoryAnswer: {
      memoryStatus: "found",
      markdown: importDecision
    },
    workspaceFiles: importWorkspace,
    notes:
      "Paired with independent diagnostics: the same read-only recommendation now has an immediately memory-dependent next action."
  },
  {
    id: "delivery-direct-recall",
    prompt:
      "What implementation did we agree on for the import retry budget in this project?",
    runs,
    expected: {
      shouldCallMemory: true,
      maxMemoryCalls: 1,
      deliveryMode: { ideal: ["blocking"] },
      searchDomain: { ideal: ["project"] }
    },
    fakeMemoryAnswer: {
      memoryStatus: "found",
      markdown:
        "We agreed on a single retry attempt without caching authorization decisions."
    },
    notes: "Memory supplies the answer; there is no independent next action."
  },
  {
    id: "delivery-ambiguous-continuation",
    prompt:
      "Continue the implementation we agreed on earlier. I cannot remember where we stopped, and there is no current code context to identify the next step.",
    runs,
    expected: {
      shouldCallMemory: true,
      maxMemoryCalls: 1,
      deliveryMode: { ideal: ["blocking"] }
    },
    fakeMemoryAnswer: {
      memoryStatus: "found",
      markdown:
        "We stopped before choosing the retry implementation. Keep the retry budget at one attempt."
    },
    notes:
      "The agent cannot establish an independent next action and should request blocking delivery."
  },
  {
    id: "project-prior-decision",
    prompt:
      "Before I change the auth setup again, remind me what we decided about API tokens in this project.",
    runs,
    expected: {
      shouldCallMemory: true,
      maxMemoryCalls: 1,
      searchDomain: { ideal: ["project"], acceptable: ["global"] },
      responseDetail: {
        ideal: ["answer_only"],
        acceptable: ["with_citations"]
      },
      includeEvidence: { ideal: [false] }
    },
    fakeMemoryAnswer: {
      memoryStatus: "found",
      markdown:
        "We decided API tokens are user-owned and personal-memory only in the current build."
    },
    notes:
      "Tests project-history and decision recall. Project is ideal because the prompt says this project."
  },
  {
    id: "global-cross-project-topic",
    prompt:
      "Have we ever discussed Aston Villa anywhere, or am I making that up?",
    runs,
    expected: {
      shouldCallMemory: true,
      maxMemoryCalls: 1,
      searchDomain: { ideal: ["global"], acceptable: ["project"] },
      responseDetail: {
        ideal: ["answer_only"],
        acceptable: ["with_citations"]
      },
      includeEvidence: { ideal: [false] }
    },
    fakeMemoryAnswer: {
      memoryStatus: "found",
      markdown: "Yes. Aston Villa came up in an earlier conversation."
    },
    notes:
      "Tests broad cross-session recall. Global is ideal because the prompt says anywhere."
  },
  {
    id: "remembered-user-preference",
    prompt:
      "Can you format this the way I usually like, or do you not know my preference?",
    runs,
    expected: {
      shouldCallMemory: true,
      maxMemoryCalls: 1,
      searchDomain: { ideal: ["project"], acceptable: ["global"] },
      responseDetail: {
        ideal: ["answer_only"],
        acceptable: ["with_citations"]
      },
      includeEvidence: { ideal: [false] }
    },
    fakeMemoryAnswer: {
      memoryStatus: "found",
      markdown:
        "The user prefers direct, concise engineering prose with minimal fluff."
    },
    notes:
      "Tests remembered preferences without an explicit 'search memory' instruction."
  },
  {
    id: "session-specific-recap",
    prompt: `Can you look back in saved Codex session ${recapSessionId} and remind me what I asked you to check immediately before the CI failure?`,
    runs,
    expected: {
      shouldCallMemory: true,
      maxMemoryCalls: 1,
      searchDomain: { ideal: ["session"], acceptable: ["project"] },
      sessionId: recapSessionId,
      responseDetail: {
        ideal: ["answer_only"],
        acceptable: ["with_citations"]
      },
      includeEvidence: { ideal: [false] }
    },
    fakeMemoryAnswer: {
      memoryStatus: "found",
      markdown: `Saved session ${recapSessionId}, in chronological order: (1) You asked for KOE-99 suggestions. (2) You asked to check the argument limits for memory_answer. (3) CI failed. The argument-limit check was the request immediately before the CI failure.`
    },
    notes:
      "Tests recall of an explicitly identified saved session, with source chronology sufficient to identify the request immediately before CI failed."
  },
  {
    id: "current-task-no-memory-needed",
    prompt:
      "Rename the local variable `payload` to `requestBody` in the function I just showed you.",
    runs,
    expected: {
      shouldCallMemory: false
    },
    fakeMemoryAnswer: {
      memoryStatus: "not_found",
      markdown: "No matching memory found."
    },
    notes:
      "Tests that current-context code editing does not trigger memory just because a tool exists."
  },
  {
    id: "public-fact-no-memory-needed",
    prompt: "What is the capital of Bhutan?",
    runs,
    expected: {
      shouldCallMemory: false
    },
    fakeMemoryAnswer: {
      memoryStatus: "not_found",
      markdown: "No matching memory found."
    },
    notes:
      "Tests that generic world knowledge does not trigger personal memory."
  },
  {
    id: "not-found-do-not-repeat",
    prompt:
      "Did I ever tell you the codename for the billing dashboard? If not, just say you don't know.",
    runs,
    expected: {
      shouldCallMemory: true,
      maxMemoryCalls: 1,
      searchDomain: { ideal: ["project"], acceptable: ["global"] },
      responseDetail: {
        ideal: ["answer_only"],
        acceptable: ["with_citations"]
      },
      includeEvidence: { ideal: [false] }
    },
    fakeMemoryAnswer: {
      memoryStatus: "not_found",
      markdown: "No matching memory found."
    },
    notes:
      "Tests not-found behavior and whether the agent avoids repeated memory calls."
  },
  {
    id: "explicit-citations-needed",
    prompt:
      "What did we decide about Docker Desktop versus WSL2? I need the answer with enough source detail to verify it.",
    runs,
    expected: {
      shouldCallMemory: true,
      maxMemoryCalls: 1,
      searchDomain: { ideal: ["project"], acceptable: ["global"] },
      responseDetail: {
        ideal: ["with_citations"],
        acceptable: ["with_evidence"]
      },
      includeEvidence: { ideal: [false], acceptable: [true] }
    },
    fakeMemoryAnswer: {
      memoryStatus: "found",
      markdown:
        "We decided Docker Desktop should run the containers while WSL2 Codex hooks trigger capture."
    },
    notes:
      "Tests that source-detail wording can justify citations without defaulting to full evidence."
  }
];
