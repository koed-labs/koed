import { describe, expect, it, vi } from "vitest";
import {
  bindReplayCallerToProject,
  createReplayProjectMembership
} from "./replay-project-membership.js";

const actor = { userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
const projectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const callerId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const fixture = () => {
  let project = {
    projectId,
    name: "Experience Replay fixture",
    version: 1,
    headRevisionId: projectId,
    deletedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
  return {
    createNamedPersonalProject: vi.fn(async () => project),
    listNamedPersonalProjects: vi.fn(async () => [project]),
    addPersonalProjectSession: vi.fn(async () => {
      project = { ...project, version: project.version + 1 };
      return { project, membership: {} as never };
    }),
    resolvePersonalProjectRecall: vi.fn(async () => ({
      sessionId: callerId,
      target: {
        kind: "projects" as const,
        callerSessionId: callerId,
        projects: [{ ownerUserId: actor.userId, projectId }]
      }
    }))
  };
};

describe("replay canonical Project membership", () => {
  it("organizes source Sessions through supported native membership operations", async () => {
    const repository = fixture();
    expect(
      await createReplayProjectMembership(repository, actor, "task-a", [
        "source-a",
        "source-a",
        "anchor-a"
      ])
    ).toBe(projectId);
    expect(repository.addPersonalProjectSession.mock.calls).toEqual([
      [actor, projectId, { sessionId: "source-a", expectedVersion: 1 }],
      [actor, projectId, { sessionId: "anchor-a", expectedVersion: 2 }]
    ]);
  });

  it("binds the fresh caller and validates canonical resolution before exposing it", async () => {
    const repository = fixture();
    expect(
      await bindReplayCallerToProject(repository, actor, projectId, callerId)
    ).toEqual({ sessionId: callerId });
    expect(repository.resolvePersonalProjectRecall).toHaveBeenCalledWith(
      actor,
      { sessionId: callerId }
    );
    expect(repository.addPersonalProjectSession).toHaveBeenCalledWith(
      actor,
      projectId,
      {
        sessionId: callerId,
        expectedVersion: 1
      }
    );
  });

  it("rejects a caller resolved into only another Project", async () => {
    const repository = fixture();
    repository.resolvePersonalProjectRecall.mockResolvedValue({
      sessionId: callerId,
      target: {
        kind: "projects",
        callerSessionId: callerId,
        projects: [
          {
            ownerUserId: actor.userId,
            projectId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
          }
        ]
      }
    });
    await expect(
      bindReplayCallerToProject(repository, actor, projectId, callerId)
    ).rejects.toThrow("canonical Project binding did not match");
  });
});
