import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import process from "node:process";

// Keep the model contract, query transform and service from one build.
// Verify staged files before importing any of the candidate's code.
export async function loadServiceModules(useStage) {
  const staged = useStage
    ? await (
        await import("./staged-candidate.mjs")
      ).stagedCandidate(process.env)
    : null;
  const serviceDir =
    staged?.service ??
    resolve(import.meta.dirname, "../../../apps/embedding-service/dist");
  const sharedDir =
    staged?.shared ??
    resolve(import.meta.dirname, "../../../packages/shared/dist");
  const serviceModule = (name) =>
    import(pathToFileURL(resolve(serviceDir, name + ".js")).href);
  return {
    staged,
    serviceModule,
    shared: await import(pathToFileURL(resolve(sharedDir, "index.js")).href)
  };
}
