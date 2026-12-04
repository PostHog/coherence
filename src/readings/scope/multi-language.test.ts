/**
 * The readings of a project in two languages: one product component spanning
 * a Python backend/ and a TypeScript frontend/, a shared/ component written
 * in both, an entrance and a chokepoint in each language (mixed-fixture.ts).
 * The Structure reading reads each language's component code through its
 * own adapter and merges the two side by side over the components they
 * share; entrance detection, mass and scaffold control read both; the
 * observation, which reads the primary language alone, says so; and the same
 * tree configured in one language reads as it always did.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { LanguageAdapter } from "../../adapters/adapter.ts";
import { adapterFor, type Language } from "../../adapters/index.ts";
import { computeMass, formatMass } from "../../economy/mass.ts";
import { readEnforcementConfig } from "../../enforcement/config.ts";
import { withWarmAdapters } from "../../enforcement/run.ts";
import { recordedServers, serve } from "../../enforcement/server.ts";
import type { Io } from "../../core/index.ts";
import { formatObservationSummary } from "../../observation/observed.ts";
import { buildObservation } from "../../observation/observe.ts";
import { scaffoldCommand } from "../../scaffold/cli.ts";
import { proposeClosures } from "../../scaffold/control.ts";
import { loadSpecModel } from "../../spec/model.ts";
import { queryCommand } from "../query/cli.ts";
import { answerStructure } from "../query/query.ts";
import { readComponentInterfaces } from "../../structure/index.ts";
import { lastReading, structureFingerprint, structureState } from "./gaps.ts";
import { STRUCTURE_DIR, refreshInBackground, structureRefreshSlot } from "../../structure/refresh.ts";
import { bothVerified, mixedProject } from "./mixed-fixture.ts";
import type { InterfaceReading } from "./model.ts";
import { flowOf } from "./structure-flow.ts";
import { undeclaredOf } from "../../structure/index.ts";

const ONE_LANGUAGE = { "coherence.config.json": JSON.stringify({ name: "mixed", language: "python" }) };

function io(root: string): Io & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { cwd: root, out: (l) => void lines.push(l), err: (l) => void errors.push(l), lines, errors };
}

function read(reading: InterfaceReading): Extract<InterfaceReading, { kind: "read" }> {
  assert.equal(reading.kind, "read", reading.kind === "unread" ? reading.because : "");
  return reading as Extract<InterfaceReading, { kind: "read" }>;
}

test("the Structure reading of a two-language project reads each language's component code through its own adapter and merges them, drawing no reference across languages", { timeout: 180_000 }, async () => {
  const { root, remove } = mixedProject();
  try {
    const reading = read(await readComponentInterfaces(root));
    assert.deepEqual(reading.languages, { declared: ["python", "typescript"], read: ["python", "typescript"], unread: [] }, "both languages read, none left out");
    assert.equal(reading.bounds?.files, 8, "every component file of both languages is component code");
    // One interface per language into shared/, each in its own file: no edge is drawn across languages.
    assert.deepEqual(reading.symbols.map((s) => [s.from, s.to, s.symbol, s.file]), [[".", "shared", "label", "shared/fmt.py"], [".", "shared", "label", "shared/fmt.ts"]]);
    const rows = reading.entrances.find((e) => e.name === "rows view")!;
    const shown = reading.entrances.find((e) => e.name === "shown page")!;
    assert.equal(rows.file, "backend/views.py", "the Python handler resolved through Pyright");
    assert.equal(shown.file, "frontend/server.ts", "the TypeScript handler resolved through tsserver");
    assert.deepEqual(rows.reach?.map((r) => r.file), ["shared/fmt.py"], "the Python reach stays in Python");
    assert.deepEqual(shown.reach?.map((r) => r.file), ["shared/fmt.ts"], "the TypeScript reach stays in TypeScript");
    assert.deepEqual(rows.guards, [{ component: ".", name: "python egress", how: "wrapper" }], "the Python chokepoint traced on the Python route");
    assert.deepEqual(shown.guards, [{ component: ".", name: "typescript egress", how: "wrapper" }], "the TypeScript chokepoint traced on the TypeScript route");
    // The text the query prints says which languages were read.
    const answer = answerStructure(structureState(root, reading)).text;
    assert.match(answer, /languages read: python and typescript, each through its own files/);
  } finally {
    remove();
  }
});

test("a multi-language Structure reading starts no adapter for a language with no component code and no handler", { timeout: 180_000 }, async () => {
  // The frontend and shared TypeScript gone, and the TypeScript entrance with them: only Python is asked.
  const spec = (await import("./mixed-fixture.ts")).MIXED["Mixed.spec.md"]!.replace(/- shown page:[^]*?trust: public\n/, "");
  const { root, remove } = mixedProject({ "frontend/server.ts": undefined, "frontend/tokens.ts": undefined, "shared/fmt.ts": undefined, "Mixed.spec.md": spec });
  const asked: Language[] = [];
  const started: LanguageAdapter[] = [];
  try {
    const reading = read(
      await readComponentInterfaces(root, (language) => {
        asked.push(language);
        const adapter = adapterFor(language, root);
        started.push(adapter);
        return adapter;
      }),
    );
    assert.deepEqual(asked, ["python"], "no TypeScript server was started");
    assert.deepEqual(reading.languages?.read, ["python", "typescript"], "TypeScript was read and held nothing: no file of it is component code");
    assert.deepEqual(reading.languages?.unread, []);
  } finally {
    for (const adapter of started) await adapter.close();
    remove();
  }
});

test("entrance detection in a two-language project finds each language's entrances by its own rules", async () => {
  const { root, remove } = mixedProject();
  try {
    const measured = undeclaredOf(root, loadSpecModel(root, { runs: false }))!;
    assert.equal(measured.detected, 2, "a Python route decorator and a TypeScript route method");
    assert.equal(measured.covered, 2, "each covered by its declared entrance");
    assert.deepEqual(measured.languages.read, ["python", "typescript"]);
  } finally {
    remove();
  }
  // Nothing declared: scaffold entrances proposes a bullet for each language's entrance, and says which languages it read.
  const { root: bare, remove: removeBare } = mixedProject({ "Mixed.spec.md": "# Mixed\n\nA product.\n\n## invariants\n" });
  try {
    const proposed = io(bare);
    assert.equal(await scaffoldCommand(["entrances"], proposed), 0, proposed.errors.join("\n"));
    const text = proposed.lines.join("\n");
    assert.match(text, /^2 undeclared entrances/);
    assert.match(text, /handler: rows in backend\/views\.py/);
    assert.match(text, /- shown: [^\n]*\n  handler: shown\n/, "the TypeScript route method, registered in frontend/server.ts");
    assert.match(text, /\nlanguages read: python and typescript, each through its own files$/);
  } finally {
    removeBare();
  }
});

test("mass of a two-language project counts every language's files and says which languages it read", () => {
  const { root, remove } = mixedProject();
  try {
    const report = computeMass(root);
    assert.deepEqual(report.languages.read, ["python", "typescript"]);
    assert.equal(report.total.files, 8, "five Python files and three TypeScript files");
    assert.ok(report.files.some((f) => f.file === "backend/views.py") && report.files.some((f) => f.file === "frontend/server.ts"));
    assert.match(formatMass(report), /\nlanguages read: python and typescript, each through its own files(\n|$)/);
  } finally {
    remove();
  }
});

test("scaffold control on a two-language project reads both languages and proposes from each language's handlers", { timeout: 180_000 }, async () => {
  const { root, remove } = mixedProject();
  try {
    // The command reads the tree whole through each language's adapter and says so.
    const all = io(root);
    assert.equal(await scaffoldCommand(["control", "--all"], all), 0, all.errors.join("\n"));
    assert.match(all.lines.join("\n"), /languages read: python and typescript, each through its own files/);
    assert.match(all.lines.join("\n"), /rows view[^]*shown page|shown page[^]*rows view/, "an entrance of each language on an untraced route, neither chokepoint verified");
    // With both chokepoints verified and the reading's traces set aside, each handler is read in its own language for the chokepoint it calls.
    const reading = read(await readComponentInterfaces(root));
    const untraced: InterfaceReading = { ...reading, entrances: reading.entrances.map(({ guards: _guards, ...e }) => e) };
    const state = bothVerified(structureState(root, untraced));
    const proposals = proposeClosures(root, state, flowOf(state), readEnforcementConfig(root).languages);
    const guard = (name: string): string | undefined => {
      const first = proposals.find((p) => p.entrance.name === name)?.closures[0];
      return first?.kind === "guard" ? first.line : undefined;
    };
    assert.equal(guard("rows view"), "guard: seal", "the Python handler's declaration read as Python");
    assert.equal(guard("shown page"), "guard: redact", "the TypeScript handler's declaration read as TypeScript");
  } finally {
    remove();
  }
});

test("an observation of a multi-language project names the languages it did not read", () => {
  const { root, remove } = mixedProject();
  try {
    const config = readEnforcementConfig(root);
    const record = buildObservation({
      root,
      realRoot: root,
      capture: { runner: "pytest", attribution: "per test", note: "hand-made", tests: [] },
      map: { symbols: [], entrances: [] },
      model: loadSpecModel(root, { runs: false }),
      config,
      vias: [],
      at: new Date().toISOString(),
      session: "mixed",
      agent: "test",
      binding: {},
      commit: null,
      dirty: false,
      latency: { pass: 0, map: 0 },
    });
    assert.deepEqual(record.languages?.read, ["python"]);
    assert.deepEqual(record.languages?.unread.map((u) => u.language), ["typescript"]);
    assert.match(formatObservationSummary(record), /\n {2}languages read: python; NOT READ: typescript \(observation maps the first test setup's one invocation through the primary language's instrument alone\)$/);
  } finally {
    remove();
  }
});

test("a single-language project reads as it always did: one language read, no languages line printed", { timeout: 180_000 }, async () => {
  const { root, remove } = mixedProject(ONE_LANGUAGE);
  try {
    const reading = read(await readComponentInterfaces(root));
    assert.deepEqual(reading.languages, { declared: ["python"], read: ["python"], unread: [] });
    assert.deepEqual(reading.symbols.map((s) => s.file), ["shared/fmt.py"], "only the configured language's code is component code");
    assert.match(reading.entrances.find((e) => e.name === "shown page")?.reason ?? "", /./, "a handler in another language's file does not resolve, as before");
    assert.equal(reading.bounds?.files, 5, "the five Python files alone");
    assert.doesNotMatch(answerStructure(structureState(root, reading)).text, /languages read/);
    const report = computeMass(root);
    assert.equal(report.language, "python");
    assert.equal(report.total.files, 5, "the Python files alone");
    assert.doesNotMatch(formatMass(report), /languages read/);
    const measured = undeclaredOf(root, loadSpecModel(root, { runs: false }))!;
    assert.equal(measured.detected, 1, "the Python route alone");
    const control = io(root);
    assert.equal(await scaffoldCommand(["control", "--all"], control), 0, control.errors.join("\n"));
    assert.doesNotMatch(control.lines.join("\n"), /languages read/);
  } finally {
    remove();
  }
});

test("a warm-only Structure refresh keeps a reading only when every language answered: one with no server loaded keeps its slot until another server is recorded, one read inside its own bounds keeps it", { timeout: 180_000 }, async () => {
  const { root, remove } = mixedProject();
  const serving = await serve(root, { language: "typescript", idleMs: 120_000 });
  const slot = join(root, STRUCTURE_DIR, "refresh.json");
  const holdSlot = (): void => {
    mkdirSync(dirname(slot), { recursive: true });
    writeFileSync(slot, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), fingerprint: structureFingerprint(root) }));
  };
  try {
    await withWarmAdapters(root, async (open) => void (await open("typescript")));
    holdSlot();
    await queryCommand(["structure", "--warm-only"], io(root));
    assert.equal(lastReading(root), undefined, "a reading Python's unloaded server left half read is not kept as the tree's");
    const command = [process.execPath, "-e", ""];
    const retrying = structureRefreshSlot(root, () => recordedServers(root));
    assert.equal(refreshInBackground(root, command, structureFingerprint(root), Date.now, retrying), false, "a stop on the same tree with no new server starts no second refresh");
    const python = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
    try {
      mkdirSync(join(root, ".coherence", "run"), { recursive: true });
      writeFileSync(join(root, ".coherence", "run", "server-python.json"), JSON.stringify({ pid: python.pid, socket: "", language: "python", startedAt: new Date().toISOString(), fingerprint: "" }));
      assert.equal(refreshInBackground(root, command, structureFingerprint(root), Date.now, retrying), true, "once Python's server is recorded, the same tree is read again");
    } finally {
      python.kill();
      rmSync(join(root, ".coherence", "run", "server-python.json"), { force: true });
    }
    writeFileSync(join(root, "coherence.config.json"), JSON.stringify({ name: "mixed", language: ["python", "typescript"], ignore: ["vendor"] }));
    holdSlot();
    await queryCommand(["structure", "--warm-only"], io(root));
    assert.equal(lastReading(root), undefined, "nor one that leaves Python to its own bounds");
    assert.equal(existsSync(slot), true, "no warm-only run reads Python inside its own bounds, so the slot is kept");
  } finally {
    await serving.stop();
    remove();
  }
});

test("a warm-only Structure refresh reads a language with no server loaded from its kept answers, and keeps the reading when nothing had to be asked of that server", { timeout: 180_000 }, async () => {
  const { root, remove } = mixedProject();
  const serving = await serve(root, { language: "typescript", idleMs: 120_000 });
  const slot = join(root, STRUCTURE_DIR, "refresh.json");
  try {
    // A reading that asked both languages' servers keeps every answer; the tree does not change after it.
    read(await readComponentInterfaces(root));
    await withWarmAdapters(root, async (open) => void (await open("typescript")));
    mkdirSync(dirname(slot), { recursive: true });
    writeFileSync(slot, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), fingerprint: structureFingerprint(root) }));
    await queryCommand(["structure", "--warm-only"], io(root));
    const recorded = lastReading(root);
    assert.notEqual(recorded, undefined, "Python's kept answers answer every question, so the reading is whole and kept, though Python's server never loaded");
    const reading = read(recorded!.reading);
    assert.deepEqual(reading.languages?.read, ["python", "typescript"], "both languages read");
    assert.equal(reading.kept?.asked, 0, "nothing was asked of any server");
    assert.equal(reading.entrances.find((e) => e.name === "rows view")?.file, "backend/views.py", "the Python handler resolved from its kept answer");
    assert.equal(existsSync(slot), true, "a kept reading keeps its slot: the same tree is not read again");
    // Python read inside its own bounds: answers a bounded reading kept answer a warm-only refresh the same way.
    writeFileSync(join(root, "coherence.config.json"), JSON.stringify({ name: "mixed", language: ["python", "typescript"], ignore: ["vendor"] }));
    read(await readComponentInterfaces(root));
    writeFileSync(slot, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), fingerprint: structureFingerprint(root) }));
    const before = lastReading(root)!.at;
    await queryCommand(["structure", "--warm-only"], io(root));
    assert.notEqual(lastReading(root)!.at, before, "Python read inside its own bounds from its kept answers: the reading is kept");
    assert.deepEqual(read(lastReading(root)!.reading).languages?.read, ["python", "typescript"]);
  } finally {
    await serving.stop();
    remove();
  }
});
