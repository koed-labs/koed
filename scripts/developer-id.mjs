import { Buffer } from "node:buffer";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import process from "node:process";
import { promisify } from "node:util";
const exec = promisify(execFile);
export const runTool = async (command, args) => {
  try {
    const { stdout } = await exec(command, args, {
      env: {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR
      },
      maxBuffer: 1024 * 1024
    });
    return stdout;
  } catch {
    throw new Error(`Trusted ${command} command failed`);
  }
};

export const decodeSecret = (value) => {
  if (
    typeof value !== "string" ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value
    ) ||
    !value.length ||
    value.length > 1024 * 1024
  )
    throw new Error("Invalid signing secret");
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value)
    throw new Error("Invalid signing secret");
  return decoded;
};

const importIdentity = async ({
  run,
  keychain,
  password,
  p12,
  p12Password,
  team
}) => {
  await run("security", ["create-keychain", "-p", password, keychain]);
  await run("security", ["unlock-keychain", "-p", password, keychain]);
  await run("security", [
    "import",
    p12,
    "-k",
    keychain,
    "-P",
    p12Password,
    "-T",
    "/usr/bin/codesign"
  ]);
  await run("security", [
    "set-key-partition-list",
    "-S",
    "apple-tool:,apple:",
    "-s",
    "-k",
    password,
    keychain
  ]);
  const identities = await run("security", [
    "find-identity",
    "-v",
    "-p",
    "codesigning",
    keychain
  ]);
  const matches = [
    ...identities.matchAll(
      /^\s*\d+\)\s+([A-F0-9]{40})\s+"Developer ID Application: [^"\r\n]+ \(([A-Z0-9]{10})\)"\s*$/gm
    )
  ].filter((match) => match[2] === team);
  if (matches.length !== 1)
    throw new Error("Expected exactly one Developer ID signing identity");
  return matches[0][1];
};

export const withDeveloperId = async (input, operation, run = runTool) => {
  if (
    !input ||
    !isAbsolute(input.workspace) ||
    !/^[A-Z0-9]{10}$/.test(input.expectedTeamId) ||
    typeof input.p12Password !== "string" ||
    !input.p12Password ||
    input.p12Password.includes("\0")
  )
    throw new Error("Invalid signing inputs");
  const temp = mkdtempSync(join(input.workspace, "candidate-signing-"));
  const keychain = join(temp, "signing.keychain-db");
  let failure;
  try {
    const p12 = join(temp, "identity.p12");
    writeFileSync(p12, decodeSecret(input.p12Base64), {
      mode: 0o600,
      flag: "wx"
    });
    const password = randomBytes(32).toString("hex");
    const identity = await importIdentity({
      run,
      keychain,
      password,
      p12,
      p12Password: input.p12Password,
      team: input.expectedTeamId
    });
    await operation({ identity, keychain, temp });
  } catch (error) {
    failure = new Error(
      `Candidate signing failed: ${error.message?.includes("identity") ? "signing identity invalid" : "trusted signing operation failed"}`
    );
  }
  try {
    await run("security", ["delete-keychain", keychain]);
  } catch {
    failure = new Error("Candidate signing keychain cleanup failed");
  }
  try {
    rmSync(temp, { recursive: true, force: true });
  } catch {
    failure = new Error(
      "Candidate signing temporary credential cleanup failed"
    );
  }
  if (failure) throw failure;
};
