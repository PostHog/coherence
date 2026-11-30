/**
 * Write-time advice replayed at the birth of every copy that still exists:
 * today's reading names each unheld restatement in the advice's strict
 * classes (a named constant, a list used as a set, a named rule, a parser),
 * and for each copy beside its named home, the commit that created the copy
 * is replayed at its parent, its code files in the order git lists them as
 * one session, through the real hook entry points, with the index kept as a
 * session start keeps it. A copy written before its home is listed as "home
 * not yet born" and left out of the count. Each miss is given a cause: the
 * class boundary (the home was not in the index the hook read), a comment,
 * another package, a cold index, or unexplained.
 *
 *   node bench/advice-replay/births.ts --cli <checkout>/src/cli.ts --repo <git repo> --name <name>
 *     [--config <coherence.config.json>] [--sample 60] [--seed 194] [--out <rows.jsonl>] [--tsv <messages.tsv>]
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { code, replayer, TEST } from "./replay-lib.ts";

const { values } = parseArgs({
  options: {
    cli: { type: "string" },
    repo: { type: "string" },
    name: { type: "string" },
    label: { type: "string" },
    config: { type: "string" },
    sample: { type: "string", default: "60" },
    seed: { type: "string", default: "194" },
    out: { type: "string" },
    tsv: { type: "string" },
    /** `i/n`: this process replays the seeded sample's i-th of n shares (a case k with k mod n = i), so n processes replay one sample together. */
    shard: { type: "string", default: "0/1" },
    /** A folder keeping each commit's advice index (and, for births, each copy's birth) once read, for a second run at the same commits. */
    "index-cache": { type: "string" },
    /** Comma-separated path prefixes (a * matches one folder) a copy and its home must both lie under: a large repository's TypeScript. */
    scope: { type: "string" },
  },
});
if (values.cli === undefined || values.repo === undefined || values.name === undefined) {
  process.stderr.write("usage: node bench/advice-replay/births.ts --cli <cli.ts> --repo <git repo> --name <name> [...]\n");
  process.exit(64);
}
const r = await replayer({ cli: values.cli, repo: values.repo, ...(values.config === undefined ? {} : { config: values.config }), ...(values["index-cache"] === undefined ? {} : { indexCache: values["index-cache"] }) });
const [shardAt, shards] = values.shard.split("/").map(Number) as [number, number];
const label = values.label ?? values.name;

interface Site {
  file: string;
  line: number;
  name?: string;
}
interface Restatement {
  kind: string;
  value: string;
  members?: string[];
  sites: Site[];
  source?: string;
}

/* --------------------------------------------------------- today's copies */

const head = r.treeAt(r.git(r.repo, "rev-parse", "HEAD").trim());
let reading: { restatements: Restatement[] };
// The homes the advice holds today: a home outside them is outside the strict classes, whatever the reading names it.
const homes = new Set<string>();
try {
  const out = spawnSync("node", ["--disable-warning=ExperimentalWarning", r.cli, "query", "mirrors", "--json"], { cwd: head.dir, env: r.env, encoding: "utf8", maxBuffer: 1 << 30 });
  reading = JSON.parse(out.stdout) as { restatements: Restatement[] };
  const index = r.advice.loadAdvice(head.dir)?.index;
  for (const h of [...(index?.constants ?? []), ...(index?.lists ?? []), ...(index?.rules ?? []), ...(index?.parsers ?? [])]) homes.add(`${h.file}:${h.name}`);
} finally {
  r.drop(head.dir);
}

