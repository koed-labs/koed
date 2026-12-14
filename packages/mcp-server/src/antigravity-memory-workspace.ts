import path from "node:path";

export const antigravityMemoryWorkspacePrefix = "koed-antigravity-memory-v1-";

// Native CLI metadata can outlive the private directory. Keep excluded worker
// Conversations out of ordinary Capture even after a restart or cleanup.
export const isAntigravityMemoryWorkspace = (cwd: string) =>
  path.isAbsolute(cwd) &&
  path
    .resolve(cwd)
    .split(path.sep)
    .some((component) =>
      /^koed-antigravity-memory-v1-[a-zA-Z0-9]{6}$/.test(component)
    );
