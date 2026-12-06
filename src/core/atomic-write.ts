/**
 * Atomic file writes: write to a unique temporary sibling and rename into place,
 * cleaning up on failure so readers never see a half-written file.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AtomicWriteOptions {
  /** Mode passed to `mkdirSync` when creating parent directories (e.g. `0o700`). */
  dirMode?: number;
  /** Mode passed to `writeFileSync` on the temporary file (e.g. `0o600`). */
  mode?: number;
  /** Open the temporary file with `wx` (O_CREAT | O_EXCL) so an existing path fails instead of overwriting. */
  exclusive?: boolean;
}

/** Write `text` to `path` whole or not at all: a reader never sees half a file, and two writers never share a temporary file. */
export function writeAtomically(path: string, text: string | Uint8Array, options?: AtomicWriteOptions): void {
  mkdirSync(dirname(path), options?.dirMode === undefined ? { recursive: true } : { recursive: true, mode: options.dirMode });
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const writeOpts: { encoding: BufferEncoding; mode?: number; flag?: string } = { encoding: "utf8" };
    if (options?.mode !== undefined) writeOpts.mode = options.mode;
    if (options?.exclusive) writeOpts.flag = "wx";
    writeFileSync(temporary, text, writeOpts);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
