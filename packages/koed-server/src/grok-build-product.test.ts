import {
  existsSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { inspectHistoricalIngestion } from "./status.js";
import {
  confirmPendingHistory,
  readAiClientConnections
} from "@koed-labs/shared/ai-client-connections";
import { manageGrokBuild } from "./grok-build-product.js";
import { grokBuildFiles } from "./grok-build-registration.js";
import {
  readGrokBuildRegistration,
  readOwnedGrokBuildSpec
} from "./grok-build-integration.js";

function fixture(environment: NodeJS.ProcessEnv = {}) {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "koed-grok-product-"))
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const profiles = {
    cli: path.join(root, "cli"),
    desktop: path.join(root, "desktop")
  };
  for (const profile of Object.values(profiles)) mkdirSync(profile);
  const home = path.join(root, "Koed home");
  const installed = new Set(["cli", "desktop"]);
  const files = {
    node: "/bin/node",
    hook: "/test's hook",
    mcp: "/test mcp",
    electron: true
  };
  const run = (
    operation: Parameters<typeof manageGrokBuild>[0],
    selected: ("cli" | "desktop")[] = [],
    koedHome = home
  ) =>
    manageGrokBuild(
      operation,
      selected,
      { ...environment, KOED_HOME: koedHome },
      undefined,
      {
        runtime: async () => ({ ...files }),
        discover: async (_, id) =>
          installed.has(id)
            ? {
                profile: profiles[id],
                profileKind: id === "cli" ? "custom" : "shared-cursor",
                version: id === "cli" ? "2.0.21" : "3.35.4",
                verify: async (spec) =>
                  spec.profile === profiles[id] &&
                  spec.mcp.env.KOED_GROK === id &&
                  spec.mcp.env.ELECTRON_RUN_AS_NODE === "1" &&
                  spec.hookCommand.includes("--source=grok-build-" + id)
              }
            : null
      }
    );
  return { run, root, installed, home, profiles, files };
}
it.each(["cli", "desktop"] as const)(
  "never adds the sibling of %s on discovery or Repair",
  async (first) => {
    const { run, root, installed, home, profiles } = fixture();
    const other = first === "cli" ? "desktop" : "cli";
    installed.delete(other);
    expect((await run("setup")).ok).toBe(false);
    expect((await run("setup", [first, other])).ok).toBe(false);
    expect(readGrokBuildRegistration(home, first)).toBeNull();
    const result = await run("setup", [first]);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain(root);
    expect(
      result.installations.find((entry) => entry.installation === first)
    ).toMatchObject(
      first === "cli"
        ? { version: "2.0.21", profileKind: "custom" }
        : { version: "3.35.4", profileKind: "shared-cursor" }
    );
    expect(
      result.installations.find((entry) => entry.installation === other)
    ).toMatchObject({ version: null, profileKind: null });
    installed.add(other);
    expect((await run("repair", [other])).ok).toBe(false);
    expect(
      (await run("check")).installations.find(
        (row) => row.installation === other
      )
    ).toMatchObject({ installed: true, configured: false, connected: false });
    rmSync(
      path.join(
        profiles[first],
        first === "cli" ? "hooks/koed.json" : "hooks.json"
      )
    );
    expect((await run("check")).ok).toBe(false);
    expect((await run("repair")).ok).toBe(true);
    expect(readGrokBuildRegistration(home, other)).toBeNull();
    expect((await run("setup", [first, other])).ok).toBe(true);
    installed.delete(first);
    expect((await run("remove", [first])).ok).toBe(true);
    expect(readGrokBuildRegistration(home, first)).toBeNull();
    expect(readGrokBuildRegistration(home, other)).not.toBeNull();
    expect((await run("remove")).ok).toBe(true);
  }
);
it.each(["cli", "desktop"] as const)(
  "keeps %s disconnected when removed during runtime preparation",
  async (id) => {
    const { run, home } = fixture();
    for (const operation of ["setup", "repair"] as const) {
      if (operation === "repair")
        expect((await run("setup", [id])).ok).toBe(true);
      // The runtime resolves asynchronously before registration starts.
      const pending = run(operation, [id]);
      const removed = await run("remove", [id]);
      expect(removed.ok).toBe(true);
      expect((await pending).ok).toBe(false);
      expect(readGrokBuildRegistration(home, id)).toBeNull();
      expect(
        (await run("check", [id])).installations.some(
          (entry) => entry.connected
        )
      ).toBe(false);
    }
  }
);

