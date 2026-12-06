import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readingTurnPath } from "../../adapters/project-config.ts";
import { forProject } from "../../plugins/languages.ts";
import { readEnforcementConfig } from "../../records/index.ts";
import { mirrorsCommand } from "./cli.ts";
import { readMigrations } from "./migrations.ts";
import { readCommits, readHistory, readMirrors } from "./mirrors.ts";
import type { Finding, Group, MirrorReading, Restatement, SetRef } from "./model.ts";
import { alarmsOf, isAlarm, proposalsOf, readingText, surfaced } from "./policy.ts";
import { Counts, Rarity } from "./rarity.ts";
import { NO_EXCLUSIONS, sourceOf, type RestatementInput } from "./restatements.ts";
import { lastMirrors, mirrorsWorthStarting, MIRRORS_DIR, startMirrorRefresh, ORIENT_LINE_LIMIT, orientMirrorText, RECORDED_SURFACED_CAP, recordMirrors } from "./recorded.ts";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/* ------------------------------------------------------------ fixtures */

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "coherence-mirrors-"));
}

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function gitIn(root: string): (...args: string[]) => string {
  return (...args) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
}

const sharedSegmentsOf = (root: string): string => join(resolve(root, gitIn(root)("rev-parse", "--git-common-dir").trim()), "coherence", "mirrors");

function forgetKept(root: string): void {
  rmSync(join(root, MIRRORS_DIR), { recursive: true, force: true });
  rmSync(sharedSegmentsOf(root), { recursive: true, force: true });
}

function segmentsOf(root: string, name: string): { file: string; top: string; base: string }[] {
  const dir = sharedSegmentsOf(root);
  const files = existsSync(dir) ? readdirSync(dir) : [];
  return files.flatMap((file) => {
    const match = new RegExp(`^${name}\\.[0-9a-f]{16}\\.([0-9a-f]{40})\\.([0-9a-f]{40}|root)\\.pack$`).exec(file);
    return match === null ? [] : [{ file, top: match[1]!, base: match[2]! }];
  });
}

const factsSegmentsOf = (root: string): string[] => (existsSync(sharedSegmentsOf(root)) ? readdirSync(sharedSegmentsOf(root)).filter((file) => /^facts\.[0-9a-f]{16}\.[0-9a-f]{16}\.jsonl$/.test(file)) : []);

function factsKeptIn(root: string): [string, string, boolean][] {
  return factsSegmentsOf(root).flatMap((file) =>
    readFileSync(join(sharedSegmentsOf(root), file), "utf8")
      .split("\n")
      .slice(1)
      .filter((line) => line.includes("\t"))
      .map((line) => JSON.parse(line.slice(0, line.indexOf("\t"))) as [string, string, boolean]),
  );
}

async function readWithNothingKept<T>(root: string, read: () => Promise<T>): Promise<T> {
  const dir = sharedSegmentsOf(root);
  const aside = `${dir}.aside`;
  if (existsSync(dir)) renameSync(dir, aside);
  try {
    return await read();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (existsSync(aside)) renameSync(aside, dir);
  }
}

/**
 * A project whose list of files (SOURCES in src/app/build.ts) equals the
 * import closure of its own files in the first commit; the second commit
 * makes a.ts import a new c.ts and leaves the list alone.
 */
