/**
 * Path-identity helpers: symlink-resolved comparisons so two spellings of one
 * directory compare equal, and containment checks stay beneath a root.
 * Zero domain imports — safe for every layer above `core`.
 */

import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

/** Resolve symbolic links on an existing path, returning `path` unchanged when it cannot be resolved. */
export function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** A path with its symbolic links followed where they can be, so two spellings of one directory compare equal. */
export function real(path: string): string {
  let existing = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(existing) && dirname(existing) !== existing) {
    suffix.unshift(basename(existing));
    existing = dirname(existing);
  }
  try {
    return resolve(realpathSync(existing), ...suffix);
  } catch {
    return resolve(path);
  }
}

/** Whether `path` is `root` itself or lies under it, comparing the directories rather than their spellings. */
export function within(root: string, path: string): boolean {
  const rel = relative(real(root), real(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
