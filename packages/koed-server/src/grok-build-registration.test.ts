import { describe, it, expect } from "vitest";
import {
  grokBuildFiles,
  planGrokBuildRegistration,
  verifyGrokBuildCli,
  type GrokBuildRegistrationSpec
} from "./grok-build-registration.js";

const cli: GrokBuildRegistrationSpec = {
  installation: "cli",
  profile: "/demo/.grok",
  mcp: {
    command: "/bin/node",
    args: ["/demo/Koed App/cli.js"],
    env: { KOED_HOME: "/demo/Koed App" }
  },
  hookCommand: "/bin/node '/demo/Koed App/hook.js' --source=grok-build-cli"
};
const desktop = {
  ...cli,
  installation: "desktop" as const,
  profile: "/demo/.cursor",
  hookCommand: cli.hookCommand.replace("-cli", "-desktop")
};
const empty = { mcp: null, hooks: null };
const config =
  '# keep this comment\r\n[mcp_servers.custom]\r\ncommand = "keep me"';
const events = [
  "user_prompt_submit",
  "pre_tool_use",
  "stop",
  "stop_failure",
  "session_end"
];
const hooks = events.map((event) => ({
  event,
  hookType: "command",
  target: cli.hookCommand,
  source: { type: "user", path: "/demo/.grok/hooks" },
  matcher: null
}));
const server = {
  name: "koed",
  transport: "stdio",
  target: cli.mcp.command,
  source: { type: "configToml", path: "/demo/.grok/config.toml" }
};
const inspection = { channel: "unified", hooks, mcpServers: [server] };
const listed = { ...cli.mcp, enabled: true, scope: "user", name: "koed" };

describe("Grok Build registration preflight", () => {
  it("preserves custom TOML bytes and settings added after setup", () => {
    const before = { mcp: config, hooks: null };
    const next = planGrokBuildRegistration(cli, before, "install");
    expect(next.mcp?.startsWith(config)).toBe(true);
    expect(next.mcp).toContain('KOED_HOME = "/demo/Koed App"');
    expect(planGrokBuildRegistration(cli, next, "install")).toEqual(next);
    const later = '\n[other]\nkey = "edited"\n';
    expect(
      planGrokBuildRegistration(
        cli,
        { ...next, mcp: next.mcp + later },
        "remove"
      )
    ).toEqual({ ...before, mcp: config + later });
    expect(grokBuildFiles(cli)).toEqual({
      mcp: "/demo/.grok/config.toml",
      hooks: "/demo/.grok/hooks/koed.json"
    });
  });
  it("preserves Desktop tools, hook order and approvals across setup and removal", () => {
    const initial = {
      version: 1,
      hooks: {
        preToolUse: [{ command: "first", matcher: "Shell" }],
        afterFileEdit: [{ command: "custom" }]
      }
    };
    const servers = {
      mcpServers: { custom: { enabled: false, command: "/demo/other" } },
      approvals: ["keep"]
    };
    const next = planGrokBuildRegistration(
      desktop,
      { hooks: JSON.stringify(initial), mcp: JSON.stringify(servers) },
      "install"
    );
    expect(JSON.parse(next.hooks!)).toMatchObject({
      hooks: {
        preToolUse: [
          ...initial.hooks.preToolUse,
          { command: desktop.hookCommand }
        ]
      }
    });
    expect(planGrokBuildRegistration(desktop, next, "install")).toEqual(next);
    const removed = planGrokBuildRegistration(desktop, next, "remove");
    expect(JSON.parse(removed.mcp!)).toEqual(servers);
    expect(JSON.parse(removed.hooks!)).toEqual(initial);
    expect(grokBuildFiles(desktop)).toEqual({
      mcp: "/demo/.cursor/mcp.json",
      hooks: "/demo/.cursor/hooks.json"
    });
  });
  it.each([cli, desktop])(
    "preserves another Koed home on $installation",
    (spec) => {
      const next = planGrokBuildRegistration(spec, empty, "install");
      const other = {
        ...spec,
        mcp: { ...spec.mcp, env: { KOED_HOME: "/different" } }
      };
      for (const op of ["install", "remove"] as const)
        expect(() => planGrokBuildRegistration(other, next, op)).toThrow(
          /conflict/
        );
    }
  );
  it("rejects custom CLI and Desktop keys, malformed JSON and custom hook options", () => {
    for (const mcp of ["[mcp_servers.koed]", '[mcp_servers."koed".env]'])
      expect(() =>
        planGrokBuildRegistration(cli, { ...empty, mcp }, "install")
      ).toThrow();
    expect(() =>
      planGrokBuildRegistration(cli, { ...empty, hooks: "{}" }, "install")
    ).toThrow();
    for (const hooks of [
      "{",
      "null",
      '{"version":2}',
      JSON.stringify({
        hooks: { stop: [{ command: desktop.hookCommand, timeout: 2 }] }
      })
    ])
      expect(() =>
        planGrokBuildRegistration(desktop, { ...empty, hooks }, "install")
      ).toThrow();
    expect(() =>
      planGrokBuildRegistration(
        desktop,
        { ...empty, mcp: '{"mcpServers":{"koed":{"command":"custom"}}}' },
        "install"
      )
    ).toThrow();
  });
});

