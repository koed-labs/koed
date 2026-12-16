import fs from "node:fs";
import path from "node:path";

export const CODEX_AUTHORITY_WRITE_THROUGH_BINARY_SHA256 =
  "399ff69c431c066e40de318fba45c2b07f45a76b19939d247ee4828fc70c4215";

/** Custody/lease selection belongs to the trusted benchmark launcher. */
export const projectCodexAuthAuthority = (
  authority: string,
  roleHome: string
): void => {
  const metadata = fs.lstatSync(authority);
  if (
    !path.isAbsolute(authority) ||
    path.normalize(authority) !== authority ||
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.uid !== process.getuid?.() ||
    (metadata.mode & 0o777) !== 0o600
  )
    throw new Error("Benchmark Codex authority custody is invalid");
  // Pinned Codex0.163.0 opens existing auth.json with truncate/write/create;
  // writes follow this link to the leased authority rather than forking a copy.
  fs.symlinkSync(authority, path.join(roleHome, "auth.json"));
};
