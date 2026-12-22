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

export function grokBuildFiles(
  spec: Pick<GrokBuildRegistrationSpec, "profile" | "installation">
) {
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

// Recognize only the shapes emitted by registrationSpec. Never execute the
// previous command or rely on the old runtime still being on disk.
const absolute = z.string().refine((value) => path.isAbsolute(value));
const generatedMcp = z.strictObject({
  command: absolute,
  args: z.tuple([
    absolute.refine((value) => value.endsWith("/mcp-server/dist/cli.js"))
  ]),
  env: z.strictObject({
    KOED_HOME: absolute,
    KOED_GROK: z.enum(["cli", "desktop"]),
    ELECTRON_RUN_AS_NODE: z.literal("1").optional()
  })
});

function generatedHook(command: unknown, installation: GrokBuildInstallation) {
  if (typeof command !== "string") return false;
  const match =
    /^(?:ELECTRON_RUN_AS_NODE=1 )?'\/(?:[^']|'\\'')+' '\/(?:[^']|'\\'')*\/mcp-server\/dist\/capture-hook\.js' '--source=grok-build-(cli|desktop)' '--koed-home' '\/(?:[^']|'\\'')+'$/.exec(
      command
    );
  return match?.[1] === installation;
}

// Parse the few generated assignments, then require an exact round trip.
// A user edit anywhere inside the marked block remains a conflict.
function previousCliBlock(text: string) {
  const start = text.indexOf("\n" + marker + "\n");
  if (start < 0 || /"""|'''/.test(text)) return;
  const end = text.indexOf("\n# <<< Koed Grok Build MCP\n", start);
  if (end < 0) return;
  const lines = text.slice(start, end).split("\n");
  const read = (key: string): unknown => {
    const prefix = key + " = ";
    const line = lines.find((line) => line.startsWith(prefix));
    return line && JSON.parse(line.slice(prefix.length));
  };
  const parsed = generatedMcp.safeParse({
    command: read("command"),
    args: read("args"),
    env: {
      KOED_HOME: read("KOED_HOME"),
      KOED_GROK: read("KOED_GROK"),
      ...(lines.some((line) => line.startsWith("ELECTRON_RUN_AS_NODE = "))
        ? { ELECTRON_RUN_AS_NODE: read("ELECTRON_RUN_AS_NODE") }
        : {})
    }
  });
  if (!parsed.success || parsed.data.env.KOED_GROK !== "cli") return;
  const block = tomlBlock(parsed.data);
  return text.startsWith(block, start) ? block : undefined;
}

export function hasGrokBuildEntry(
  installation: GrokBuildInstallation,
  files: GrokBuildFiles
) {
  if (installation === "cli")
    return (
      !!previousCliBlock(files.mcp ?? "") ||
      !!previousCliHook(parse(files.hooks))
    );
  const servers = object.safeParse(parse(files.mcp).mcpServers).data;
  const hooks = object.safeParse(parse(files.hooks).hooks).data;
  return (
    generatedMcp.safeParse(servers?.koed).data?.env.KOED_GROK === "desktop" ||
    desktopEvents.some((event) => {
      const entries = hooks?.[event];
      return (
        Array.isArray(entries) &&
        entries.some((entry: unknown) =>
          generatedHook(object.safeParse(entry).data?.command, "desktop")
        )
      );
    })
  );
}

function previousCliHook(existing: Record<string, unknown>) {
  const stop = object.safeParse(existing.hooks).data?.Stop;
  const command = z
    .tuple([z.object({ hooks: z.tuple([z.object({ command: z.string() })]) })])
    .safeParse(stop).data?.[0].hooks[0].command;
  return (
    !!command &&
    generatedHook(command, "cli") &&
    isDeepStrictEqual(existing, cliHooks(command))
  );
}

function cliHooks(command: string) {
  return {
    hooks: Object.fromEntries(
      Object.keys(cliEvents).map((event) => [
        event,
        [{ hooks: [{ type: "command", command }] }]
      ])
    )
  };
}

function cliFiles(
  spec: GrokBuildRegistrationSpec,
  before: GrokBuildFiles,
  install: boolean,
  onboarding: boolean
) {
  const hooks = cliHooks(spec.hookCommand);
  const existing = parse(before.hooks);
  const sameHooks = isDeepStrictEqual(existing, hooks);
  if (before.hooks !== null && !sameHooks) {
    if (!onboarding || !previousCliHook(existing)) return conflict();
  }
  const block = tomlBlock(spec.mcp);
  let current = before.mcp ?? "";
  if (onboarding && !current.includes(block)) {
    const prior = previousCliBlock(current);
    if (prior) current = current.replace(prior, () => block);
  }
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
    hooks: sameHooks ? before.hooks : json(hooks)
  };
}

function desktopFiles(
  spec: GrokBuildRegistrationSpec,
  before: GrokBuildFiles,
  install: boolean,
  onboarding: boolean
) {
  const config = parse(before.mcp);
  const servers = object.parse(
    config.mcpServers === undefined ? {} : config.mcpServers
  );
  const sameMcp = isDeepStrictEqual(servers.koed, spec.mcp);
  if (
    Object.hasOwn(servers, "koed") &&
    !sameMcp &&
    (!onboarding ||
      generatedMcp.safeParse(servers.koed).data?.env.KOED_GROK !== "desktop")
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
    if (onboarding) {
      const others = entries.filter((entry) => {
        const candidate = object.safeParse(entry).data;
        if (!candidate || !generatedHook(candidate.command, "desktop"))
          return !isDeepStrictEqual(entry, command);
        if (Object.keys(candidate).length !== 1) return conflict();
        return false;
      });
      const next = [...others, command];
      if (!isDeepStrictEqual(entries, next)) {
        hooks[event] = next;
        changed = true;
      }
      continue;
    }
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
  const mcpChanged = install ? !sameMcp : Object.hasOwn(servers, "koed");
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
  operation: "install" | "remove" | "onboard"
) {
  return (spec.installation === "cli" ? cliFiles : desktopFiles)(
    spec,
    before,
    operation !== "remove",
    operation === "onboard"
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
