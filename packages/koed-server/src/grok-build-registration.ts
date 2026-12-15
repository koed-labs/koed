import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { canonicalJsonStringify } from "@koed-labs/shared";
import type { GrokBuildInstallation } from "@koed-labs/shared/ai-client-connections";
import { z } from "zod";

type McpEntry = {
  command: string;
  args: string[];
  env: Record<string, string>;
};
export interface GrokBuildRegistrationSpec {
  profile: string;
  installation: GrokBuildInstallation;
  mcp: McpEntry;
  hookCommand: string;
}

export function grokBuildRegistrationFingerprint(
  koedHome: string,
  spec: GrokBuildRegistrationSpec
) {
  if (
    spec.mcp.env.KOED_HOME !== koedHome ||
    !path.isAbsolute(koedHome) ||
    !path.isAbsolute(spec.profile)
  )
    throw new Error(
      "Grok Build registration has a different profile or KOED_HOME."
    );
  return createHash("sha256")
    .update(canonicalJsonStringify(spec))
    .digest("hex");
}

export interface GrokBuildFiles {
  mcp: string | null;
  hooks: string | null;
}

const cliEvents = {
  UserPromptSubmit: "user_prompt_submit",
  PreToolUse: "pre_tool_use",
  Stop: "stop",
  StopFailure: "stop_failure",
  SessionEnd: "session_end"
};
const desktopEvents = [
  "beforeSubmitPrompt",
  "preToolUse",
  "beforeMCPExecution",
  "afterMCPExecution",
  "stop",
  "sessionEnd"
];
const object = z.record(
  z.string().refine((key) => key !== "__proto__"),
  z.unknown()
);
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const conflict = (): never => {
  throw new Error("Grok Build registration conflicts with an existing entry.");
};
function parse(text: string | null) {
  if (text === null) return {};
  try {
    return object.parse(JSON.parse(text));
  } catch {
    return conflict();
  }
}

export function grokBuildFiles(spec: GrokBuildRegistrationSpec) {
  return spec.installation === "cli"
    ? {
        mcp: path.join(spec.profile, "config.toml"),
        hooks: path.join(spec.profile, "hooks", "koed.json")
      }
    : {
        mcp: path.join(spec.profile, "mcp.json"),
        hooks: path.join(spec.profile, "hooks.json")
      };
}

