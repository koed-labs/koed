import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  readProjectCheckoutSnapshot,
  readCurrentProjectCheckoutIdentity,
  resolveKoedServerPaths,
  type KoedServerPaths
} from "@koed-labs/server";
import {
  personalFolderScopeId,
  projectSummaryAnchorLimit
} from "@koed-labs/shared";
import { readAvailablePersonalFolders } from "@koed-labs/shared/personal-local-folders";
import { repositoryIdentityMatches } from "@koed-labs/shared/repository-recall";
import type { MemoryApiClient } from "./index.js";

type ProjectRule = Awaited<
  ReturnType<MemoryApiClient["readProjectSummaryMetadata"]>
>["rules"][number];
type GitAnchor = Extract<
  ProjectRule["target"],
  { kind: "repository" }
>["repository"];

const readmeNames = ["README.md", "README", "README.rst", "README.txt"];
const ignored = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  "out",
  "target",
  "coverage"
]);
const maximumContextBytes = 14_000;

export type ProjectSummaryContext = {
  name: string;
  sources: {
    id: string;
    kind: "readme" | "tree";
    label: string;
    text: string;
  }[];
};

export function projectSummaryContextFingerprint(
  context: ProjectSummaryContext
) {
  return createHash("sha256").update(JSON.stringify(context)).digest("hex");
}

async function readRootReadme(root: string) {
  for (const name of readmeNames) {
    try {
      const path = join(root, name);
      if (!(await lstat(path)).isFile() || (await realpath(path)) !== path)
        continue;
      const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      try {
        if (!(await file.stat()).isFile()) continue;
        const storage = Buffer.alloc(5600);
        const { bytesRead } = await file.read(storage, 0, storage.length, 0);
        const text = storage.subarray(0, bytesRead).toString("utf8").trim();
        if (text && !text.includes("\0") && (await realpath(path)) === path)
          return { name, text };
      } finally {
        await file.close();
      }
    } catch {
      // An unavailable README leaves the other candidates eligible.
    }
  }
}

async function readFolderNames(root: string) {
  try {
    const directory = await opendir(root);
    const entries: string[] = [];
    let seen = 0;
    for await (const entry of directory) {
      if (++seen > 256 || entries.length === 48) break;
      const name = entry.name;
      if (
        name.startsWith(".") ||
        ignored.has(name.toLowerCase()) ||
        /\p{Cc}/u.test(name)
      )
        continue;
      if (entry.isDirectory()) entries.push(name + "/");
      else if (entry.isFile()) entries.push(name);
    }
    return entries.sort().join("\n");
  } catch {
    return "";
  }
}

async function verifiedCheckout(
  repo: GitAnchor,
  snapshot: NonNullable<ReturnType<typeof readProjectCheckoutSnapshot>>,
  paths: KoedServerPaths,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal
) {
  for (const candidate of snapshot.projects
    .filter((project) =>
      repositoryIdentityMatches(project.repository ?? null, repo)
    )
    .sort(
      (a, b) =>
        Number(a.git?.isWorktree ?? true) - Number(b.git?.isWorktree ?? true) ||
        (a.path.projectRoot ?? a.path.cwd).localeCompare(
          b.path.projectRoot ?? b.path.cwd
        )
    )
    .slice(0, 5)) {
    signal.throwIfAborted();
    try {
      const root = await realpath(
        resolve(candidate.path.projectRoot ?? candidate.path.cwd)
      );
      const identity = await readCurrentProjectCheckoutIdentity(
        paths,
        snapshot,
        root,
        candidate.repository?.checkoutId,
        environment,
        signal
      );
      if (repositoryIdentityMatches(identity, repo)) return root;
    } catch {
      // Try the next registered checkout.
    }
  }
}

export async function readProjectSummaryContext(
  client: MemoryApiClient,
  environment: NodeJS.ProcessEnv,
  authorization: string,
  projectId: string,
  signal: AbortSignal
): Promise<ProjectSummaryContext> {
  const { project, rules } = await client.readProjectSummaryMetadata(
    projectId,
    authorization,
    signal
  );
  const sources: ProjectSummaryContext["sources"] = [];
  if (!rules.length) return { name: project.name, sources };
  const paths = resolveKoedServerPaths(environment);
  const snapshot = rules.some(({ target }) => target.kind === "repository")
    ? readProjectCheckoutSnapshot(paths)
    : null;
  const folders = rules.some(({ target }) => target.kind === "folder")
    ? readAvailablePersonalFolders(paths.koedHome, environment)
    : [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const { target } of rules.slice(0, projectSummaryAnchorLimit)) {
    signal.throwIfAborted();
    const id = `anchor-${sources.length + 1}`;
    let source: ProjectSummaryContext["sources"][number] | undefined;
    if (target.kind === "repository") {
      const { repository } = target;
      const key = JSON.stringify([
        repository.kind,
        repository.key,
        repository.kind === "device_local_repository" &&
          repository.originatingDeviceId
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      const root =
        snapshot &&
        (await verifiedCheckout(
          repository,
          snapshot,
          paths,
          environment,
          signal
        ));
      const readme = root && (await readRootReadme(root));
      if (root && readme)
        source = {
          id,
          kind: "readme",
          label: `${basename(root)} · ${readme.name}`,
          text: readme.text
        };
    } else {
      const { folder } = target;
      const { ownerUserId } = folder;
      const key = personalFolderScopeId(folder);
      if (seen.has(key)) continue;
      seen.add(key);
      const verified = folders.find(
        ({ identity }) =>
          personalFolderScopeId({ ...identity, ownerUserId }) === key
      );
      if (!verified) continue;
      const text = await readFolderNames(verified.normalizedPath);
      if (text)
        source = {
          id,
          kind: "tree",
          label: `${basename(verified.normalizedPath)} · first-level tree`,
          text
        };
    }
    if (!source) continue;
    const sourceBytes = Buffer.byteLength(JSON.stringify(source));
    if (bytes + sourceBytes > maximumContextBytes) continue;
    bytes += sourceBytes;
    sources.push(source);
  }
  signal.throwIfAborted();
  return { name: project.name, sources };
}
