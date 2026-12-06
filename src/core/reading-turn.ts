import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { writeAtomically } from "./atomic-write.ts";

const TURN_SHAPE = 1;

interface TurnMark {
  shape: typeof TURN_SHAPE;
  token: string;
  pid: number;
  pidSpace: string;
  startedAt?: string | undefined;
  staleAfterMs: number;
  at: string;
  released?: true;
}

type ReadTurn = { kind: "absent" } | { kind: "mark"; mark: TurnMark } | { kind: "other"; staleAfterMs: number; released: boolean } | { kind: "corrupt" };

const TURN_STALE_MS = 30 * 60 * 1000;
const CORRUPT_GRACE_MS = 5000;
const HEARTBEAT_MS = 5000;
const UNSEEN_HOLDER_STALE_MS = 2 * 60 * 1000;
const LISTINGS_BEFORE_GIVING_UP = 4;

const ownToken = randomUUID();

function ownPidSpace(): string {
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return "";
  }
}

function readTurn(file: string): ReadTurn {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    throw error;
  }
  let parsed: Partial<TurnMark> | null;
  try {
    parsed = JSON.parse(text) as Partial<TurnMark> | null;
  } catch {
    return { kind: "corrupt" };
  }
  if (parsed === null || typeof parsed !== "object") return { kind: "corrupt" };
  const isOwnShape = parsed.shape === TURN_SHAPE && typeof parsed.token === "string" && Number.isInteger(parsed.pid) && typeof parsed.pidSpace === "string" && (parsed.startedAt === undefined || typeof parsed.startedAt === "string") && Number.isFinite(parsed.staleAfterMs) && typeof parsed.at === "string";
  if (isOwnShape) return { kind: "mark", mark: parsed as TurnMark };
  return Number.isFinite(parsed.staleAfterMs) ? { kind: "other", staleAfterMs: Number(parsed.staleAfterMs), released: parsed.released === true } : { kind: "corrupt" };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function startOf(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

function isPidReused(mark: TurnMark): boolean {
  const started = mark.startedAt === undefined ? undefined : startOf(mark.pid);
  return started !== undefined && started !== mark.startedAt;
}

function ageOfFile(file: string): number {
  try {
    return Date.now() - statSync(file).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return Number.POSITIVE_INFINITY;
    throw error;
  }
}

function isFree(file: string, turn: Exclude<ReadTurn, { kind: "absent" }>): boolean {
  if (turn.kind === "corrupt") return ageOfFile(file) >= CORRUPT_GRACE_MS;
  if (turn.kind === "other") return turn.released || ageOfFile(file) >= turn.staleAfterMs;
  if (turn.mark.released === true) return true;
  if (ageOfFile(file) >= TURN_STALE_MS) return true;
  if (turn.mark.pidSpace !== ownPidSpace()) return ageOfFile(file) >= turn.mark.staleAfterMs;
  return !isProcessAlive(turn.mark.pid) || isPidReused(turn.mark);
}

function generationFile(path: string, generation: number): string {
  return `${path}.${generation}`;
}

function generations(path: string): { generation: number; file: string }[] {
  const prefix = `${basename(path)}.`;
  return readdirSync(dirname(path))
    .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
    .map((name) => ({ generation: Number(name.slice(prefix.length)), file: join(dirname(path), name) }))
    .sort((newer, older) => older.generation - newer.generation);
}

function placeGeneration(path: string, generation: number): boolean {
  const written = `${path}.${ownToken}`;
  writeFileSync(written, JSON.stringify({ shape: TURN_SHAPE, token: ownToken, pid: process.pid, pidSpace: ownPidSpace(), startedAt: startOf(process.pid), staleAfterMs: UNSEEN_HOLDER_STALE_MS, at: new Date().toISOString() } satisfies TurnMark));
  try {
    linkSync(written, generationFile(path, generation));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  } finally {
    rmSync(written, { force: true });
  }
}

function removeOldGenerations(path: string, taken: number): void {
  for (const { generation, file } of generations(path)) if (generation < taken && ageOfFile(file) >= TURN_STALE_MS) rmSync(file, { force: true });
}

function heldFile(path: string): string | undefined {
  const latest = generations(path)[0];
  if (latest === undefined) return undefined;
  const turn = readTurn(latest.file);
  return turn.kind === "mark" && turn.mark.token === ownToken && turn.mark.released !== true ? latest.file : undefined;
}

function isOwnTurn(file: string): TurnMark | undefined {
  try {
    const turn = readTurn(file);
    return turn.kind === "mark" && turn.mark.token === ownToken ? turn.mark : undefined;
  } catch {
    return undefined;
  }
}

function holdUntilExit(file: string): void {
  const beat = setInterval(() => {
    if (isOwnTurn(file) !== undefined) utimesSync(file, new Date(), new Date());
  }, HEARTBEAT_MS);
  beat.unref();
  process.once("exit", () => {
    const mark = isOwnTurn(file);
    if (mark !== undefined) writeAtomically(file, JSON.stringify({ ...mark, released: true } satisfies TurnMark));
  });
}

function contend(path: string): string | false {
  for (let listing = 0; listing < LISTINGS_BEFORE_GIVING_UP; listing++) {
    const latest = generations(path)[0];
    const next = latest === undefined ? 0 : latest.generation + 1;
    if (latest !== undefined) {
      const turn = readTurn(latest.file);
      if (turn.kind === "absent") continue;
      if (!isFree(latest.file, turn)) return false;
    }
    if (!placeGeneration(path, next)) return false;
    removeOldGenerations(path, next);
    return generationFile(path, next);
  }
  return false;
}

export function takeReadingTurn(path: string): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (heldFile(path) !== undefined) return true;
    const taken = contend(path);
    if (taken === false) return false;
    holdUntilExit(taken);
    return true;
  } catch {
    return true;
  }
}
