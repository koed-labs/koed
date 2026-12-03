// What each AI Client integration change does, shown before the User
// consents to it in Settings or on Home.
export type IntegrationMutationCommand =
  | "setup_codex"
  | "repair_codex"
  | "remove_codex"
  | "setup_pi"
  | "repair_pi"
  | "remove_pi"
  | "setup_antigravity"
  | "repair_antigravity"
  | "remove_antigravity"
  | "setup_claude"
  | "repair_claude"
  | "remove_claude";

export const integrationConsentCopy: Record<
  IntegrationMutationCommand,
  { title: string; description: string; confirmLabel: string }
> = {
  setup_codex: {
    title: "Set up the Codex integration?",
    description:
      "Koed will add its marked Codex integration block and Supported Capture Hook. Unrelated settings, credentials, and other clients remain untouched.",
    confirmLabel: "Set up Codex"
  },
  repair_codex: {
    title: "Repair the Codex integration?",
    description:
      "Koed will replace only its marked Codex integration block and Supported Capture Hook. Unrelated settings and credentials remain untouched.",
    confirmLabel: "Repair Codex"
  },
  remove_codex: {
    title: "Remove the Codex integration?",
    description:
      "Koed will remove only its marked Codex integration block. Unrelated settings and credentials remain untouched.",
    confirmLabel: "Remove Codex"
  },
  setup_pi: {
    title: "Set up the Pi integration?",
    description:
      "Koed will register its local package in your active global Pi profile. It preserves unrelated Pi settings, packages, and provider credentials.",
    confirmLabel: "Set up Pi"
  },
  repair_pi: {
    title: "Repair the Pi integration?",
    description:
      "Koed will replace only its package in the active Pi profile. Unrelated packages, settings, and provider credentials remain untouched.",
    confirmLabel: "Repair Pi"
  },
  remove_pi: {
    title: "Remove the Pi integration?",
    description:
      "Koed will remove only its package from the active Pi profile and preserve unrelated packages, settings, and provider credentials.",
    confirmLabel: "Remove Pi"
  },
  setup_antigravity: {
    title: "Connect Antigravity?",
    description:
      "Koed will Capture eligible new Antigravity Conversations from both supported local installations, including one installed later. It will not import older history, change Google sign-in, or grant tool permissions.",
    confirmLabel: "Connect Antigravity"
  },
  repair_antigravity: {
    title: "Repair the Antigravity integration?",
    description:
      "Koed will restore its own MCP Server and Capture Hooks and connect both supported installations, including one installed later. Unrelated settings and credentials stay unchanged.",
    confirmLabel: "Repair Antigravity"
  },
  remove_antigravity: {
    title: "Disconnect Antigravity?",
    description:
      "Koed will stop Capture and Historical Import from both supported installations and remove only its own integration entries. Existing Memory and Antigravity Conversations are kept.",
    confirmLabel: "Disconnect Antigravity"
  },
  setup_claude: {
    title: "Set up the Claude Code integration?",
    description:
      "Koed will add its MCP Server and Supported Capture Hook to Claude Code settings. It preserves unrelated settings, hooks, and provider credentials.",
    confirmLabel: "Set up Claude Code"
  },
  repair_claude: {
    title: "Repair the Claude Code integration?",
    description:
      "Koed will replace only its MCP Server and Supported Capture Hook entries in Claude Code. Unrelated settings, hooks, and provider credentials remain untouched.",
    confirmLabel: "Repair Claude Code"
  },
  remove_claude: {
    title: "Remove the Claude Code integration?",
    description:
      "Koed will remove only its owned MCP Server and Supported Capture Hook entries. Unrelated settings, hooks, and provider credentials remain untouched.",
    confirmLabel: "Remove Claude Code"
  }
};
