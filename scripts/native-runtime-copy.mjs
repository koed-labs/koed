import { copyRuntimeTree } from "../packages/koed-server/src/runtime-tree-copy.mjs";

export const copyNativeRuntimeSource = (source, destination) => {
  copyRuntimeTree(source, destination, {
    preserveTimestamps: true,
    verbatimSymlinks: true
  });
};
