import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  listProjectMetadata,
  probeGitProject,
  resolveKoedServerPaths,
  resolveRepositoryIdentity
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
  candidates: NonNullable<ReturnType<typeof listProjectMetadata>["projects"]>,
  profile: string,
  signal: AbortSignal
) {
  for (const candidate of candidates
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
      const observation = await probeGitProject({
        cwd: root,
        profile,
        deviceSalt: repo.originatingDeviceId
      });
      // An initialized or detached checkout may have no branch or HEAD yet.
      const verifiedGitRoot =
        observation.status === "git" ||
        (observation.status === "failed" &&
          observation.failedCommands.every((command) =>
            ["branch --show-current", "rev-parse HEAD"].includes(command)
          ));
      if (!verifiedGitRoot || observation.root !== root) continue;
      if (repo.kind === "portable_repository") {
        const local = candidate.repository;
        const remotes = observation.remotes.filter(
          ({ name }) => name === local?.selectedRemote
        );
        if (
          !remotes.length ||
          remotes.some(({ fingerprint }) => fingerprint !== repo.key)
        )
          continue;
      } else {
        if (!observation.commonDir) continue;
        const marker = await stat(observation.commonDir);
        const identity = resolveRepositoryIdentity({
          observation,
          cwd: root,
          deviceSalt: repo.originatingDeviceId,
          checkoutId: candidate.repository?.checkoutId ?? null,
          commonDirMarker: JSON.stringify([
            marker.dev,
            marker.ino,
            marker.birthtimeMs
          ])
        });
        if (!repositoryIdentityMatches(identity, repo)) continue;
      }
      return root;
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
  const metadata = listProjectMetadata(paths).projects ?? [];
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
      const root = await verifiedCheckout(
        repository,
        metadata,
        paths.projectMetadataPath,
        signal
      );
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
