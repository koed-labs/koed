import { resolve } from "node:path";

export function selectDesktopRuntimeProvider(options: {
  platform: NodeJS.Platform;
  koedHome: string;
  plannedEmbeddingRuntime?: string;
  pairedMac?: boolean;
  packagedManifest: string | null;
  exists: (path: string) => boolean;
}): "release" | "packaged" | "homebrew" {
  // A CLI-created native selection remains managed by the release provider
  // when Desktop takes over the same home, even with a bundled legacy manifest.
  if (
    options.platform === "darwin" &&
    options.exists(resolve(options.koedHome, "runtime", "native"))
  )
    return "release";
  if (
    options.platform === "darwin" &&
    (options.plannedEmbeddingRuntime === "swift-mlx" ||
      (options.pairedMac &&
        options.plannedEmbeddingRuntime === "llama-server")) &&
    !options.exists(resolve(options.koedHome, "cache/runtime-homebrew.json")) &&
    !options.exists(resolve(options.koedHome, "cache/runtime-packaged.json"))
  )
    return "release";
  if (options.platform === "linux") {
    const cache = resolve(options.koedHome, "cache");
    // Existing providers retain their own admission and update paths. Unknown
    // entries reach release admission, which refuses to migrate them implicitly.
    if (options.exists(resolve(options.koedHome, "runtime", "native")))
      return "release";
    if (options.exists(resolve(cache, "runtime-homebrew.json")))
      return "homebrew";
    if (options.exists(resolve(cache, "runtime-packaged.json")))
      return "packaged";
    return "release";
  }
  return options.packagedManifest && options.exists(options.packagedManifest)
    ? "packaged"
    : "homebrew";
}
