import { z } from "zod";

/** Shared validation for private state imported or resumed from a snapshot. */
export const beamProductStateSchema = z
  .object({
    version: z.literal(1),
    userId: z.string().min(1),
    apiToken: z.string().min(1),
    pepper: z.string().min(1),
    projectId: z.string().min(1),
    historySha256: z.string().regex(/^[a-f0-9]{64}$/u),
    preparation: z.record(z.string(), z.unknown())
  })
  .strict();
