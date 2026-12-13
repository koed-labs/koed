import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDesktopCliInstallManager } from "./manager.js";

const directory = "C:\\Programs\\Koed & Co\\resources\\windows-native\\bin";

it("uses the bundled command and changes only the user PATH with consent", async () => {
  let configured = false;
  const path = vi.fn(async (op: string) => {
    if (op !== "inspect") configured = op === "add";
    return { configured, managed: configured };
  });
  const manager = createDesktopCliInstallManager({
    platform: "win32",
    appPath: "app",
    helperPath: "helper",
    cliPath: "entry",
    koedHome: "home",
    expectedVersion: "1.7.0",
    currentPath: directory,
    probeHelper: async () => true,
    windowsCommand: { launcher: () => win32.join(directory, "koed.exe"), path }
  });
  expect(await manager.launcher("inspect")).toMatchObject({
    windowsPath: "absent",
    pathVisible: false,
    pathConfigured: false
  });
  await expect(manager.updatePath("add", false)).rejects.toThrow(/consent/);
  await manager.updatePath("add", true);
  expect(await manager.launcher("inspect")).toMatchObject({
    windowsPath: "managed",
    pathConfigured: true
  });
  await expect(manager.updatePath("remove", false)).rejects.toThrow(/consent/);
  await manager.updatePath("remove", true);
  expect(await manager.launcher("remove")).toMatchObject({
    windowsPath: "absent",
    ownership: "koed",
    target: "valid"
  });
  expect(path.mock.calls).toEqual(
    ["inspect", "add", "inspect", "remove", "inspect"].map((op) => [
      op,
      directory
    ])
  );
});

describe.runIf(process.platform === "win32")(
  "Windows user PATH operations",
  () => {
    // No registry access or broadcast. Run the same PowerShell operation against
    // a local variable store in a new non-interactive process for each case.
    function run(input: {
      user?: string;
      machine?: string;
      owned?: string;
      install?: string;
      failRecord?: boolean;
      ops: string[];
    }) {
      const script = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$state = @{ value=$env:TEST_USER; owned=$env:TEST_OWNED; writes=0; notifications=0 }
function Notify-EnvironmentChange { $state.notifications++ }
function Read-InstallLocation { $env:TEST_ROOT }
function Read-UserPath { @{ Value=$state.value; Kind='ExpandString' } }
function Read-MachinePath { [string]$env:TEST_MACHINE }
function Read-ManagedDirectory { $state.owned }
function Write-ManagedDirectory($next) {
  if ($env:TEST_FAIL) { throw 'fixture write failed' }
  $state.owned=$next
}
function Write-UserPath($before,$next) {
  if ($before.Value -cne $state.value) { throw 'Unexpected prior value.' }
  $state.value=$next; $state.writes++
}
${readFileSync(join(import.meta.dirname, "../../build/windows-path.ps1"), "utf8")}
try {
  foreach ($step in $env:TEST_STEPS.Split(',')) {
    $state.status = Invoke-KoedPath $step $env:KOED_BIN | ConvertFrom-Json
  }
} catch { $state.error = $_.Exception.Message }
$state | ConvertTo-Json -Compress
`;
      return JSON.parse(
        execFileSync(
          join(
            process.env.SystemRoot!,
            "System32/WindowsPowerShell/v1.0/powershell.exe"
          ),
          ["-NoProfile", "-NonInteractive", "-Command", script],
          {
            windowsHide: true,
            timeout: 10000,
            encoding: "utf8",
            env: {
              ...process.env,
              TEST_USER: input.user,
              TEST_OWNED: input.owned,
              TEST_MACHINE: input.machine,
              TEST_ROOT: input.install ?? "C:\\Programs\\Koed & Co",
              TEST_STEPS: input.ops.join(","),
              KOED_BIN: directory,
              TEST_FAIL: input.failRecord ? "1" : undefined
            }
          }
        )
      );
    }

    it("round trips raw user entries without expanding, reordering or dropping empty segments", () => {
      const user = "%SystemRoot%\\System32;;C:\\Work \u96ea;";
      expect(run({ user, ops: ["add", "add", "inspect"] })).toEqual({
        value: user + ";" + directory,
        owned: directory,
        writes: 1,
        notifications: 1,
        status: { configured: true, managed: true }
      });
      expect(
        run({ user, ops: ["add", "remove", "remove", "inspect"] })
      ).toEqual({
        value: user,
        owned: null,
        writes: 2,
        notifications: 2,
        status: { configured: false, managed: false }
      });
    });
    it("round trips a missing user PATH", () => {
      expect(run({ ops: ["add", "remove"] })).toMatchObject({
        value: null,
        owned: null,
        writes: 2
      });
    });
    it("restores the original PATH if ownership cannot be recorded", () => {
      const user = "C:\\Tools";
      expect(run({ user, failRecord: true, ops: ["add"] })).toMatchObject({
        value: user,
        owned: null,
        writes: 2,
        notifications: 0,
        error: expect.stringMatching(/rolled back/)
      });
    });
    it("respects a manual or machine entry", () => {
      for (const source of [
        { user: directory.toUpperCase() + "\\\\" },
        { machine: directory }
      ]) {
        expect(
          run({ ...source, ops: ["inspect", "add", "remove"] })
        ).toMatchObject({
          owned: null,
          writes: 0,
          status: { configured: true, managed: false }
        });
      }
    });
    it("preserves edited or duplicate managed entries", () => {
      for (const user of [
        directory.toUpperCase(),
        directory + ";" + directory
      ]) {
        expect(run({ user, owned: directory, ops: ["remove"] })).toMatchObject({
          value: user,
          owned: directory,
          writes: 0,
          error: expect.stringMatching(/changed or duplicated/)
        });
      }
    });
    it("rejects a moved app and conflicting command without modifying PATH", () => {
      const root = mkdtempSync(join(tmpdir(), "koed-path-"));
      try {
        writeFileSync(join(root, "koed.cmd"), "fixture");
        expect(run({ machine: root, ops: ["add"] })).toMatchObject({
          writes: 0,
          error: expect.stringMatching(/precedence/)
        });
        expect(run({ install: root, ops: ["add"] })).toMatchObject({
          writes: 0,
          error: expect.stringMatching(/Install Koed/)
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
);
