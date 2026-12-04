/**
 * Where the journal writes (`journalDir`, `appendRecord`, `appendRecordTo`),
 * keeping the `append-only store` (`protects: journalDir`,
 * `chokepoint: src/journal/store.ts`) and `attributed writes`
 * (`protects: appendRecord`, `chokepoint: write in verbs.ts`) chokepoints
 * intact. Read-only loaders live in `src/records/index.ts`.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { JournalError, SESSION_TOKEN, sessionRefusal } from "../core/index.ts";
import {
  compareRecords,
  gitBranch,
  gitState,
  JOURNAL_DIR,
  journalFileKeys,
  loadJournal,
  loadJournalAcrossWorktrees,
  loadJournalFiles,
  otherWorktrees,
  workBinding,
  type Damaged,
  type JournalRecord,
  type Loaded,
  type LoadedAcross,
  type WorktreeRead,
} from "../records/index.ts";
import { appendWhole, shardFor } from "../records/write.ts";

export {
  compareRecords,
  gitBranch,
  gitState,
  JOURNAL_DIR,
  journalFileKeys,
  loadJournal,
  loadJournalAcrossWorktrees,
  loadJournalFiles,
  otherWorktrees,
  type Damaged,
  type Loaded,
  type LoadedAcross,
  type WorktreeRead,
};

export function journalDir(cwd: string): string {
  return join(cwd, JOURNAL_DIR);
}

export function sessionFile(cwd: string, session: string): string {
  if (!SESSION_TOKEN.test(session)) {
    throw new JournalError(
      sessionRefusal(session),
    );
  }
  return join(journalDir(cwd), `${session}.jsonl`);
}

/**
 * Append one record as one line, and settle its work order binding here,
 * where every write passes: a --work flag names the order, otherwise the one
 * active order the session owns binds, otherwise the record says why nothing
 * does. The file and directory are created on first write. Returns the
 * record as written.
 */
export function appendRecord(cwd: string, record: JournalRecord): JournalRecord {
  return appendRecordTo(cwd, record).record;
}

/** appendRecord, with the shard the record went to, relative to the project root. */
export function appendRecordTo(cwd: string, record: JournalRecord): { record: JournalRecord; file: string } {
  sessionFile(cwd, record.session);
  const bound: JournalRecord = { ...record, ...workBinding(cwd, record.session, record.work) };
  mkdirSync(journalDir(cwd), { recursive: true });
  const shard = shardFor(cwd, "journal", record.session);
  appendWhole(shard.file, `${JSON.stringify(bound)}\n`);
  shard.kept();
  return { record: bound, file: join(JOURNAL_DIR, shard.name) };
}
