import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import lockfile from "proper-lockfile";
import { z } from "zod";
import {
  grokBuildRevision,
  readAiClientConnections,
  readGrokBuildConsent,
  type GrokBuildInstallation,
  type GrokBuildHistoryChoice
} from "@koed-labs/shared/ai-client-connections";
import {
  connectAiClientAfterSetup,
  disconnectAiClientThenRemove
} from "./ai-client-authorization.js";
import {
  grokBuildFiles,
  hasGrokBuildEntry,
  grokBuildRegistrationFingerprint,
  planGrokBuildRegistration,
  type GrokBuildRegistrationSpec
} from "./grok-build-registration.js";
import { withFileLock } from "./file-lock.js";

interface Edit {
  file: string;
  before: string | null;
  after: string | null;
}
const limit = 4 * 1024 * 1024;
const conflict = () =>
  new Error(
    "Grok Build configuration changed. Check the profile and try again."
  );

function snapshot(file: string) {
  const parent = path.dirname(file);
  if (
    lstatSync(parent, { throwIfNoEntry: false }) &&
    realpathSync(parent) !== parent
  )
    throw conflict();
  const observed = lstatSync(file, { throwIfNoEntry: false });
  if (!observed) return null;
  if (!observed.isFile() || observed.nlink !== 1 || observed.size > limit)
    throw conflict();
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const opened = fstatSync(fd);
    if (
      observed.ino !== opened.ino ||
      observed.dev !== opened.dev ||
      observed.size !== opened.size
    )
      throw conflict();
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      readFileSync(fd)
    );
  } finally {
    closeSync(fd);
  }
}

