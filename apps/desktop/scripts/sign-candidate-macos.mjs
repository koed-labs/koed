import {
  lstatSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  decodeSecret,
  runTool,
  withDeveloperId
} from "../../../scripts/developer-id.mjs";
import { signCandidateBundle } from "../../../scripts/candidate-macos-payload.mjs";

const validateInputs = (input) => {
  if (
    !input ||
    !isAbsolute(input.workspace) ||
    !isAbsolute(input.outputDir) ||
    !input.bundle ||
    !/^[A-Z0-9]{10}$/.test(input.expectedTeamId) ||
    !/^[A-Z0-9]{10}$/.test(input.apiKeyId) ||
    !/^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/.test(
      input.issuerId
    ) ||
    typeof input.p12Password !== "string" ||
    !input.p12Password ||
    input.p12Password.includes("\0")
  )
    throw new Error("Invalid signing inputs");
  if (dirname(resolve(input.outputDir)) !== resolve(input.workspace))
    throw new Error("Invalid signing output directory");
  try {
    lstatSync(input.outputDir);
    throw new Error("Signing output already exists");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
};

const notarize = async (run, path, api) => {
  const output = await run("xcrun", [
    "notarytool",
    "submit",
    path,
    "--key",
    api.key,
    "--key-id",
    api.id,
    "--issuer",
    api.issuer,
    "--wait",
    "--output-format",
    "json"
  ]);
  let result;
  try {
    result = JSON.parse(output);
  } catch {
    throw new Error("Invalid notarization response");
  }
  if (result.status !== "Accepted")
    throw new Error("Notarization was not accepted");
};

const packageAndNotarize = async ({ run, bundle, outputDir, temp, api }) => {
  const preliminary = join(temp, "notarization.zip");
  const zip = join(outputDir, "Koed.zip");
  const dmg = join(outputDir, "Koed.dmg");
  await run("ditto", [
    "-c",
    "-k",
    "--sequesterRsrc",
    "--keepParent",
    bundle.appPath,
    preliminary
  ]);
  await notarize(run, preliminary, api);
  await run("xcrun", ["stapler", "staple", bundle.appPath]);
  await run("ditto", [
    "-c",
    "-k",
    "--sequesterRsrc",
    "--keepParent",
    bundle.appPath,
    zip
  ]);
  await run("hdiutil", [
    "create",
    "-fs",
    "HFS+",
    "-volname",
    "Koed",
    "-srcfolder",
    bundle.appPath,
    "-format",
    "UDZO",
    dmg
  ]);
  await notarize(run, dmg, api);
  await run("xcrun", ["stapler", "staple", dmg]);
  return { zip, dmg };
};

export const signAndPackageCandidate = async (
  input,
  { run = runTool, sign = signCandidateBundle } = {}
) => {
  validateInputs(input);
  const stage = mkdtempSync(join(input.workspace, "candidate-output-"));
  let result;
  let failure;
  try {
    await withDeveloperId(
      input,
      async ({ identity, keychain, temp }) => {
        const key = join(temp, "AuthKey.p8");
        writeFileSync(key, decodeSecret(input.apiKeyBase64), {
          mode: 0o600,
          flag: "wx"
        });
        await sign(input.bundle, { identity, keychain });
        await packageAndNotarize({
          run,
          bundle: input.bundle,
          outputDir: stage,
          temp,
          api: { key, id: input.apiKeyId, issuer: input.issuerId }
        });
      },
      run
    );
  } catch (error) {
    failure = error;
  }
  if (!failure) {
    try {
      renameSync(stage, input.outputDir);
      result = {
        zip: join(input.outputDir, "Koed.zip"),
        dmg: join(input.outputDir, "Koed.dmg")
      };
    } catch {
      failure = new Error("Candidate signing output promotion failed");
    }
  }
  if (failure) {
    try {
      rmSync(stage, { recursive: true, force: true });
    } catch {
      throw new Error("Candidate signing output cleanup failed");
    }
    throw failure;
  }
  return result;
};
