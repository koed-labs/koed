import {
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  utimesSync
} from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import process from "node:process";

// Trusted, quiescent input only. Path checks do not protect against races,
// source-ancestor reparse points, hardlinks, or Windows short-name aliases.
// This is not an untrusted archive extractor or an artifact admission boundary.
export const copyWindowsRuntimeTree = (source, destination, options = {}) => {
  const sourcePath = resolve(source);
  const destinationPath = resolve(destination);
  const relation = relative(
    sourcePath.toLowerCase(),
    destinationPath.toLowerCase()
  );
  if (
    !relation ||
    (!isAbsolute(relation) &&
      relation !== ".." &&
      !relation.startsWith(`..${sep}`))
  )
    throw new Error("Runtime copy destination overlaps its source.");
  const reverseRelation = relative(
    destinationPath.toLowerCase(),
    sourcePath.toLowerCase()
  );
  if (
    !isAbsolute(reverseRelation) &&
    reverseRelation !== ".." &&
    !reverseRelation.startsWith(`..${sep}`)
  )
    throw new Error("Runtime copy destination overlaps its source.");
  let ancestor = parse(destinationPath).root;
  const destinationParents = relative(ancestor, destinationPath)
    .split(sep)
    .slice(0, -1);
  for (const part of destinationParents) {
    ancestor = join(ancestor, part);
    if (!lstatSync(ancestor).isDirectory())
      throw new Error("Runtime copy destination parent is not a directory.");
  }
  const copy = (from, to) => {
    const sourceStat = lstatSync(from);
    if (sourceStat.isDirectory()) {
      let created = false;
      try {
        mkdirSync(to, { mode: sourceStat.mode });
        created = true;
      } catch (error) {
        if (error.code !== "EEXIST" || !lstatSync(to).isDirectory())
          throw error;
      }
      const names = readdirSync(from);
      if (
        new Set(names.map((name) => name.toUpperCase())).size !== names.length
      )
        throw new Error("Runtime copy contains ambiguous names.");
      const existingNames = new Map(
        readdirSync(to).map((name) => [name.toUpperCase(), name])
      );
      if (
        names.some(
          (name) =>
            existingNames.has(name.toUpperCase()) &&
            existingNames.get(name.toUpperCase()) !== name
        )
      )
        throw new Error("Runtime copy destination contains ambiguous names.");
      for (const name of names) copy(join(from, name), join(to, name));
      if (created && options.preserveTimestamps)
        utimesSync(to, sourceStat.atime, sourceStat.mtime);
    } else if (sourceStat.isFile()) {
      copyFileSync(from, to, constants.COPYFILE_EXCL);
      if (options.preserveTimestamps)
        utimesSync(to, sourceStat.atime, sourceStat.mtime);
      chmodSync(to, sourceStat.mode);
    } else {
      throw new Error(
        "Runtime copy does not allow links or special files on Windows."
      );
    }
  };
  copy(sourcePath, destinationPath);
};

/** @param {{ preserveTimestamps?: boolean, verbatimSymlinks?: boolean }} [options] */
export const copyRuntimeTree = (source, destination, options = {}) => {
  if (process.platform === "win32")
    return copyWindowsRuntimeTree(source, destination, options);
  cpSync(source, destination, { ...options, recursive: true });
};
