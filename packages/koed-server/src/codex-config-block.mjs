import { parseTOML } from "toml-eslint-parser";
import { basename, dirname, isAbsolute, join } from "node:path";

/** @param {{ nodeCommand: string, mcpName: string, mcpCliPath: string, captureHookPath: string, koedHome: string }} config */
function codexConfigSections({
  nodeCommand,
  mcpName,
  mcpCliPath,
  captureHookPath,
  koedHome
}) {
  const hookCommand = [
    nodeCommand,
    captureHookPath,
    "--koed-home",
    koedHome,
    "--memory-tool",
    `mcp__${mcpName}__memory_answer`
  ]
    .map((value) => JSON.stringify(value))
    .join(" ");
  const hookEvents = [
    ["PreToolUse", 10],
    ["SessionStart", 10],
    ["UserPromptSubmit", 10],
    ["PostToolUse", 10],
    ["Stop", 30],
    ["SubagentStart", 10],
    ["SubagentStop", 30]
  ];
  const hookBlocks = hookEvents
    .map(
      ([eventName, timeout]) => `[[hooks.${eventName}]]
${eventName === "PreToolUse" ? `matcher = ${JSON.stringify(`mcp__${mcpName}__memory_answer`)}\n` : ""}[[hooks.${eventName}.hooks]]
type = "command"
command = ${JSON.stringify(hookCommand)}
timeout = ${timeout}`
    )
    .join("\n\n");
  const header = `mcp_servers.${mcpName}`;
  const tables = [
    `[${header}]\ncommand = ${JSON.stringify(nodeCommand)}\nargs = [${JSON.stringify(mcpCliPath)}]\nenabled = true`,
    ...[
      "memory_answer",
      "memory_answer_result",
      "memory_answer_cancel",
      "memory_workspaces"
    ].map((tool) => `[${header}.tools.${tool}]\napproval_mode = "approve"`),
    `[${header}.env]\nKOED_HOME = ${JSON.stringify(koedHome)}`
  ];
  return { tables, hooks: hookBlocks };
}

/** @param {Parameters<typeof codexConfigSections>[0]} config */
export function renderCodexBlock(config) {
  const { tables, hooks } = codexConfigSections(config);
  return `# >>> koed\n${tables.join("\n\n")}\n\n${hooks}\n# <<< koed\n`;
}

/** @param {string} content */
function parseCodexConfig(content) {
  try {
    return parseTOML(content).body[0].body;
  } catch {
    // Parser errors can contain private configuration values.
    throw new Error(
      "Cannot safely update the Codex configuration. Check config.toml for invalid TOML or conflicting server and hook entries."
    );
  }
}

// Parse the complete candidate before either file changes. TOML treats dotted
// keys and inline tables as definitions even without a matching table header.
/** @param {string} remaining @param {Parameters<typeof renderCodexBlock>[0]} config */
export function appendCodexBlock(remaining, config) {
  const next = `${remaining.trimEnd()}\n\n${renderCodexBlock(config)}`;
  parseCodexConfig(next);
  return next;
}

