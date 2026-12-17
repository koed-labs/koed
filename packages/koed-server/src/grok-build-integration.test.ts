import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { it, expect, onTestFinished } from "vitest";
import {
  readGrokBuildConsent,
  type GrokBuildInstallation
} from "@koed-labs/shared/ai-client-connections";
import {
  readGrokBuildRegistration,
  installGrokBuildRegistrations,
  removeGrokBuildRegistrations
} from "./grok-build-integration.js";
import {
  grokBuildFiles,
  grokBuildRegistrationFingerprint
} from "./grok-build-registration.js";

function fixture() {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "koed-grok-setup-"))
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "koed");
  const spec = (installation: GrokBuildInstallation) => {
    const profile = path.join(root, installation);
    mkdirSync(profile);
    return {
      profile,
      installation,
      mcp: {
        command: "/bin/node",
        args: ["/demo/cli.js"],
        env: { KOED_HOME: home }
      },
      hookCommand: "/demo/hook " + installation
    };
  };
  const cli = spec("cli"),
    desktop = spec("desktop");
  const consent = (entry: typeof cli) =>
    readGrokBuildConsent(
      home,
      entry.installation,
      grokBuildRegistrationFingerprint(home, entry)
    );
  return { home, cli, desktop, consent };
}

const verified = () => Promise.resolve(true);
it("preflights both installations before changing the first file", async () => {
  const { home, cli, desktop, consent } = fixture();
  writeFileSync(
    grokBuildFiles(desktop).mcp,
    '{"mcpServers":{"koed":{"command":"custom"}}}'
  );
  expect(
    (await installGrokBuildRegistrations(home, [cli, desktop], verified)).ok
  ).toBe(false);
  expect(existsSync(grokBuildFiles(cli).hooks)).toBe(false);
  expect(existsSync(grokBuildFiles(cli).mcp)).toBe(false);
  expect(consent(cli)).toBeNull();
});

it("rolls back only its own unchanged edits when verification fails", async () => {
  const { home, cli, desktop, consent } = fixture();
  const config = grokBuildFiles(cli).mcp;
  writeFileSync(config, "# existing");
  const result = await installGrokBuildRegistrations(
    home,
    [cli, desktop],
    (spec) => {
      if (spec === desktop)
        writeFileSync(grokBuildFiles(desktop).mcp, '{"userEdit":true}');
      return Promise.resolve(true);
    }
  );
  expect(result.ok).toBe(false);
  expect(readFileSync(config, "utf8")).toBe("# existing");
  expect(readFileSync(grokBuildFiles(desktop).mcp, "utf8")).toBe(
    '{"userEdit":true}'
  );
  for (const entry of [cli, desktop]) {
    expect(existsSync(grokBuildFiles(entry).hooks)).toBe(false);
    expect(consent(entry)).toBeNull();
  }
});

it("allows a later Disconnect to win while setup verifies", async () => {
  const { home, cli, desktop, consent } = fixture();
  const result = await installGrokBuildRegistrations(
    home,
    [cli, desktop],
    async (spec) => {
      if (spec === cli) {
        const other = await installGrokBuildRegistrations(
          home,
          [desktop],
          verified
        );
        if (other.ok) throw new Error("overlapping setup");
        removeGrokBuildRegistrations(home, [cli]);
      }
      return true;
    }
  );
  expect(result.ok).toBe(false);
  expect(consent(cli)).toBeNull();
  expect(consent(desktop)).toBeNull();
  for (const entry of [cli, desktop])
    expect(existsSync(grokBuildFiles(entry).hooks)).toBe(false);
});

it("keeps the CLI connected if a later Desktop install fails", async () => {
  const { home, cli, desktop, consent } = fixture();
  const initial = await installGrokBuildRegistrations(home, [cli], verified);
  expect(initial.ok).toBe(true);
  const original = consent(cli);
  expect(original).toBeTruthy();
  expect(consent(desktop)).toBeNull();
  expect(
    (
      await installGrokBuildRegistrations(home, [cli, desktop], (spec) =>
        Promise.resolve(spec === cli)
      )
    ).ok
  ).toBe(false);
  expect(consent(cli)).toEqual(original);
  expect(consent(desktop)).toBeNull();
  const config = grokBuildFiles(cli).mcp;
  writeFileSync(
    config,
    "# user changed this\n[mcp_servers.koed]\ncommand='other'"
  );
  writeFileSync(grokBuildFiles(cli).hooks, "{}");
  expect(removeGrokBuildRegistrations(home, [cli]).ok).toBe(false);
  expect(consent(cli)).toBeNull();
  expect(readFileSync(config, "utf8")).toContain("command='other'");
});

it("rejects a symlinked hooks directory and never writes through it", async () => {
  const { home, cli, desktop } = fixture();
  symlinkSync(desktop.profile, path.join(cli.profile, "hooks"));
  expect((await installGrokBuildRegistrations(home, [cli], verified)).ok).toBe(
    false
  );
  expect(existsSync(path.join(desktop.profile, "koed.json"))).toBe(false);
});

it("rechecks the exact registered hooks, MCP entry and live grant without reading transcripts", async () => {
  const { home, cli, desktop } = fixture();
  expect(
    (await installGrokBuildRegistrations(home, [cli, desktop], verified)).ok
  ).toBe(true);
  for (const spec of [cli, desktop]) {
    const read = () => readGrokBuildRegistration(home, spec.installation);
    expect(read()).toMatchObject({
      installation: spec.installation,
      profile: spec.profile,
      revision: 1
    });
    for (const file of Object.values(grokBuildFiles(spec))) {
      const original = readFileSync(file);
      writeFileSync(file, "{}");
      expect(read()).toBeNull();
      writeFileSync(file, original);
    }
    expect(read()).not.toBeNull();
    expect(removeGrokBuildRegistrations(home, [spec]).ok).toBe(true);
    expect(read()).toBeNull();
  }
});

it("restores both registrations when native verification fails after a runtime upgrade", async () => {
  const { home, cli, desktop, consent } = fixture();
  const original = [cli, desktop];
  expect(
    (await installGrokBuildRegistrations(home, original, verified)).ok
  ).toBe(true);
  const grants = original.map(consent);
  const upgraded = original.map((spec) => ({
    ...spec,
    hookCommand: "/new/hook " + spec.installation,
    mcp: { ...spec.mcp, args: ["/new/cli.js"] }
  }));
  const result = await installGrokBuildRegistrations(
    home,
    upgraded,
    async (spec) => spec.installation === "cli"
  );
  expect(result.ok).toBe(false);
  expect(original.map(consent)).toEqual(grants);
  for (const spec of original) {
    expect(
      readGrokBuildRegistration(home, spec.installation)?.fingerprint
    ).toBe(grokBuildRegistrationFingerprint(home, spec));
  }
});
