// Include origin and credential lookup in the renderer's deadline. Once it
// expires, a late IPC reply cannot settle this read again.
export async function readLiveRecallWithDeadline<T>(read: () => Promise<T>) {
  let timeout: number | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timeout = window.setTimeout(
          () => reject(new Error("Live Recall read timed out.")),
          10_000
        );
      })
    ]);
  } finally {
    window.clearTimeout(timeout);
  }
}
