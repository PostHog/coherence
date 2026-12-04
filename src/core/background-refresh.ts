/**
 * Detached background-slot runner: starts one detached command per slot,
 * supersedes an older live run whose command line matches the slot's own
 * pattern (never touching a reused pid), never runs twice for the same
 * fingerprint unless the slot's retry predicate says a deferred run should
 * retry, and writes its mark atomically.
 *
 * Zero-domain Layer 0 runtime utility: the mark carries only generic slot
 * metadata (`deferred` and opaque `meta`), keeping language-server or reading
 * semantics in the callers that own each slot.
 */

import { readFileSync, rmSync } from "node:fs";
import { writeAtomically } from "./atomic-write.ts";
import { execFileSync, spawn } from "./work-meter.ts";

export interface RefreshMark<TMeta = unknown> {
  pid: number;
  at: string;
  fingerprint: string;
  /** Set when a run exited early without completing; retried for the same fingerprint only when `slot.retry` returns true. */
  deferred?: boolean;
  /** Opaque slot-defined payload kept beside `deferred` and handed to `slot.retry`. */
  meta?: TMeta;
}

/** How long a refresh may run before another may start in its place. */
const REFRESH_STALE_MS = 30 * 60 * 1000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Where a background run keeps its mark, and the end of the command line that runs it: one slot per kind of run. */
export interface RefreshSlot<TMeta = unknown> {
  path: string;
  command: RegExp;
  /** Whether a deferred run of the same fingerprint is worth starting again, asked only then with its mark; never, when absent. */
  retry?: ((mark: RefreshMark<TMeta>) => boolean) | undefined;
}

export function readRefreshMark<TMeta = unknown>(path: string): RefreshMark<TMeta> | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as RefreshMark<TMeta>;
  } catch {
    return undefined;
  }
}

export function markUnderWay<TMeta = unknown>(mark: RefreshMark<TMeta> | undefined, now: () => number): RefreshMark<TMeta> | undefined {
  if (mark === undefined) return undefined;
  return alive(mark.pid) && now() - Date.parse(mark.at) < REFRESH_STALE_MS ? mark : undefined;
}

/** Give up the slot a run held, so the same fingerprint is tried again. */
export function releaseRefresh(pid: number, slotPath: string): void {
  try {
    if (readRefreshMark(slotPath)?.pid === pid) rmSync(slotPath, { force: true });
  } catch {
    return;
  }
}

/**
 * Keep the slot a run held, marked deferred with optional opaque slot metadata:
 * the same fingerprint is not started again until its slot's `retry` says so.
 */
export function markRefreshDeferred<TMeta = unknown>(pid: number, slotPath: string, meta?: TMeta): void {
  try {
    const mark = readRefreshMark<TMeta>(slotPath);
    if (mark?.pid === pid) writeAtomically(slotPath, JSON.stringify({ ...mark, deferred: true, ...(meta === undefined ? {} : { meta }) } satisfies RefreshMark<TMeta>));
  } catch {
    return;
  }
}

/**
 * Stop a refresh reading an older fingerprint: its output could never be kept,
 * so it only holds the one slot. Only a process whose command line matches
 * `ownCommand` is signalled, so a reused pid is never touched; its whole
 * process group goes.
 */
function supersede(pid: number, ownCommand: RegExp): boolean {
  try {
    const command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 });
    if (!ownCommand.test(command)) return false;
  } catch {
    return false;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return false;
    }
  }
  return true;
}

function isDeferred(mark: RefreshMark<unknown>): boolean {
  return mark.deferred === true || (mark as { noServer?: unknown }).noServer === true;
}

/**
 * Start one command in the background, detached, its output discarded, never
 * waited on. One at a time per `slot`: nothing starts while a run of this same
 * fingerprint is alive, and a live run of an older fingerprint is superseded.
 * Never twice for the same fingerprint unless it was marked deferred and
 * `slot.retry` returns true. Returns whether one started.
 */
export function refreshInBackgroundSlot<TMeta = unknown>(root: string, command: readonly string[], fingerprint: string, slot: RefreshSlot<TMeta>, now: () => number = Date.now): boolean {
  try {
    const mark = readRefreshMark<TMeta>(slot.path);
    if (mark !== undefined) {
      const deferred = isDeferred(mark);
      if (mark.fingerprint === fingerprint && !(deferred && slot.retry?.(mark) === true)) return false;
      // A run that marked its slot deferred has finished, so it holds the slot no longer while it exits.
      if (!deferred && markUnderWay(mark, now) !== undefined && !supersede(mark.pid, slot.command)) return false;
    }
    const [program, ...args] = command;
    if (program === undefined) return false;
    const child = spawn(program, args, { cwd: root, detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    if (child.pid === undefined) return false;
    writeAtomically(slot.path, JSON.stringify({ pid: child.pid, at: new Date(now()).toISOString(), fingerprint } satisfies RefreshMark<TMeta>));
    return true;
  } catch {
    return false;
  }
}