it.each(["cli", "desktop"] as const)(
  "keeps the other installation when %s is unavailable during onboarding",
  async (id) => {
    const { run, installed, home } = fixture({
      KOED_ONBOARDING_DEFER_HISTORY: "1"
    });
    const other = id === "cli" ? "desktop" : "cli";
    installed.delete(id);
    const result = await run("setup", ["cli", "desktop"]);
    expect(result.ok).toBe(false);
    expect(
      result.installations.find((e) => e.installation === other)
    ).toMatchObject({
      connected: true,
      configured: true,
      historyPending: true
    });
    const original = readGrokBuildRegistration(home, other);
    installed.add(id);
    expect((await run("setup", [id])).ok).toBe(true);
    expect(readGrokBuildRegistration(home, other)).toEqual(original);
  }
);
it.each([
  {
    id: "cli",
    name: "config.toml",
    bytes: '[mcp_servers.koed]\ncommand = "custom"'
  },
  {
    id: "desktop",
    name: "mcp.json",
    bytes: '{"mcpServers":{"koed":{"command":"custom"}}}'
  }
] as const)(
  "preserves a conflicting $id entry and defers history for the other installation",
  async ({ id, name, bytes }) => {
    const { run, profiles } = fixture({ KOED_ONBOARDING_DEFER_HISTORY: "1" });
    const file = path.join(profiles[id], name);
    writeFileSync(file, bytes);
    const result = await run("setup", ["cli", "desktop"]);
    expect(result.ok).toBe(false);
    expect(
      result.installations.find((e) => e.installation === id)?.connected
    ).toBe(false);
    expect(
      result.installations.find((e) => e.installation !== id)
    ).toMatchObject({
      connected: true,
      configured: true,
      historyPending: true
    });
    expect(readFileSync(file, "utf8")).toBe(bytes);
  }
);
it("does not retry a revoked grant while connecting both installations", async () => {
  const { run } = fixture({ KOED_ONBOARDING_DEFER_HISTORY: "1" });
  const setup = run("setup", ["cli", "desktop"]);
  await run("remove", ["cli", "desktop"]);
  expect((await setup).installations.every((e) => !e.connected)).toBe(true);
});

it("revokes access even if the local registration is damaged", async () => {
  const { run, home } = fixture();
  await run("setup", ["desktop"]);
  writeFileSync(
    path.join(home, "state", "grok-build", "desktop.json"),
    "invalid"
  );
  const result = await run("remove");
  expect(result.ok).toBe(false);
  expect(result.installations.every((entry) => !entry.connected)).toBe(true);
});

it("allows Connect while Historical Import is disabled", async () => {
  const { run } = fixture({ MEMORY_HISTORICAL_IMPORT_ENABLED: "false" });
  expect((await run("setup", ["cli"])).ok).toBe(true);
  const result = await run("enableHistory", ["cli"]);
  expect(result.ok).toBe(false);
  expect(result.error).toMatch(/Historical Import/);
  expect(result.installations[0]).toMatchObject({
    connected: true,
    configured: true,
    historyAllowed: false,
    historyEnabled: false
  });
});