const marker = "# >>> Koed Grok Build MCP";
// The native add/remove commands rewrote unrelated TOML comments in tests.
// Append one exact block and let Grok validate the effective configuration.
function tomlBlock({ command, args, env }: McpEntry) {
  const quote = (s: string) => {
    if ([...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
      return conflict();
    return JSON.stringify(s);
  };
  const lines = [
    "",
    marker,
    "[mcp_servers.koed]",
    "command = " + quote(command),
    "args = [" + args.map(quote).join(", ") + "]",
    "[mcp_servers.koed.env]"
  ];
  for (const [key, value] of Object.entries(env).sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) return conflict();
    lines.push(key + " = " + quote(value));
  }
  return [...lines, "# <<< Koed Grok Build MCP", ""].join("\n");
}

function cliFiles(
  spec: GrokBuildRegistrationSpec,
  before: GrokBuildFiles,
  install: boolean
) {
  const hooks = {
    hooks: Object.fromEntries(
      Object.keys(cliEvents).map((event) => [
        event,
        [{ hooks: [{ type: "command", command: spec.hookCommand }] }]
      ])
    )
  };
  if (before.hooks !== null && !isDeepStrictEqual(parse(before.hooks), hooks))
    return conflict();
  const block = tomlBlock(spec.mcp);
  const current = before.mcp ?? "";
  const remainder = current.replace(block, "");
  if (remainder.includes(marker)) return conflict();
  if (
    install &&
    /^\s*\[\s*mcp_servers\s*\.\s*["']?koed["']?\s*[.\]]/m.test(remainder)
  )
    return conflict();
  const present = current !== remainder;
  if (!install)
    return { mcp: present ? remainder || null : before.mcp, hooks: null };
  return {
    mcp: present ? current : current + block,
    hooks: before.hooks ?? json(hooks)
  };
}

function desktopFiles(
  spec: GrokBuildRegistrationSpec,
  before: GrokBuildFiles,
  install: boolean
) {
  const config = parse(before.mcp);
  const servers = object.parse(
    config.mcpServers === undefined ? {} : config.mcpServers
  );
  if (
    Object.hasOwn(servers, "koed") &&
    !isDeepStrictEqual(servers.koed, spec.mcp)
  )
    return conflict();
  const settings = parse(before.hooks);
  if (settings.version !== undefined && settings.version !== 1)
    return conflict();
  const hooks = object.parse(
    settings.hooks === undefined ? {} : settings.hooks
  );
  const command = { command: spec.hookCommand };
  let changed = false;
  for (const event of desktopEvents) {
    const entries = z
      .array(z.unknown())
      .parse(hooks[event] === undefined ? [] : hooks[event]);
    const others = entries.filter(
      (entry) => !isDeepStrictEqual(entry, command)
    );
    const count = entries.length - others.length;
    if (
      count > 1 ||
      others.some(
        (entry) => object.safeParse(entry).data?.command === spec.hookCommand
      )
    )
      return conflict();
    if (install === (count === 1)) continue;
    changed = true;
    if (install) hooks[event] = [...others, command];
    else if (others.length) hooks[event] = others;
    else delete hooks[event];
  }
  const mcpChanged = install !== Object.hasOwn(servers, "koed");
  if (install) servers.koed = spec.mcp;
  else delete servers.koed;
  return {
    mcp: mcpChanged ? json({ ...config, mcpServers: servers }) : before.mcp,
    hooks: changed ? json({ ...settings, version: 1, hooks }) : before.hooks
  };
}

/** Pure preflight. Inspect every selected installation before writing either. */
export function planGrokBuildRegistration(
  spec: GrokBuildRegistrationSpec,
  before: GrokBuildFiles,
  operation: "install" | "remove"
) {
  return (spec.installation === "cli" ? cliFiles : desktopFiles)(
    spec,
    before,
    operation === "install"
  );
}

// inspect reports provenance but omits argv and environment. mcp list includes
// them, yet can also list servers inherited from Claude or Desktop.
const inspect = z.object({
  channel: z.literal("unified"),
  hooks: z.array(
    z.object({
      event: z.string(),
      hookType: z.string(),
      target: z.string(),
      source: z.object({ type: z.string(), path: z.string() }),
      matcher: z.unknown(),
      vendor: z.string().optional()
    })
  ),
  mcpServers: z.array(
    z.object({
      name: z.string(),
      transport: z.string(),
      target: z.string(),
      source: z.object({ type: z.string(), path: z.string() })
    })
  )
});

export function verifyGrokBuildCli(
  spec: GrokBuildRegistrationSpec,
  inspection: unknown,
  listing: unknown
) {
  if (spec.installation !== "cli") return false;
  const parsed = inspect.safeParse(inspection);
  const listed = z.array(object).safeParse(listing);
  if (!parsed.success || !listed.success) return false;
  const paths = grokBuildFiles(spec);
  const servers = parsed.data.mcpServers.filter(
    (entry) => entry.name === "koed"
  );
  const effective = listed.data.filter((entry) => entry.name === "koed");
  if (
    servers.length !== 1 ||
    servers[0]?.transport !== "stdio" ||
    servers[0].source.type !== "configToml" ||
    servers[0].source.path !== paths.mcp ||
    servers[0].target !== spec.mcp.command ||
    !isDeepStrictEqual(effective, [
      { ...spec.mcp, enabled: true, scope: "user", name: "koed" }
    ])
  )
    return false;
  const owned = parsed.data.hooks.filter(
    (entry) => entry.target === spec.hookCommand
  );
  const events = Object.values(cliEvents);
  return (
    owned.length === events.length &&
    events.every((event) =>
      owned.some(
        (entry) =>
          entry.event === event &&
          entry.source.type === "user" &&
          entry.source.path === path.dirname(paths.hooks) &&
          entry.vendor === undefined &&
          entry.hookType === "command" &&
          entry.matcher === null
      )
    )
  );
}