// The advice's strict classes: a value bound to a name, a list used as a set, a named rule, a parser; each with a named home.
const scopes = (values.scope ?? "").split(",").filter(Boolean).map((p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+")}`));
const inScope = (file: string): boolean => scopes.length === 0 || scopes.some((s) => s.test(file));
const STRICT = new Set(["constant", "literal", "copy", "drift", "subset", "rule", "parser"]);
interface Copy {
  kind: string;
  value: string;
  home: Site;
  copy: Site;
  needle: string;
}
const copies: Copy[] = [];
let outside = 0;
for (const s of reading.restatements) {
  if (!STRICT.has(s.kind)) continue;
  const named = s.sites.filter((x) => x.name !== undefined && !TEST.test(x.file));
  if (named.length === 0) continue;
  const sourceFile = /one (?:source|module), ([^\s,]+)/.exec(s.source ?? "")?.[1];
  const home = named.find((x) => x.file === sourceFile && homes.has(`${x.file}:${x.name}`)) ?? named.find((x) => homes.has(`${x.file}:${x.name}`));
  if (home === undefined) {
    outside += s.sites.length - 1;
    continue;
  }
  // What git log -S looks for: the value itself, a list's longest member, a rule's longest word.
  const needle = s.kind === "rule" ? ([...s.value.matchAll(/[A-Za-z_][\w-]{2,}/g)].map((m) => m[0]).sort((a, b) => b.length - a.length)[0] ?? s.value) : s.members !== undefined ? [...s.members].sort((a, b) => b.length - a.length)[0]! : s.value;
  for (const copy of s.sites) if (copy !== home && copy.file !== home.file && !TEST.test(copy.file) && code(copy.file) && inScope(copy.file) && inScope(home.file)) copies.push({ kind: s.kind, value: s.value, home, copy, needle });
}
let x = Number(values.seed) >>> 0;
const next = (): number => {
  x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0;
  return x / 2 ** 32;
};
const want = Number(values.sample);
const scope = copies.length;
const picked = (copies.length > want ? copies.map((c) => [next(), c] as const).sort((a, b) => a[0] - b[0]).slice(0, want).map(([, c]) => c) : copies).filter((_, k) => k % shards === shardAt);

/** The commit that first wrote the needle into a file, and the file's path then (git follows a rename). */
const birthsKept = values["index-cache"] === undefined ? undefined : join(values["index-cache"], "births.json");
function birthOf(file: string, needle: string): { commit: string; path: string } | undefined {
  const key = `${file}\u0000${needle}`;
  const kept = birthsKept !== undefined && existsSync(birthsKept) ? (JSON.parse(readFileSync(birthsKept, "utf8")) as Record<string, { commit: string; path: string } | null>) : {};
  if (key in kept) return kept[key] ?? undefined;
  // Newest first: git cannot follow a rename in reverse order, so the oldest is the last pair.
  const log = r.tryGit(r.repo, "log", "--follow", "--format=%H", "--name-only", `-S${needle}`, "--", file);
  const lines = (log ?? "").split("\n").filter(Boolean);
  const born = lines.length < 2 ? undefined : { commit: lines[lines.length - 2]!, path: lines[lines.length - 1]! };
  if (birthsKept !== undefined) {
    // Read again before writing: shards share the file.
    const now = existsSync(birthsKept) ? (JSON.parse(readFileSync(birthsKept, "utf8")) as Record<string, unknown>) : {};
    // Written whole and renamed into place, so a share reading it never sees half a file.
    writeFileSync(`${birthsKept}.${process.pid}`, JSON.stringify({ ...now, [key]: born ?? null }));
    renameSync(`${birthsKept}.${process.pid}`, birthsKept);
  }
  return born;
}

const say = (row: Record<string, unknown>): void => {
  const line = `${JSON.stringify({ repo: label, ...row })}\n`;
  process.stdout.write(line);
  if (values.out !== undefined) appendFileSync(values.out, line);
};
const tsv = (commit: string, file: string, fired: { message: string; copyLines: string; homeLines: string }[]): void => {
  if (values.tsv === undefined) return;
  if (!existsSync(values.tsv)) writeFileSync(values.tsv, "repo\tcommit\tfile\tmessage\tcopy_lines\thome_lines\n");
  for (const f of fired) appendFileSync(values.tsv, `${[label, commit.slice(0, 12), file, f.message, f.copyLines, f.homeLines].map(r.oneLine).join("\t")}\n`);
};
say({ kind: "scope", copies: scope, sampled: picked.length, outsideTheClasses: outside, indexHomes: homes.size });

let sessions = 0;
for (const c of picked) {
  const born = birthOf(c.copy.file, c.needle);
  const homeBorn = birthOf(c.home.file, c.needle);
  const base = { kind: "copy", restatement: c.kind, value: c.value.slice(0, 120), home: `${c.home.file}:${c.home.name}`, copy: `${c.copy.file}:${c.copy.line}` };
  if (born === undefined || homeBorn === undefined) {
    say({ ...base, status: "untraceable" });
    continue;
  }
  // The home must exist when the copy is written: born in an earlier commit, or in the same one (the overlay's case).
  // The home's file, followed back, may be the copy's own file at its birth: then the home came later.
  const homeFirst = homeBorn.path !== born.path && (homeBorn.commit === born.commit || r.tryGit(r.repo, "merge-base", "--is-ancestor", homeBorn.commit, born.commit) !== undefined);
  if (!homeFirst) {
    say({ ...base, status: "home not yet born", birth: born.commit.slice(0, 12), homeBirth: homeBorn.commit.slice(0, 12) });
    continue;
  }
  const parent = r.tryGit(r.repo, "rev-parse", `${born.commit}^`)?.trim();
  if (parent === undefined) {
    say({ ...base, status: "untraceable", birth: born.commit.slice(0, 12) });
    continue;
  }
  const tree = r.treeAt(parent);
  const session = `births-${process.pid}-${sessions++}`;
  try {
    const listed = r.stepsOf(born.commit, tree.dir);
    const at = listed.findIndex((s) => s.file === born.path);
    if (at < 0) {
      say({ ...base, status: "untraceable", birth: born.commit.slice(0, 12) });
      continue;
    }
    const steps = listed.slice(0, at + 1).filter((s, k) => k >= at - 30 || s.file === homeBorn.path);
    let copy: ReturnType<typeof r.land> | undefined;
    for (const step of steps) {
      const landed = r.land(tree.dir, session, step);
      if (step.file === born.path) copy = landed;
      tsv(born.commit, step.file, landed.fired);
    }
    const message = copy?.context ?? "";
    const homeName = c.home.name ?? "";
    const homeNamed = message.includes(`\`${homeName}\``);
    // Why a miss was silent, from what the hook had: its index (and the session's overlay), the copy's text, the packages.
    let cause: string | undefined;
    if (message === "" || !homeNamed) {
      const project = r.projectOf(tree.dir, born.path);
      const kept = r.advice.loadAdvice(project);
      const step = steps[steps.length - 1]!;
      const text = String(step.input["content"] ?? step.input["new_string"] ?? "");
      const rel = project === tree.dir ? born.path : born.path.slice(project.length - tree.dir.length + 1);
      if (kept === undefined) cause = "cold index";
      else {
        const loaded = r.advice.withOverlay(project, session, kept);
        const index = loaded.index;
        const inIndex = index.constants.some((h) => h.name === homeName) || index.lists.some((h) => h.name === homeName) || index.rules.some((h) => h.name === homeName) || index.parsers.some((h) => h.name === homeName);
        const pkg = (f: string): string => (index.packageDirs ?? []).filter((d) => f.startsWith(`${d}/`)).sort((a, b) => b.length - a.length)[0] ?? "";
        const homeFile = index.constants.find((h) => h.name === homeName)?.file ?? index.lists.find((h) => h.name === homeName)?.file ?? index.rules.find((h) => h.name === homeName)?.file;
        if (!text.includes(c.needle)) cause = "the write holds no copy (written by a later commit's edit)";
        else if (!r.advice.withoutComments(text).includes(c.needle)) cause = "comment/prose";
        else if (r.advice.quietFile(loaded, rel, text)) cause = "class boundary (a file the advice leaves quiet)";
        else if (!inIndex) cause = "class boundary (the home was not in the index)";
        else if (homeFile !== undefined && pkg(homeFile) !== pkg(rel)) cause = "cross-package";
        else if (r.advice.definesName(text, homeName)) cause = "binds the home's own name (said at the stop, if the home still binds it)";
        else if (Object.keys(r.advice.readSessionAdvice(project, session).told).some((f) => f.endsWith(`:${homeName}`))) cause = "once a family (told at an earlier write of the session)";
        else if (!r.advice.adviceFor(loaded, rel, text).some((x) => x.home.name === homeName)) cause = "class boundary (the copy as written then is no match: a list more than a member apart, a type, a pattern that differs)";
        else if (((t) => typeof t !== "string" && !r.advice.adviceFor({ ...loaded, tuning: t }, rel, text).some((x) => x.home.name === homeName))(r.advice.tuningAt(project))) cause = "silenced by the config's tuning";
        else cause = "unexplained";
      }
    }
    say({ ...base, status: "replayed", birth: born.commit.slice(0, 12), steps: steps.length, fired: message !== "", homeNamed, message, cause, ms: copy?.ms, lookupMs: copy?.lookupMs, warm: tree.warm, refreshMs: tree.refreshMs });
  } finally {
    r.drop(tree.dir);
  }
}