it.each([true, false])(
  "waits for the shared history choice during onboarding (%s)",
  async (allow) => {
    const { run, home } = fixture({ KOED_ONBOARDING_DEFER_HISTORY: "1" });
    const setup = await run("setup", ["cli", "desktop"]);
    expect(
      setup.installations.every((e) => e.historyPending && !e.historyEnabled)
    ).toBe(true);
    await run("disableHistory", ["cli"]);
    confirmPendingHistory(home, allow);
    const repaired = await run("repair");
    expect(repaired.installations.map((e) => e.historyEnabled)).toEqual([
      false,
      allow
    ]);
    expect(repaired.installations.some((e) => e.historyPending)).toBe(false);
    const record = readAiClientConnections(home)?.clients["grok-build"];
    expect(record?.cli?.historyAwaitingRange).toBeUndefined();
    expect(Boolean(record?.desktop?.historyAwaitingRange)).toBe(!allow);
  }
);
it("changes history on an existing connection without reinstalling or exposing its consent ID", async () => {
  const { run, home } = fixture();
  expect((await run("enableHistory", ["desktop"])).ok).toBe(false);
  const setup = await run("setup", ["cli", "desktop"]);
  const original = readGrokBuildRegistration(home, "desktop");
  expect(setup.installations.every((row) => row.historyEnabled)).toBe(true);
  await run("disableHistory", ["cli"]);
  await run("disableHistory", ["desktop"]);
  expect(
    (await run("repair")).installations.every((e) => !e.historyEnabled)
  ).toBe(true);
  expect((await run("enableHistory")).ok).toBe(false);
  const enabled = await run("enableHistory", ["desktop"]);
  expect(enabled.ok).toBe(true);
  expect(enabled.installations.map((row) => row.historyEnabled)).toEqual([
    false,
    true
  ]);
  expect(enabled.installations[1]?.historyBefore).toBe(
    setup.installations[1]?.historyBefore
  );
  expect(JSON.stringify(enabled)).not.toContain("historyId");
  expect(
    (await run("disableHistory", ["desktop"])).installations[1]?.historyEnabled
  ).toBe(false);
  expect(readGrokBuildRegistration(home, "desktop")).toEqual(original);
});

it("changes both imports atomically without resetting an active selection", async () => {
  const { run, home, installed } = fixture();
  const both = ["cli", "desktop"] as const;
  const grants = () => readAiClientConnections(home)?.clients["grok-build"];
  await run("setup", [...both]);
  const original = grants()!;
  await run("disableHistory", ["desktop"]);
  installed.delete("desktop");
  expect((await run("enableHistory", [...both])).ok).toBe(false);
  expect(grants()?.desktop?.historyId).toBeUndefined();
  installed.add("desktop");
  expect((await run("enableHistory", [...both])).ok).toBe(true);
  expect(grants()?.cli).toEqual(original.cli);
  expect(grants()?.desktop?.historyId).toBeTruthy();
  expect(grants()?.desktop?.historyId).not.toBe(original.desktop?.historyId);
  const revision = grants()!.revision;
  installed.clear();
  expect((await run("disableHistory", [...both])).ok).toBe(true);
  expect(grants()?.revision).toBe(revision + 1);
  for (const id of both) {
    expect(grants()?.[id]?.historyId).toBeUndefined();
    expect(grants()?.[id]?.updatedAt).toEqual(original[id]?.updatedAt);
  }
  expect((await run("remove", [...both])).ok).toBe(true);
  expect(grants()?.cli).toBeUndefined();
  expect(grants()?.desktop).toBeUndefined();
});

