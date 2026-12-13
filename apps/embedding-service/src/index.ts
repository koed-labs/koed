import {
  loadEmbeddingServiceEnv,
  resolveEnv,
  verifyEmbeddingModelArtifact
} from "./env-config.js";
import { createEmbeddingLogger } from "./logging.js";
import { EmbeddingRuntime } from "./runtime.js";
import {
  createEmbeddingService,
  createNodeHttpServer,
  listenNodeHttpServer
} from "./server.js";

loadEmbeddingServiceEnv();
const config = resolveEnv();
const logger = createEmbeddingLogger(config.logLevel);
const runtime = new EmbeddingRuntime(config, logger);
let shutdownPromise: Promise<void> | null = null;
let server: ReturnType<typeof createNodeHttpServer> | undefined;

const shutdown = (): Promise<void> => {
  shutdownPromise ??= Promise.all([
    new Promise<void>((resolve) => {
      if (!server) return resolve();
      server.close(() => resolve());
      server.closeIdleConnections();
    }),
    runtime.shutdownRuntime()
  ]).then(() => undefined);
  return shutdownPromise;
};
const requestShutdown = () => {
  void shutdown().then(
    () => process.exit(0),
    () => process.exit(1)
  );
};
// Listen before model loading: the Windows supervisor may go away during
// startup. Standalone and POSIX launches do not require an IPC channel.
if (process.connected) process.once("disconnect", requestShutdown);
process.once("SIGINT", requestShutdown);
process.once("SIGTERM", requestShutdown);

const start = async (): Promise<void> => {
  await verifyEmbeddingModelArtifact(config);
  await runtime.loadEmbeddingModel();

  const service = createEmbeddingService(config, runtime, logger);
  server = createNodeHttpServer(service);
  await listenNodeHttpServer(server, config.host, config.port);
  logger.info("Embedding Service listening", {
    event: { name: "embedding.service.listening" },
    http: { host: config.host, port: config.port }
  });
};

start().catch(async (error: unknown) => {
  if (shutdownPromise) return;
  logger.error("Embedding Service startup failed", {
    event: { name: "embedding.service.startup_failed" },
    error: {
      type:
        error instanceof Error ? (error.constructor.name ?? "Error") : "Error"
    }
  });
  process.removeListener("disconnect", requestShutdown);
  await shutdown();
  if (process.connected) process.disconnect?.();
  process.exitCode = 1;
});
