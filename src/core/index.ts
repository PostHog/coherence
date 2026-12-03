/**
 * Layer 0 (`core`) public surface: the sole entry point outside components may
 * import from `src/core/`. Every module under `src/core/` imports only `node:*`
 * built-ins or sibling files in `src/core/`.
 *
 * `work-meter.ts` is imported first so importing `src/core/index.ts` at the
 * CLI's top patches `node:child_process` before any other module loads.
 */

import { openWorkScope, type WorkScope } from "./work-meter.ts";

/** Open a scope; work counted until it closes is its own. runHook is the one caller outside the tests. */
export function openWork(): WorkScope {
  return openWorkScope();
}

export {
  WORK_KINDS,
  PATHSPEC_ENV,
  closeWork,
  lastHookWork,
  countWork,
  metering,
  readProjectText,
  readProjectTextAsync,
  projectSized,
  watchSpawns,
  spawnSync,
  execFileSync,
  spawn,
  execFile,
  type ChildProcess,
  type WorkKind,
  type Work,
  type WorkScope,
  type ReadKind,
  type WatchedSpawn,
} from "./work-meter.ts";

export type { Io } from "./io.ts";
export { JournalError, parseFlags, required, onePositional, type FlagShape, type Parsed } from "./args.ts";
export { SESSION_TOKEN, sessionRefusal, fileStemOf } from "./session-token.ts";
export { perProcess, forgetPerProcess } from "./process-caches.ts";
export { CONFIG_NAME, CONFIG_NAME_FORM } from "./config-name.ts";
export { userCacheDir, userConfigDir, type HomeSources } from "./user-dir.ts";
export { CLI_BESIDE, cliArgs } from "./own-cli.ts";
export { LOCKFILES, type PackageManager } from "./lockfiles.ts";
export { writeAtomically } from "./atomic-write.ts";
