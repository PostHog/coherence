/**
 * Read-only run loading, sites deduplication helpers, and machine-load
 * sampling.
 *
 * Writing (`appendRun`, `appendRefutation`) remains in
 * `src/enforcement/record.ts` behind its `performRun` chokepoint.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { storeLines } from "./append.ts";
import { isDeferredEntry } from "./deferred.ts";
import { heldSites, type HeldSites } from "./run-index.ts";
import {
  entryKey,
  latestByEnforcement,
  latestFor,
  parseLine,
  pendingDeferredChecks,
  witnessedRefutations,
  type Bypass,
  type Form,
  type Governed,
  type Grade,
  type Latest,
  type LatestFor,
  type LoadedRuns,
  type PeerReading,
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
} from "./run-types.ts";
import { isStoreFile, storeDir } from "./stores.ts";

export {
  entryKey,
  isDeferredEntry,
  latestByEnforcement,
  latestFor,
  parseLine,
  pendingDeferredChecks,
  witnessedRefutations,
  type Bypass,
  type Form,
  type Governed,
  type Grade,
  type Latest,
  type LatestFor,
  type LoadedRuns,
  type PeerReading,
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

export const RUNS_DIR = storeDir("runs");

export function runsDir(root: string): string {
  return join(root, RUNS_DIR);
}

/** The machine's one-minute load average and core count, now. */
export function machineLoad(): { average: number; cores: number } {
  return { average: Math.round(loadavg()[0]! * 100) / 100, cores: availableParallelism() };
}

/** The hash a sites list is known by: of its exact JSON, so a resolved list is the list written. */
export function sitesHash(sites: readonly RecordedSite[]): string {
  return "sha256:" + createHash("sha256").update(JSON.stringify(sites)).digest("hex");
}

/** An entry with one key replaced in its place, so a written and a resolved entry spell their keys in the same order. */
function replacing(entry: RunEntry, key: "sites" | "sitesRef", next: Partial<Record<"sites" | "sitesRef" | "sitesUnresolved", unknown>>): RunEntry {
  return Object.fromEntries(Object.entries(entry).flatMap(([k, v]) => (k === key ? Object.entries(next) : [[k, v]]))) as unknown as RunEntry;
}

/**
 * The record as it is written to run file `name`: each chokepoint entry
 * whose sites are exactly the ones its enforcement's last entry in that same
 * file wrote in full carries a reference in their place.
 */
export function compactRecord(root: string, name: string, record: RunRecord): RunRecord {
  if (!record.invariants.some((e) => e.sites !== undefined)) return record;
  const latest = heldSites(root, name);
  if (latest === undefined) return record;
  const invariants = record.invariants.map((entry) => {
    if (entry.sites === undefined) return entry;
    const before = latest.get(entryKey(entry.component, entry.name, entry.form));
    const hash = sitesHash(entry.sites);
    if (before === undefined || before.hash !== hash) return entry;
    return replacing(entry, "sites", { sitesRef: { hash, at: before.at } satisfies SitesRef });
  });
  return { ...record, invariants };
}

/** What a written run tells its file's sites shard: each enforcement's sites written in full, or null where its entry carried neither sites nor a reference. */
export function sitesUpdates(record: RunRecord): Map<string, HeldSites | null> {
  const updates = new Map<string, HeldSites | null>();
  for (const entry of record.invariants) {
    const key = entryKey(entry.component, entry.name, entry.form);
    if (entry.sites !== undefined) updates.set(key, { hash: sitesHash(entry.sites), at: record.at });
    else if (entry.sitesRef === undefined) updates.set(key, null);
  }
  return updates;
}

export function loadRuns(root: string): LoadedRuns {
  const dir = runsDir(root);
  const loaded: LoadedRuns = { records: [], refutations: [], damaged: [] };
  if (!existsSync(dir)) return loaded;
  const where = new Map<RunRecord, { file: string; line: number }>();
  const seen = new Set<string>();
  for (const name of readdirSync(dir).filter(isStoreFile).sort()) {
    for (const { line, number } of storeLines(readFileSync(join(dir, name), "utf8"), seen)) {
      const parsed = parseLine(line);
      if (typeof parsed === "string") loaded.damaged.push({ file: join(RUNS_DIR, name), line: number, reason: parsed });
      else if ("kind" in parsed) loaded.refutations.push(parsed);
      else {
        loaded.records.push(parsed);
        where.set(parsed, { file: join(RUNS_DIR, name), line: number });
      }
    }
  }
  loaded.records.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  loaded.refutations.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  resolveSites(loaded, where);
  return loaded;
}

/**
 * Every sites reference resolved in place into the sites it names, from an
 * entry of the same enforcement in the same run file, the run it names first,
 * whose sites hash to it. One its file does not hold is said: the entry
 * carries why in `sitesUnresolved`, and the line is reported damaged.
 */
function resolveSites(loaded: LoadedRuns, where: ReadonlyMap<RunRecord, { file: string; line: number }>): void {
  if (!loaded.records.some((run) => run.invariants.some((e) => e.sitesRef !== undefined))) return;
  const full = new Map<string, { at: string; entry: RunEntry }[]>();
  for (const run of loaded.records)
    for (const entry of run.invariants) {
      if (entry.sites === undefined) continue;
      const key = `${where.get(run)?.file ?? ""}\0${entryKey(entry.component, entry.name, entry.form)}`;
      const list = full.get(key) ?? [];
      list.push({ at: run.at, entry });
      full.set(key, list);
    }
  const hashes = new WeakMap<RunEntry, string>();
  const hashOf = (entry: RunEntry): string => {
    const known = hashes.get(entry);
    if (known !== undefined) return known;
    const made = sitesHash(entry.sites!);
    hashes.set(entry, made);
    return made;
  };
  for (const run of loaded.records) {
    run.invariants = run.invariants.map((entry) => {
      const ref = entry.sitesRef;
      if (ref === undefined) return entry;
      const candidates = full.get(`${where.get(run)?.file ?? ""}\0${entryKey(entry.component, entry.name, entry.form)}`) ?? [];
      const held = candidates.find((c) => c.at === ref.at && hashOf(c.entry) === ref.hash) ?? candidates.find((c) => hashOf(c.entry) === ref.hash);
      if (held === undefined) {
        const reason = `the sites this entry refers to (${ref.hash.slice(0, 15)}, written in full by the run of ${ref.at}) are in no record of its run file`;
        const at = where.get(run);
        loaded.damaged.push({ file: at?.file ?? RUNS_DIR, line: at?.line ?? 0, reason: `${entry.component}/${entry.name}: ${reason}` });
        return replacing(entry, "sitesRef", { sitesUnresolved: reason });
      }
      return replacing(entry, "sitesRef", { sites: held.entry.sites });
    });
  }
}
