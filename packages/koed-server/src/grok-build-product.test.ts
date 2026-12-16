import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { manageGrokBuild } from "./grok-build-product.js";
import { readGrokBuildRegistration } from "./grok-build-integration.js";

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
  const run = (
    operation: Parameters<typeof manageGrokBuild>[0],
    selected: ("cli" | "desktop")[] = []
  ) =>
    manageGrokBuild(
      operation,
      selected,
      { ...environment, KOED_HOME: home },
      undefined,
      {
        runtime: async () => ({
          node: "/bin/node",
          hook: "/test's hook",
          mcp: "/test mcp",
          electron: true
        }),
        discover: (_, id) =>
          installed.has(id)
            ? {
                profile: profiles[id],
                profileKind: id === "cli" ? "custom" : "shared-cursor",
                version: id === "cli" ? "2.0.21" : "3.35.4",
                verify: (spec) =>
                  spec.profile === profiles[id] &&
                  spec.mcp.env.KOED_GROK === id &&
                  spec.mcp.env.ELECTRON_RUN_AS_NODE === "1" &&
                  spec.hookCommand.includes("--source=grok-build-" + id)
              }
            : null
      }
    );
  return { run, root, installed, home, profiles };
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

it("changes history on an existing connection without reinstalling or exposing its consent ID", async () => {
  const { run, home } = fixture();
  expect((await run("enableHistory", ["desktop"])).ok).toBe(false);
  const setup = await run("setup", ["cli", "desktop"]);
  const original = readGrokBuildRegistration(home, "desktop");
  expect(setup.installations.every((row) => !row.historyEnabled)).toBe(true);
  expect((await run("enableHistory", ["cli", "desktop"])).ok).toBe(false);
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
