import {
  createInstalledDesktopEnvironment,
  resolveInstalledDesktopResources
} from "./desktop-cli-authority.js";
import { verifyDesktopRuntimeBundle } from "./desktop-runtime-capability.js";
import { resolveKoedHome, resolveKoedServerPaths } from "./paths.js";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import {
  saveDesktopRunIntent,
  withDesktopDaemonActivationLock
} from "./desktop-daemon.js";
import { observeRuntimeLifecycle } from "./runtime-lifecycle.js";
import { connectSupervisor } from "./desktop-supervisor-client.js";
import { getMacDesktopRuntimeUpdateGate } from "./desktop-runtime-update.js";
import type { KoedServerCliDependencies } from "./cli-contract.js";

export interface InstalledDesktopCliDependencies {
  moduleUrl?: string;
  executable?: string;
  platform?: NodeJS.Platform;
  electronVersion?: string | undefined;
  environment?: NodeJS.ProcessEnv;
  verifyBundle?: typeof verifyDesktopRuntimeBundle;
  runCli?: (
    args: string[],
    dependencies: KoedServerCliDependencies
  ) => Promise<number>;
  stderr?: Pick<NodeJS.WriteStream, "write">;
}

const replaceEnvironment = (
  target: NodeJS.ProcessEnv,
  next: NodeJS.ProcessEnv
): void => {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, next);
};

// Public launcher entry for the CLI shipped inside an installed Koed Desktop.
// Authority comes from this module's real location, the running executable,
// and full bundle verification; nothing in argv or the environment can name
// another resources path or supervisor command.
export async function runInstalledDesktopCli(
  args: string[],
  {
    moduleUrl = import.meta.url,
    executable = process.execPath,
    platform = process.platform,
    electronVersion = process.versions.electron,
    environment = process.env,
    verifyBundle = verifyDesktopRuntimeBundle,
    runCli,
    stderr = process.stderr
  }: InstalledDesktopCliDependencies = {}
): Promise<number> {
  let dependencies: KoedServerCliDependencies;
  try {
    const installation = resolveInstalledDesktopResources({
      moduleUrl,
      executable,
      platform,
      electronVersion
    });
    const desktopRuntimeCapability = verifyBundle(installation.resourcesPath);
    replaceEnvironment(
      environment,
      createInstalledDesktopEnvironment(environment)
    );
    if (platform === "darwin")
      getMacDesktopRuntimeUpdateGate().assertAvailable(
        desktopRuntimeCapability
      );
    dependencies = {
      desktopRuntimeCapability,
      supervisorInvocation: {
        startCommand: installation.entrypoint,
        cwd: resolveKoedHome(environment)
      }
    };
  } catch (error) {
    stderr.write(
      `Koed Desktop CLI could not verify its installation: ${error instanceof Error ? error.message : String(error)}\n`
    );
    return 1;
  }
  const run = runCli ?? (await import("./cli.js")).runKoedServerCli;
  if (platform !== "darwin" || (args[0] !== "stop" && args[0] !== "restart"))
    return run(args, dependencies);
  try {
    return await withDesktopDaemonActivationLock(
      resolveKoedServerPaths(environment),
      async () => {
        getMacDesktopRuntimeUpdateGate().assertAvailable(
          dependencies.desktopRuntimeCapability!
        );
        const paths = resolveKoedServerPaths(environment);
        if (
          args[0] === "restart" &&
          observeRuntimeLifecycle(paths).desktopDaemon
        ) {
          // Only preserve a live daemon, never promote an ordinary CLI start.
          // stopKoedServer still verifies the owner and process before signaling.
          const { restartKoedServer } = await import("./restart.js");
          const resources =
            dependencies.desktopRuntimeCapability!.resourcesPath;
          const entrypoint = resolve(
            dirname(dependencies.supervisorInvocation!.startCommand),
            "desktop-supervisor-entrypoint.js"
          );
          dependencies.restart = (options) =>
            restartKoedServer({
              ...options,
              restartDesktopDaemon: async () => {
                const child = spawn(executable, [entrypoint], {
                  cwd: paths.koedHome,
                  env: environment,
                  detached: true,
                  stdio: ["ignore", "ignore", "ignore", "ipc"]
                });
                await connectSupervisor(child, resources, "daemon");
                try {
                  const live = observeRuntimeLifecycle(paths);
                  if (
                    !child.pid ||
                    live.pid !== child.pid ||
                    !live.desktopDaemon
                  )
                    throw new Error(
                      "Could not verify the restarted Desktop daemon."
                    );
                  saveDesktopRunIntent(paths, resources, {
                    mode: "daemon",
                    stopped: false
                  });
                  return child.pid;
                } finally {
                  if (child.connected) child.disconnect();
                  child.unref();
                }
              }
            });
        }
        return run(args, dependencies);
      }
    );
  } catch (error) {
    stderr.write(
      `Koed Desktop CLI could not ${args[0]} local services: ${error instanceof Error ? error.message : String(error)}\n`
    );
    return 1;
  }
}

if (process.argv[1]?.endsWith("desktop-cli-entrypoint.js")) {
  const args = process.argv.slice(2);
  void runInstalledDesktopCli(args).then(
    (exitCode) => {
      // A foreground supervisor leaves no work behind once it returns.
      if (args[0] === "start" && !args.includes("--daemon"))
        process.exit(exitCode);
      process.exitCode = exitCode;
    },
    (error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
      );
      process.exitCode = 1;
    }
  );
}
