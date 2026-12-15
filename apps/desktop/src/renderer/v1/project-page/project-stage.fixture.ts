import type { PersonalProjectRule } from "@koed-labs/shared";
import type { DesktopProject } from "../../../project-memory-ui.js";

type Reason = {
  kind: "session" | "repository" | "folder";
  inclusionId: string;
};

const repositoryRule = (
  inclusionId: string,
  anchorDisplay: string
): PersonalProjectRule => ({
  inclusionId,
  projectId: "project",
  target: {
    kind: "repository",
    repository: {
      kind: "portable_repository",
      key: `gr_${inclusionId}`,
      root: null,
      branch: null,
      reason: "origin",
      checkoutId: null,
      originatingDeviceId: "device",
      selectedRemote: "origin",
      anchorDisplay
    }
  },
  version: 1,
  headRevisionId: `head-${inclusionId}`,
  removedAt: null
});

const folderRule = (
  inclusionId: string,
  normalizedPath: string
): PersonalProjectRule => {
  const folder = {
    folderId: inclusionId,
    ownerUserId: "owner",
    originatingDeploymentId: "local",
    originatingDeviceId: "device",
    originatingProfileId: "profile",
    directoryIncarnationId: inclusionId
  };
  return {
    inclusionId,
    projectId: "project",
    target: { kind: "folder", folder },
    folderContext: {
      reference: folder,
      normalizedPath,
      capturedPath: normalizedPath
    },
    version: 1,
    headRevisionId: `head-${inclusionId}`,
    removedAt: null
  };
};

export const stageThread = (
  sessionId: string,
  reasons: Reason[],
  extra: Partial<DesktopProject["threads"][number]> = {}
): DesktopProject["threads"][number] => ({
  id: `thread-${sessionId}`,
  name: `Conversation ${sessionId}`,
  sessionId,
  sourceAiClient: "claude-code",
  projectId: "project",
  projectName: "Koed desktop",
  projectPath: null,
  projectAssignmentSource: null,
  eventCount: 12,
  invalidatedCount: 0,
  latestAt: "2026-11-20T10:00:00.000Z",
  sample: "",
  presentation: null,
  membershipReasons: reasons.map((r) => ({ ...r, revisionId: "rev" })),
  ...extra
});

/** A named Project with a Git Anchor, a Folder inside its checkout, and a
 * second, unrelated Folder. */
export function stageProject(
  threads: ReturnType<typeof stageThread>[],
  rules: PersonalProjectRule[] = [
    repositoryRule("git", "github.com/koed-labs/koed"),
    folderRule("local", "/Users/me/agents/koed"),
    folderRule("site", "/Users/me/agents/koed-site")
  ]
): DesktopProject {
  return {
    id: "project",
    name: "Koed desktop",
    path: null,
    eventCount: 1,
    catalogued: true,
    discoveredAt: null,
    lastSeenAt: null,
    localProjectId: null,
    branch: null,
    remoteDisplay: null,
    isWorktree: false,
    namedProject: {
      projectId: "project",
      name: "Koed desktop",
      version: 3,
      headRevisionId: "head-project",
      deletedAt: null,
      createdAt: "2026-11-20T10:00:00.000Z",
      updatedAt: "2026-11-20T10:00:00.000Z"
    },
    inclusionRules: rules,
    threads
  };
}

export const rules = { repositoryRule, folderRule };

const DEMO_TITLES = [
  "Put the Chief of Staff Kin on the rail",
  "Kin engine package: graphics and accessories",
  "Floor coins bounce off the stage sides",
  "Project settings: Anchor rules list",
  "Infer Git Anchor from a recorded directory",
  "Fix live capture of Pi sessions",
  "Bump CI action pins to Node.js 24",
  "Consolidate migrations before release",
  "LCM Summary backlog stalls on startup",
  "Capture Hook retries after Capture Pause",
  "Landing page hero copy",
  "Docs site search index"
];

/** A lived-in Project for the validation page: shared coins, a big cluster
 * that packs into rolls, kept Conversations and coins of every age. */
export function demoStageProject(
  now = Date.now(),
  { anchors = 3 }: { anchors?: 1 | 3 } = {}
): DesktopProject {
  const threads: ReturnType<typeof stageThread>[] = [];
  const add = (reasons: Reason[], i: number, older = false) =>
    threads.push(
      stageThread(`demo-${threads.length}`, reasons, {
        name: `${DEMO_TITLES[threads.length % DEMO_TITLES.length]}${
          threads.length >= DEMO_TITLES.length
            ? ` (${Math.floor(threads.length / DEMO_TITLES.length) + 1})`
            : ""
        }`,
        sourceAiClient: (["claude-code", "codex", "pi"] as const)[i % 3]!,
        eventCount: [3, 18, 60, 9, 140, 6, 30, 250][i % 8],
        latestAt: new Date(
          now -
            (older ? 90 : [0.1, 0.5, 2, 5, 9, 20, 40, 75][i % 8]!) *
              86_400_000 -
            i * 60_000
        ).toISOString()
      })
    );
  const git: Reason = { kind: "repository", inclusionId: "git" };
  const local: Reason = { kind: "folder", inclusionId: "local" };
  const site: Reason = { kind: "folder", inclusionId: "site" };
  const keep = (i: number): Reason => ({
    kind: "session",
    inclusionId: `keep-${i}`
  });
  if (anchors === 1) {
    // One Git Anchor reaching most of the Project, as a single repository
    // Project looks: a big cluster, kept coins at it and a few in the pouch.
    for (let i = 0; i < 82; i++) add(i % 7 === 3 ? [git, keep(i)] : [git], i);
    for (let i = 0; i < 5; i++) add([keep(300 + i)], i + 2);
    return stageProject(threads, [
      repositoryRule("git", "github.com/koed-labs/koed")
    ]);
  }
  for (let i = 0; i < 19; i++)
    add(i === 4 ? [git, local, keep(i)] : [git, local], i);
  for (let i = 0; i < 5; i++)
    add(i < 2 ? [local, keep(100 + i)] : [local], i + 3);
  for (let i = 0; i < 56; i++) add([git], i + 1, i >= 16);
  for (let i = 0; i < 6; i++) add([site], i + 2);
  for (let i = 0; i < 3; i++) add([keep(200 + i)], i + 5);
  return stageProject(threads);
}
