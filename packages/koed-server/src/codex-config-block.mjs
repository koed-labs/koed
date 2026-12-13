import { basename, dirname, isAbsolute, join } from "node:path";

// Clients may invoke cmd, PowerShell or Bash. A fully quoted executable is
// an expression in PowerShell. Keep the drive prefix outside the quotes
// and accept only path characters that stay literal in all three shells.
/** @param {string} path */
function hookPath(path) {
  const value = path.replaceAll("\\", "/");
  if (!/^[A-Za-z]:\/[\p{L}\p{M}\p{N} _./()+,&'@-]+$/u.test(value))
    throw new Error("Unsupported Windows path for the Capture Hook.");
  return value;
}

/** @param {string} executable @param {string} home @param {string} name */
export function windowsHookCommand(executable, home, name) {
  if (!/^[A-Za-z0-9_-]+$/.test(name))
    throw new Error("Invalid Windows Capture Hook MCP name.");
  const launcher = hookPath(executable);
  return `${launcher.slice(0, 3)}"${launcher.slice(3)}" --koed-home "${hookPath(home)}" --memory-tool mcp__${name}__memory_answer`;
}

/** @param {{ nodeCommand: string, mcpName: string, mcpCliPath: string, captureHookPath: string, koedHome: string, windowsLauncher?: string }} config */
function codexConfigSections({
  nodeCommand,
  mcpName,
  mcpCliPath,
  captureHookPath,
  koedHome,
  windowsLauncher
}) {
  if (!/^[A-Za-z0-9_-]+$/.test(mcpName))
    throw new Error("MEMORY_MCP_NAME must be a TOML bare server name.");
  const hookCommand =
    windowsLauncher !== undefined
      ? windowsHookCommand(windowsLauncher, koedHome, mcpName)
      : [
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
    `[${header}.env]\nKOED_HOME = ${JSON.stringify(koedHome)}` +
      (windowsLauncher !== undefined ? '\nELECTRON_RUN_AS_NODE = "1"' : "")
  ];
  return { tables, hooks: hookBlocks };
}

/** @param {Parameters<typeof codexConfigSections>[0]} config */
export function renderCodexBlock(config) {
  const { tables, hooks } = codexConfigSections(config);
  return `# >>> koed\n${tables.join("\n\n")}\n\n${hooks}\n# <<< koed\n`;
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
  const header = `[mcp_servers.${config.mcpName}]`;
  const tables = content.split(/(?=^\[)/m);
  const server = tables.find((table) => table.split(/\r?\n/, 1)[0] === header);
  if (!server) return content;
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
      return content;
    cli = args[0];
  } catch {
    return content;
  }
  if (
    typeof cli !== "string" ||
    !isAbsolute(cli) ||
    basename(cli) !== "cli.js" ||
    basename(dirname(cli)) !== "dist" ||
    basename(dirname(dirname(cli))) !== "mcp-server"
  )
    return content;
  const captureHookPath = join(dirname(cli), "capture-hook.js");
  if (
    config.windowsLauncher &&
    (cli !== config.mcpCliPath || command !== config.nodeCommand)
  )
    return content;
  const expected = codexConfigSections({
    ...config,
    nodeCommand: command,
    mcpCliPath: cli,
    captureHookPath
  });
  const newline = server.includes("\r\n") ? "\r\n" : "\n";
  const hooks = (expected.hooks + "\n# <<< koed").replaceAll("\n", newline);
  const trimmed = content.trimEnd();
  if (!trimmed.endsWith(newline + hooks)) return content;
  const beforeHooks = content.slice(0, trimmed.length - hooks.length);
  if (beforeHooks.includes(captureHookPath)) return content;

  const expectedTables = new Map(
    expected.tables.map((table) => [table.split("\n", 1)[0], table])
  );
  // Keep every other table byte for byte, including other tools and user hooks.
  const retained = [];
  for (const table of beforeHooks.split(/(?=^\[)/m)) {
    const name = table.split(/\r?\n/, 1)[0];
    if (name !== header && !name.startsWith(header.slice(0, -1) + ".")) {
      retained.push(table);
      continue;
    }
    const expectedTable = expectedTables.get(name);
    const actual = table.trimEnd().replaceAll("\r\n", "\n");
    if (!expectedTable) return content;
    const matchesImplicitEnabled =
      name === header &&
      actual === expectedTable.replace("\nenabled = true", "");
    if (actual !== expectedTable && !matchesImplicitEnabled) return content;
    expectedTables.delete(name);
  }
  return expectedTables.size === 0 ? retained.join("") : content;
}
