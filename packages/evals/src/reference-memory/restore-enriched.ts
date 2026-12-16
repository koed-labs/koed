import path from "node:path";
import { readFile, realpath } from "node:fs/promises";
import { hashFile, hashValue } from "../benchmark/provenance.js";
import { z } from "zod";
import { stateSchema, type PreparedQaRun } from "./prepared-qa.js";
import type { ReferenceConfig } from "./config.js";

export async function restoreEnrichedHistory(
  base: PreparedQaRun,
  id: string,
  entry: NonNullable<
    NonNullable<ReferenceConfig["recall_snapshot"]>["enriched"]
  >
) {
  const directory = await realpath(entry.directory);
  const file = async (name: string, expected?: string) => {
    const target = await realpath(path.join(directory, name));
    if (
      !target.startsWith(directory + path.sep) ||
      (expected && (await hashFile(target)) !== expected)
    )
      throw new Error("Enriched snapshot file mismatch");
    return target;
  };
  const manifest = z
    .object({
      setupHash: z.string(),
      setup: z
        .object({
          preparedCuratedBases: z.array(
            z
              .object({
                id: z.string(),
                evidence: z
                  .object({
                    producerSetupHash: z.string(),
                    files: z.record(z.string(), z.string())
                  })
                  .passthrough()
              })
              .passthrough()
          )
        })
        .passthrough()
    })
    .parse(
      JSON.parse(
        await readFile(
          await file("reference-run.json", entry.manifest_sha256),
          "utf8"
        )
      )
    );
  const parent = manifest.setup.preparedCuratedBases.find(
    (item: { id: string }) => item.id === id
  );
  const history = base.histories[id]!;
  const prefix = "histories/" + hashValue(id) + "/";
  const state = stateSchema.parse(
    JSON.parse(
      await readFile(
        await file(prefix + "prepared-state.private.json", entry.state_sha256),
        "utf8"
      )
    )
  );
  const database = z
    .object({ setupHash: z.string(), sha256: z.string() })
    .parse(
      JSON.parse(
        await readFile(await file(prefix + "prepared-database.json"), "utf8")
      )
    );
  if (
    manifest.setupHash !== hashValue(manifest.setup) ||
    parent?.evidence.producerSetupHash !== base.evidence.producerSetupHash ||
    parent.evidence.files[prefix + "prepared-memory.dump"] !==
      history.dumpSha256 ||
    database.setupHash !== manifest.setupHash ||
    database.sha256 !== entry.dump_sha256 ||
    state.userId !== history.state.userId ||
    state.projectId !== history.state.projectId ||
    state.historySha256 !== history.state.historySha256 ||
    !state.preparation.curated ||
    history.state.preparation.curated ||
    history.state.preparation.lcmMode !== "real-local-lcm" ||
    [
      "sourceSessionMappings",
      "projectedEventIds",
      "lcm",
      "embeddingArtifactHash"
    ].some(
      (k) =>
        hashValue(state.preparation[k]) !==
        hashValue(history.state.preparation[k])
    )
  )
    throw new Error(
      "Enriched snapshot does not extend the same transcript and LCM history"
    );
  history.dumpFile = await file(
    prefix + "prepared-memory.dump",
    entry.dump_sha256
  );
  history.dumpSha256 = entry.dump_sha256;
  history.state = state;
}
