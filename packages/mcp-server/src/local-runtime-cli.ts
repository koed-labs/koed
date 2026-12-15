#!/usr/bin/env node
import { startLocalAiRuntime } from "./local-runtime-server.js";
import { logger } from "./logger.js";
import { takeSupervisorDisconnect } from "@koed-labs/shared";
import { reopenInstalledWindowsServer } from "@koed-labs/shared/windows-installed";

const onSupervisorDisconnect = takeSupervisorDisconnect();
if (
  process.platform === "win32" &&
  process.env.KOED_WINDOWS_DESKTOP_SLOT !== undefined
)
  reopenInstalledWindowsServer(process.env);
const runtime = await startLocalAiRuntime();
let stopping = false;

const stop = async (exitCode: number) => {
  if (stopping) return;
  stopping = true;
  logger.info("Koed local AI runtime shutting down");
  await runtime.close();
  process.exit(exitCode);
};

onSupervisorDisconnect(() => {
  void stop(0).catch(() => process.exit(1));
});
process.once("SIGINT", () => void stop(130));
process.once("SIGTERM", () => void stop(143));

await new Promise(() => undefined);
