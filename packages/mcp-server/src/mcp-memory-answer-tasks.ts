import { z } from "zod";
import { uuidSchema } from "./memory-tool-schemas.js";

export {
  collectMemoryAnswerTask,
  pendingMemoryAnswerTask,
  presentMemoryAnswerTask,
  validateMemoryAnswerTask
} from "../integrations/pi/memory-answer-task-presentation.mjs";

export const memoryAnswerTaskInputSchema = z
  .object({ task_id: uuidSchema })
  .strict();

export const memoryAnswerResultInputSchema = memoryAnswerTaskInputSchema.extend(
  {
    wait: z.boolean().default(false)
  }
);

export const memoryAnswerResultToolDescription =
  "Collect a Memory Answer using the exact task_id saved from the submission's structured result. Default wait=false returns the current state. Use wait=true when independent work is finished. A pending result means execution is still underway. If the call disconnects, keep the ID and collect the same task again when needed. Use the answer and inline evidence in the text content. Read the selections in next_evidence_reads through memory_answer_evidence before acting.";
export const memoryAnswerCancelToolDescription =
  "Cancel an accepted Memory Answer by task_id when it is no longer needed. Returns immediately. Cancellation may still be in progress; completed recall cannot be cancelled.";
