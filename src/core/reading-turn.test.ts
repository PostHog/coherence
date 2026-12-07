import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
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

test("a holder keeps its turn past the stale window while its event loop is blocked, and a stopped one loses it once the window passes, though its pid lives", async () => {
  const dir = mkdtempSync(join(tmpdir(), "coherence-turn-"));
  const turn = join(dir, "reading.turn");
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `import { takeReadingTurn } from ${JSON.stringify(new URL("./reading-turn.ts", import.meta.url).href)}; console.log(takeReadingTurn(${JSON.stringify(turn)})); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);`], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    const [said] = (await once(holder.stdout!, "data")) as [Buffer];
    assert.equal(said.toString().trim(), "true");
    const longAgo = new Date(Date.now() - 6 * 60_000);
    utimesSync(turn, longAgo, longAgo);
    for (let waitedMs = 0; statSync(turn).mtimeMs <= longAgo.getTime() && waitedMs < 5000; waitedMs += 100) await sleep(100);
    assert.equal(takeReadingTurn(turn), false, "a holder whose event loop is blocked still beats, so it keeps its turn however long it reads");
    holder.kill("SIGSTOP");
    await sleep(200);
    const pastTheWindow = new Date(Date.now() - 2 * 60_000);
    utimesSync(turn, pastTheWindow, pastTheWindow);
    assert.equal(takeReadingTurn(turn), true, "a holder that stopped beating loses its turn though its pid lives");
  } finally {
    holder.kill("SIGKILL");
    await once(holder, "exit");
    rmSync(dir, { recursive: true, force: true });
  }
});
