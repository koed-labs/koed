import { resolveCodexExecutablePath } from "@koed-labs/server";
import {
  nodeCliInvocation,
  nodeCliProcessEnvironment
} from "@koed-labs/shared";

// A stored Windows npm launcher and a freshly discovered CLI must start
// the same executable for schema generation and the live conversation.
export const codexAppServerInvocation = (
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv
) => {
  const executable =
    process.platform === "win32"
      ? resolveCodexExecutablePath({
          ...env,
          MEMORY_CODEX_APP_SERVER_BINARY: binary
        })
      : binary;
  const invocation = nodeCliInvocation(executable, args);
  return { ...invocation, env: nodeCliProcessEnvironment(invocation, env) };
};
