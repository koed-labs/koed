import { takeSupervisorDisconnect } from "@koed-labs/shared";
import { reopenInstalledWindowsServer } from "@koed-labs/shared/windows-installed";
import { loadApiEnv, resolveApiEnv } from "./env-config.js";

const onSupervisorDisconnect = takeSupervisorDisconnect();
if (
  process.platform === "win32" &&
  process.env.KOED_WINDOWS_DESKTOP_SLOT !== undefined
)
  reopenInstalledWindowsServer(process.env);
loadApiEnv();
const { buildServer } = await import("./server/index.js");
const { host, port } = resolveApiEnv();
const app = await buildServer();
try {
  await app.listen({ host, port });
} catch (error) {
  app.log.error(
    { event: { name: "api.listen.failed", category: "lifecycle" }, err: error },
    "api listen failed"
  );
  process.exit(1);
}
onSupervisorDisconnect(() => {
  void app.close().then(
    () => process.exit(0),
    () => process.exit(1)
  );
});
