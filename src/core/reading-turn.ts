import { randomBytes } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const TURN_STALE_MS = 5 * 60 * 1000;
const RECLAIM_STALE_MS = 10_000;
const registeredCleanup = new Set<string>();

interface TurnMark {
  pid?: unknown;
  staleAfterMs?: unknown;
}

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
  return readMark(path)?.pid === process.pid;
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

function releaseTurn(path: string): void {
  if (isHeldBySelf(path)) rmSync(path, { force: true });
}

export function takeReadingTurn(path: string): boolean {
  if (isHeldBySelf(path)) return true;
  const tempPath = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tempPath, JSON.stringify({ pid: process.pid, staleAfterMs: TURN_STALE_MS }));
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
