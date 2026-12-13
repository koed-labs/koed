import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPdsApplicationSecretStore,
  type PdsApplicationSecretStore
} from "@koed-labs/shared";
import { resolveKoedHome } from "./paths.js";
import { privateNodeLauncher } from "./private-node-launcher.js";

export type PdsSecretProviderOperation = "get" | "put" | "delete";

const bundledCliPath = (): string => {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const sibling = resolve(moduleDirectory, "cli.js");
  if (existsSync(sibling)) return sibling;
  return resolve(moduleDirectory, "../dist/cli.js");
};

export const bundledPdsSecretProviderEnvironment = (
  environment: NodeJS.ProcessEnv
): NodeJS.ProcessEnv => {
  if (
    environment.PDS_SECRET_PROVIDER?.trim() ||
    environment.PDS_SECRET_PROVIDER_COMMAND?.trim()
  ) {
    return environment;
  }
  return {
    ...environment,
    PDS_SECRET_PROVIDER: "headless",
    // Providers run with a restricted environment, so use the private Node
    // launcher that supplies its own library path.
    PDS_SECRET_PROVIDER_COMMAND: privateNodeLauncher(),
    PDS_SECRET_PROVIDER_COMMAND_ARGS_JSON: JSON.stringify([
      bundledCliPath(),
      // The provider deliberately gets a restricted environment. Pass only
      // the non-secret profile selector; the CLI must verify KOED_HOME again.
      ...(process.platform === "win32" &&
      environment.KOED_PACKAGED_DESKTOP === "1" &&
      environment.KOED_WINDOWS_DESKTOP_SLOT === "desktop"
        ? ["--windows-desktop-profile"]
        : []),
      ...(process.platform === "win32" &&
      environment.KOED_PACKAGED_DESKTOP !== "1" &&
      environment.KOED_WINDOWS_DEV_PROFILE !== undefined
        ? ["--windows-dev-profile=" + environment.KOED_WINDOWS_DEV_PROFILE]
        : []),
      "secret-provider"
    ])
  };
};

export const runApplicationSecretProvider = (
  operation: PdsSecretProviderOperation,
  reference: string,
  value?: string,
  environment: NodeJS.ProcessEnv = process.env,
  store?: PdsApplicationSecretStore
): Promise<{ ok: boolean; value: string | null }> => {
  try {
    const secretStore =
      store ??
      createPdsApplicationSecretStore({
        rootPath: resolveKoedHome(environment)
      });
    if (operation === "get") {
      return Promise.resolve({ ok: true, value: secretStore.get(reference) });
    }
    if (operation === "put") {
      if (value === undefined)
        return Promise.resolve({ ok: false, value: null });
      secretStore.put(reference, value);
    } else {
      secretStore.delete(reference);
    }
    return Promise.resolve({ ok: true, value: null });
  } catch {
    return Promise.resolve({ ok: false, value: null });
  }
};
