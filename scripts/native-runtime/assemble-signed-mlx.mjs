import { join } from "node:path";
import process from "node:process";
import { runTool, withDeveloperId } from "../developer-id.mjs";

// Keep the P12 and its password out of the assembler and its child processes.
export async function assembleSignedMlx(env, run = runTool) {
  const workspace = env.RUNNER_TEMP;
  const expectedTeamId = env.DESKTOP_MACOS_APPLE_TEAM_ID;
  if (!/^\d+\.\d+\.\d+$/.test(env.VERSION ?? ""))
    throw new Error("Expected a release version.");
  const out = join(workspace, "koed-mlx-release/koed-runtime");
  await withDeveloperId(
    {
      workspace,
      expectedTeamId,
      p12Base64: env.DESKTOP_MACOS_CSC_LINK,
      p12Password: env.DESKTOP_MACOS_CSC_KEY_PASSWORD
    },
    async ({ identity, keychain }) => {
      await run(process.execPath, [
        join(import.meta.dirname, "assemble-macos-mlx.mjs"),
        "--build-dir",
        join(workspace, "swift-mlx"),
        "--postgres-source",
        join(workspace, "koed-native-runtime-release/koed-runtime"),
        "--out-dir",
        out,
        "--version",
        env.VERSION,
        "--swift-sign-identity",
        identity,
        "--swift-sign-keychain",
        keychain
      ]);
      await run("codesign", [
        "--verify",
        "--strict",
        "-R",
        '=anchor apple generic and identifier "ai.koed.mlx-server" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "' +
          expectedTeamId +
          '"',
        join(out, "mlx/koed-mlx-server")
      ]);
    },
    run
  );
}

if (import.meta.main) await assembleSignedMlx(process.env);
