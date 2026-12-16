import { createHash } from "node:crypto";
import { memoryIntakeProposeToolDescription } from "@koed-labs/mcp-server";

export const memoryIntakeProposeToolDescriptionVersion =
  "benchmark-description-sha256:" +
  createHash("sha256").update(memoryIntakeProposeToolDescription).digest("hex");
