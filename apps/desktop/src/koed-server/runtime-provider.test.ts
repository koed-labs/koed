import { describe, expect, it } from "vitest";
import { selectDesktopRuntimeProvider } from "./runtime-provider.js";

const select = (platform: NodeJS.Platform, files: string[] = []) =>
  selectDesktopRuntimeProvider({
    platform,
    koedHome: "/koed",
    packagedManifest: "/resources/manifest.json",
    exists: (path) => files.includes(path)
  });
describe("Desktop runtime provider selection", () => {
  it("routes fresh Linux to release even when Desktop carries a legacy bundled manifest", () => {
    expect(select("linux")).toBe("release");
    expect(select("linux", ["/resources/manifest.json"])).toBe("release");
  });
  it("preserves established native providers and leaves admission to that provider", () => {
    expect(select("linux", ["/koed/cache/runtime-homebrew.json"])).toBe(
      "homebrew"
    );
    expect(select("linux", ["/koed/cache/runtime-packaged.json"])).toBe(
      "packaged"
    );
    expect(select("linux", ["/koed/runtime/native"])).toBe("release");
  });
  it("uses a fresh Swift MLX plan without taking over an existing provider", () => {
    const plan = (receipt: boolean) =>
      selectDesktopRuntimeProvider({
        platform: "darwin",
        koedHome: "/koed",
        packagedManifest: "/resources/manifest.json",
        plannedEmbeddingRuntime: "swift-mlx",
        exists: (path) =>
          path === "/resources/manifest.json" ||
          (receipt && path.endsWith("runtime-packaged.json"))
      });
    expect(plan(false)).toBe("release");
    expect(plan(true)).toBe("packaged");
  });
  it("keeps CPU on the paired release provider only for a fresh qualified Mac", () => {
    const plan = (pairedMac: boolean, existing = false) =>
      selectDesktopRuntimeProvider({
        platform: "darwin",
        koedHome: "/koed",
        packagedManifest: null,
        plannedEmbeddingRuntime: "llama-server",
        pairedMac,
        exists: (path) => existing && path.endsWith("runtime-homebrew.json")
      });
    expect(plan(true)).toBe("release");
    expect(plan(false)).toBe("homebrew");
    expect(plan(true, true)).toBe("homebrew");
  });
  it("retains macOS packaged and source behavior", () => {
    expect(select("darwin", ["/resources/manifest.json"])).toBe("packaged");
    expect(select("darwin")).toBe("homebrew");
    expect(
      select("darwin", ["/koed/runtime/native", "/resources/manifest.json"])
    ).toBe("release");
  });
});
