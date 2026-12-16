import { randomBytes } from "node:crypto";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { hashFile } from "../benchmark/provenance.js";
import type {
  BeamCuratedIntakeCheckpoint,
  BeamProductState
} from "../beam/product.js";
import {
  readReferenceJson,
  saveReferenceJson
} from "../reference-memory/native-task.js";

const progressSchema = z.object({
  completedSessions: z.number().int().positive(),
  proposed: z.number().int().nonnegative(),
  accepted: z.number().int().nonnegative(),
  unusableEvidence: z.number().int().nonnegative(),
  reviews: z.array(z.unknown())
});
const checkpointName = "curated-session-checkpoint.private.json";
const dumpName = /^curated-session-[1-9][0-9]*-[a-f0-9]{12}\.dump$/u;
const schema = z.object({
  setupHash: z.string(),
  historyId: z.string(),
  file: z.string().regex(dumpName),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  state: z.object({
    version: z.literal(1),
    userId: z.uuid(),
    apiToken: z.string().min(1),
    pepper: z.string().min(1),
    projectId: z.string().min(1),
    historySha256: z.string().regex(/^[a-f0-9]{64}$/u),
    preparation: z.record(z.string(), z.unknown())
  }),
  checkpoint: progressSchema
});

export async function loadCuratedSessionCheckpoint(
  directory: string,
  setupHash: string,
  historyId: string
) {
  const raw = await readReferenceJson(join(directory, checkpointName));
  if (!raw) return undefined;
  const saved = schema.parse(raw);
  if (
    saved.setupHash !== setupHash ||
    saved.historyId !== historyId ||
    !saved.file.startsWith(
      `curated-session-${saved.checkpoint.completedSessions}-`
    ) ||
    saved.checkpoint.reviews.length !== saved.checkpoint.completedSessions ||
    (await hashFile(join(directory, saved.file))) !== saved.digest
  )
    throw new Error("Curated Memory history checkpoint is missing or changed");
  return saved;
}

export async function saveCuratedSessionCheckpoint(input: {
  directory: string;
  setupHash: string;
  historyId: string;
  databaseUrl: string;
  state: BeamProductState;
  checkpoint: BeamCuratedIntakeCheckpoint;
  previousFile?: string;
  dump: (databaseUrl: string, file: string) => Promise<void>;
}) {
  const file = `curated-session-${input.checkpoint.completedSessions}-${randomBytes(6).toString("hex")}.dump`;
  const dumpPath = join(input.directory, file);
  await input.dump(input.databaseUrl, dumpPath);
  await saveReferenceJson(join(input.directory, checkpointName), {
    setupHash: input.setupHash,
    historyId: input.historyId,
    file,
    digest: await hashFile(dumpPath),
    state: input.state,
    checkpoint: input.checkpoint
  });
  // The replacement is verified and durable before the superseded copy is removed.
  if (
    input.previousFile &&
    dumpName.test(input.previousFile) &&
    input.previousFile !== file
  )
    await unlink(join(input.directory, input.previousFile));
  return file;
}
