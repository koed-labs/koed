type ParentMessage = { type: "close" };

let closing: Promise<void> | undefined;
let app:
  | Awaited<ReturnType<(typeof import("@koed-labs/api"))["buildServer"]>>
  | undefined;

const close = (): Promise<void> => {
  if (!closing) {
    closing = (app ? app.close() : Promise.resolve()).then(() => {
      if (process.connected) process.send?.({ type: "closed" });
    });
  }
  return closing;
};

process.on("message", (message: ParentMessage) => {
  if (message?.type === "close") void close().finally(() => process.exit(0));
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => void close().finally(() => process.exit(0)));
}
process.once("disconnect", () => void close().finally(() => process.exit(0)));

try {
  const { buildServer } = await import("@koed-labs/api");
  app = await buildServer({
    runMemoryJobsInlineForTests: true
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") {
    throw new Error("Koed API did not publish a TCP address");
  }
  process.send?.({
    type: "listening",
    url: `http://127.0.0.1:${address.port}`
  });
} catch (error) {
  const startupCode =
    error instanceof Error &&
    /Failed to load native module: [A-Za-z0-9_-]+\.node/.test(error.message)
      ? "native_dependency_unavailable"
      : error &&
          typeof error === "object" &&
          "code" in error &&
          (error.code === "MODULE_NOT_FOUND" ||
            error.code === "ERR_MODULE_NOT_FOUND")
        ? "module_unavailable"
        : "startup_failed";
  process.send?.({ type: "startup-error", startupCode });
  await close().catch(() => undefined);
  process.exit(1);
}