function driftedRepository(): { root: string; first: string; second: string } {
  const root = scratch();
  const git = gitIn(root);
  git("init", "-q", "-b", "main");
  write(root, "src/app/build.ts", 'export const SOURCES = ["a.ts", "b.ts"];\n');
  write(root, "src/app/a.ts", 'import { b } from "./b.ts";\nexport const a = b + 1;\n');
  write(root, "src/app/b.ts", "export const b = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "the list and its files");
  const first = git("rev-parse", "HEAD").trim();
  write(root, "src/app/c.ts", "export const c = 2;\n");
  write(root, "src/app/a.ts", 'import { b } from "./b.ts";\nimport { c } from "./c.ts";\nexport const a = b + c;\n');
  git("add", "-A");
  git("commit", "-q", "-m", "a reads c");
  const second = git("rev-parse", "HEAD").trim();
  return { root, first, second };
}

function closureFinding(reading: MirrorReading): Finding | undefined {
  return reading.groups.flatMap((g) => g.findings).find((f) => f.a.name === "SOURCES" && f.b.form === "closure");
}

const ref = (file: string, name: string, members: string[], extra: Partial<SetRef> = {}): SetRef => ({ file, line: 1, name, form: "array", checked: false, members, ...extra });

function finding(a: SetRef, b: SetRef, extra: Partial<Finding> = {}): Finding {
  const sb = new Set(b.members);
  const sa = new Set(a.members);
  return {
    a,
    b,
    verdict: "duplicate",
    shared: a.members.filter((m) => sb.has(m)),
    onlyA: a.members.filter((m) => !sb.has(m)),
    onlyB: b.members.filter((m) => !sa.has(m)),
    jaccard: 1,
    containment: 1,
    score: 30,
    overlapScore: 30,
    historyScore: 0,
    copies: [],
    ...extra,
  };
}

const group = (rank: number, score: number, findings: Finding[]): Group => ({ rank, score, overlapScore: score, historyScore: 0, findings });

function readingOf(groups: Group[]): MirrorReading {
  return { rev: "HEAD", commit: "0123456789abcdef0123456789abcdef01234567", ms: 1, phases: {}, sets: 10, read: 10, unread: {}, groups, restatements: [], held: 0, testNamed: [], excluded: [], declared: [], rules: "test" };
}

/* ---------------------------------------------------- the invariants */

test("the mirror reading reads git objects at its revision: an uncommitted edit leaves it unchanged, and the commit before reads as it was", async () => {
  const { root, first } = driftedRepository();
  try {
    const before = await readMirrors(root);
    const drifted = closureFinding(before);
    assert.ok(drifted !== undefined, "the list meets the closure of its own files");
    assert.equal(drifted.verdict, "drifted");
    assert.deepEqual(drifted.onlyB, ["c.ts"]);

    // Repair the list in the working tree, and stage it, without committing: the reading at HEAD is unchanged.
    write(root, "src/app/build.ts", 'export const SOURCES = ["a.ts", "b.ts", "c.ts"];\n');
    gitIn(root)("add", "src/app/build.ts");
    const during = await readMirrors(root);
    assert.deepEqual(closureFinding(during), drifted, "an edit not yet committed changes nothing the reading says");
    assert.equal(during.commit, before.commit);

    const earlier = await readMirrors(root, { rev: first });
    assert.equal(earlier.commit, first);
    const latent = closureFinding(earlier);
    assert.ok(latent !== undefined);
    assert.equal(latent.verdict, "latent", "the commit before reads as it was committed: the list equal to its closure");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** The relative modules a source imports at run time, statically: type-only imports erased, dynamic imports left out. */
function staticImports(file: string): string[] {
  const stripped = stripTypeScriptTypes(readFileSync(file, "utf8"));
  const out: string[] = [];
  for (const m of stripped.matchAll(/^(?:import|export)\s[^;]*?\sfrom\s+["']([^"']+)["']|^import\s+["']([^"']+)["']/gm)) out.push((m[1] ?? m[2])!);
  return out;
}

function runtimeClosure(entries: readonly string[]): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    for (const spec of staticImports(file)) {
      if (spec.startsWith(".")) visit(resolve(dirname(file), spec));
      else packages.add(spec);
    }
  };
  for (const entry of entries) visit(join(SRC, entry));
  return { files, packages };
}

test("no hook loads the mirror reading: the hooks' import closure never reaches it or the compiler, and orient reads only the kept reading, labeled with its commit", async () => {
  const { files, packages } = runtimeClosure(["cli.ts", "lifecycle/hook.ts"]);
  const reached = [...files].map((f) => relative(SRC, f));
  assert.ok(reached.includes("readings/mirrors/recorded.ts"), "the hooks do load the kept reading's module, so the closure is the real one");
  assert.ok(!reached.includes("readings/mirrors/mirrors.ts"), "the reading itself is never among the modules a hook loads");
  // Write-time advice, which a hook loads when a tool writes, reaches neither: it only looks a write up in the kept index.
  const advice = runtimeClosure(["readings/mirrors/advice.ts"]);
  const adviceReached = [...advice.files].map((f) => relative(SRC, f));
  assert.ok(adviceReached.includes("readings/mirrors/advice.ts"));
  assert.ok(!adviceReached.includes("readings/mirrors/mirrors.ts") && !adviceReached.includes("readings/mirrors/restatements.ts"), "write-time advice loads neither the reading nor its rules");
  assert.ok(!advice.packages.has("typescript"), "nor the compiler");
  assert.ok(!reached.includes("readings/mirrors/cli.ts"), "query mirrors is loaded on demand");
  assert.ok(!packages.has("typescript"), "nor is the compiler's parser");

  const root = scratch();
  try {
    assert.equal(orientMirrorText(lastMirrors(root), "coherence"), "", "with no reading kept, orient says nothing and takes none");
    assert.equal(existsSync(join(root, MIRRORS_DIR)), false);
    const strong = group(1, 40, [finding(ref("src/a.ts", "KINDS", ["x", "y", "z"]), ref("src/b.ts", "COPY", ["x", "y", "z"]))]);
    recordMirrors(root, readingOf([strong]), () => new Date("2026-10-12T09:30:00Z"));
    const text = orientMirrorText(lastMirrors(root), "coherence");
    assert.match(text, /the mirror reading at 0123456, 2026-10-12 09:30 UTC/, "labeled with the commit and the time it read");
    assert.match(text, /KINDS \(src\/a\.ts:1\)/);
    assert.match(text, /coherence query mirrors/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only cross-file groups sharing three or more names and scoring 20 or more are surfaced, and the rest are listed only on request", () => {
  const three = ["alpha", "beta", "gamma"];
  const sameFile = group(1, 50, [finding(ref("src/a.ts", "ONE", three), ref("src/a.ts", "TWO", three))]);
  const twoNames = group(2, 50, [finding(ref("src/a.ts", "PAIR", ["alpha", "beta"]), ref("src/b.ts", "PAIR", ["alpha", "beta"]))]);
  const weak = group(3, 19.9, [finding(ref("src/a.ts", "WEAK", three), ref("src/b.ts", "WEAK", three))]);
  const strong = group(4, 20, [finding(ref("src/a.ts", "STRONG", three), ref("src/b.ts", "STRONG", three))]);
  assert.deepEqual([sameFile, twoNames, weak, strong].map(surfaced), [false, false, false, true]);

  const reading = readingOf([sameFile, twoNames, weak, strong]);
  const shown = readingText(reading);
  assert.match(shown, /STRONG/);
  assert.doesNotMatch(shown, /ONE|PAIR|WEAK/, "by default only the surfaced groups");
  assert.match(shown, /never a spec problem and never block/);
  const all = readingText(reading, { all: true });
  for (const name of ["ONE", "PAIR", "WEAK", "STRONG"]) assert.match(all, new RegExp(name), "every group on request");

  const root = scratch();
  try {
    const kept = recordMirrors(root, reading);
    assert.deepEqual(kept.surfaced.map((g) => g.rank), [4], "the kept reading, which orient reads, holds the surfaced groups alone");
    assert.equal(kept.groups, 4);
    assert.equal(kept.surfacedCount, undefined, "uncapped readings omit surfacedCount");

    // A large repo with hundreds of surfaced groups caps reading.json while keeping exact surfacedCount and orient count.
    const total = RECORDED_SURFACED_CAP + 35;
    const many = Array.from({ length: total }, (_, i) =>
      group(i + 1, 100 - i * 0.1, [finding(ref(`src/a${i}.ts`, `LIST_${i}`, three), ref(`src/b${i}.ts`, `LIST_${i}`, three))])
    );
    const capped = recordMirrors(root, readingOf(many));
    assert.equal(capped.surfaced.length, RECORDED_SURFACED_CAP, "reading.json caps surfaced groups at RECORDED_SURFACED_CAP");
    assert.equal(capped.surfacedCount, total, "exact surfaced total is preserved beside the capped slice");
    assert.equal(capped.groups, total);
    const persisted = lastMirrors(root)!;
    assert.equal(persisted.surfaced.length, RECORDED_SURFACED_CAP);
    assert.equal(persisted.surfacedCount, total);
    assert.match(orientMirrorText(persisted, "coherence"), new RegExp(`${total} groups of lists kept by hand`), "orient reports the exact total surfaced count");
    assert.match(orientMirrorText(persisted, "coherence"), /LIST_0 \(src\/a0\.ts:1\)/, "orient still names the top-ranked group");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a list of files drifted from its own import closure is an alarm naming the missing file and the commit that grew the closure alone", async () => {
  const { root, first, second } = driftedRepository();
  try {
    const latent = closureFinding(await readMirrors(root, { rev: first }));
    assert.ok(latent !== undefined);
    assert.equal(isAlarm(latent), false, "a list equal to its closure is latent, no alarm");

    const reading = await readMirrors(root);
    const alarms = alarmsOf(reading.groups);
    assert.equal(alarms.length, 1);
    const alarm = alarms[0]!;
    assert.equal(alarm.a.name, "SOURCES");
    assert.equal(alarm.b.list, "src/app/build.ts:1");
    assert.deepEqual(alarm.history?.missed.map((m) => [m.commit, m.member, m.side]), [[second.slice(0, 7), "c.ts", "b"]]);

    const recorded = recordMirrors(root, reading);
    const text = orientMirrorText(recorded, "coherence");
    assert.match(text, /SOURCES \(src\/app\/build\.ts:1\) has drifted from the import closure of its own files: it lacks c\.ts/);
    assert.match(text, new RegExp(`${second.slice(0, 7)} added c\\.ts to the closure alone`));
    assert.deepEqual(proposalsOf(reading.groups).map((p) => [p.list.name, p.universe]), [["SOURCES", "closure of files"]], "the alarm is proposed for declaration");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("latent and duplicate findings of surfaced groups and alarms become proposed pairs with one universe recipe each, and a folder proposes none", () => {
  const files = ["a.ts", "b.ts", "c.ts"];
  const names = ["red", "green", "blue"];
  const closure = finding(ref("src/app/build.ts", "SOURCES", files), ref("src/app", "import closure of SOURCES (src/app/build.ts:1)", files, { form: "closure", line: 0, list: "src/app/build.ts:1", of: files }), { verdict: "latent" });
  const keys = finding(ref("src/a.ts", "COLORS", names), ref("src/b.ts", "PAINT keys", names, { form: "keys", line: 7 }), { verdict: "duplicate" });
  const literal = finding(ref("src/a.ts", "HUES", names, { line: 3 }), ref("docs/colors.md", "table under \"Colors\"", names, { form: "doc-table", line: 12 }), { verdict: "duplicate" });
  const drifted = finding(ref("src/c.ts", "SOME", ["red", "green"]), ref("src/d.ts", "MORE", names, { line: 9 }), { verdict: "drifted" });
  const folder = finding(ref("src/e.ts", "FILES", files), ref("src/e", "files in src/e/", files, { form: "folder", line: 0 }), { verdict: "latent" });
  const quiet = finding(ref("src/f.ts", "QUIET", names), ref("src/g.ts", "QUIET", names), { verdict: "duplicate" });
  const groups = [group(1, 40, [closure]), group(2, 40, [keys]), group(3, 40, [literal, drifted]), group(4, 40, [folder]), group(5, 5, [quiet])];

  const proposed = proposalsOf(groups);
  assert.deepEqual(
    proposed.map((p) => [p.list.file, p.list.name, p.universe]),
    [
      ["src/app/build.ts", "SOURCES", "closure of files"],
      ["src/a.ts", "COLORS", "keys of src/b.ts:PAINT"],
      ["src/a.ts", "HUES", "literal at docs/colors.md:12"],
    ],
    "a drifted pair, a pair no group surfaces, and a folder propose nothing",
  );
  assert.deepEqual(proposed[0]!.members, files);
  assert.equal(proposed[0]!.list.line, 1);
});

test("files in a language the reading does not parse are counted by extension, said by query mirrors, and named at orient only when they outnumber the code it read", async () => {
  const root = scratch();
  try {
    const git = gitIn(root);
    git("init", "-q", "-b", "main");
    write(root, "coherence.config.json", JSON.stringify({ language: ["typescript", "swift"], languages: { swift: { extensions: [".swift"], server: ["sourcekit-lsp"] } } }) + "\n");
    write(root, "app/Models.swift", 'let kinds = ["alpha", "beta", "gamma"]\n');
    write(root, "app/Views.swift", "import Foundation\n");
    write(root, "app/Router.swift", "struct Router {}\n");
    write(root, "app/models.pyi", "KINDS: list[str]\n");
    write(root, "web/index.ts", "export const one = 1;\n");
    write(root, "Package.swift", "// swift-tools-version:5.9\n");
    git("add", "-A");
    git("commit", "-q", "-m", "a Swift project with one TypeScript file and one Python stub");
    const head = git("rev-parse", "HEAD").trim();

    const reading = await readMirrors(root, { history: false });
    assert.equal(reading.read, 1, "the one TypeScript file is parsed");
    assert.deepEqual(reading.unread, { ".swift": 4, ".pyi": 1 }, "files in a language with no mirrors extractor (and .pyi stubs) are counted by extension");

    let out = "";
    const io = { out: (text: string): void => { out += text; }, err: (text: string): void => { out += text; } };
    assert.equal(await mirrorsCommand(root, [], io), 0);
    assert.match(out, /in \d+ ms; not read: 4 \.swift files, 1 \.pyi file \(the reading parses TypeScript and JavaScript and Markdown\)/);
    out = "";
    assert.equal(await mirrorsCommand(root, ["--json"], io), 0);
    assert.deepEqual(JSON.parse(out).unread, { ".swift": 4, ".pyi": 1 });

    // query mirrors kept the reading of HEAD; orient names the unread code, labeled with its commit.
    const kept = lastMirrors(root);
    assert.ok(kept !== undefined);
    assert.deepEqual(kept.unread, { ".swift": 4, ".pyi": 1 });
    const text = orientMirrorText(kept, "coherence");
    assert.match(text, new RegExp(`^Hand lists \\(the mirror reading at ${head.slice(0, 7)}, \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC; advisory\\): not read for 4 \\.swift files, 1 \\.pyi file; the reading parses TypeScript and JavaScript and Markdown\\.$`));
    assert.ok(text.length <= ORIENT_LINE_LIMIT);

    // A project mostly parsed code with a few stray unread files: orient adds nothing, and query mirrors still says them.
    const mostlyParsed = { ...readingOf([]), read: 10, unread: { ".swift": 2 } };
    assert.equal(orientMirrorText(recordMirrors(root, mostlyParsed), "coherence"), "", "a few files unread beside the code read is no line at the session start");
    assert.match(readingText(mostlyParsed), /not read: 2 \.swift files/);

    // A reading kept before the counts existed is treated as absent, never a crash.
    write(root, join(MIRRORS_DIR, "reading.json"), JSON.stringify({ version: 1, commit: head, at: "2026-10-12T09:30:00Z", ms: 1, sets: 0, groups: 0, surfaced: [], alarms: [] }));
    assert.equal(lastMirrors(root), undefined);
    assert.equal(orientMirrorText(lastMirrors(root), "coherence"), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------- restatements */

/** A repository at one commit, its files as given. */
function repositoryOf(files: Record<string, string>): string {
  const root = scratch();
  const git = gitIn(root);
  git("init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) write(root, path, text);
  git("add", "-A");
  git("commit", "-q", "-m", "the files");
  return root;
}

const valueOf = (reading: MirrorReading, value: string): Restatement | undefined => reading.restatements.find((r) => r.value === value);

test("a value written in two files is a restatement when what its copies share is rare enough, ranked by what has diverged and what history changed apart, and tests, literal types, prose and other parties' vocabulary are left out", async () => {
  const root = repositoryOf({
    "src/a/kinds.ts": 'export const KINDS = ["alpha", "beta", "gamma", "delta"];\n',
    "src/b/use.ts": 'export const SOME_KINDS = ["alpha", "beta", "gamma"];\n',
    "src/a/rule.ts": "export const NAME_RULE = /^zqname-[a-z][a-z0-9-]*$/;\nexport const NOTE = \"the note that two modules keep\";\n",
    "src/b/rule.ts": "const NAME_RULE = /^zqname-[a-z][a-z0-9-]*$/;\nconst NOTE = \"the note that two modules keep\";\nexport const ok = (s: string): boolean => NAME_RULE.test(s) && s !== NOTE;\n",
    "src/a/words.ts": 'export type Mode = "the-long-mode-name" | "the-other-mode-name";\nexport const NAMED_TOKEN = "zq-named-copied-inline";\nexport const one = (): string => "written-in-two-files";\nexport const say = (): string => "some prose that is not a name";\nexport const url = "https://example.com/one/two";\nexport const seen = "only-a-test-repeats-this";\nexport const mode = "the-long-mode-name";\nexport const ext = ".zqmts";\nexport const word = "name";\nexport const header = "WWW-Authenticate";\nexport const status = "Internal Server Error";\nexport const sub = "ls-files";\nexport const bare = /^[0-9a-f]{8}$/;\n',
    "src/b/words.ts": 'export const copied = (): string => "zq-named-copied-inline";\nexport const two = (): string => "written-in-two-files";\nexport const say = (): string => "some prose that is not a name";\nexport const url = "https://example.com/one/two";\nexport const mode = "the-long-mode-name";\nexport const ext = ".zqmts";\nexport const word = "name";\nexport const header = "WWW-Authenticate";\nexport const status = "Internal Server Error";\nexport const sub = "ls-files";\nexport const bare = /^[0-9a-f]{8}$/;\n',
    "src/b/words.test.ts": 'export const seen = "only-a-test-repeats-this";\n',
    "src/b/fixture-words.ts": 'export const seen = "only-a-test-repeats-this";\n',
  });
  try {
    const reading = await readMirrors(root, { history: false });
    const drift = reading.restatements.find((r) => r.kind === "drift");
    assert.ok(drift !== undefined, reading.restatements.map((r) => r.value).join("; "));
    assert.deepEqual(drift.members, ["alpha", "beta", "gamma"]);
    assert.deepEqual(drift.odd, { member: "delta", lacks: "src/b/use.ts:1" }, "the side that lacks the one member is named");
    assert.equal(reading.restatements[0], drift, "what has already diverged ranks first");
    assert.equal(valueOf(reading, "^zqname-[a-z][a-z0-9-]*$")?.kind, "rule", "a regular expression written in two files is one rule, weighed by its words");
    assert.equal(valueOf(reading, "the note that two modules keep")?.kind, "constant", "prose bound to a named constant in two files is kept");
    assert.equal(valueOf(reading, "zq-named-copied-inline")?.kind, "constant", "a named constant copied inline in another file is kept");
    assert.deepEqual(valueOf(reading, "zq-named-copied-inline")?.sites.map((s) => s.file), ["src/a/words.ts", "src/b/words.ts"]);
    assert.equal(valueOf(reading, ".zqmts")?.kind, "constant", "a short value counts when it is rare");
    assert.deepEqual(reading.restatements.map((r) => r.kind).sort(), ["constant", "constant", "constant", "drift", "rule"], "and nothing else");
    for (const left of ["written-in-two-files", "the-long-mode-name", "some prose that is not a name", "https://example.com/one/two", "only-a-test-repeats-this", "name", "WWW-Authenticate", "Internal Server Error", "ls-files", "^[0-9a-f]{8}$"]) assert.equal(valueOf(reading, left), undefined, `${left} is left out`);
    assert.deepEqual(reading.excluded.map((r) => [r.value, r.by?.entry]).sort(), [["Internal Server Error", "HTTP"], ["WWW-Authenticate", "HTTP"], ["https://example.com/one/two", "a URL, MIME type or protocol method"], ["ls-files", "git"]], "another party's values are counted as excluded, by their owner");

    let out = "";
    const io = { out: (text: string): void => { out += text; }, err: (text: string): void => { out += text; } };
    assert.equal(await mirrorsCommand(root, ["--no-history"], io), 0);
    assert.match(out, /^Restatements: 5 unheld, 0 excluded by config, 4 excluded as derived \(owned: 4\), 0 held, 0 named by a test, 0 declared different \(one value written in two or more files;/m, "the default answer says the counts");
    out = "";
    assert.equal(await mirrorsCommand(root, ["--no-history", "--restatements"], io), 0);
    assert.match(out, /1\. drift {2}3 members: alpha, beta, gamma\n {5}src\/a\/kinds\.ts:1 KINDS\n {5}src\/b\/use\.ts:1 SOME_KINDS\n {5}src\/b\/use\.ts:1 lacks delta\n {5}source: /);
    out = "";
    assert.equal(await mirrorsCommand(root, ["--no-history", "--json"], io), 0);
    assert.equal(JSON.parse(out).restatements.length, 5);

    // History ranks, never alarms: a copy one commit changed apart from the other ranks above one that never changed.
    const git = gitIn(root);
    write(root, "src/a/rule.ts", "export const NAME_RULE = /^zqname-[a-z][a-z0-9-]*$/; // kept here\nexport const NOTE = \"the note that two modules keep\";\n");
    git("commit", "-qam", "touch one copy");
    const later = await readMirrors(root);
    const apart = valueOf(later, "^zqname-[a-z][a-z0-9-]*$");
    const still = valueOf(later, "the note that two modules keep");
    assert.equal(apart?.standing, 2, "changed apart");
    assert.equal(still?.standing, 4, "never changed");
    assert.ok(later.restatements.indexOf(apart!) < later.restatements.indexOf(still!), "changed apart ranks above never changed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a copy held by an import of the list's name, a type or a declared mirror is counted held, and one named by a test reading every copy is counted apart from held", async () => {
  const root = repositoryOf({
    "src/a/levels.ts": 'export const LEVELS = ["low", "middle", "high"] as const;\n',
    "src/b/levels.ts": 'import type { LEVELS } from "../a/levels.ts";\nexport const MY_LEVELS = ["low", "middle", "high"] as const satisfies readonly (typeof LEVELS)[number][];\n',
    "src/a/sizes.ts": 'export const SIZES = ["small", "medium", "large"];\n',
    "src/b/sizes.ts": 'export const SIZE_COPY = ["small", "medium", "large"];\n',
    "src/b/sizes.test.ts": 'import { SIZE_COPY } from "./sizes.ts";\nimport { SIZES } from "../a/sizes.ts";\nexport const same = SIZE_COPY.join() === SIZES.join();\n',
    "src/a/colors.ts": 'export const COLORS = ["red", "green", "blue"];\n',
    "src/b/colors.ts": 'export const PAINTS = ["red", "green", "blue"];\n',
    "src/b/B.spec.md": "# B\n\nThe b side.\n\n## mirrors\n- PAINTS in colors.ts: the paints there are\n  mirrors: COLORS in src/a/colors.ts\n",
    "src/a/value.ts": 'export const A_PATTERN = "held-by-a-test-value";\n',
    "src/b/value.ts": 'export const B_PATTERN = "held-by-a-test-value";\n',
    "src/b/value.test.ts": 'import { B_PATTERN } from "./value.ts";\nexport const same = B_PATTERN === "held-by-a-test-value";\n',
    "src/a/loose.ts": 'export const SHAPES = ["zqcircle", "zqsquare", "zqtriangle"];\nexport const LOOSE = "nothing-holds-this-value";\n',
    "src/b/loose.ts": 'export const MY_SHAPES = ["zqcircle", "zqsquare", "zqtriangle"];\nexport const LOOSE = "nothing-holds-this-value";\n',
    "src/a/home.ts": 'export const PHASES = ["sowing", "growing", "reaping"];\n',
    "src/b/copy.ts": 'export const MY_PHASES = ["sowing", "growing", "reaping"];\n',
    "src/a/home.test.ts": 'import { PHASES } from "./home.ts";\nexport const three = PHASES.length === 3;\n',
  });
  try {
    const reading = await readMirrors(root, { history: false });
    assert.deepEqual(reading.restatements.map((r) => r.value).sort(), ["nothing-holds-this-value", "sowing, growing, reaping", "zqcircle, zqsquare, zqtriangle"], "only what nothing holds is restated, and a test that reads one side alone holds nothing");
    assert.equal(reading.held, 2, "the type import and the declared mirror each hold one");
    assert.deepEqual(reading.testNamed.map((r) => r.value).sort(), ["held-by-a-test-value", "small, medium, large"], "a copy a test names is counted apart from held so mentioning a copy never inflates held");
    assert.deepEqual(reading.testNamed.map((r) => r.test).sort(), ["src/b/sizes.test.ts", "src/b/value.test.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A restatement input over these files, each importing what is given. */
function sourceInput(imports: Record<string, string[]>, extra: Partial<RestatementInput> = {}): RestatementInput {
  return {
    pairs: [],
    values: new Map(),
    typed: new Set(),
    tests: new Map(),
    imports: new Map(Object.entries(imports).map(([file, to]) => [file, to.map((t) => ({ to: t.startsWith("node:") ? undefined : t, names: [], typeOnly: false }))])),
    untyped: new Set(),
    plugins: [],
    manifests: new Set(),
    declared: [],
    shapes: new Map(),
    exclusions: NO_EXCLUSIONS,
    rarity: new Rarity(new Counts(), new Counts()),
    parsers: [],
    declarations: new Map(),
    ...extra,
  };
}

test("a restatement names its one source: a module every site can import, a plugin's manifest for a language's fact, or a test where a site cannot import it", async () => {
  const core = { "src/a/one.ts": ["src/a/util.ts"], "src/b/two.ts": ["src/a/util.ts"], "src/a/util.ts": [] };
  assert.equal(sourceOf(sourceInput(core), ["src/a/one.ts", "src/b/two.ts"], ["src/b/two.ts"]), "one module, src/b/two.ts, imported by the rest", "the site that binds the value to a name, when every other site can import it");

  const plugin = { ...core, "plugins/lang/lang.ts": ["src/plugins/api.ts"], "plugins/lang/plugin.json": [], "src/plugins/api.ts": ["src/a/util.ts"] };
  const withPlugin = sourceInput(plugin, { plugins: ["plugins/lang"], manifests: new Set(["plugins/lang/plugin.json"]) });
  assert.equal(sourceOf(withPlugin, ["src/a/one.ts", "plugins/lang/lang.ts"], ["src/a/one.ts"]), "one module, src/a/one.ts, imported by the rest (plugins/lang/lang.ts through src/plugins/api.ts)", "a plugin reaches the core through the one module it already imports");
  assert.match(sourceOf(withPlugin, ["src/a/one.ts", "plugins/lang/lang.ts"], [], [".ab", ".cd", ".ef"]), /^the owning plugin's manifest \(plugins\/lang\/plugin\.json\), read through the registry: the core names no language$/, "file extensions in the core and a plugin belong to the plugin's manifest");
  assert.match(sourceOf(withPlugin, ["plugins/lang/lang.ts", "plugins/lang/plugin.json"], []), /^the plugin's manifest \(plugins\/lang\/plugin\.json\)/, "a value the manifest already holds lives there");

  const apart = sourceInput({ ...core, "pkg/hooks/answer.ts": ["pkg/hooks/tree.ts"], "pkg/hooks/tree.ts": [], "src/status.ts": ["node:fs"], "src/line.ts": ["node:path"], "bench/run.ts": ["src/a/util.ts"] }, { untyped: new Set(["src/a/scene.ts"]) });
  assert.equal(sourceOf(apart, ["pkg/hooks/answer.ts", "src/a/one.ts"], ["pkg/hooks/answer.ts"]), "one source, src/a/one.ts, and a test that holds the other copies equal to it: pkg/hooks/answer.ts imports nothing from src/", "a part that imports nothing from the home's is held by a test, and the home is where others already import from");
  assert.equal(sourceOf(apart, ["src/status.ts", "src/a/one.ts"], ["src/a/one.ts"]), "one module, src/status.ts, imported by the rest", "a file kept self-contained imports nothing, so it is the home the rest import");
  assert.match(sourceOf(apart, ["src/status.ts", "src/line.ts"], []), /a test that holds the other copies equal to it: src\/(line|status)\.ts imports nothing of the project's$/, "two files kept self-contained are held by a test");
  assert.equal(sourceOf(apart, ["src/a/scene.ts", "src/a/one.ts"], []), "hold the copies equal by a test: src/a/scene.ts is not type-checked");

  // Markdown specs (*.spec.md) are never counted as tests naming copies, and manifest/test sources never append an export step.
  const specRoot = mkdtempSync(join(tmpdir(), "coherence-spec-not-test-"));
  try {
    const git = (...args: string[]): string => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: specRoot, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    mkdirSync(join(specRoot, "src"), { recursive: true });
    writeFileSync(join(specRoot, "src/a.ts"), 'const MODES = ["alpha_mode", "beta_mode", "gamma_mode", "delta_mode"];\nexport const x = MODES;\n');
    writeFileSync(join(specRoot, "src/b.ts"), 'const MODES = ["alpha_mode", "beta_mode", "gamma_mode", "delta_mode"];\nexport const y = MODES;\n');
    writeFileSync(join(specRoot, "src/App.spec.md"), "# App\nMentions src/a.ts and src/b.ts and MODES in prose.\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const r = await readMirrors(specRoot, { history: false });
    assert.equal(r.testNamed.length, 0, "a .spec.md file is never counted as a test naming copies");
    assert.equal(r.restatements.length, 1, "the unheld copy stays in restatements");
    const rHist = await readMirrors(specRoot, { history: true });
    assert.equal(rHist.restatements.length, r.restatements.length, "unheld count is invariant to history: true vs false");
  } finally {
    rmSync(specRoot, { recursive: true, force: true });
  }
});

test("the history is read as a stream within bounds: newest first, stopping at a count of commits or a number of diff lines, never one string of the whole log", async () => {
  const root = mkdtempSync(join(tmpdir(), "coherence-history-"));
  try {
    const git = (...args: string[]): string => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    for (let i = 0; i < 12; i++) {
      writeFileSync(join(root, `f${i}.ts`), Array.from({ length: 20 }, (_, k) => `export const v${i}_${k} = ${k};`).join("\n") + "\n");
      git("add", "-A");
      git("commit", "-q", "-m", `commit ${i}`);
    }
    const all = await readCommits(root, "HEAD", []);
    assert.equal(all.commits.length, 12);
    assert.equal(all.truncated, false);
    const exact = await readCommits(root, "HEAD", [], { commits: 12, lines: 1_000_000 });
    assert.equal(exact.commits.length, 12);
    assert.equal(exact.truncated, false, "a repository with exactly the commit bound is not marked truncated");
    assert.equal(all.commits[0]!.subject, "commit 11", "newest first");
    const byCount = await readCommits(root, "HEAD", [], { commits: 5, lines: 1_000_000 });
    assert.deepEqual(byCount.commits.map((c) => c.subject), ["commit 11", "commit 10", "commit 9", "commit 8", "commit 7"]);
    assert.equal(byCount.truncated, true, "the oldest history is what is left out");
    const byLines = await readCommits(root, "HEAD", [], { commits: 1000, lines: 50 });
    assert.equal(byLines.commits.length, 3, "a commit's 20 lines at a time: stopped at the first commit to start past 50");
    assert.ok(byLines.commits.every((c) => [...c.files.values()].every((f) => f.added.length === 20)), "no commit is kept half read");
    assert.equal(byLines.truncated, true);
    const giant = await readCommits(root, "HEAD", [], { commits: 1000, lines: 10 });
    assert.equal(giant.commits.length, 0, "a single commit exceeding the line bound alone is dropped mid-stream");
    assert.equal(giant.truncated, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the history read after HEAD moves reads only the commits since the kept reading and gives what a full read gives", async () => {
  const root = mkdtempSync(join(tmpdir(), "coherence-kept-history-"));
  try {
    const git = gitIn(root);
    git("init", "-q", "-b", "main");
    const callers = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];
    const tracked = ["src/lifecycle/work-meter.ts", ...callers];
    write(root, "src/lifecycle/work-meter.ts", 'import { spawnSync as raw } from "node:child_process";\nexport const spawnSync = raw;\n');
    for (const caller of callers) write(root, caller, `import { spawnSync } from "node:child_process";\nexport const run = () => spawnSync("${caller}");\n`);
    write(root, "NOTES.md", "- start\n");
    git("add", "-A");
    git("commit", "-q", "-m", "spawn everywhere");
    const migrate = (caller: string): void => {
      write(root, caller, `import { spawnSync } from "./lifecycle/work-meter.ts";\nexport const run = () => spawnSync("${caller}");\n`);
      write(root, "NOTES.md", `${readFileSync(join(root, "NOTES.md"), "utf8")}- ${caller}\n`);
      git("add", "-A");
      git("commit", "-q", "-m", `migrate ${caller}`);
    };
    const head = (): string => git("rev-parse", "HEAD").trim();
    const baseAtHead = (name: string): string | undefined => segmentsOf(root, name).find((segment) => segment.top === head())?.base;
    const withoutTimings = ({ ms: _ms, phases: _phases, ...reading }: MirrorReading): unknown => ({ ...reading, advice: reading.advice === undefined ? undefined : { ...reading.advice, at: "" } });
    const readBoth = async (): Promise<unknown> => ({ history: await readCommits(root, "HEAD", ["node_modules", ".coherence"]), migrations: await readMigrations(root, "HEAD", tracked), reading: withoutTimings(await readMirrors(root)) });
    const readFull = async (): Promise<unknown> => {
      forgetKept(root);
      return readBoth();
    };

    migrate("src/a.ts");
    migrate("src/b.ts");
    await readBoth();
    migrate("src/c.ts");
    migrate("src/d.ts");
    const incremental = (await readBoth()) as { migrations: { arrows: unknown[] } };
    assert.equal(baseAtHead("history"), git("rev-parse", "HEAD~2").trim(), "the history read joined the kept lines below the new ones");
    assert.equal(baseAtHead("migrations"), git("rev-parse", "HEAD~2").trim(), "the migration read joined the kept lines below the new ones");
    assert.ok(incremental.migrations.arrows.length > 0, "the fixture mines a migration");
    const ignoringA = { isIgnored: (file: string): boolean => file === "src/a.ts" };
    const keptIgnoringA = await readMigrations(root, "HEAD", tracked, ignoringA);
    const keptBlobs = (): string[] => factsKeptIn(root).map(([file, blob]) => `${file} ${blob}`);
    const headBlobs = tracked.map((file) => `${file} ${git("rev-parse", `HEAD:${file}`).trim()}`);
    assert.deepEqual(headBlobs.filter((pair) => !keptBlobs().includes(pair)), [], "each code file's facts are kept under its current blob");
    await readMirrors(root, { rev: "HEAD~3", history: false });
    assert.deepEqual(headBlobs.filter((pair) => !keptBlobs().includes(pair)), [], "a reading at another commit keeps the facts of HEAD's files");
    const keptHistory = await readHistory(root, "HEAD", ["node_modules", ".coherence"]);
    const diffsByFile = (file: string, commits: readonly { sha: string; files: ReadonlyMap<string, unknown> }[]): unknown[] => commits.flatMap((commit) => (commit.files.has(file) ? [{ sha: commit.sha, diff: commit.files.get(file) }] : []));
    const perFile = (history: Awaited<ReturnType<typeof readHistory>>): unknown[] => ["NOTES.md", ...tracked].map((file) => history.diffsOf(file).map(({ ordinal, diff }) => ({ sha: history.shaOf(ordinal), diff })));
    assert.deepEqual(incremental, await readFull());
    forgetKept(root);
    assert.deepEqual(keptIgnoringA, await readMigrations(root, "HEAD", tracked, ignoringA), "a kept migration read applies the ignore rule it is given");
    const fullCommits = (await readCommits(root, "HEAD", ["node_modules", ".coherence"])).commits;
    assert.deepEqual(perFile(keptHistory), ["NOTES.md", ...tracked].map((file) => diffsByFile(file, fullCommits)), "the kept history gives each file's diffs as a full read does");

  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function notesRepo(prefix: string, commits: number): { root: string; git: (...args: string[]) => string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const git = gitIn(root);
  git("init", "-q", "-b", "main");
  for (let commitIndex = 0; commitIndex < commits; commitIndex++) {
    write(root, "NOTES.md", `${existsSync(join(root, "NOTES.md")) ? readFileSync(join(root, "NOTES.md"), "utf8") : ""}- note ${commitIndex}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", `note ${commitIndex}`);
  }
  return { root, git };
}

test("a history read after HEAD moves reads in full when the attributes that shape git diffs change", async () => {
  const { root, git } = notesRepo("coherence-kept-attributes-", 3);
  try {
    await readCommits(root, "HEAD", []);
    write(root, ".gitattributes", "*.md -diff\n");
    git("add", "-A");
    git("commit", "-q", "-m", "md is binary");
    const afterAttributes = await readCommits(root, "HEAD", []);
    forgetKept(root);
    assert.deepEqual(afterAttributes, await readCommits(root, "HEAD", []));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a history read in a shallow clone reads in full once the clone is deepened", async () => {
  const { root: origin } = notesRepo("coherence-kept-origin-", 8);
  const root = mkdtempSync(join(tmpdir(), "coherence-kept-shallow-"));
  try {
    execFileSync("git", ["clone", "-q", "--depth", "3", `file://${origin}`, root]);
    await readCommits(root, "HEAD", []);
    gitIn(root)("fetch", "-q", "--unshallow");
    const afterDeepen = await readCommits(root, "HEAD", []);
    forgetKept(root);
    assert.deepEqual(afterDeepen, await readCommits(root, "HEAD", []));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(origin, { recursive: true, force: true });
  }
});

test("a history read whose git dies from a signal keeps nothing", async () => {
  const { root } = notesRepo("coherence-kept-killed-", 6);
  const shim = mkdtempSync(join(tmpdir(), "coherence-kept-shim-"));
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const path = process.env.PATH;
  try {
    write(shim, "git", `#!/bin/sh\nif [ "$1" = log ]; then "${realGit}" "$@" | head -n 5; kill -9 $$; fi\nexec "${realGit}" "$@"\n`);
    chmodSync(join(shim, "git"), 0o755);
    process.env.PATH = `${shim}:${path}`;
    await readCommits(root, "HEAD", []);
    process.env.PATH = path;
    const afterKill = await readCommits(root, "HEAD", []);
    forgetKept(root);
    assert.deepEqual(afterKill, await readCommits(root, "HEAD", []));
  } finally {
    process.env.PATH = path;
    rmSync(root, { recursive: true, force: true });
    rmSync(shim, { recursive: true, force: true });
  }
});

test("keeping a large history read adds no listener per write it waits on", async () => {
  const { root, git } = notesRepo("coherence-kept-drain-", 1);
  const warnings: Error[] = [];
  const onWarning = (warning: Error): void => {
    warnings.push(warning);
  };
  process.on("warning", onWarning);
  try {
    write(root, "src/big.ts", Array.from({ length: 200_000 }, (_, lineIndex) => `export const line${lineIndex} = "${lineIndex.toString(36).repeat(8)}";`).join("\n"));
    git("add", "-A");
    git("commit", "-q", "-m", "big");
    await readCommits(root, "HEAD", []);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(warnings.map((warning) => warning.name), []);
  } finally {
    process.off("warning", onWarning);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a kept migration read reads in full when a project plugin changes which files a language takes", async () => {
  const root = mkdtempSync(join(tmpdir(), "coherence-kept-file-rule-"));
  try {
    const git = gitIn(root);
    git("init", "-q", "-b", "main");
    const callers = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const tracked = ["src/lifecycle/work-meter.ts", ...callers];
    write(root, ".gitignore", ".coherence\nplugins\ncoherence.config.json\n");
    write(root, "src/lifecycle/work-meter.ts", 'import { spawnSync as raw } from "node:child_process";\nexport const spawnSync = raw;\n');
    for (const caller of callers) write(root, caller, `import { spawnSync } from "node:child_process";\nexport const run = () => spawnSync("${caller}");\n`);
    git("add", "-A");
    git("commit", "-q", "-m", "spawn everywhere");
    for (const caller of callers) {
      write(root, caller, `import { spawnSync } from "./lifecycle/work-meter.ts";\nexport const run = () => spawnSync("${caller}");\n`);
      git("add", "-A");
      git("commit", "-q", "-m", `migrate ${caller}`);
    }
    write(root, "coherence.config.json", JSON.stringify({ language: "typescript" }));
    readEnforcementConfig(root);
    await forProject(root, () => readMigrations(root, "HEAD", tracked));
    write(root, "coherence.config.json", JSON.stringify({ language: "typescript", plugins: { svelte: "./plugins/svelte" } }));
    write(root, "plugins/svelte/plugin.json", JSON.stringify({ name: "svelte", version: "0.1.0", pluginApi: 1, provides: { language: "typescript" }, module: "./index.ts", extensions: [".svelte"] }));
    write(root, "plugins/svelte/index.ts", 'export default { adapter: ({ language }) => ({ language, ladder: { top: "reference-choked", because: "x", rungs: [] }, ready: async () => ({ ok: true }), resolve: async () => ({ ok: false, reason: "x" }), references: async () => [], visibility: async () => ({ enforced: false, visible: true, evidence: "x" }), testFilter: (v) => v, refute: async () => ({ seen: false, staged: [], account: "x" }), forget: async () => {}, close: async () => {} }) };\n');
    readEnforcementConfig(root);
    const kept = await forProject(root, () => readMigrations(root, "HEAD", tracked));
    forgetKept(root);
    assert.deepEqual(kept, await forProject(root, () => readMigrations(root, "HEAD", tracked)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a history read after a kept pack was cut short reads in full and gives what a full read gives", async () => {
  const { root, git } = notesRepo("coherence-kept-torn-", 4);
  try {
    await readCommits(root, "HEAD", []);
    const [segment] = segmentsOf(root, "history");
    const packPath = join(sharedSegmentsOf(root), segment!.file);
    writeFileSync(packPath, readFileSync(packPath).subarray(0, -3));
    git("commit", "-q", "--allow-empty", "-m", "move HEAD");
    const afterTear = await readCommits(root, "HEAD", []);
    assert.deepEqual(afterTear, await readWithNothingKept(root, () => readCommits(root, "HEAD", [])));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pull that lands on a merge reads on from the merge's first parent and gives what a full read gives, with the merged commits dated between the main line's, a window that cuts through them, and git set to show signatures", async () => {
  const root = mkdtempSync(join(tmpdir(), "coherence-kept-merge-"));
  let clock = 1_700_000_000;
  const git = (...args: string[]): string => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: `@${clock} +0000`, GIT_COMMITTER_DATE: `@${clock} +0000` } });
  const callers = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];
  const tracked = ["src/lifecycle/work-meter.ts", ...callers];
  const commitAll = (message: string, isSigned = false): void => {
    git("add", "-A");
    git("commit", "-q", ...(isSigned ? ["-S"] : []), "-m", message);
  };
  const note = (path: string, text: string, isSigned = false): void => {
    clock += 60;
    write(root, path, `${existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : ""}- ${text}\n`);
    commitAll(text, isSigned);
  };
  const migrate = (caller: string): void => {
    clock += 60;
    write(root, caller, `import { spawnSync } from "./lifecycle/work-meter.ts";\nexport const run = () => spawnSync("${caller}");\n`);
    commitAll(`migrate ${caller}`);
  };
  const pull = (branch: string): void => {
    clock += 60;
    git("checkout", "-q", "main");
    git("merge", "-q", "-S", "--no-ff", "-m", `merge ${branch}`, branch);
  };
  const head = (): string => git("rev-parse", "HEAD").trim();
  const baseAt = (name: string, sha: string): string | undefined => segmentsOf(root, name).find((segment) => segment.top === sha)?.base;
  const readAll = async (): Promise<unknown> => ({ history: await readCommits(root, "HEAD", []), window: await readCommits(root, "HEAD", [], { commits: 6, lines: 1000 }), narrow: await readCommits(root, "HEAD", [], { commits: 2, lines: 1000 }), migrations: await readMigrations(root, "HEAD", tracked) });
  const readAndCompare = async (label: string): Promise<void> => {
    const kept = await readAll();
    assert.deepEqual(kept, await readWithNothingKept(root, readAll), label);
  };
  try {
    git("init", "-q", "-b", "main");
    git("config", "log.showSignature", "true");
    git("config", "gpg.format", "ssh");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(root, ".git", "signing-key")]);
    git("config", "user.signingkey", join(root, ".git", "signing-key"));
    write(root, "src/lifecycle/work-meter.ts", 'import { spawnSync as raw } from "node:child_process";\nexport const spawnSync = raw;\n');
    for (const caller of callers) write(root, caller, `import { spawnSync } from "node:child_process";\nexport const run = () => spawnSync("${caller}");\n`);
    write(root, "NOTES.md", "- start\n");
    commitAll("spawn everywhere");
    for (let step = 0; step < 4; step++) note("NOTES.md", `main ${step}`);
    await readAll();
    git("checkout", "-q", "-b", "topic", "HEAD~3");
    note("TOPIC.md", "topic 0");
    git("checkout", "-q", "main");
    migrate("src/a.ts");
    git("checkout", "-q", "topic");
    migrate("src/b.ts");
    git("checkout", "-q", "main");
    note("NOTES.md", "main 4");
    git("checkout", "-q", "topic");
    note("TOPIC.md", "topic 1", true);
    git("checkout", "-q", "main");
    await readAll();
    const firstParent = head();
    pull("topic");
    await readAndCompare("a merge whose branch interleaves with the main line");
    assert.equal(baseAt("history", head()), firstParent, "a merge reads history on from its first parent");
    assert.equal(baseAt("migrations", head()), firstParent, "a merge reads migrations on from its first parent");
    git("checkout", "-q", "-b", "other", "HEAD~2");
    migrate("src/c.ts");
    git("checkout", "-q", "main");
    note("NOTES.md", "main 5");
    git("checkout", "-q", "other");
    note("OTHER.md", "other 0");
    git("checkout", "-q", "main");
    await readAll();
    pull("other");
    await readAndCompare("a second merge");
    const merge = head();
    note("NOTES.md", "after the merges");
    await readAndCompare("a move past two merges");
    assert.equal(baseAt("history", head()), merge, "a move past a merge reads on from the merge");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pull of a merge whose branch holds a commit past the window's line bound gives what a full read gives, the read cut short at the bound", async () => {
  const root = mkdtempSync(join(tmpdir(), "coherence-kept-merge-cut-"));
  let clock = 1_700_000_000;
  const git = (...args: string[]): string => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: `@${clock} +0000`, GIT_COMMITTER_DATE: `@${clock} +0000` } });
  const commitWith = (path: string, text: string, message: string): void => {
    clock += 60;
    write(root, path, text);
    git("add", "-A");
    git("commit", "-q", "-m", message);
  };
  const readAll = async (): Promise<unknown> => ({ history: await readCommits(root, "HEAD", []), window: await readCommits(root, "HEAD", [], { commits: 6, lines: 1000 }) });
  try {
    git("init", "-q", "-b", "main");
    commitWith("NOTES.md", "- start\n", "start");
    commitWith("NOTES.md", "- start\n- main 0\n", "main 0");
    git("checkout", "-q", "-b", "topic");
    commitWith("BIG.md", Array.from({ length: 100000 }, (_, line) => `- line ${line}`).join("\n"), "a commit past the window's line bound");
    git("checkout", "-q", "main");
    commitWith("NOTES.md", "- start\n- main 0\n- main 1\n", "main 1");
    await readAll();
    clock += 60;
    git("merge", "-q", "--no-ff", "-m", "merge topic", "topic");
    const kept = await readAll();
    assert.deepEqual(kept, await readWithNothingKept(root, readAll));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("kept history segments live in the repository's git folder, shared by its worktrees, and every reading after a rebase, an amend, a merge or a new worktree gives what a full read gives", async () => {
  const { root, git } = notesRepo("coherence-kept-shared-", 3);
  const worktree = `${root}-worktree`;
  try {
    const head = (): string => git("rev-parse", "HEAD").trim();
    const baseAt = (sha: string): string | undefined => segmentsOf(root, "history").find((segment) => segment.top === sha)?.base;
    const readAndCompare = async (at: string, label: string): Promise<void> => {
      const kept = await readCommits(at, "HEAD", []);
      assert.deepEqual(kept, await readWithNothingKept(at, () => readCommits(at, "HEAD", [])), label);
    };
    await readAndCompare(root, "first read");
    const firstTop = head();
    assert.equal(baseAt(firstTop), "root");
    assert.equal(existsSync(join(root, MIRRORS_DIR, "history.json")), false, "no history kept under the checkout");

    git("commit", "-q", "--allow-empty", "-m", "four");
    await readAndCompare(root, "a move");
    git("commit", "-q", "--amend", "--allow-empty", "-m", "four, amended");
    await readAndCompare(root, "an amend");
    assert.equal(baseAt(head()), firstTop, "an amend reads on from the kept commit below it");

    git("checkout", "-q", "-b", "topic", "HEAD~1");
    write(root, "TOPIC.md", "topic\n");
    git("add", "-A");
    git("commit", "-q", "-m", "topic");
    await readAndCompare(root, "a branch");
    const amendedMain = git("rev-parse", "main").trim();
    git("rebase", "-q", "main");
    await readAndCompare(root, "a rebase");
    assert.equal(baseAt(head()), amendedMain, "a rebase reads on from the kept commit it now sits on");

    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "merge topic", "topic");
    await readAndCompare(root, "a merge");
    assert.equal(baseAt(head()), git("rev-parse", "HEAD^1").trim(), "a merge reads on from its first parent");
    const merge = head();
    git("commit", "-q", "--allow-empty", "-m", "after the merge");
    await readAndCompare(root, "a move past a merge");
    assert.equal(baseAt(head()), merge, "a move past a merge reads on from the merge");

    git("worktree", "add", "-q", "--detach", worktree, "HEAD");
    const keptBefore = segmentsOf(root, "history").length;
    await readAndCompare(worktree, "a new worktree");
    assert.equal(segmentsOf(root, "history").length, keptBefore, "a new worktree at a kept commit reads nothing new");

  } finally {
    rmSync(worktree, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("each of many moves reads only its own commit until the chain of kept history segments is full, then reads in full, so a reading opens at most 32 segments and gives what a full read gives", async () => {
  const { root, git } = notesRepo("coherence-kept-moves-", 3);
  try {
    const head = (): string => git("rev-parse", "HEAD").trim();
    const baseAt = (sha: string): string | undefined => segmentsOf(root, "history").find((segment) => segment.top === sha)?.base;
    await readCommits(root, "HEAD", []);
    for (let move = 0; move < 40; move++) {
      const previous = head();
      git("commit", "-q", "--allow-empty", "-m", `move ${move}`);
      await readCommits(root, "HEAD", []);
      assert.ok([previous, "root"].includes(baseAt(head())!), `move ${move} reads only its own commit, or in full once the chain is full`);
    }
    assert.deepEqual(await readCommits(root, "HEAD", []), await readWithNothingKept(root, () => readCommits(root, "HEAD", [])), "the 41st move");
    let hops = 0;
    for (let top: string | undefined = head(); top !== undefined && top !== "root"; top = baseAt(top)) hops++;
    assert.ok(hops <= 32, `a reading opens at most 32 segments, not ${hops}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("two Coherence installs reading one checkout each keep their own code identity, so a new worktree reads on from its install's segments", async () => {
  const { root, git } = notesRepo("coherence-kept-installs-", 3);
  const otherInstall = mkdtempSync(join(tmpdir(), "coherence-other-install-"));
  const worktree = `${root}-worktree`;
  const ownInstall = resolve(SRC, "..");
  try {
    for (const folder of ["src", "plugins"]) execFileSync("cp", ["-r", join(ownInstall, folder), join(otherInstall, folder)]);
    execFileSync("cp", [join(ownInstall, "package.json"), join(otherInstall, "package.json")]);
    execFileSync("ln", ["-s", join(ownInstall, "node_modules"), join(otherInstall, "node_modules")]);
    write(otherInstall, "src/readings/mirrors/kept-log.ts", `${readFileSync(join(otherInstall, "src/readings/mirrors/kept-log.ts"), "utf8")}export const OTHER_RELEASE = true;\n`);
    const readWith = (install: string, at: string): void => {
      execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", `const { readCommits } = await import(${JSON.stringify(join(install, "src/readings/mirrors/mirrors.ts"))}); await readCommits(${JSON.stringify(at)}, "HEAD", []);`]);
    };
    readWith(otherInstall, root);
    readWith(ownInstall, root);
    const keptBefore = segmentsOf(root, "history").length;
    git("worktree", "add", "-q", "--detach", worktree, "HEAD");
    readWith(ownInstall, worktree);
    assert.equal(segmentsOf(root, "history").length, keptBefore, "the new worktree reads on from its install's own segment");
  } finally {
    if (existsSync(worktree)) git("worktree", "remove", "--force", worktree);
    rmSync(root, { recursive: true, force: true });
    rmSync(otherInstall, { recursive: true, force: true });
  }
});

test("a kept segment is admitted only when its own header names the key, top and base its file name claims", async () => {
  const { root, git } = notesRepo("coherence-kept-forged-", 3);
  try {
    await readCommits(root, "HEAD", []);
    const [segment] = segmentsOf(root, "history");
    git("commit", "-q", "--allow-empty", "-m", "move HEAD");
    const forged = segment!.file.replace(segment!.top, git("rev-parse", "HEAD").trim());
    writeFileSync(join(sharedSegmentsOf(root), forged), readFileSync(join(sharedSegmentsOf(root), segment!.file)));
    git("commit", "-q", "--allow-empty", "-m", "move HEAD again");
    const afterForgery = await readCommits(root, "HEAD", []);
    assert.deepEqual(afterForgery, await readWithNothingKept(root, () => readCommits(root, "HEAD", [])));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a kept segment whose diff block was damaged on disk is passed over, so the reading gives what a reading with nothing kept gives", async () => {
  const { root, git } = notesRepo("coherence-kept-damaged-", 3);
  try {
    await readCommits(root, "HEAD", []);
    const [segment] = segmentsOf(root, "history");
    const path = join(sharedSegmentsOf(root), segment!.file);
    const bytes = readFileSync(path);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    writeFileSync(path, bytes);
    git("commit", "-q", "--allow-empty", "-m", "move HEAD");
    assert.deepEqual(await readCommits(root, "HEAD", []), await readWithNothingKept(root, () => readCommits(root, "HEAD", [])));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a history read removes kept segments nobody read for three days and unfinished writes an hour old, and the per-checkout files of the old layout", async () => {
  const { root, git } = notesRepo("coherence-kept-aged-", 3);
  try {
    await readCommits(root, "HEAD", []);
    const [used] = segmentsOf(root, "history");
    const dir = sharedSegmentsOf(root);
    const longAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
    write(dir, `history.${"0".repeat(16)}.${"1".repeat(40)}.root.pack`, "unused");
    utimesSync(join(dir, `history.${"0".repeat(16)}.${"1".repeat(40)}.root.pack`), longAgo, longAgo);
    write(dir, "history.unfinished.tmp", "half written");
    utimesSync(join(dir, "history.unfinished.tmp"), new Date(Date.now() - 2 * 60 * 60 * 1000), new Date(Date.now() - 2 * 60 * 60 * 1000));
    write(dir, `history.${"0".repeat(16)}.${"2".repeat(40)}.root.pack`, "used lately elsewhere");
    utimesSync(join(dir, used!.file), longAgo, longAgo);
    write(root, join(MIRRORS_DIR, "history.json"), "{}");
    write(root, join(MIRRORS_DIR, "history.0123456789ab.pack"), "old layout");
    git("commit", "-q", "--allow-empty", "-m", "move HEAD");
    await readCommits(root, "HEAD", []);
    const left = readdirSync(dir).filter((file) => file.startsWith("history."));
    assert.ok(left.includes(used!.file), "a segment the reading used is kept");
    assert.ok(left.includes(`history.${"0".repeat(16)}.${"2".repeat(40)}.root.pack`), "a segment used lately is kept");
    assert.equal(left.includes(`history.${"0".repeat(16)}.${"1".repeat(40)}.root.pack`), false);
    assert.equal(left.includes("history.unfinished.tmp"), false);
    assert.deepEqual(readdirSync(join(root, MIRRORS_DIR)).filter((file) => file.startsWith("history.")), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("each code file's extracted facts are kept once in the repository's git folder: a new worktree extracts none, a segment whose header names other code is passed over, a segment is kept while readings use it and removed only by one that read it, many moves leave few segments to read without losing rows other worktrees read, and every reading gives what a reading with nothing kept gives", async () => {
  const files: Record<string, string> = {};
  for (let index = 0; index < 12; index++) files[`src/part${index}.ts`] = `export const PART_${index} = ["alpha", "beta", "gamma", "delta"];\nexport const LABEL_${index} = "part ${index}";\n`;
  const root = repositoryOf(files);
  const worktree = `${root}-worktree`;
  const git = gitIn(root);
  const withoutTimings = ({ ms: _ms, phases: _phases, ...reading }: MirrorReading): unknown => ({ ...reading, advice: reading.advice === undefined ? undefined : { ...reading.advice, at: "" } });
  const readAndCompare = async (at: string, label: string): Promise<void> => {
    const kept = withoutTimings(await readMirrors(at, { history: false }));
    assert.deepEqual(kept, withoutTimings(await readWithNothingKept(at, () => readMirrors(at, { history: false }))), label);
  };
  try {
    await readAndCompare(root, "first reading");
    assert.equal(existsSync(join(root, MIRRORS_DIR, "facts.json")), false, "no facts kept under the checkout");
    assert.deepEqual(factsKeptIn(root).map(([file]) => file).sort(), Object.keys(files).sort(), "each code file's facts are kept in the shared folder");

    git("worktree", "add", "-q", "--detach", worktree, "HEAD");
    const keptBefore = factsSegmentsOf(root);
    await readAndCompare(worktree, "a new worktree");
    assert.deepEqual(factsSegmentsOf(root), keptBefore, "a new worktree at a kept commit extracts nothing");

    const [segment] = keptBefore;
    const [, ...lines] = readFileSync(join(sharedSegmentsOf(root), segment!), "utf8").trimEnd().split("\n");
    const swapped = lines.map((line, index) => `${line.slice(0, line.indexOf("\t"))}${lines[(index + 1) % lines.length]!.slice(lines[(index + 1) % lines.length]!.indexOf("\t"))}`);
    const forged = join(sharedSegmentsOf(root), segment!.replace(/\.[0-9a-f]{16}\.jsonl$/, ".0000000000000000.jsonl"));
    writeFileSync(forged, `${JSON.stringify({ shape: "other" })}\n${swapped.join("\n")}\n`);
    const later = new Date(Date.now() + 60_000);
    utimesSync(forged, later, later);
    await readAndCompare(root, "a forged segment");
    rmSync(forged);

    const [kept] = factsSegmentsOf(root);
    const longAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
    utimesSync(join(sharedSegmentsOf(root), kept!), longAgo, longAgo);
    await readMirrors(root, { history: false });
    assert.deepEqual(factsSegmentsOf(root), keptBefore, "a segment a reading used is kept, however long it sat unused before");
    const otherWorktrees = join(sharedSegmentsOf(root), segment!.replace(/\.[0-9a-f]{16}\.jsonl$/, ".1111111111111111.jsonl"));
    writeFileSync(otherWorktrees, `${readFileSync(join(sharedSegmentsOf(root), kept!), "utf8").split("\n")[0]}\n${JSON.stringify(["src/elsewhere.ts", "0".repeat(40), false])}\t{}\n`);
    appendFileSync(join(sharedSegmentsOf(root), kept!), `${JSON.stringify(["src/sibling.ts", "2".repeat(40), false])}\t{}\n`);

    for (let move = 0; move < 40; move++) {
      write(root, `src/part${move % 8}.ts`, `export const PART_${move % 8} = ["alpha", "beta", "gamma", "move${move}"];\n`);
      git("commit", "-qam", `move ${move}`);
      await readMirrors(root, { history: false });
    }
    const lastReadingAt = Date.now();
    await readMirrors(root, { history: false });
    const readLast = factsSegmentsOf(root).filter((file) => statSync(join(sharedSegmentsOf(root), file)).mtimeMs >= lastReadingAt);
    assert.ok(readLast.length <= 8, `a reading after many moves reads few facts segments (${readLast.length})`);
    assert.ok(factsSegmentsOf(root).length <= 8, `many moves leave few facts segments to scan (${factsSegmentsOf(root).length})`);
    assert.ok(existsSync(otherWorktrees), "a reading never removes a segment it did not read");
    assert.ok(factsKeptIn(root).some(([file]) => file === "src/sibling.ts"), "a reading that merges segments keeps the rows other worktrees read from them");
    await readAndCompare(root, "after many moves");
  } finally {
    if (existsSync(worktree)) git("worktree", "remove", "--force", worktree);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a background mirror refresh reads only while it holds its repository's one reading turn, and leaves the commit to a later hook otherwise", async () => {
  const { root, second } = driftedRepository();
  const io = { out: () => {}, err: () => {} };
  const turn = readingTurnPath(root);
  const otherReading = spawn(process.execPath, ["--input-type=module", "-e", `import { takeReadingTurn } from ${JSON.stringify(new URL("../../core/reading-turn.ts", import.meta.url).href)}; console.log(takeReadingTurn(${JSON.stringify(turn)})); setTimeout(() => {}, 30_000);`], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    const [said] = (await once(otherReading.stdout!, "data")) as [Buffer];
    assert.equal(said.toString().trim(), "true");
    assert.equal(startMirrorRefresh(root, [process.execPath, "-e", ""]), true);
    assert.equal(mirrorsWorthStarting(root), false, "a hook that started a reading starts no other at once");
    assert.equal(await mirrorsCommand(root, ["--refresh", "--background"], io), 0);
    assert.equal(lastMirrors(root), undefined, "a turn another reading holds leaves the commit unread");
    assert.equal(mirrorsWorthStarting(root), true, "and leaves the commit to the next hook");
  } finally {
    otherReading.kill();
  }
  await once(otherReading, "exit");
  assert.equal(await mirrorsCommand(root, ["--refresh", "--background"], io), 0);
  assert.equal(lastMirrors(root)?.commit, second, "a turn whose holder was stopped is taken");
  rmSync(root, { recursive: true, force: true });
});

test("a mirror reading a hook started that ended without keeping a reading, however it ended, takes the hooks' Stops once per 10 minutes at most at the same commit", () => {
  const { root } = driftedRepository();
  const diesUnread = [process.execPath, "-e", "process.exit(134)"];
  const start = Date.parse("2026-12-05T12:00:00Z");
  assert.equal(startMirrorRefresh(root, diesUnread, () => start), true);
  assert.equal(mirrorsWorthStarting(root, () => start + 60_000), false, "so the next stop starts its Structure reading instead");
  assert.equal(startMirrorRefresh(root, diesUnread, () => start + 60_000), false);
  assert.equal(mirrorsWorthStarting(root, () => start + 10 * 60_000), true, "ten minutes on, the reading is tried again");
  gitIn(root)("commit", "-q", "--allow-empty", "-m", "another commit");
  assert.equal(mirrorsWorthStarting(root, () => start + 60_000), true, "another commit is worth a reading at once");
  rmSync(root, { recursive: true, force: true });
});
