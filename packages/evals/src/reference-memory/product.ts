import {
  prepareBeamProduct,
  type BeamProductOptions,
  type BeamSourceSessions
} from "../beam/product.js";

export {
  referenceSourceSha256,
  sourceSessionConversationItems,
  type BeamSourceSessions
} from "../beam/product.js";

export type ReferenceProductOptions = Omit<
  BeamProductOptions,
  "history" | "sourceSessions"
> & { sourceSessions: BeamSourceSessions };

/** Uses the same production API, Projection, embedding and Recall pipeline as BEAM. */
export const prepareReferenceProduct = (options: ReferenceProductOptions) =>
  prepareBeamProduct({
    ...options,
    history: options.sourceSessions.sessions.flatMap(
      (session) => session.messages
    )
  });