it("only shows import progress for the current installation and history grant", async () => {
  const { run, home } = fixture();
  await run("setup", ["cli", "desktop"]);
  const cli = readAiClientConnections(home)?.clients["grok-build"]?.cli;
  expect(cli?.historyId).toBeTruthy();
  for (const installation of ["cli", "desktop"]) {
    writeFileSync(
      path.join(
        home,
        "state",
        "grok-build-" + installation + "-historical-ingestion.json"
      ),
      JSON.stringify({ selectionScope: cli?.historyId })
    );
  }
  const status = () =>
    inspectHistoricalIngestion(
      { koedHome: home },
      { existsSync, readFileSync, now: () => new Date() }
    );
  expect(status()["grok-build-cli"]).toBeDefined();
  expect(status()["grok-build-desktop"]).toBeUndefined();
  await run("disableHistory", ["cli"]);
  expect(status()["grok-build-cli"]).toBeUndefined();
  await run("enableHistory", ["cli"]);
  expect(status()["grok-build-cli"]).toBeUndefined();
});

it("repairs both runtime paths without renewing consent or moving the history cutoff", async () => {
  const { run, files, home, profiles } = fixture();
  const both = ["cli", "desktop"] as const;
  const grants = () => readAiClientConnections(home)!.clients["grok-build"]!;
  writeFileSync(path.join(profiles.cli, "config.toml"), "# retain me");
  writeFileSync(
    path.join(profiles.desktop, "mcp.json"),
    '{"mcpServers":{"other":{"command":"keep"}}}'
  );
  expect((await run("setup", [...both])).ok).toBe(true);
  await run("disableHistory", ["desktop"]);
  const original = grants();
  files.mcp = "/generation-b/cli.js";
  files.hook = "/generation-b/capture-hook.js";
  files.node = "/generation-b/node";
  const check = await run("check");
  expect(check.ok).toBe(false);
  expect(
    check.installations.every((row) => row.connected && !row.configured)
  ).toBe(true);
  expect(grants()).toEqual(original);
  expect((await run("repair")).ok).toBe(true);
  expect((await run("check")).ok).toBe(true);
  expect(grants().revision).toBe(original.revision + 1);
  for (const id of both) {
    const spec = readOwnedGrokBuildSpec(home, id)!;
    const native = grokBuildFiles(spec);
    expect(spec.mcp.args).toEqual([files.mcp]);
    expect(readFileSync(native.mcp, "utf8")).toContain(files.mcp);
    expect(readFileSync(native.hooks, "utf8")).toContain(files.hook);
    expect(readFileSync(native.hooks, "utf8")).not.toContain("test's hook");
    const current = grants()[id]!;
    expect(current.fingerprint).not.toBe(original[id]!.fingerprint);
    expect(current).toEqual({
      ...original[id],
      fingerprint: current.fingerprint
    });
  }
  expect(
    readFileSync(path.join(profiles.cli, "config.toml"), "utf8")
  ).toContain("# retain me");
  expect(
    JSON.parse(readFileSync(path.join(profiles.desktop, "mcp.json"), "utf8"))
  ).toMatchObject({ mcpServers: { other: { command: "keep" } } });
});
it("does not overwrite user changes or migrate a grant to a different profile", async () => {
  const { run, files, home, profiles, root } = fixture();
  expect((await run("setup", ["cli", "desktop"])).ok).toBe(true);
  const original = readAiClientConnections(home);
  const cli = path.join(profiles.cli, "config.toml");
  const desktop = path.join(profiles.desktop, "mcp.json");
  const before = readFileSync(cli, "utf8");
  const saved = readFileSync(desktop, "utf8");
  const edited = saved.replace(files.mcp, "/other");
  writeFileSync(desktop, edited);
  files.mcp = "/new/cli.js";
  expect((await run("repair")).ok).toBe(false);
  expect(readFileSync(desktop, "utf8")).toBe(edited);
  expect(readFileSync(cli, "utf8")).toBe(before);
  writeFileSync(desktop, saved);
  profiles.desktop = path.join(root, "different");
  mkdirSync(profiles.desktop);
  expect((await run("repair")).ok).toBe(false);
  expect(existsSync(path.join(profiles.desktop, "mcp.json"))).toBe(false);
  expect(readAiClientConnections(home)).toEqual(original);
});

