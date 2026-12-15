import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { verifyWindowsDesktopEngines } from "./windows-desktop-engines.mjs";

// Offline build-time allowlist for the trusted, quiescent, unsigned Desktop
// stage only. Not a component verifier, loader attestation or installer.
const basePins = JSON.parse(
  readFileSync(
    new URL("./windows-desktop-base-x64.json", import.meta.url),
    "utf8"
  )
);
const privacyPins = JSON.parse(
  readFileSync(
    new URL("./windows-desktop-privacy-x64.json", import.meta.url),
    "utf8"
  )
);

export function verifyWindowsDesktopBase(root, { packaged = false } = {}) {
  const engines = packaged
    ? verifyWindowsDesktopEngines(root, { packaged })
    : [];
  return verifyNativeFiles(root, "Base", basePins, engines);
}

export function verifyWindowsDesktopPrivacy(root) {
  return verifyNativeFiles(root, "Privacy", privacyPins, []);
}

function verifyNativeFiles(root, component, pins, engines) {
  const remaining = new Set(Object.keys(pins));
  const addons = [],
    libraries = [],
    executables = [];
  const visit = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      const relative = prefix + entry.name;
      if (entry.isDirectory()) {
        if (engines.includes(relative)) continue;
        visit(path, relative + "/");
        continue;
      }
      if (!entry.isFile())
        throw new Error(`Unsupported Windows ${component} entry: ${relative}`);
      const bytes = readFileSync(path);
      const native =
        /\.(node|exe|dll|pdb|so(?:\.\d+)*|dylib)$/i.test(entry.name) ||
        (bytes[0] === 0x4d && bytes[1] === 0x5a) ||
        (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x7f454c46);
      if (!native) continue;
      if (!remaining.delete(relative))
        throw new Error(`Unreviewed Windows ${component} binary: ${relative}`);
      if (createHash("sha256").update(bytes).digest("hex") !== pins[relative])
        throw new Error(
          `Windows ${component} binary digest mismatch: ${relative}`
        );
      if (relative.endsWith(".node")) addons.push(relative);
      else if (relative.endsWith(".dll")) libraries.push(relative);
      else executables.push(relative);
    }
  };
  visit(root, "");
  if (remaining.size)
    throw new Error(
      `Missing Windows ${component} binaries: ` + [...remaining].join(", ")
    );
  return {
    engines,
    addons: addons.sort(),
    libraries: libraries.sort(),
    executables: executables.sort(),
    evidence:
      "Unsigned Windows x64 Desktop only: exact lockfile-derived native file set and SHA-256 pins; not release or DLL loader verification."
  };
}
