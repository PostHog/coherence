/**
 * Lightweight Structure background-refresh slot surface: kept apart from
 * `src/structure/index.ts` so hooks and `gaps.ts` can inspect or launch a
 * detached `query structure --warm-only` refresh without loading
 * `component-interfaces.ts`, `kept-answers.ts`, `entrance-rank.ts`, or
 * `undeclared.ts`.
 */

import { join } from "node:path";
import { markRefreshDeferred, markUnderWay, readRefreshMark, refreshInBackgroundSlot, releaseRefresh, type RefreshMark, type RefreshSlot } from "../core/index.ts";

export type { RefreshMark, RefreshSlot };

export const STRUCTURE_DIR = join(".coherence", "structure");

/** Slot metadata recorded when a warm-only structure refresh finds a language server missing. */
export interface StructureRefreshMeta {
  servers?: number[] | undefined;
}

function refreshPath(root: string): string {
  return join(root, STRUCTURE_DIR, "refresh.json");
}

export const STRUCTURE_REFRESH_ARGS = ["query", "structure", "--warm-only", "--background"] as const;

// The question and the flags STRUCTURE_REFRESH_ARGS gives it end the command line: a test runner whose name pattern merely spells it is no structure query.
const STRUCTURE_QUERY = /(?:^|\s)query\s+structure(?:\s+--warm-only)?(?:\s+--background)?\s*$/;

/** Keep the structure refresh's slot, marked as having found a server it needed missing while these warm servers were recorded. */
export function structureRefreshFoundNoServer(root: string, pid: number, servers: readonly number[]): void {
  markRefreshDeferred<StructureRefreshMeta>(pid, refreshPath(root), { servers: [...servers] });
}

/**
 * The structure refresh's slot, tried again for the same tree once a warm
 * server is recorded that was not when a run found the one it needed
 * missing: a stop on an unchanged tree with no new server starts nothing.
 */
export function structureRefreshSlot(root: string, recorded: () => readonly number[]): RefreshSlot<StructureRefreshMeta> {
  return {
    path: refreshPath(root),
    command: STRUCTURE_QUERY,
    retry: (mark) => {
      const seen = mark.meta?.servers ?? (mark as { servers?: number[] }).servers ?? [];
      return recorded().some((pid) => !seen.includes(pid));
    },
  };
}

export function releaseStructureRefresh(root: string, pid: number): void {
  releaseRefresh(pid, refreshPath(root));
}

/** The refresh under way, when one is alive and young enough to still count; undefined otherwise. */
export function refreshUnderWay(root: string, now: () => number = Date.now): RefreshMark<StructureRefreshMeta> | undefined {
  return markUnderWay(readRefreshMark<StructureRefreshMeta>(refreshPath(root)), now);
}

/**
 * Start one reading in the background so a later session has the gaps:
 * detached, its output discarded, never waited on. One at a time: nothing
 * starts while a refresh of this same tree is alive, and a live refresh of an
 * older tree is superseded (df-84db9e4f: the tree a session leaves at its stop
 * is the one the next session starts on). Never twice for the same tree (a
 * reading that could not finish is not retried until the tree changes).
 * `command` is the argv that records a reading (the CLI's query structure);
 * `slot` is the structure refresh's own unless another kind of run passes its
 * mark and command line. A run that found no server loaded is started again
 * for the same tree only when the slot's retry says one now is. Returns
 * whether one started.
 */
export function refreshInBackground(root: string, command: readonly string[], fingerprint: string, now: () => number = Date.now, slot: RefreshSlot<StructureRefreshMeta> = { path: refreshPath(root), command: STRUCTURE_QUERY }): boolean {
  return refreshInBackgroundSlot(root, command, fingerprint, slot, now);
}
