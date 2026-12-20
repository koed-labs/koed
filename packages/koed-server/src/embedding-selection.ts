import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import {
  embeddingArtifactOverride,
  type EmbeddingRuntimeKind
} from "@koed-labs/shared";
import { currentNativeId, nativeStore } from "./native-selection.js";
import {
  nativeDigest,
  nativeJsonObject,
  readNativeMetadata
} from "./native-payload-admission.js";
import type { KoedServerPaths } from "./paths.js";

// Read only the format from the content-addressed selection. Execution still
// requires full payload admission under the supervisor's lifecycle lock.
export function installedEmbeddingRuntime(
  paths: KoedServerPaths
): EmbeddingRuntimeKind {
  const store = nativeStore(paths);
  if (!lstatSync(resolve(store, "current"), { throwIfNoEntry: false }))
    return "llama-server";
  const id = currentNativeId(paths);
  if (!id) return "llama-server";
  const data = readNativeMetadata(
    resolve(store, "selections", id, "selection.json"),
    16 * 1024
  );
  if (nativeDigest(data) !== id)
    throw new Error("Native selection metadata changed.");
  const { core } = nativeJsonObject(data);
  if (
    typeof core !== "object" ||
    !core ||
    !("components" in core) ||
    !core.components ||
    typeof core.components !== "object"
  )
    throw new Error("Missing embedding runtime selection.");
  if ("swiftMlx" in core.components && !("llamaCpp" in core.components))
    return "swift-mlx";
  if ("llamaCpp" in core.components && !("swiftMlx" in core.components))
    return "llama-server";
  throw new Error("Unknown or ambiguous embedding runtime selection.");
}

export function assertMlxPolicy(
  environment: NodeJS.ProcessEnv,
  policy: string
) {
  if (policy !== "auto" && policy !== "metal")
    throw new Error(
      "The installed Swift MLX model requires Metal. Switching to CPU requires llama-server, GGUF and a compatible index."
    );
  if (
    embeddingArtifactOverride(environment) ||
    [
      "KOED_EMBEDDING_MODEL_PATH",
      "KOED_EMBEDDING_MODEL_URL",
      "KOED_EMBEDDING_LLAMA_SERVER_BIN",
      "KOED_EMBEDDING_DEVICE"
    ].some((name) => environment[name]?.trim())
  )
    throw new Error(
      "Operator model, device or llama-server overrides conflict with Swift MLX."
    );
}
