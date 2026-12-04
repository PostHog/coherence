/**
 * Read-only session trace paths and line readers under `.coherence/traces`,
 * shared between `src/journal/verbs.ts` (for `--about` inference from written
 * files) and `src/economy/trace.ts` (for snapshotting and calibration) without
 * a journal -> economy cycle.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SESSION_TOKEN, sessionRefusal } from "../core/index.ts";

export const TRACES_DIR = join(".coherence", "traces");

export interface TraceInstrument {
  language: string;
  server: "warm" | "cold" | "none";
  reason?: string;
}

export interface ReadLine {
  kind: "read";
  at: string;
  session: string;
  file: string;
}

export interface Snapshot {
  kind: "snapshot";
  at: string;
  session: string;
  commit: string | null;
  /** The patch: the files the session wrote (a snapshot older than write lines holds the working tree against HEAD, plus untracked). */
  changed: string[];
  /** The distinct files the session read before this snapshot. */
  read: string[];
  /** The closure predicted for the changed files. */
  predicted: string[];
  tokens: number;
  instrument: TraceInstrument;
  /** The patch's fingerprint when the snapshot read it; a stop whose fingerprint differs reports this snapshot as of an earlier patch. */
  fingerprint?: string;
}

/** Files one tool use wrote: the session's own patch, as the hook saw it, never another session's or a person's edits. */
export interface WriteLine {
  kind: "write";
  at: string;
  session: string;
  files: string[];
}

export type TraceLine = ReadLine | WriteLine | Snapshot;

export function tracesDir(root: string): string {
  return join(root, TRACES_DIR);
}

export function traceFile(root: string, session: string): string {
  if (!SESSION_TOKEN.test(session)) throw new Error(sessionRefusal(session));
  return join(tracesDir(root), `${session}.jsonl`);
}

export interface SessionTrace {
  session: string;
  reads: ReadLine[];
  writes: WriteLine[];
  snapshots: Snapshot[];
}

export interface LoadedTraces {
  sessions: SessionTrace[];
  damaged: { file: string; line: number; reason: string }[];
}

export function parseTraceLine(line: string): TraceLine | string {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    return `not JSON (${error instanceof Error ? error.message : String(error)})`;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "not a trace line";
  const record = value as Record<string, unknown>;
  for (const field of ["kind", "at", "session"]) if (typeof record[field] !== "string") return `missing ${field}`;
  if (Number.isNaN(Date.parse(record["at"] as string))) return `unreadable time "${String(record["at"])}"`;
  if (record["kind"] === "read") return typeof record["file"] === "string" ? (value as ReadLine) : "read line names no file";
  if (record["kind"] === "write") return Array.isArray(record["files"]) && record["files"].every((f) => typeof f === "string") ? (value as WriteLine) : "write line names no files";
  if (record["kind"] === "snapshot") {
    for (const field of ["changed", "read", "predicted"]) if (!Array.isArray(record[field])) return `snapshot missing ${field}`;
    return value as Snapshot;
  }
  return `unknown kind "${String(record["kind"])}"`;
}

export function loadTraces(root: string): LoadedTraces {
  const dir = tracesDir(root);
  const loaded: LoadedTraces = { sessions: [], damaged: [] };
  if (!existsSync(dir)) return loaded;
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort()) {
    const session: SessionTrace = { session: name.slice(0, -".jsonl".length), reads: [], writes: [], snapshots: [] };
    readFileSync(join(dir, name), "utf8").split("\n").forEach((line, index) => {
      if (line.trim() === "") return;
      const parsed = parseTraceLine(line);
      if (typeof parsed === "string") loaded.damaged.push({ file: join(TRACES_DIR, name), line: index + 1, reason: parsed });
      else if (parsed.kind === "read") session.reads.push(parsed);
      else if (parsed.kind === "write") session.writes.push(parsed);
      else session.snapshots.push(parsed);
    });
    loaded.sessions.push(session);
  }
  return loaded;
}

/** The distinct files a session's trace says it wrote, sorted. */
export function filesWritten(root: string, session: string): string[] {
  const file = traceFile(root, session);
  if (!existsSync(file)) return [];
  const found = new Set<string>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    const parsed = parseTraceLine(line);
    if (typeof parsed !== "string" && parsed.kind === "write") for (const f of parsed.files) found.add(f);
  }
  return [...found].sort();
}

/** The distinct files a session's trace says it read, sorted. */
export function filesRead(root: string, session: string): string[] {
  const file = traceFile(root, session);
  if (!existsSync(file)) return [];
  const found = new Set<string>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    const parsed = parseTraceLine(line);
    if (typeof parsed !== "string" && parsed.kind === "read") found.add(parsed.file);
  }
  return [...found].sort();
}
