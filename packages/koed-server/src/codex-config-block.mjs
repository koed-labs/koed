import { getStaticTOMLValue, parseTOML } from "toml-eslint-parser";
import { basename, dirname, isAbsolute, join } from "node:path";

const codexHookEvents = [
  ["PreToolUse", 10],
  ["SessionStart", 10],
  ["UserPromptSubmit", 10],
  ["PostToolUse", 10],
  ["Stop", 30],
  ["SubagentStart", 10],
  ["SubagentStop", 30]
];

/** @param {{ nodeCommand: string, mcpName: string, captureHookPath: string, koedHome: string }} config */
function codexHookPairs({ nodeCommand, mcpName, captureHookPath, koedHome }) {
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
  return codexHookEvents.map(
    ([eventName, timeout]) => `[[hooks.${eventName}]]
${eventName === "PreToolUse" ? `matcher = ${JSON.stringify(`mcp__${mcpName}__memory_answer`)}\n` : ""}[[hooks.${eventName}.hooks]]
type = "command"
command = ${JSON.stringify(hookCommand)}
timeout = ${timeout}`
  );
}

/** @param {{ nodeCommand: string, mcpName: string, mcpCliPath: string, captureHookPath: string, koedHome: string }} config */
function codexConfigSections({
  nodeCommand,
  mcpName,
  mcpCliPath,
  captureHookPath,
  koedHome
}) {
  const hookBlocks = codexHookPairs({
    nodeCommand,
    mcpName,
    captureHookPath,
    koedHome
  }).join("\n\n");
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
  return parseCodexProgram(content).body[0].body;
}

/** @param {string} content */
function parseCodexProgram(content) {
  try {
    return parseTOML(content);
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
  if (!hasOnlyTrailingEndMarker(content)) return content;
  const withoutHooks = stripOrphanedCodexHooks(content, config.mcpName);
  if (withoutHooks !== content) return withoutHooks;
  return (
    stripGenerated(content, config.mcpName, false, config.koedHome) ?? content
  );
}

/** @param {string} content */
function hasOnlyTrailingEndMarker(content) {
  return (
    content.trimEnd().endsWith("# <<< koed") &&
    !/^\s*# >>> koed\s*$/m.test(content) &&
    (content.match(/^[\t ]*# <<< koed[\t ]*\r?$/gm) ?? []).length === 1 &&
    !/"""|'''/.test(content)
  );
}

// `codex mcp remove` deletes the server and our opening marker, but leaves
// the generated hooks and closing marker. Only recover the complete hook set.
/** @param {string} content @param {string} mcpName */
export function stripOrphanedCodexHooks(content, mcpName) {
  if (!hasOnlyTrailingEndMarker(content)) return content;
  try {
    const program = parseCodexProgram(content);
    const servers = getStaticTOMLValue(program).mcp_servers;
    if (servers && Object.hasOwn(servers, mcpName)) return content;
    const { remaining, removed } = stripGeneratedHooks(
      content,
      program.body[0].body.filter((node) => node.type === "TOMLTable"),
      mcpName
    );
    const events = new Set(removed.map(({ event }) => event));
    const commands = new Set(removed.map(({ command }) => command));
    if (
      removed.length !== codexHookEvents.length ||
      events.size !== codexHookEvents.length ||
      commands.size !== 1
    )
      return content;
    return remaining.trimEnd().slice(0, -"# <<< koed".length);
  } catch {
    // The caller's marker check reports the conflict and leaves files intact.
    return content;
  }
}

// Each unmarked hook must match an entire generated pair, even if its
// server was removed or now points at another runtime.
function generatedPair(command, mcpName, pair) {
  try {
    const args = command
      .match(/"(?:[^"\\]|\\.)*"/g)
      ?.map((arg) => JSON.parse(arg));
    if (args?.length !== 6) return false;
    const [nodeCommand, captureHookPath, , koedHome] = args;
    return (
      Boolean(nodeCommand) &&
      isAbsolute(koedHome) &&
      isRuntimeFile(captureHookPath, "capture-hook.js") &&
      codexHookPairs({
        nodeCommand,
        mcpName,
        captureHookPath,
        koedHome
      }).includes(pair)
    );
  } catch {
    return false;
  }
}

function isRuntimeFile(file, name) {
  return (
    typeof file === "string" &&
    isAbsolute(file) &&
    basename(file) === name &&
    basename(dirname(file)) === "dist" &&
    basename(dirname(dirname(file))) === "mcp-server"
  );
}

function stripGeneratedHooks(content, tables, mcpName) {
  // Group nested tables by the event and its array index. A third
  // table can belong to the same event even if it appears further down.
  const groups = new Map();
  for (const table of tables) {
    const [root, event, index] = table.resolvedKey;
    if (root !== "hooks") continue;
    const key = JSON.stringify([event, index]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(table);
  }
  const removed = [];
  let result = "";
  let offset = 0;
  for (const group of groups.values()) {
    const command = group
      .flatMap((table) => table.body)
      .find(
        ({ key, value }) =>
          (key.keys[0].name ?? key.keys[0].value) === "command" &&
          isKoedHookCommand(value.value, mcpName)
      )?.value.value;
    if (!command) continue;
    const start = group[0].range[0];
    const end = group.at(-1).range[1];
    if (
      group.length !== 2 ||
      !generatedPair(
        command,
        mcpName,
        content.slice(start, end).replaceAll("\r\n", "\n")
      )
    ) {
      throw hookConflict();
    }
    removed.push({ event: group[0].resolvedKey[1], command });
    result += content.slice(offset, start);
    offset = end;
  }
  const remaining = result + content.slice(offset);
  // Hooks can also be inline arrays or tables. Report any Koed command left
  // in one of those forms instead of appending a second hook for its event.
  if (
    hasKoedHook(getStaticTOMLValue(parseCodexProgram(remaining)).hooks, mcpName)
  )
    throw hookConflict();
  return { remaining, removed };
}

function hookConflict() {
  return new Error(
    "Cannot safely replace the existing Codex Capture Hook. Check the Koed hooks in config.toml."
  );
}

function isKoedHookCommand(command, mcpName) {
  return (
    typeof command === "string" &&
    command.includes("capture-hook.js") &&
    command.includes(`mcp__${mcpName}__memory_answer`)
  );
}

function hasKoedHook(value, mcpName) {
  if (typeof value !== "object" || value === null) return false;
  return (
    isKoedHookCommand(value.command, mcpName) ||
    Object.values(value).some((entry) => hasKoedHook(entry, mcpName))
  );
}

/** @param {string} content @param {string} mcpName */
export function stripUnmarkedCodexBlock(content, mcpName) {
  const tables = parseCodexConfig(content).filter(
    (node) => node.type === "TOMLTable"
  );
  content = stripGeneratedHooks(content, tables, mcpName).remaining;
  const isServer = (node) =>
    node.resolvedKey?.[0] === "mcp_servers" && node.resolvedKey[1] === mcpName;
  if (!tables.some(isServer)) return content;
  const remaining = /"""|'''/.test(content)
    ? undefined
    : stripGenerated(content, mcpName, true);
  if (remaining === undefined || parseCodexConfig(remaining).some(isServer))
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
  if (!isRuntimeFile(cli, "cli.js")) return;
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
  if (!unmarked) {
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
