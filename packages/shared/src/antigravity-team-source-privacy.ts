import { parseAntigravityTranscriptMessage } from "./antigravity-transcript-message.js";
import {
  extractPrivacyTextFields,
  type PrivacyFieldSchema
} from "./privacy-field-extractor.js";

export const antigravitySanitizedTeamSourceFormat =
  "antigravity_sanitized_ndjson";

const visibleMessageSchema = {
  kind: "object",
  fields: {
    type: { kind: "literal" },
    actor: { kind: "literal" },
    createdAt: { kind: "literal" },
    text: { kind: "text" }
  }
} as const satisfies PrivacyFieldSchema;

export const prepareAntigravityTeamSourceRecord = (record: unknown) => {
  const message = parseAntigravityTranscriptMessage(record);
  if (!message) return { disposition: "drop" } as const;

  // Build a new record. Native trace fields, tools, model IDs and the
  // user request's harness envelope never enter the Team derivative.
  const source = {
    type: "message",
    actor: message.actor,
    createdAt: message.eventTime,
    text: message.text
  };
  return {
    disposition: "include" as const,
    source,
    schema: visibleMessageSchema,
    fields: extractPrivacyTextFields({ source, schema: visibleMessageSchema })
  };
};
