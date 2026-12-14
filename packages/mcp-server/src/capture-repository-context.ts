import {
  discoverProjectMetadata,
  observeCaptureFolder,
  readSourceFolderObservation,
  readSourceRepositoryIdentity,
  readCurrentSourceFolderObservation,
  pinSourceFolderObservation,
  readOrSealSourceFolderContext,
  resolveKoedServerPaths
} from "@koed-labs/server";
import type {
  AntigravitySourceAdapter,
  RepositoryIdentity
} from "@koed-labs/shared";
import { unresolvedHistoricalRepositoryIdentity } from "./historical-repository-context.js";

export const resolveCaptureFolderObservation = async (input: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  sourceKind: Parameters<typeof pinSourceFolderObservation>[1]["sourceKind"];
  externalSessionId: string;
  newConversation: boolean;
}) => {
  const paths = resolveKoedServerPaths(input.env);
  const observation = await observeCaptureFolder(paths, input.cwd, input.env);
  const repository = input.newConversation
    ? await resolveCaptureRepositoryIdentity(input)
    : undefined;
  pinSourceFolderObservation(
    paths,
    input,
    observation,
    input.newConversation,
    repository
  );
  return readSourceFolderObservation(paths, input);
};

export const recordedCaptureFolderObservation = (input: {
  sourceKind: "codex" | "claude-code" | "pi";
  externalSessionId: string;
  env: NodeJS.ProcessEnv;
}) => readSourceFolderObservation(resolveKoedServerPaths(input.env), input);

export const currentCaptureFolderObservation = (input: {
  sourceKind: "codex" | "claude-code" | "pi";
  externalSessionId: string;
  env: NodeJS.ProcessEnv;
}) =>
  readCurrentSourceFolderObservation(resolveKoedServerPaths(input.env), input);

export const piCaptureRegistrationContext = (
  externalSessionId: string,
  env: NodeJS.ProcessEnv
) => {
  const context = readOrSealSourceFolderContext(resolveKoedServerPaths(env), {
    sourceKind: "pi",
    externalSessionId
  });
  return {
    folderObservation: context.original ?? undefined,
    currentFolderObservation: context.latest ?? undefined,
    repositoryIdentity:
      context.originalRepository ?? unresolvedHistoricalRepositoryIdentity()
  };
};

export const antigravityCaptureRegistrationContext = (
  koedHome: string,
  sourceKind: AntigravitySourceAdapter["sourceKind"],
  externalSessionId: string,
  cwd: string | undefined
) => {
  if (!cwd) return {};
  const paths = resolveKoedServerPaths({ KOED_HOME: koedHome });
  const source = { sourceKind, externalSessionId };
  const folderObservation = readSourceFolderObservation(paths, source);
  if (folderObservation?.capturedPath !== cwd) return {};
  return {
    folderObservation,
    repositoryIdentity: readSourceRepositoryIdentity(paths, source)
  };
};

/** Resolve an explicit capture target; never substitute the caller's cwd. */
export const resolveCaptureRepositoryIdentity = async (input: {
  cwd: string;
  env: NodeJS.ProcessEnv;
}): Promise<RepositoryIdentity | undefined> =>
  (
    await discoverProjectMetadata(resolveKoedServerPaths(input.env), {
      cwd: input.cwd
    })
  ).project?.repository;
