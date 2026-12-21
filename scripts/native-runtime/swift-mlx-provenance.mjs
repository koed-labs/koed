import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { listFiles, sha256File, sha256Files } from "./manifest-lib.mjs";

export function swiftMlxInputs() {
  const shaderSha256 =
    "da8b40573bcb7d8520861208958edce7d5a7b69cbcb10691c5ceaaa5d7d43e2c";

  const pkg = resolve(
    import.meta.dirname,
    "../../apps/embedding-service/native/mlx"
  );
  const lock = JSON.parse(
    readFileSync(resolve(pkg, "Package.resolved"), "utf8")
  );
  return {
    version: "0.33.0",
    embedders: "3.33.0",
    shaderSha256,
    url: "https://files.pythonhosted.org/packages/ca/61/cf1053951a27d0026b634f4ad46b860ff082404c44836e24a6af7ea80d0e/mlx_metal-0.33.0-py3-none-macosx_26_0_arm64.whl",
    sha256: "a9d7fdb8586e99280ab25e3d9b978a00951f8147e8f23e2cec54c85bbd299fb7",
    deploymentTarget: "26.0",
    sdk: execFileSync("xcrun", ["--sdk", "macosx", "--show-sdk-version"], {
      encoding: "utf8"
    }).trim(),
    toolchain: execFileSync("swift", ["--version"], {
      encoding: "utf8"
    }).trim(),
    recipeSha256: sha256File(
      resolve(import.meta.dirname, "build-swift-mlx.sh")
    ),
    sourceSha256: sha256Files(
      pkg,
      [
        "Package.swift",
        "Package.resolved",
        ...listFiles(resolve(pkg, "Sources")).map((name) => "Sources/" + name)
      ].sort()
    ),
    dependencies: lock.pins
  };
}

// The receipt detects stale or swapped build products before signing. The
// release pipeline separately reviews the inventory of the signed payload.
export function verifySwiftMlxBuild(build, inputs) {
  const receipt = JSON.parse(
    readFileSync(resolve(build, "swift-build.json"), "utf8")
  );
  if (JSON.stringify(receipt.inputs) !== JSON.stringify(inputs))
    throw new Error("Swift MLX build inputs changed. Rebuild before assembly.");
  if (
    receipt.binarySha256 !== sha256File(resolve(build, "swift/koed-mlx-server"))
  )
    throw new Error("Swift MLX executable differs from the build receipt.");
  if (sha256File(resolve(build, "swift/mlx.metallib")) !== inputs.shaderSha256)
    throw new Error("Unexpected MLX shader.");
}

if (import.meta.main) {
  const inputs = swiftMlxInputs();
  const [before, binary] = process.argv.slice(2);
  if (!before && !binary) {
    console.log(JSON.stringify(inputs));
  } else {
    if (JSON.stringify(inputs) !== before)
      throw new Error("Swift MLX build inputs changed during compilation.");
    console.log(JSON.stringify({ inputs, binarySha256: sha256File(binary) }));
  }
}
