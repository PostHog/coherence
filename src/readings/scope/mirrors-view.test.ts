import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { MirrorReading } from "../mirrors/model.ts";
import { lastMirrors, lastMirrorsScope, recordMirrors } from "../mirrors/recorded.ts";
import { buildScopePage, DEFAULTS } from "./build.ts";
import { makeFixture, type Fixture } from "./check-fixture.ts";
import { resolveHash } from "./derive.ts";
import type { MirrorsData, ShellState } from "./model.ts";
import { renderView, setViewFilter, setViewQuery } from "./shell.ts";
import { applyUpdate, mergeSnapshot } from "./updates.ts";

let fixture: Fixture;
let baseState: ShellState;

before(async () => {
  fixture = makeFixture();
  ({ state: baseState } = await buildScopePage({ root: fixture.root, lexiconPath: DEFAULTS.lexiconPath, project: "Fixture" }));
});
after(() => fixture.remove());

function fresh(): ShellState {
  return JSON.parse(JSON.stringify(baseState)) as ShellState;
}

function sampleMirrors(): MirrorsData {
  return {
    kind: "present",
    reading: {
      version: 2,
      commit: "abc1234567890",
      at: "2026-11-30T20:00:00.000Z",
      ms: 420,
      rules: "f91a2b3c4d5e6f7a",
      read: 42,
      unread: { ".rs": 3 },
      counts: {
        unheld: 2,
        held: 5,
        testNamed: 1,
        excluded: 1,
        declared: 1,
        excludedBy: [{ key: "values", count: 1, entries: [{ entry: "^application/json", count: 1 }] }],
        unnamed: 2,
        drifted: 1,
      },
      restatements: [
        {
          kind: "drift",
          value: "alpha, beta, gamma",
          members: ["alpha", "beta", "gamma"],
          odd: { member: "delta", lacks: "src/api/door.ts:12" },
          sites: [
            { file: "src/store/write.ts", line: 8, name: "STORE_MODES" },
            { file: "src/api/door.ts", line: 12, name: "DOOR_MODES" },
          ],
          source: "export STORE_MODES from src/store/write.ts",
          score: 9.5,
          standing: 1,
          crossPackage: true,
          forms: [{ kind: "rule", value: "/alpha|beta|gamma/", sites: [{ file: "src/api/door.ts", line: 20 }] }],
        },
        {
          kind: "constant",
          value: "https://example.invalid/v1/ingest",
          sites: [
            { file: "src/api/client.ts", line: 4, name: "INGEST_URL" },
            { file: "src/store/sync.ts", line: 9 },
          ],
          source: "import INGEST_URL from src/api/client.ts",
          score: 4.2,
          standing: 2,
        },
      ],
      testNamed: [
        {
          kind: "copy",
          value: "one, two, three",
          members: ["one", "two", "three"],
          sites: [{ file: "src/store/a.ts", line: 1 }, { file: "src/api/b.ts", line: 2 }],
          source: "",
          score: 3,
          test: "src/store/parity.test.ts",
        },
      ],
      excluded: [
        {
          kind: "constant",
          value: "application/json; charset=utf-8",
          sites: [{ file: "src/a.ts", line: 1 }, { file: "src/b.ts", line: 1 }],
          source: "",
          score: 2,
          by: { key: "values", entry: "^application/json" },
        },
      ],
      declared: [
        {
          kind: "copy",
          value: "x, y, z",
          members: ["x", "y", "z"],
          sites: [{ file: "src/a.ts", line: 5 }, { file: "src/b.ts", line: 5 }],
          source: "",
          score: 2,
          declared: "intentionally distinct timeout budgets",
        },
      ],
      migrations: [
        {
          from: "node:child_process::spawnSync",
          to: "src/lifecycle/work-meter::spawnSync",
          language: "ts",
          sameSymbol: true,
          files: 6,
          commits: ["aa11bb2", "cc33dd4"],
          directionality: 1,
          netDelta: -6,
          scope: "src",
          liveSource: true,
          liveTarget: true,
          targetFile: "src/lifecycle/work-meter.ts",
        },
        {
          from: "posthog.models::Team",
          to: "posthog.models.team::Team",
          language: "py",
          sameSymbol: true,
          files: 4,
          commits: ["ee55ff6"],
          directionality: 0.8,
          netDelta: -3,
          scope: "posthog",
          liveSource: true,
          liveTarget: true,
        },
      ],
      migrationsNote: "git log reached 4000 commits; older history was not scanned",
      motifs: [
        {
          primitives: ["node:fs:renameSync", "node:fs:writeFileSync"],
          files: 5,
          wrappers: [{ file: "src/store/write.ts", name: "writeAtomically", callers: 4 }],
          rawFiles: 3,
          score: 12.4,
          sites: [
            { file: "src/store/write.ts", fn: "writeAtomically", line: 10, exported: true },
            { file: "src/api/door.ts", fn: "saveDoor", line: 22, exported: false },
          ],
        },
      ],
      rawMotifFiles: 1,
      alarms: [
        {
          a: { file: "src/store/index.ts", line: 3, name: "ALL_FILES", form: "array", checked: false, members: ["a.ts", "b.ts"] },
          b: { file: "src/store/index.ts", line: 0, name: "import closure", form: "closure", checked: false, members: ["a.ts", "b.ts", "c.ts"] },
          verdict: "drifted",
          shared: ["a.ts", "b.ts"],
          onlyA: [],
          onlyB: ["c.ts"],
          jaccard: 0.67,
          containment: 1,
          score: 8,
          overlapScore: 6,
          historyScore: 2,
          copies: [],
        },
      ],
    },
    tuning: [
      { key: "restatements.advice.values", entry: "^https://example\\.invalid/", why: "declined 3 times across sessions" },
    ],
  };
}

