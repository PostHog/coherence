import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildScopePage, DEFAULTS } from "./build.ts";
import { makeFixture, type Fixture } from "./check-fixture.ts";
import { entryKey, latestByEnforcement } from "./derive.ts";
import type { RunRecord, ShellState } from "./model.ts";
import { renderView, setViewFilter, setViewQuery, VIEWS } from "./shell.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
let fixture: Fixture;
let state: ShellState;

before(async () => {
  fixture = makeFixture();
  ({ state } = await buildScopePage({ root: fixture.root, lexiconPath: DEFAULTS.lexiconPath, project: "Fixture" }));
});
after(() => fixture.remove());

test("Scope's views are named once, in VIEWS: the shell draws each from its parts and the page sets a query or filter through them, never by a switch of its own", () => {
  for (const view of VIEWS) assert.doesNotMatch(renderView(state, view.id).text, /No view named/, view.id);
  assert.match(renderView(state, "nope").text, /No view named “nope”/);
  const queries = (s: ShellState): string[] => [s.lexicon.query, s.components.query, s.mirrorsView?.query ?? "", s.practicesView.query, s.runsView.query, s.journalView.query];
  const searched = ["lexicon", "components", "mirrors", "practices", "runs", "journal"];
  for (const view of [...VIEWS.map((v) => v.id), "nope"]) {
    const copy = JSON.parse(JSON.stringify(state)) as ShellState;
    copy.activeView = view;
    setViewQuery(copy, "q");
    assert.deepEqual(queries(copy).map((q) => q === "q"), searched.map((v) => v === view), `a query on ${view} sets its own search alone`);
    setViewFilter(copy, "kind", "decision");
    assert.equal(copy.journalView.kind === "decision", view === "journal", `the kind filter is the journal's (${view})`);
    setViewFilter(copy, "section", "migrations");
    assert.equal((copy.mirrorsView?.section ?? "") === "migrations", view === "mirrors", `the section filter is mirrors' (${view})`);
  }
  const switching = readdirSync(HERE, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .filter((file) => /switch \((?:state\.)?activeView\)/.test(readFileSync(join(HERE, file), "utf8")));
  assert.deepEqual(switching, [], "give a view's parts in VIEW_PARTS (shell.ts), which the compiler holds to VIEWS");
});

test("Scope's latestByEnforcement skips deferred warm-up entries so pending deferrals do not overwrite prior verdicts", () => {
  const base = { session: "s1", agent: "main", commit: null, dirty: false, instrument: { language: "typescript", server: "warm" as const }, latency: 1 };
  const passRun: RunRecord = {
    ...base,
    at: "2026-12-03T10:00:00.000Z",
    invariants: [{ component: "src/a", name: "door", form: "chokepoint", verdict: "pass", grade: "reference-choked", refutation: "automatic", bypasses: [], testReferences: 0, files: ["src/a/x.ts"], latency: 1, reason: "clean" }],
  };
  const deferredRun: RunRecord = {
    ...base,
    at: "2026-12-03T10:05:00.000Z",
    invariants: [{ component: "src/a", name: "door", form: "chokepoint", verdict: "not run", refutation: "missing", ungraded: true, deferred: true, bypasses: [], testReferences: 0, files: ["src/a/x.ts"], latency: 1, reason: "instrument unavailable: still loading" }],
  };
  const latest = latestByEnforcement([passRun, deferredRun]);
  assert.equal(latest.get(entryKey("src/a", "door", "chokepoint"))?.verdict, "pass", "deferred entry does not overwrite prior pass in Scope");
});
