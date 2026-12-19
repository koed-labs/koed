import type { EmbeddingPermission } from "./embedding-compatibility.js";

// Release input. Never read compatibility permissions from the environment,
// a runtime receipt, or a Personal Device Sync peer.
export const releaseEmbeddingPermissions: readonly EmbeddingPermission[] = [];
