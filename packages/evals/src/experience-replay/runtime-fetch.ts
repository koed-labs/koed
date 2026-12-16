import { Agent, fetch as undiciFetch } from "undici";

/** A trial-owned transport; never changes the process-global dispatcher. */
export const createReplayRuntimeFetch = (timeoutMs: number) => {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error("Runtime transport timeout must be a positive integer");
  const dispatcher = new Agent({
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs
  });
  const boundedDispatcher = dispatcher.compose(
    (dispatch) => (options, handler) =>
      dispatch(
        { ...options, headersTimeout: timeoutMs, bodyTimeout: timeoutMs },
        handler
      )
  );
  const fetchImpl: typeof fetch = async (input, init) =>
    (await undiciFetch(
      input as string | URL,
      {
        ...init,
        dispatcher: boundedDispatcher
      } as never
    )) as unknown as Response;
  return { fetchImpl, close: () => dispatcher.destroy() };
};
