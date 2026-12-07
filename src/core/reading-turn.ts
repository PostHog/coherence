import { randomBytes } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Worker } from "node:worker_threads";

const TURN_STALE_MS = 60_000;
const HEARTBEAT_MS = 2000;
const LONGEST_HOLD_MS = 30 * 60 * 1000;
const RECLAIM_STALE_MS = 10_000;
const registeredCleanup = new Set<string>();
const beating = new Set<string>();

interface TurnMark {
  token?: unknown;
  pid?: unknown;
  pidSpace?: unknown;
  staleAfterMs?: unknown;
}

function pidSpaceOfSelf(): string | undefined {
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return undefined;
  }
}

const ownPidSpace = pidSpaceOfSelf();
const canJudgeByPid = ownPidSpace !== undefined || process.platform !== "linux";
const ownToken = randomBytes(8).toString("hex");

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readMark(path: string): TurnMark | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as TurnMark) : undefined;
  } catch {
    return undefined;
  }
}

function isHeldBySelf(path: string): boolean {
  return readMark(path)?.token === ownToken;
}

function isLockStale(path: string): boolean {
  let ageMs: number;
  try {
    ageMs = Date.now() - statSync(path).mtimeMs;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  const mark = readMark(path);
  const staleLimitMs = typeof mark?.staleAfterMs === "number" && Number.isFinite(mark.staleAfterMs) && mark.staleAfterMs > 0 ? mark.staleAfterMs : TURN_STALE_MS;
  if (ageMs >= staleLimitMs) return true;
  if (!canJudgeByPid || mark?.pidSpace !== ownPidSpace) return false;
  if (mark === undefined || typeof mark.pid !== "number" || !Number.isInteger(mark.pid) || mark.pid <= 0) return false;
  return !isProcessAlive(mark.pid);
}

function tryLinkLock(tempPath: string, path: string): boolean {
  try {
    linkSync(tempPath, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function tryAcquireReclaim(reclaimPath: string): boolean {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(reclaimPath, "wx");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    try {
      if (Date.now() - statSync(reclaimPath).mtimeMs < RECLAIM_STALE_MS) return false;
      rmSync(reclaimPath, { force: true });
      descriptor = openSync(reclaimPath, "wx");
      return true;
    } catch {
      return false;
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

const BEAT_IN_WORKER = `
const { readFileSync, utimesSync } = process.getBuiltinModule("node:fs");
const { workerData: { path, token, beatMs, longestHoldMs } } = process.getBuiltinModule("node:worker_threads");
const takenAt = Date.now();
function isStillHeld() {
  try {
    return JSON.parse(readFileSync(path, "utf8")).token === token;
  } catch (error) {
    return error.code !== "ENOENT";
  }
}
const beat = setInterval(() => {
  if (Date.now() - takenAt >= longestHoldMs || !isStillHeld()) return clearInterval(beat);
  try {
    const now = new Date();
    utimesSync(path, now, now);
  } catch {}
}, beatMs);
`;

function beatWhileHeld(path: string): void {
  if (beating.has(path)) return;
  beating.add(path);
  const worker = new Worker(BEAT_IN_WORKER, { eval: true, workerData: { path, token: ownToken, beatMs: HEARTBEAT_MS, longestHoldMs: LONGEST_HOLD_MS } });
  worker.unref();
  worker.on("error", () => undefined);
  worker.once("exit", () => beating.delete(path));
}

function releaseTurn(path: string): void {
  if (isHeldBySelf(path)) rmSync(path, { force: true });
}

export function takeReadingTurn(path: string): boolean {
  if (isHeldBySelf(path)) return true;
  const tempPath = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tempPath, JSON.stringify({ token: ownToken, pid: process.pid, pidSpace: ownPidSpace, staleAfterMs: TURN_STALE_MS }));
    let acquired = tryLinkLock(tempPath, path);
    if (!acquired && isLockStale(path)) {
      const reclaimPath = `${path}.reclaim`;
      if (tryAcquireReclaim(reclaimPath)) {
        try {
          if (isLockStale(path)) {
            rmSync(path, { force: true });
            acquired = tryLinkLock(tempPath, path);
          }
        } finally {
          rmSync(reclaimPath, { force: true });
        }
      }
    }
    if (!acquired) return false;
    beatWhileHeld(path);
    if (!registeredCleanup.has(path)) {
      registeredCleanup.add(path);
      process.once("exit", () => releaseTurn(path));
    }
    return true;
  } catch {
    return true;
  } finally {
    rmSync(tempPath, { force: true });
  }
}