test("Mirrors view renders kept detections: restatements, migration arrows, side-effect motifs, alarms, tuning, counted-apart buckets, search, section filter, deep links, and live updates", () => {
  // Absent state when no reading is kept
  const absent = fresh();
  absent.mirrors = { kind: "absent", because: "no reading kept under .coherence/mirrors/scope.json" };
  const absentHtml = renderView(absent, "mirrors").text;
  assert.match(absentHtml, /data-field="mirrors-absent"/);
  assert.match(absentHtml, /coherence query mirrors --refresh/);

  // Present state renders every detection category
  const state = fresh();
  state.mirrors = sampleMirrors();
  const full = renderView(state, "mirrors").text;
  assert.match(full, /commit <code>abc1234<\/code>/);
  assert.match(full, /42 code files read · 3 \.rs skipped \(not parsed\)/);
  assert.match(full, /data-field="mirrors-alarms"/);
  assert.match(full, /ALL_FILES/);
  assert.match(full, /data-field="mirrors-tuning"/);
  assert.match(full, /declined 3 times across sessions/);
  assert.match(full, /node:child_process::spawnSync/);
  assert.match(full, /posthog\.models\.team::Team/);
  assert.match(full, /data-field="migrations-note"/);
  assert.match(full, /STORE_MODES \/ DOOR_MODES/);
  assert.match(full, /data-field="drift-odd"[\s\S]*delta[\s\S]*src\/api\/door\.ts:12/);
  assert.match(full, /node:fs:renameSync/);
  assert.match(full, /writeAtomically/);
  assert.match(full, /Raw call sites \(1 in 3 files\)/);
  assert.match(full, /data-field="mirrors-apart"/);
  assert.match(full, /parity\.test\.ts/);
  assert.match(full, /intentionally distinct timeout budgets/);
  assert.match(full, /2 bare unnamed literals/);

  // Empty mirror classes are omitted from body, summary tiles, and Show dropdown
  const emptyMigrations = fresh();
  const sampleNoMig = sampleMirrors();
  assert.ok(sampleNoMig.kind === "present");
  sampleNoMig.reading.migrations = [];
  delete sampleNoMig.reading.migrationsNote;
  emptyMigrations.mirrors = sampleNoMig;
  const noMigHtml = renderView(emptyMigrations, "mirrors").text;
  assert.doesNotMatch(noMigHtml, /data-field="mirrors-migrations"/);
  assert.doesNotMatch(noMigHtml, /data-stat="migrations"/);
  assert.doesNotMatch(noMigHtml, /<option value="migrations"/);

  // Deep links on every rendered mirror card resolve to "mirrors"
  const mirrorIds = [...full.matchAll(/id="(mirror-[^"]+)"/g)].map((m) => m[1]!);
  assert.ok(mirrorIds.length >= 5, `expected rendered mirror card ids, got ${mirrorIds.length}`);
  for (const id of mirrorIds) {
    assert.deepEqual(resolveHash(state, `#${id}`), { view: "mirrors", id }, `#${id} resolves to mirrors`);
  }

  // Section filter narrows to one category at a time
  state.activeView = "mirrors";
  setViewFilter(state, "section", "drifted");
  const onlyDrifted = renderView(state, "mirrors").text;
  assert.match(onlyDrifted, /STORE_MODES \/ DOOR_MODES/);
  assert.doesNotMatch(onlyDrifted, /INGEST_URL/);

  setViewFilter(state, "section", "migrations");
  const onlyMigrations = renderView(state, "mirrors").text;
  assert.match(onlyMigrations, /data-field="mirrors-migrations"/);
  assert.doesNotMatch(onlyMigrations, /data-field="mirrors-restatements"/);
  assert.doesNotMatch(onlyMigrations, /data-field="mirrors-motifs"/);

  setViewFilter(state, "section", "motifs");
  const onlyMotifs = renderView(state, "mirrors").text;
  assert.match(onlyMotifs, /data-field="mirrors-motifs"/);
  assert.doesNotMatch(onlyMotifs, /data-field="mirrors-migrations"/);

  setViewFilter(state, "section", "apart");
  const onlyApart = renderView(state, "mirrors").text;
  assert.match(onlyApart, /<details class="record mirrors-apart" open>/);

  // Search narrows across sections
  setViewFilter(state, "section", "");
  setViewQuery(state, "posthog");
  const searched = renderView(state, "mirrors").text;
  assert.match(searched, /posthog\.models\.team::Team/);
  assert.doesNotMatch(searched, /node:child_process::spawnSync/);
  assert.match(searched, /No entry matches/);
  assert.match(searched, /No repeated API pattern matches/);

  // Live SSE update & snapshot merge keep mirrors in sync
  const nextMirrors = sampleMirrors();
  assert.ok(nextMirrors.kind === "present");
  nextMirrors.reading.commit = "deadbeef00000";
  assert.equal(applyUpdate(absent, "mirrors", { mirrors: nextMirrors, version: "v2" }), true);
  const updated = absent.mirrors as MirrorsData | undefined;
  assert.ok(updated?.kind === "present");
  assert.equal(updated.reading.commit, "deadbeef00000");

  const merged = fresh();
  mergeSnapshot(merged, { ...fresh(), mirrors: nextMirrors });
  assert.equal(merged.mirrors?.kind, "present");
  assert.equal(merged.mirrors?.kind === "present" ? merged.mirrors.reading.commit : "", "deadbeef00000");
});