it.each(["cli", "desktop"] as const)(
  "revokes both grants in one revision when the %s registration is damaged",
  async (damaged) => {
    const { run, home, profiles } = fixture();
    const both = ["cli", "desktop"] as const;
    expect((await run("setup", [...both])).ok).toBe(true);
    const grants = () => readAiClientConnections(home)!.clients["grok-build"]!;
    const before = grants().revision;
    writeFileSync(
      path.join(home, "state", "grok-build", damaged + ".json"),
      "invalid"
    );
    const result = await run("remove", [...both]);
    expect(result.error).toMatch(/Access revoked/);
    expect(grants()).toEqual({ revision: before + 1 });
    for (const id of both) {
      const hooks = path.join(
        profiles[id],
        id === "cli" ? "hooks/koed.json" : "hooks.json"
      );
      expect(
        existsSync(hooks) &&
          readFileSync(hooks, "utf8").includes("--source=grok-build-")
      ).toBe(id === damaged);
    }
  }
);

it("replaces both native Grok Build registrations from a previous home only on onboarding", async () => {
  const environment: NodeJS.ProcessEnv = {};
  const { run, root, home, profiles, files } = fixture(environment);
  const previous = path.join(root, "old user's home");
  const both = ["cli", "desktop"] as const;
  const cli = path.join(profiles.cli, "config.toml");
  const mcp = path.join(profiles.desktop, "mcp.json");
  const hooks = path.join(profiles.desktop, "hooks.json");
  const custom =
    '# user settings\r\n[mcp_servers.other]\r\ncommand = "untouched"';
  const unrelated = { command: "my-command", matcher: "Shell" };
  writeFileSync(cli, custom);
  writeFileSync(
    mcp,
    JSON.stringify({ mcpServers: { other: unrelated }, approvals: ["keep"] })
  );
  writeFileSync(
    hooks,
    JSON.stringify({
      version: 1,
      hooks: { stop: [unrelated], other: [unrelated] }
    })
  );
  files.hook = "/old/mcp-server/dist/capture-hook.js";
  files.mcp = "/old/mcp-server/dist/cli.js";
  expect((await run("setup", [...both], previous)).ok).toBe(true);
  const oldConnections = readAiClientConnections(previous);
  files.hook = "/new/mcp-server/dist/capture-hook.js";
  files.mcp = "/new/mcp-server/dist/cli.js";
  expect(
    (await run("check")).installations.every(
      (row) => row.existingIntegration && !row.connected
    )
  ).toBe(true);
  expect((await run("setup", [...both])).ok).toBe(false);
  environment.KOED_ONBOARDING_DEFER_HISTORY = "1";
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await run("setup", [...both]);
    expect(result.ok).toBe(true);
    for (const id of both) {
      const spec = readOwnedGrokBuildSpec(home, id)!;
      const native = grokBuildFiles(spec);
      const server = readFileSync(native.mcp, "utf8");
      const commands = readFileSync(native.hooks, "utf8");
      expect(server).toContain(files.mcp);
      expect(server).not.toContain(previous);
      expect(commands).not.toContain(previous);
      expect(commands.split(files.hook)).toHaveLength(id === "cli" ? 6 : 7);
    }
  }
  expect(readFileSync(cli, "utf8").startsWith(custom)).toBe(true);
  expect(readFileSync(cli, "utf8").split("[mcp_servers.koed]")).toHaveLength(2);
  expect(JSON.parse(readFileSync(mcp, "utf8"))).toMatchObject({
    mcpServers: { other: unrelated },
    approvals: ["keep"]
  });
  expect(JSON.parse(readFileSync(hooks, "utf8"))).toMatchObject({
    hooks: {
      stop: [
        unrelated,
        { command: readOwnedGrokBuildSpec(home, "desktop")!.hookCommand }
      ],
      other: [unrelated]
    }
  });
  expect(readAiClientConnections(previous)).toEqual(oldConnections);
});
