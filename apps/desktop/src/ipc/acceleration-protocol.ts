import { z } from "zod";

export const accelerationChannel = "koed:local-ai-acceleration";
export const accelerationInstallProgressSchema = z
  .object({
    phase: z.enum([
      "checking",
      "downloading",
      "verifying",
      "inference",
      "activating"
    ]),
    completedBytes: z.number().nonnegative().nullable(),
    totalBytes: z.number().positive().nullable(),
    message: z.string().max(500)
  })
  .strict();
const switchTarget = z.enum(["mlx-metal", "gguf-metal", "gguf-cpu"]);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const accelerationChoiceSchema = z
  .object({
    preference: z.enum(["auto", "cpu"]),
    installCuda: z.boolean(),
    confirmEmbeddingSwitch: z
      .object({ target: switchTarget, planId: digest })
      .strict()
      .optional(),
    confirmCpuSwitch: z.boolean().optional(),
    confirmMlxSwitch: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    expectedRevision: digest
  })
  .strict()
  .refine(
    (choice) =>
      !choice.confirmMlxSwitch ||
      (choice.preference === "auto" &&
        !choice.installCuda &&
        !choice.confirmCpuSwitch),
    "MLX requires an exclusive switch confirmation."
  )
  .refine(
    (choice) =>
      !choice.confirmEmbeddingSwitch ||
      (!choice.installCuda &&
        !choice.confirmCpuSwitch &&
        !choice.confirmMlxSwitch &&
        choice.preference ===
          (choice.confirmEmbeddingSwitch.target === "gguf-cpu"
            ? "cpu"
            : "auto")),
    "Choose one reviewed runtime and its matching processing preference."
  )
  .refine(
    (choice) => !choice.installCuda || choice.preference === "auto",
    "CUDA installation requires automatic processing."
  );
export const accelerationRequestSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("preview-switch"),
      target: switchTarget,
      expectedRevision: digest,
      runtimeEpoch: z.string().min(1).max(256)
    })
    .strict(),
  z.object({ operation: z.literal("inspect"), refresh: z.boolean() }).strict(),
  z
    .object({ operation: z.literal("apply"), choice: accelerationChoiceSchema })
    .strict(),
  z
    .object({ operation: z.literal("cancel"), operationId: z.string().uuid() })
    .strict()
]);
