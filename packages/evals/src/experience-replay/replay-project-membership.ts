import type { ActorContext, MemorySourceRepository } from "@koed-labs/db";

type MembershipRepository = Pick<
  MemorySourceRepository,
  | "createNamedPersonalProject"
  | "listNamedPersonalProjects"
  | "addPersonalProjectSession"
  | "resolvePersonalProjectRecall"
>;

/** Benchmark organization, not a claim about the historical source checkout. */
export const createReplayProjectMembership = async (
  repository: MembershipRepository,
  actor: ActorContext,
  taskDigest: string,
  sessionIds: readonly string[]
): Promise<string> => {
  let project = await repository.createNamedPersonalProject(actor, {
    name: `Experience Replay ${taskDigest}`
  });
  for (const sessionId of new Set(sessionIds)) {
    ({ project } = await repository.addPersonalProjectSession(
      actor,
      project.projectId,
      {
        sessionId,
        expectedVersion: project.version
      }
    ));
  }
  return project.projectId;
};

export const bindReplayCallerToProject = async (
  repository: MembershipRepository,
  actor: ActorContext,
  projectId: string,
  sessionId: string
) => {
  const project = (await repository.listNamedPersonalProjects(actor)).find(
    (entry) => entry.projectId === projectId
  );
  if (!project) throw new Error("Replay canonical Project is unavailable");
  await repository.addPersonalProjectSession(actor, projectId, {
    sessionId,
    expectedVersion: project.version
  });
  const resolution = await repository.resolvePersonalProjectRecall(actor, {
    sessionId
  });
  if (
    resolution.sessionId !== sessionId ||
    resolution.target.callerSessionId !== sessionId ||
    !resolution.target.projects.some(
      (entry) =>
        entry.ownerUserId === actor.userId && entry.projectId === projectId
    )
  ) {
    throw new Error(
      "Replay Conversation canonical Project binding did not match"
    );
  }
  return { sessionId };
};