test("recordMirrors writes a bounded Scope snapshot beside reading.json without enlarging reading.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "coherence-mirrors-scope-"));
  try {
    const manyRestatements = Array.from({ length: 215 }, (_, i) => ({
      kind: (i < 5 || i >= 210 ? "drift" : "constant") as "drift" | "constant",
      value: `https://service.example/endpoint-${i}`,
      sites: [{ file: `src/a${i}.ts`, line: 1 }, { file: `src/b${i}.ts`, line: 1 }],
      source: `src/a${i}.ts`,
      score: 3,
    }));
    const overlappingMotifs = [
      {
        primitives: ["node:fs::renameSync", "node:fs::writeFileSync"],
        files: 3,
        wrappers: [{ file: "src/fs.ts", name: "writeAtomically", callers: 4 }],
        rawFiles: 2,
        score: 10,
        sites: [
          { file: "src/fs.ts", fn: "writeAtomically", line: 1, exported: true },
          { file: "src/shared-raw.ts", fn: "save", line: 10, exported: false },
          { file: "src/only-a.ts", fn: "saveA", line: 10, exported: false },
        ],
      },
      {
        primitives: ["node:fs::rmSync", "node:fs::mkdirSync"],
        files: 2,
        wrappers: [],
        rawFiles: 2,
        score: 8,
        sites: [
          { file: "src/shared-raw.ts", fn: "clean", line: 20, exported: false },
          { file: "src/only-b.ts", fn: "cleanB", line: 20, exported: false },
        ],
      },
    ];
    const reading: MirrorReading = {
      rev: "HEAD",
      commit: "1234567890abcdef",
      ms: 55,
      phases: {},
      sets: 0,
      read: 10,
      unread: {},
      groups: [],
      restatements: manyRestatements,
      held: 2,
      excluded: [],
      testNamed: [],
      unnamed: [manyRestatements[0]!],
      declared: [],
      rules: "rules-digest-1",
      migrations: [],
      motifs: overlappingMotifs,
    };
    recordMirrors(dir, reading);
    const hookRecord = lastMirrors(dir);
    const scopeRecord = lastMirrorsScope(dir);
    assert.ok(hookRecord !== undefined && scopeRecord !== undefined);
    assert.equal("restatements" in hookRecord, false, "reading.json stays tiny for hooks");
    assert.equal(scopeRecord.counts.unheld, 215, "scope.json preserves authoritative unheld count");
    assert.equal(scopeRecord.counts.drifted, 10, "scope.json preserves authoritative drifted count past the 200 cap");
    assert.equal(scopeRecord.counts.unnamed, 1, "scope.json preserves unnamed count");
    assert.equal(scopeRecord.rawMotifFiles, 3, "rawMotifFiles deduplicates files appearing in multiple motifs");
    assert.equal(scopeRecord.unnamed?.length, 1, "scope.json keeps inspectable unnamed literals");
    assert.equal(scopeRecord.restatements.length, 200, "scope.json caps restatements at 200");
    assert.equal(scopeRecord.omittedRestatements, 15, "scope.json records omitted count");

    // Drifted filter shows authoritative total and omitted-drifted notice when drifted entries fall past the 200 cap.
    const capped = fresh();
    capped.mirrors = { kind: "present", reading: scopeRecord, tuning: [] };
    capped.activeView = "mirrors";
    setViewFilter(capped, "section", "drifted");
    const driftedHtml = renderView(capped, "mirrors").text;
    assert.match(driftedHtml, /Drifted definitions \(10\)/);
    assert.match(driftedHtml, /data-field="omitted-drifted"[\s\S]*5 more drifted definitions are omitted/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
