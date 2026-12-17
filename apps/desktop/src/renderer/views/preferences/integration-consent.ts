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
      "Koed will add its settings and Supported Capture Hook to Codex.",
    confirmLabel: "Set up Codex"
  },
  repair_codex: {
    title: "Repair the Codex integration?",
    description:
      "Koed will replace only its own Codex settings and Supported Capture Hook.",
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
    description: "Koed will add its package to your active global Pi profile.",
    confirmLabel: "Set up Pi"
  },
  repair_pi: {
    title: "Repair the Pi integration?",
    description:
      "Koed will replace only its package in your active global Pi profile.",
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
    description: "Koed will capture Conversations from your regular profile.",
    confirmLabel: "Connect Antigravity"
  },
  repair_antigravity: {
    title: "Repair the Antigravity integration?",
    description:
      "Koed can replace another Koed installation’s hooks and MCP Server entry.",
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
      "Koed will add its MCP Server entry and Supported Capture Hook.",
    confirmLabel: "Set up Claude Code"
  },
  repair_claude: {
    title: "Repair the Claude Code integration?",
    description:
      "Koed will repair its MCP Server entry and Supported Capture Hook.",
    confirmLabel: "Repair Claude Code"
  },
  remove_claude: {
    title: "Remove the Claude Code integration?",
    description:
      "Koed will remove only its owned MCP Server and Supported Capture Hook entries. Unrelated settings, hooks, and provider credentials remain untouched.",
    confirmLabel: "Remove Claude Code"
  }
};

export function conflictingMcpEntryName(details?: Record<string, unknown>) {
  return details?.mcpEntryConflict === true &&
    typeof details.mcpName === "string"
    ? details.mcpName
    : null;
}

export function integrationConsentArgs(
  command: string,
  conflictingMcpName?: string | null
) {
  return {
    operatorConsented: true,
    ...(command === "repair_claude" && conflictingMcpName
      ? { replaceMcpEntryNamed: conflictingMcpName }
      : {})
  };
}

export function integrationConsentDescription(
  command: IntegrationMutationCommand,
  conflictingMcpName?: string | null
): string {
  return command === "repair_claude" && conflictingMcpName
    ? `Koed will replace the MCP Server entry named “${conflictingMcpName}” in your Claude Code user settings. This entry belongs to another integration. Claude Code will no longer connect to that server through this entry. Koed will also update its Supported Capture Hook.`
    : integrationConsentCopy[command].description;
}
