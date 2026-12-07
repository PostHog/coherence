import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { takeReadingTurn } from "./reading-turn.ts";

test("a turn held from another pid namespace is judged by its age alone, never by a pid this namespace cannot see", () => {
  const dir = mkdtempSync(join(tmpdir(), "coherence-turn-"));
  try {
    const turn = join(dir, "reading.turn");
    const pidGoneHere = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(turn, JSON.stringify({ pid: pidGoneHere, pidSpace: "pid:[0]", staleAfterMs: 60_000 }));
    assert.equal(takeReadingTurn(turn), false, "a fresh turn from another namespace is respected though its pid is not alive here");
    const pastItsWindow = new Date(Date.now() - 2 * 60_000);
    utimesSync(turn, pastItsWindow, pastItsWindow);
    assert.equal(takeReadingTurn(turn), true, "and taken once its staleAfterMs runs out");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