// Some Codex rewrites move MCP tables into name order, omit enabled=true, and
// leave only our closing marker after the hooks. Recover this one known shape.
// Returning the original text lets the existing marker check reject ambiguous edits.
/** @param {string} content @param {Parameters<typeof renderCodexBlock>[0]} config */
export function stripReorderedCodexBlock(content, config) {
  if (
    !content.trimEnd().endsWith("# <<< koed") ||
    /^\s*# >>> koed\s*$/m.test(content)
  )
    return content;
  if (
    (content.match(/^[\t ]*# <<< koed[\t ]*\r?$/gm) ?? []).length !== 1 ||
    /"""|'''/.test(content)
  )
    return content;
  return (
    stripGenerated(content, config.mcpName, false, config.koedHome) ?? content
  );
}

// Unmarked entries are recoverable only when the runtime, home, MCP tables
// and any removed hooks match what Koed writes. Never append a second table
// over an ambiguous or unrelated server using the same name.
/** @param {string} content @param {string} mcpName */
export function stripUnmarkedCodexBlock(content, mcpName) {
  const collision = new RegExp(
    String.raw`^[ \t]*\[\s*["']?mcp_servers["']?\s*\.\s*["']?${mcpName}["']?\s*[.\]]`,
    "m"
  );
  if (!collision.test(content)) return content;
  const remaining = /"""|'''/.test(content)
    ? undefined
    : stripGenerated(content, mcpName, true);
  if (remaining === undefined || collision.test(remaining))
    throw new Error(
      "Cannot safely replace the existing Codex MCP Server entry. Check the configured name and Koed hooks."
    );
  return remaining;
}

/** @param {string} content @param {string} mcpName @param {boolean} unmarked @param {string} [koedHome] */
function stripGenerated(content, mcpName, unmarked, koedHome) {
  const header = `[mcp_servers.${mcpName}]`;
  const tables = content.split(/(?=^\[)/m);
  const server = tables.find((table) => table.split(/\r?\n/, 1)[0] === header);
  if (!server) return;
  let cli;
  let command;
  try {
    const args = JSON.parse(/^args = (.+)$/m.exec(server)?.[1] ?? "");
    command = JSON.parse(/^command = (.+)$/m.exec(server)?.[1] ?? "");
    if (
      !Array.isArray(args) ||
      args.length !== 1 ||
      typeof command !== "string"
    )
      return;
    cli = args[0];
  } catch {
    return;
  }
  if (
    typeof cli !== "string" ||
    !isAbsolute(cli) ||
    basename(cli) !== "cli.js" ||
    basename(dirname(cli)) !== "dist" ||
    basename(dirname(dirname(cli))) !== "mcp-server"
  )
    return;
  const captureHookPath = join(dirname(cli), "capture-hook.js");
  if (unmarked) {
    const env = tables.find((table) =>
      table.startsWith(`[mcp_servers.${mcpName}.env]`)
    );
    try {
      koedHome = JSON.parse(/^KOED_HOME = (.+)$/m.exec(env ?? "")?.[1] ?? "");
    } catch {
      return;
    }
  }
  if (typeof koedHome !== "string" || !isAbsolute(koedHome)) return;
  const expected = codexConfigSections({
    mcpName,
    koedHome,
    nodeCommand: command,
    mcpCliPath: cli,
    captureHookPath
  });
  let remaining = content;
  const newline = server.includes("\r\n") ? "\r\n" : "\n";
  if (unmarked) {
    // Each event and its nested command table form one generated pair.
    // Match whole pairs only, preserving neighboring user hooks.
    const pairs = new Set(expected.hooks.split("\n\n"));
    remaining = remaining
      .split(/(?=^\[(?!\[hooks\.\w+\.hooks\]\]))/m)
      .filter((part) => !pairs.has(part.trimEnd().replaceAll("\r\n", "\n")))
      .join("");
  } else {
    const hooks = (expected.hooks + "\n# <<< koed").replaceAll("\n", newline);
    const trimmed = content.trimEnd();
    if (!trimmed.endsWith(newline + hooks)) return;
    remaining = content.slice(0, trimmed.length - hooks.length);
  }
  if (remaining.includes(captureHookPath)) return;
  const expectedTables = new Map(
    expected.tables.map((table) => [table.split("\n", 1)[0], table])
  );
  // Keep every other table byte for byte, including other tools and user hooks.
  const retained = [];
  for (const table of remaining.split(/(?=^\[)/m)) {
    const name = table.split(/\r?\n/, 1)[0];
    if (name !== header && !name.startsWith(header.slice(0, -1) + ".")) {
      retained.push(table);
      continue;
    }
    const expectedTable = expectedTables.get(name);
    const actual = table.trimEnd().replaceAll("\r\n", "\n");
    if (!expectedTable) return;
    const matchesImplicitEnabled =
      name === header &&
      actual === expectedTable.replace("\nenabled = true", "");
    if (actual !== expectedTable && !matchesImplicitEnabled) return;
    expectedTables.delete(name);
  }
  if (
    expectedTables.has(header) ||
    expectedTables.has(header.slice(0, -1) + ".env]")
  )
    return;
  if (!unmarked && expectedTables.size) return;
  return retained.join("");
}
