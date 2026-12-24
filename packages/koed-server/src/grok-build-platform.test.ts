import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { readGrokBuildRegistration } from "./grok-build-integration.js";
import { manageGrokBuild } from "./grok-build-product.js";
import {
  isGrokBuildCliPath,
  resolveGrokBuildExecutable,
  supportsGrokBuild
} from "./grok-build-platform.js";
import { collectKoedServerStatus } from "./status.js";

it.each([
  ["linux", "x64", true, false],
  ["linux", "arm64", true, false],
  ["linux", "arm", false, false],
  ["darwin", "arm64", true, true],
  ["darwin", "x64", false, false],
  ["win32", "x64", false, false]
] as const)(
  "detects Grok Build installations on %s %s",
  (platform, arch, cli, desktop) => {
    expect(supportsGrokBuild("cli", platform, arch)).toBe(cli);
    expect(supportsGrokBuild("desktop", platform, arch)).toBe(desktop);
  }
);

function fixture(wsl: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "koed-grok-platform-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, wsl ? ".local/bin" : "bin");
  const profile = join(root, wsl ? "Custom profile" : ".grok");
  const dist = join(root, "packages/mcp-server/dist");
  const home = join(root, "Koed's home");
  for (const dir of [bin, profile, dist]) mkdirSync(dir, { recursive: true });
  for (const file of ["cli.js", "capture-hook.js"])
    writeFileSync(join(dist, file), "");
  const env = {
    HOME: root,
    KOED_HOME: home,
    KOED_REPO_ROOT: root,
    MEMORY_NODE_COMMAND: process.execPath,
    PATH: wsl ? "/mnt/c/Program Files/Grok:relative" : bin,
    ...(wsl ? { WSL_DISTRO_NAME: "Ubuntu", GROK_HOME: profile } : {})
  };
  const executable = join(bin, "grok");
  // Exercise the real process, discovery and verification paths. Only the
  // unified CLI's responses are simulated.
  writeFileSync(
    executable,
    "#!" +
      process.execPath +
      "\n" +
      String.raw`
const fs = require("node:fs"), path = require("node:path");
const profile = process.env.GROK_HOME;
if (profile !== ${JSON.stringify(profile)} || process.env.GROK_SHARED_DAEMON !== "false") process.exit(1);
const args = process.argv.slice(2).join(" ");
if (args === "--version") {
  console.log("grok 2.0.21 (fixture) [unified]");
  process.exit(0);
}
if (args === "inspect --json" && fs.existsSync(path.join(profile, "wait"))) {
  fs.writeFileSync(path.join(profile, "inspecting"), "");
  const deadline = Date.now() + 3500;
  while (fs.existsSync(path.join(profile, "wait"))) {
    if (Date.now() > deadline) process.exit(1);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
const file = path.join(profile, "config.toml");
const hooks = path.join(profile, "hooks");
const config = fs.readFileSync(file, "utf8").split("[mcp_servers.koed]\n")[1];
const [server, env] = config.split("[mcp_servers.koed.env]\n");
const fields = text => Object.fromEntries(text.split("\n").filter(line => line.includes(" = ")).map(line => {
  const i = line.indexOf(" = ");
  return [line.slice(0, i), JSON.parse(line.slice(i + 3))];
}));
const entry = fields(server);
if (args === "mcp list --json") {
  console.log(JSON.stringify([{...entry, env: fields(env), name: "koed", enabled: true, scope: "user"}]));
} else if (args === "inspect --json") {
  const events = JSON.parse(fs.readFileSync(path.join(hooks, "koed.json"))).hooks;
  console.log(JSON.stringify({
    channel: "unified",
    mcpServers: [{name: "koed", transport: "stdio", target: entry.command, source: {type: "configToml", path: file}}],
    hooks: Object.entries(events).map(([key, actions]) => ({
      event: key.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase(),
      target: actions[0].hooks[0].command, hookType: "command",
      matcher: null, source: {type: "user", path: hooks}
    }))
  }));
} else process.exit(1);
`,
    { mode: 0o700 }
  );
  return { root, home, env, executable, profile };
}