it("requires the effective user entry and every native hook in the selected CLI profile", () => {
  expect(verifyGrokBuildCli(cli, inspection, [listed, { name: "other" }])).toBe(
    true
  );
  for (const source of [
    { type: "cursorMcpJson", path: "/demo/.cursor/mcp.json" },
    { type: "claudeJson", path: "/demo/.claude.json" },
    { type: "configToml", path: "/other/config.toml" }
  ]) {
    expect(
      verifyGrokBuildCli(
        cli,
        { ...inspection, mcpServers: [{ ...server, source }] },
        [listed]
      )
    ).toBe(false);
  }
  for (const override of [
    { enabled: false },
    { scope: "project" },
    { env: { KOED_HOME: "/other" } },
    { args: ["/other"] },
    { source: "~/.cursor/mcp.json" }
  ])
    expect(
      verifyGrokBuildCli(cli, inspection, [{ ...listed, ...override }])
    ).toBe(false);
  for (const bad of [
    [],
    hooks.slice(1),
    [...hooks, hooks[0]],
    hooks.map((h) => ({ ...h, vendor: "claude" }))
  ])
    expect(
      verifyGrokBuildCli(cli, { ...inspection, hooks: bad }, [listed])
    ).toBe(false);
});

it.each([cli, desktop])(
  "onboarding refuses customized $installation entries",
  (spec) => {
    const prior = {
      ...spec,
      mcp: {
        command: "/bin/node",
        args: ["/old/mcp-server/dist/cli.js"],
        env: { KOED_HOME: "/old", KOED_GROK: spec.installation }
      },
      hookCommand:
        "'/bin/node' '/old/mcp-server/dist/capture-hook.js' '--source=grok-build-" +
        spec.installation +
        "' '--koed-home' '/old'"
    };
    const files = planGrokBuildRegistration(prior, empty, "install");
    for (const partial of [
      { ...empty, mcp: files.mcp },
      { ...empty, hooks: files.hooks }
    ]) {
      expect(planGrokBuildRegistration(spec, partial, "onboard")).toEqual(
        planGrokBuildRegistration(spec, empty, "install")
      );
    }
    const mcp =
      spec.installation === "cli"
        ? files.mcp!.replace(
            "[mcp_servers.koed]",
            "[mcp_servers.koed]\ncustom = true"
          )
        : files.mcp!.replace('"command":', '"custom": true, "command":');
    expect(() =>
      planGrokBuildRegistration(spec, { ...files, mcp }, "onboard")
    ).toThrow();
    const hooks = files.hooks!.replace(
      '"command":',
      '"timeout": 32, "command":'
    );
    expect(() =>
      planGrokBuildRegistration(spec, { ...files, hooks }, "onboard")
    ).toThrow();
    expect(() => planGrokBuildRegistration(spec, files, "remove")).toThrow();
  }
);
