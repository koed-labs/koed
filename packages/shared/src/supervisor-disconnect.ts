import process from "node:process";

interface SupervisorProcess {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  connected?: boolean;
  once(event: "disconnect", listener: () => void): unknown;
}

/** Consume the private marker before children inherit the environment. */
export function takeSupervisorDisconnect(
  source: SupervisorProcess = process
): (shutdown: () => void) => void {
  const supervised =
    source.platform === "win32" && source.env.KOED_SUPERVISOR_IPC === "1";
  if (supervised) delete source.env.KOED_SUPERVISOR_IPC;
  return (shutdown) => {
    if (!supervised) return;
    if (source.connected) source.once("disconnect", shutdown);
    else shutdown();
  };
}