it
  .skipIf(
    process.platform !== "linux" &&
      !(process.platform === "darwin" && process.arch === "arm64")
  )
  .each([false, true])(
  "connects, reports, repairs and removes a native CLI (WSL environment=%s)",
  async (wsl) => {
    const { root, home, env, profile, executable } = fixture(wsl);
    const hook = join(profile, "hooks/koed.json");
    expect(resolveGrokBuildExecutable(env)).toBe(executable);
    const setup = await manageGrokBuild("setup", ["cli"], env);
    expect(setup.ok).toBe(true);
    expect(readGrokBuildRegistration(home, "cli")?.profile).toBe(profile);
    const status = await collectKoedServerStatus(env, {
      appRuntime: null,
      desktopRuntimeCapability: null,
      fetch: async () => new Response(null, { status: 503 }),
      spawnSync: () => ({
        status: 1,
        stdout: "",
        stderr: "",
        pid: 0,
        output: [],
        signal: null
      })
    });
    expect(status.grokBuild?.installations).toMatchObject([
      {
        installation: "cli",
        installed: true,
        configured: true,
        connected: true,
        version: "2.0.21",
        profileKind: wsl ? "custom" : "default",
        historyEnabled: true
      },
      { installation: "desktop", installed: false, connected: false }
    ]);
    rmSync(hook);
    expect((await manageGrokBuild("check", [], env)).ok).toBe(false);
    expect((await manageGrokBuild("repair", ["cli"], env)).ok).toBe(true);
    expect(existsSync(hook)).toBe(true);
    expect((await manageGrokBuild("disableHistory", ["cli"], env)).ok).toBe(
      true
    );
    expect((await manageGrokBuild("remove", ["cli"], env)).ok).toBe(true);
    expect(existsSync(hook)).toBe(false);
    expect(existsSync(join(root, ".cursor"))).toBe(false);
  }
);

it.skipIf(process.platform === "win32")(
  "rejects a Windows executable linked into a WSL bin directory",
  () => {
    const { root, env, executable } = fixture(true);
    const windows = join(root, "grok.exe");
    writeFileSync(windows, "", { mode: 0o700 });
    rmSync(executable);
    symlinkSync(windows, executable);
    expect(() => resolveGrokBuildExecutable(env)).toThrow("inside WSL");
  }
);

it.skipIf(process.platform === "win32")(
  "keeps WSL executables and profiles on Linux paths",
  () => {
    const env = { WSL_INTEROP: "/run/WSL/1_interop" };
    expect(isGrokBuildCliPath(env, "/mnt/c/Users/alice/.grok")).toBe(false);
    expect(isGrokBuildCliPath(env, "/home/../mnt/D/bin")).toBe(false);
    expect(isGrokBuildCliPath(env, "relative/bin")).toBe(false);
    expect(isGrokBuildCliPath(env, "/home/alice/.grok")).toBe(true);
    expect(isGrokBuildCliPath(env, "/mnt/code/bin")).toBe(true);
  }
);

it.skipIf(process.platform !== "linux")(
  "rejects Desktop on Linux before changing either profile",
  async () => {
    const { env, root, profile } = fixture(true);
    const result = await manageGrokBuild("setup", ["cli", "desktop"], env);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Use --cli");
    expect(result.permissions).not.toContain("Desktop");
    expect(existsSync(join(profile, "config.toml"))).toBe(false);
    expect(existsSync(join(root, ".cursor"))).toBe(false);
  }
);

it.skipIf(!supportsGrokBuild("cli"))(
  "keeps the supervisor event loop responsive during a slow CLI status probe",
  async () => {
    const { env, profile } = fixture(false);
    expect((await manageGrokBuild("setup", ["cli"], env)).ok).toBe(true);
    const wait = join(profile, "wait");
    writeFileSync(wait, "");
    const status = manageGrokBuild("check", [], env);
    // The child cannot return a healthy result until the parent processes
    // another event while inspection is in flight.
    try {
      await vi.waitFor(
        () => expect(existsSync(join(profile, "inspecting"))).toBe(true),
        { timeout: 5000 }
      );
    } finally {
      rmSync(wait, { force: true });
    }
    expect((await status).ok).toBe(true);
  }
);
