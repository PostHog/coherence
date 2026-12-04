/**
 * The run store writers (`appendRun` behind `protects: appendRun` /
 * `chokepoint: performRun`, and `appendRefutation`) plus re-exports of the
 * read-only run loaders and types from `src/records/index.ts`.
 */

import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename } from "node:path";
import { SESSION_TOKEN, sessionRefusal } from "../core/index.ts";
import {
  entryKey,
  isDeferredEntry,
  latestByEnforcement,
  latestFor,
  loadRuns,
  machineLoad,
  parseLine,
  pendingDeferredChecks,
  runFileIdentity,
  RUNS_DIR,
  runsDir,
  sitesHash,
  witnessedRefutations,
  type Bypass,
  type Form,
  type Governed,
  type Grade,
  type HeldSites,
  type Latest,
  type LatestFor,
  type LoadedRuns,
  type PendingDeferredCheck,
  type RecordedSite,
  type ReferenceForm,
  type ReferenceTarget,
  type RefutationRecord,
  type RefutationState,
  type RunEntry,
  type RunRecord,
  type SiteClass,
  type SitesRef,
  type Verdict,
} from "../records/index.ts";
import { appendWhole, compactRecord, noteRunAppend, noteSitesAppend, shardFor, sitesUpdates } from "../records/write.ts";

export {
  compactRecord,
  entryKey,
  isDeferredEntry,
  latestByEnforcement,
  latestFor,
  loadRuns,
  machineLoad,
  parseLine,
  pendingDeferredChecks,
  RUNS_DIR,
  runsDir,
  sitesHash,
  witnessedRefutations,
  type Bypass,
  type Form,
  type Governed,
  type Grade,
  type Latest,
  type LatestFor,
  type LoadedRuns,
  type PendingDeferredCheck,
  type RecordedSite,
  type ReferenceForm,
  type ReferenceTarget,
  type RefutationRecord,
  type RefutationState,
  type RunEntry,
  type RunRecord,
  type SiteClass,
  type SitesRef,
  type Verdict,
};

/**
 * Append one line to a run file, then fold it into the run index the edit
 * hook reads and into the file's sites shard (run-index.ts).
 */
function appendLine(root: string, file: string, line: string, updates: ReadonlyMap<string, HeldSites | null>): void {
  const name = basename(file);
  const before = runFileIdentity(root, name);
  const offset = existsSync(file) ? statSync(file).size : 0;
  appendWhole(file, line);
  noteRunAppend(root, name, before, offset, parseLine);
  noteSitesAppend(root, name, before, updates);
}

/** Append one run as one line; the file and folder are created on first write. Sites its enforcement already wrote in full in this file are written as a reference. */
export function appendRun(root: string, record: RunRecord): string {
  if (!SESSION_TOKEN.test(record.session)) throw new Error(sessionRefusal(record.session));
  mkdirSync(runsDir(root), { recursive: true });
  const shard = shardFor(root, "runs", record.session);
  const written = compactRecord(root, shard.name, record);
  appendLine(root, shard.file, `${JSON.stringify(written)}\n`, sitesUpdates(written));
  shard.kept();
  return shard.file;
}

/** Append one refutation as one line, beside the runs of the same session. */
export function appendRefutation(root: string, record: RefutationRecord): string {
  if (!SESSION_TOKEN.test(record.session)) throw new Error(sessionRefusal(record.session));
  mkdirSync(runsDir(root), { recursive: true });
  const shard = shardFor(root, "runs", record.session);
  appendLine(root, shard.file, `${JSON.stringify(record)}\n`, new Map());
  shard.kept();
  return shard.file;
}