function replace({ file, before, after }: Edit) {
  if (before === after) return;
  const parent = path.dirname(file);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (realpathSync(parent) !== parent) throw conflict();
  if (after === null) {
    if (snapshot(file) !== before) throw conflict();
    rmSync(file);
    return;
  }
  if (Buffer.byteLength(after) > limit) throw conflict();
  if (before === null) {
    writeFileSync(file, after, { flag: "wx", mode: 0o600 });
    return;
  }
  const temp = file + "." + randomUUID() + ".tmp";
  writeFileSync(temp, after, { flag: "wx", mode: 0o600 });
  try {
    if (snapshot(file) !== before) throw conflict();
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Only the owned, non-secret entry is needed to check an installation.
// Never keep a copy of the rest of a User's profile.
const registrationSchema = z.strictObject({
  profile: z.string().min(1).max(4096),
  installation: z.enum(["cli", "desktop"]),
  hookCommand: z.string().min(1),
  mcp: z.strictObject({
    command: z.string().min(1),
    args: z.array(z.string()),
    env: z.strictObject({
      KOED_HOME: z.string(),
      KOED_GROK: z.enum(["cli", "desktop"]).optional(),
      ELECTRON_RUN_AS_NODE: z.literal("1").optional()
    })
  })
});
const registrationFile = (home: string, installation: GrokBuildInstallation) =>
  path.join(home, "state", "grok-build", installation + ".json");

export function readOwnedGrokBuildSpec(
  home: string,
  installation: GrokBuildInstallation
) {
  const text = snapshot(registrationFile(home, installation));
  if (text === null) return null;
  const spec = registrationSchema.parse(JSON.parse(text));
  if (spec.installation !== installation) throw conflict();
  grokBuildRegistrationFingerprint(home, spec);
  return spec;
}

export function readGrokBuildRegistration(
  home: string,
  installation: GrokBuildInstallation
) {
  try {
    const spec = readOwnedGrokBuildSpec(home, installation);
    if (!spec) return null;
    const fingerprint = grokBuildRegistrationFingerprint(home, spec);
    const grant = readGrokBuildConsent(home, installation, fingerprint);
    if (
      !grant ||
      !preflight(home, [spec], "install").every(
        (edit) => edit.before === edit.after
      )
    )
      return null;
    return {
      installation,
      profile: spec.profile,
      revision: grant.revision,
      fingerprint
    };
  } catch {
    return null;
  }
}

export function hasNativeGrokBuildEntry(
  installation: GrokBuildInstallation,
  profile: string
) {
  try {
    const files = grokBuildFiles({ installation, profile });
    return hasGrokBuildEntry(installation, {
      mcp: snapshot(files.mcp),
      hooks: snapshot(files.hooks)
    });
  } catch {
    return false;
  }
}

function preflight(
  koedHome: string,
  specs: readonly GrokBuildRegistrationSpec[],
  operation: "install" | "remove",
  onboarding = false
) {
  if (
    !specs.length ||
    new Set(specs.map((s) => s.installation)).size !== specs.length
  )
    throw conflict();
  const edits: Edit[] = [];
  for (const spec of specs) {
    const fingerprint = grokBuildRegistrationFingerprint(koedHome, spec);
    const file = registrationFile(koedHome, spec.installation);
    const owned = snapshot(file);
    const saved = JSON.stringify(registrationSchema.parse(spec));
    const grant =
      readAiClientConnections(koedHome)?.clients["grok-build"]?.[
        spec.installation
      ];
    let previous: GrokBuildRegistrationSpec | undefined;
    if (owned !== null && owned !== saved) {
      // Runtime generations can move. Only migrate a still-authorized spec
      // for this exact installation and profile, never a different profile.
      if (operation !== "install" || !grant) throw conflict();
      previous = registrationSchema.parse(JSON.parse(owned));
      if (
        previous.installation !== spec.installation ||
        previous.profile !== spec.profile ||
        grokBuildRegistrationFingerprint(koedHome, previous) !==
          grant.fingerprint
      )
        throw conflict();
    } else if (
      operation === "install" &&
      grant &&
      grant.fingerprint !== fingerprint
    ) {
      throw conflict();
    }
    edits.push({
      file,
      before: owned,
      after: operation === "install" ? saved : null
    });
    if (
      realpathSync(spec.profile) !== spec.profile ||
      !lstatSync(spec.profile).isDirectory()
    )
      throw conflict();
    const paths = grokBuildFiles(spec);
    const before = { hooks: snapshot(paths.hooks), mcp: snapshot(paths.mcp) };
    // Compose both plans in memory so the existing transaction can roll
    // back the entire upgrade if any native entry conflicts or fails verification.
    const base =
      previous && !onboarding
        ? planGrokBuildRegistration(previous, before, "remove")
        : before;
    const after = planGrokBuildRegistration(
      spec,
      base,
      onboarding ? "onboard" : operation
    );
    for (const key of ["hooks", "mcp"] as const)
      edits.push({ file: paths[key], before: before[key], after: after[key] });
  }
  return edits;
}

function undo(written: Edit[]) {
  let complete = true;
  for (const edit of written.reverse()) {
    try {
      const current = snapshot(edit.file);
      if (current === edit.before) continue;
      if (current !== edit.after) {
        complete = false;
        continue;
      }
      replace({ file: edit.file, before: edit.after, after: edit.before });
    } catch {
      complete = false;
    }
  }
  return complete;
}

function apply(edits: Edit[], written: Edit[]) {
  for (const edit of edits) {
    if (edit.before === edit.after) continue;
    replace(edit);
    written.push(edit);
  }
}

const lock = (koedHome: string) =>
  path.join(koedHome, "state", "grok-build-registration");
const failure = (koedHome: string) => ({
  ok: false,
  koedHome,
  error: "Check your Grok Build configuration. Koed could not safely update it."
});

/** Internal transaction only. The verifier must also check the client's effective registration. */
export async function installGrokBuildRegistrations(
  koedHome: string,
  specs: readonly GrokBuildRegistrationSpec[],
  verify: (spec: GrokBuildRegistrationSpec) => Promise<boolean>,
  expectedRevision?: number,
  history?: GrokBuildHistoryChoice
) {
  // Serialize installers through verification and rollback. Disconnect uses
  // the shorter write lock so it can revoke while verification is pending.
  const setupLock = lock(koedHome) + "-setup";
  let release: () => void;
  try {
    mkdirSync(path.dirname(setupLock), { recursive: true, mode: 0o700 });
    release = lockfile.lockSync(setupLock, { realpath: false, retries: 0 });
  } catch {
    return failure(koedHome);
  }
  try {
    return await install(koedHome, specs, verify, expectedRevision, history);
  } finally {
    release();
  }
}

async function install(
  koedHome: string,
  specs: readonly GrokBuildRegistrationSpec[],
  verify: (spec: GrokBuildRegistrationSpec) => Promise<boolean>,
  expectedRevision?: number,
  history?: GrokBuildHistoryChoice
) {
  const written: Edit[] = [];
  let edits: Edit[] = [];
  let result: { ok: boolean; koedHome: string; error?: string };
  try {
    const registrations: Partial<Record<GrokBuildInstallation, string>> = {};
    for (const spec of specs)
      registrations[spec.installation] = grokBuildRegistrationFingerprint(
        koedHome,
        spec
      );
    result = await connectAiClientAfterSetup({
      client: "grok-build",
      koedHome,
      registrations,
      history,
      run: () => {
        withFileLock(lock(koedHome), () => {
          // Disconnect may have finished before the installer acquired its lock.
          // The shared authorization helper checks later changes at grant time.
          if (
            expectedRevision !== undefined &&
            grokBuildRevision(koedHome) !== expectedRevision
          )
            throw conflict();
          edits = preflight(koedHome, specs, "install", history === "pending");
          apply(edits, written);
        });
        return Promise.resolve({ ok: true, koedHome });
      },
      verify: async () => {
        for (const spec of specs) if (!(await verify(spec))) return false;
        return edits.every((edit) => snapshot(edit.file) === edit.after);
      }
    });
  } catch {
    result = failure(koedHome);
  }
  if (!result.ok && written.length) {
    try {
      if (!withFileLock(lock(koedHome), () => undo(written)))
        return failure(koedHome);
    } catch {
      return failure(koedHome);
    }
  }
  return result;
}

export function removeGrokBuildRegistrations(
  koedHome: string,
  specs: readonly GrokBuildRegistrationSpec[],
  installations: readonly GrokBuildInstallation[] = specs.map(
    (spec) => spec.installation
  )
) {
  return disconnectAiClientThenRemove({
    client: "grok-build",
    koedHome,
    installations,
    remove: () => {
      if (!specs.length) return { ok: true, koedHome };
      try {
        withFileLock(lock(koedHome), () => {
          const edits = preflight(koedHome, specs, "remove");
          apply(edits, []);
        });
        return { ok: true, koedHome };
      } catch {
        return failure(koedHome);
      }
    }
  });
}
