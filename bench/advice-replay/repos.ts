/**
 * Write-time advice replayed against another repository's history: the
 * copies it later consolidated, each at its birth, and a seeded sample of
 * its ordinary writes, each at its own parent. Every write goes through
 * the real hook entry points (cli.ts hook PreToolUse, the write landed,
 * then PostToolUse, which folds what it defines into the session's
 * overlay), with a commit's code files in the order git lists them as one
 * session, in a scratch worktree whose advice index was kept by the same
 * `query mirrors --refresh` a session start runs.
 *
 *   node bench/advice-replay/repos.ts --cli <checkout>/src/cli.ts --repo <git repo> --name <repo name>
 *     --cases bench/advice-replay/cases.json [--label <run label>] [--config <coherence.config.json>]
 *     [--transcripts <folder> --transcript-root <the repository's path in them>]
 *     [--mine 25] [--sample 100] [--seed 194] [--out <rows.jsonl>] [--tsv <messages.tsv>]
 *
 * Consolidation cases are mined when cases.json holds none for --name: a
 * commit that removes a literal (or a whole definition) from a file and adds
 * an import, into that file, of a name whose definition holds the same
 * literal (or is that definition). The copy's birth is the commit git blame
 * names for the removed line. Mined cases are added to cases.json under
 * `repo`. Copies in test files are left out: write-time advice never
 * speaks for a test.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parseArgs } from "node:util";
import { code, replayer, TEST, type Fired } from "./replay-lib.ts";

const { values } = parseArgs({
  options: {
    cli: { type: "string" },
    repo: { type: "string" },
    name: { type: "string" },
    label: { type: "string" },
    cases: { type: "string" },
    config: { type: "string" },
    transcripts: { type: "string" },
    "transcript-root": { type: "string" },
    mine: { type: "string", default: "25" },
    sample: { type: "string", default: "100" },
    seed: { type: "string", default: "194" },
    out: { type: "string" },
    tsv: { type: "string" },
    "skip-cases": { type: "boolean", default: false },
    "skip-sample": { type: "boolean", default: false },
    /** `i/n`: this process replays the seeded sample's i-th of n shares (a case k with k mod n = i), so n processes replay one sample together. */
    shard: { type: "string", default: "0/1" },
    /** A folder keeping each commit's advice index (and, for births, each copy's birth) once read, for a second run at the same commits. */
    "index-cache": { type: "string" },
    /** Comma-separated path prefixes (a * matches one folder) the sampled writes must lie under: a large repository's TypeScript. */
    scope: { type: "string" },
  },
});
if (values.cli === undefined || values.repo === undefined || values.name === undefined || values.cases === undefined) {
  process.stderr.write("usage: node bench/advice-replay/repos.ts --cli <cli.ts> --repo <git repo> --name <name> --cases <cases.json> [...]\n");
  process.exit(64);
}
const name = values.name;
const label = values.label ?? name;
const r = await replayer({ cli: values.cli, repo: values.repo, ...(values.config === undefined ? {} : { config: values.config }), ...(values["index-cache"] === undefined ? {} : { indexCache: values["index-cache"] }) });
const [shardAt, shards] = values.shard.split("/").map(Number) as [number, number];
const { repo, git, tryGit, diffOf, treeAt, drop, land, oneLine } = r;
type Step = ReturnType<typeof r.stepsOf>[number];
const stepsOf = r.stepsOf;
const KEYWORDS = /\b(?:dedupe|de-dupe|dedup|deduplicat\w*|extract\w*|consolidat\w*|shar(?:e|ed|ing)|reus\w*|single source|dry)\b/i;

/* ---------------------------------------------------------------- the diff */

const QUOTED = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
const TYPE_WORDS = new Set(["string", "number", "boolean", "object", "function", "undefined", "symbol", "bigint", "true", "false", "null"]);
/** The literals a line of code writes: quoted, four or more characters with a letter, never a comment's or a type word. */
const literalsOf = (text: string): string[] => (/^\s*(?:\/\/|\/?\*)/.test(text) ? [] : [...text.matchAll(QUOTED)].map((m) => m[2]!).filter((s) => s.length >= 4 && /[A-Za-z]/.test(s) && !s.includes("${") && !TYPE_WORDS.has(s)));
/** Whether a block writes the literal as a whole quoted string. */
const quotes = (block: string, lit: string): boolean => [`"${lit}"`, `'${lit}'`, `\`${lit}\``].some((q) => block.includes(q));
/** Each name a text imports in braces, by the module it names, imports spread over lines included. */
function importsOf(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(/\bimport\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    for (const part of m[1]!.split(",")) {
      const n = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop()!.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(n)) out.set(n, m[2]!);
    }
  }
  return out;
}
const escapeRe = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const DEFINES = (n: string): RegExp => new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:const|let|var|function\\*?|async\\s+function|class|enum)\\s+${escapeRe(n)}\\b`);

/** The definition of a name in one file at a commit: its first line and the block it opens. */
function definitionIn(commit: string, file: string, n: string): { line: number; block: string } | undefined {
  const text = tryGit(repo, "show", `${commit}:${file}`);
  if (text === undefined) return undefined;
  const lines = text.split("\n");
  const at = lines.findIndex((l) => DEFINES(n).test(l));
  if (at < 0) return undefined;
  const end = lines.findIndex((l, k) => k > at && (/^[}\]]/.test(l) || (k > at && /^(?:export\s|const\s|function\s|class\s|type\s|interface\s|import\s)/.test(l))));
  return { line: at + 1, block: lines.slice(at, Math.min(end < 0 ? lines.length : end + 1, at + 60)).join("\n") };
}

/** Where a name is defined at a commit: the file its import names, resolved, else the one file that exports it. */
function homeOf(commit: string, from: string, n: string, spec: string | undefined): { file: string; line: number; block: string } | undefined {
  // A relative specifier from the importing file; a rooted one (a baseUrl or an alias such as @/ or ~/) from each folder above it.
  const bases = spec === undefined ? [] : spec.startsWith(".") ? [posix.normalize(posix.join(posix.dirname(from), spec))] : from.split("/").slice(0, -1).map((_, i, parts) => posix.join(parts.slice(0, i).join("/") || ".", spec.replace(/^[@~]\//, "src/")));
  for (const raw of bases) {
    const base = raw.replace(/\.(?:[cm]?js)$/, "");
    for (const candidate of [base, ...[".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cjs"].map((e) => base + e), ...["index.ts", "index.tsx", "index.js"].map((i) => `${base}/${i}`)]) {
      const def = definitionIn(commit, candidate, n);
      if (def !== undefined) return { file: candidate, ...def };
    }
  }
  const grep = tryGit(repo, "grep", "-l", "-E", `^\\s*export\\s+(const|let|var|function|async function|class|enum)\\s+${escapeRe(n)}\\b`, commit, "--", "*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.mts");
  const files = (grep ?? "").split("\n").filter(Boolean).map((l) => l.replace(`${commit}:`, "")).filter((f) => !TEST.test(f));
  if (files.length !== 1) return undefined;
  const def = definitionIn(commit, files[0]!, n);
  return def === undefined ? undefined : { file: files[0]!, ...def };
}

/* ----------------------------------------------------------------- mining */

interface Case {
  repo: string;
  name: string;
  file: string;
  birth: string;
  copy: string;
  home?: string;
  homeName?: string;
  consolidation?: string;
  /** The copy's path at its birth, when the file was renamed since: git blame follows it across the rename. */
  bornAs?: string;
}

function mine(limit: number): Case[] {
  const log = git(repo, "log", "--no-merges", "--format=%H%x1f%s", "-n", "5000").split("\n").filter(Boolean).map((l) => l.split("\x1f") as [string, string]);
  // Commits whose message says so first, then the rest, each newest first.
  const ordered = [...log.filter(([, s]) => KEYWORDS.test(s)), ...log.filter(([, s]) => !KEYWORDS.test(s))];
  const out: Case[] = [];
  const seen = new Set<string>();
  for (const [commit, subject] of ordered) {
    if (out.length >= limit) break;
    const diffs = diffOf(commit).filter((d) => code(d.file) && !TEST.test(d.file));
    if (diffs.length === 0 || diffs.length > 40) continue;
    let fromThis = 0;
    for (const d of diffs) {
      if (fromThis >= 3 || out.length >= limit) break;
      if (d.removed.length === 0 || !d.added.some((l) => /\bimport\b|^\s+[\w$]+(?:\s+as\s+[\w$]+)?,?\s*$|\bfrom\s*['"]/.test(l))) continue;
      // The names the file imports after the commit and not before, read from both whole texts, so a name added to an import spread over lines counts.
      const specs = importsOf(tryGit(repo, "show", `${commit}:${d.file}`) ?? "");
      const fresh = new Set(specs.keys());
      for (const n of importsOf(tryGit(repo, "show", `${commit}^:${d.file}`) ?? "").keys()) fresh.delete(n);
      if (fresh.size === 0) continue;
      const addedText = d.added.join("\n");
      for (const n of fresh) {
        if (fromThis >= 3 || out.length >= limit) break;
        const spec = specs.get(n);
        const home = homeOf(commit, d.file, n, spec);
        if (home === undefined || home.file === d.file || TEST.test(home.file)) continue;
        // The removed line the name now stands for: its own definition moved out, or a literal its definition holds.
        // The removed line the name now stands for: its own definition, removed here; or a literal its definition holds as a value
        // (a constant, a list, a set, an enum or a pattern; never a function that merely mentions it).
        const moved = d.removed.find((r) => DEFINES(n).test(r.text));
        const holdsValue = !/=>|\bfunction\b|\bclass\b|^\s*(?:export\s+)?(?:async\s+)?function/.test(home.block.split("\n")[0]!);
        const literal = moved === undefined && holdsValue ? d.removed.find((r) => literalsOf(r.text).some((lit) => quotes(home.block, lit) && !quotes(addedText, lit))) : undefined;
        const hit = moved ?? literal;
        if (hit === undefined) continue;
        // The file now uses the name where it wrote the thing: the name appears in what the commit added beyond its imports.
        if (!d.added.some((l) => !/^\s*(?:import\b|[\w$]+,?\s*$|\}\s*from\b)/.test(l) && new RegExp(`(?:^|[^\\w$.])${escapeRe(n)}\\b`).test(l))) continue;
        // A consolidation, not a move: before it, the thing was written in two places, the home (or another file this commit also emptied) and here.
        const lit = literal === undefined ? undefined : literalsOf(hit.text).find((l) => quotes(home.block, l));
        const before = definitionIn(`${commit}^`, home.file, n);
        const twinAtHome = before !== undefined && (lit === undefined || quotes(before.block, lit));
        const twinElsewhere = diffs.some((o) => o !== d && o.removed.some((r) => (lit === undefined ? DEFINES(n).test(r.text) : quotes(r.text, lit))));
        if (!twinAtHome && !twinElsewhere) continue;
        const key = `${commit}:${d.file}:${n}`;
        if (seen.has(key)) continue;
        // The copy's birth: the commit that wrote the removed line, at the consolidation's parent.
        const blame = tryGit(repo, "blame", "--porcelain", "-L", `${hit.line},${hit.line}`, `${commit}^`, "--", d.file);
        const birth = blame?.split(" ")[0];
        if (birth === undefined || birth.startsWith("^") || /^0+$/.test(birth) || tryGit(repo, "rev-parse", `${birth}^`) === undefined) continue;
        seen.add(key);
        fromThis++;
        const what = moved !== undefined ? `${n} defined` : `"${lit}"`;
        out.push({ repo: name, name: `${commit.slice(0, 8)}: ${what} in ${d.file}${KEYWORDS.test(subject) ? "" : " (diff only)"}`, file: d.file, birth: birth.slice(0, 12), copy: hit.text.trim(), home: home.file, homeName: n, consolidation: commit.slice(0, 12) });
      }
    }
  }
  return out;
}

/* ---------------------------------------------------------------- output */

const rows: Record<string, unknown>[] = [];
const say = (row: Record<string, unknown>): void => {
  rows.push(row);
  const line = `${JSON.stringify({ repo: label, ...row })}\n`;
  process.stdout.write(line);
  if (values.out !== undefined) appendFileSync(values.out, line);
};
const tsv = (commit: string, file: string, fired: Fired[]): void => {
  if (values.tsv === undefined) return;
  if (!existsSync(values.tsv)) writeFileSync(values.tsv, "repo\tcommit\tfile\tmessage\tcopy_lines\thome_lines\n");
  for (const f of fired) appendFileSync(values.tsv, `${[label, commit, file, f.message, f.copyLines, f.homeLines].map(oneLine).join("\t")}\n`);
};

/* ------------------------------------------------------------- transcripts */

interface Written {
  tool: string;
  file: string;
  input: Record<string, unknown>;
  at: number;
  transcript: string;
  order: number;
}

function transcriptWrites(): Written[] {
  if (values.transcripts === undefined || values["transcript-root"] === undefined) return [];
  const rootOf = `${values["transcript-root"].replace(/\/$/, "")}/`;
  const out: Written[] = [];
  for (const name of readdirSync(values.transcripts)) {
    const path = join(values.transcripts, name);
    if (!name.endsWith(".jsonl") || !statSync(path).isFile()) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.includes('"tool_use"')) continue;
      try {
        const record = JSON.parse(line) as { timestamp?: string; message?: { content?: { type?: string; name?: string; input?: Record<string, unknown> }[] } };
        for (const c of record.message?.content ?? []) {
          const file = c.input?.["file_path"];
          if (c.type !== "tool_use" || !["Edit", "Write", "MultiEdit"].includes(c.name ?? "") || typeof file !== "string" || !file.startsWith(rootOf)) continue;
          out.push({ tool: c.name!, file: file.slice(rootOf.length), input: c.input!, at: Date.parse(record.timestamp ?? ""), transcript: path, order: out.length });
        }
      } catch {
        continue;
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------- run */

const all = JSON.parse(readFileSync(values.cases, "utf8")) as Case[];
let cases = all.filter((c) => c.repo === name);
if (cases.length === 0 && Number(values.mine) > 0) {
  cases = mine(Number(values.mine));
  writeFileSync(values.cases, `${JSON.stringify([...all, ...cases], null, 1)}\n`);
  process.stderr.write(`${name}: mined ${cases.length} consolidation cases\n`);
}
const writes = transcriptWrites();
let sessions = 0;

if (!values["skip-cases"]) {
  for (const c of cases) {
    const parent = git(repo, "rev-parse", `${c.birth}^`).trim();
    const kept = treeAt(parent);
    const tree = kept.dir;
    const session = `replay-${process.pid}-${sessions++}`;
    const copyFile = c.bornAs ?? c.file;
    try {
      const born = Date.parse(git(repo, "show", "-s", "--format=%cI", c.birth).trim());
      const match = writes.find((w) => w.file === copyFile && JSON.stringify(w.input).includes(JSON.stringify(c.copy).slice(1, -1)) && w.at <= born + 3_600_000 && w.at >= born - 2 * 86_400_000);
      let steps: Step[];
      let source: string;
      if (match !== undefined) {
        source = "transcript, the session's writes in order";
        steps = writes
          .filter((w) => w.transcript === match.transcript && w.order <= match.order && w.at >= match.at - 2 * 86_400_000 && code(w.file))
          .map((w) => {
            const path = join(tree, w.file);
            const now = existsSync(path) ? readFileSync(path, "utf8") : "";
            const after = w.tool === "Write" ? String(w.input["content"] ?? "") : now.replace(String(w.input["old_string"] ?? "\u0000"), String(w.input["new_string"] ?? ""));
            return { file: w.file, tool: w.tool === "Write" ? "Write" : "Edit", input: { ...w.input, file_path: path }, after } as Step;
          });
      } else {
        source = "the birth commit's files in the order git lists them";
        const listed = stepsOf(c.birth, tree);
        const at = listed.findIndex((s) => s.file === copyFile);
        // Up to the copy's file, the thirty before it, and the home's file wherever it falls before.
        steps = at < 0 ? [] : listed.slice(0, at + 1).filter((s, k) => k >= at - 30 || s.file === c.home);
      }
      let copy: ReturnType<typeof land> | undefined;
      const alongside: { file: string; message: string }[] = [];
      for (const step of steps) {
        const r = land(tree, session, step);
        const isCopy = match !== undefined ? step === steps[steps.length - 1] : step.file === copyFile;
        if (isCopy) copy = r;
        else for (const f of r.fired) alongside.push({ file: step.file, message: f.message });
        tsv(c.birth, step.file, r.fired);
      }
      const message = copy?.context ?? "";
      const homeMatched = c.home !== undefined && message.includes(c.home) && (c.homeName === undefined || message.includes(`\`${c.homeName}\``));
      say({ kind: "case", name: c.name, birth: c.birth, file: c.file, source, steps: steps.length, fired: message !== "", homeMatched, ms: copy?.ms, lookupMs: copy?.lookupMs, exit: copy?.exit, message, alongside, refreshMs: kept.refreshMs, warm: kept.warm, homes: kept.homes });
    } finally {
      drop(tree);
    }
  }
}

if (!values["skip-sample"]) {
  // Ordinary writes: recent commits that are no consolidation, in a seeded order, each at its own parent, up to four code files each.
  const consolidations = new Set(cases.map((c) => c.consolidation).filter(Boolean));
  const recent = git(repo, "log", "--no-merges", "--format=%H%x1f%s", "-n", "1500").split("\n").filter(Boolean).map((l) => l.split("\x1f") as [string, string]).filter(([h, s]) => !KEYWORDS.test(s) && ![...consolidations].some((c) => h.startsWith(c!)));
  let x = Number(values.seed) >>> 0;
  const next = (): number => {
    x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0;
    return x / 2 ** 32;
  };
  const shuffled = recent.map((c) => [next(), c] as const).sort((a, b) => a[0] - b[0]).map(([, c]) => c).filter((_, k) => k % shards === shardAt);
  // This share's part of the sample: n shares together take the whole.
  const want = Math.floor(Number(values.sample) / shards) + (shardAt < Number(values.sample) % shards ? 1 : 0);
  let taken = 0;
  for (const [commit] of shuffled) {
    if (taken >= want) break;
    const scopes = (values.scope ?? "").split(",").filter(Boolean).map((p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+")}`));
    const diffs = diffOf(commit).filter((d) => code(d.file) && !TEST.test(d.file) && (scopes.length === 0 || scopes.some((s) => s.test(d.file))));
    if (diffs.length === 0 || diffs.length > 20 || tryGit(repo, "rev-parse", `${commit}^`) === undefined) continue;
    const files = new Set(diffs.slice(0, 4).map((d) => d.file));
    const tree = treeAt(`${commit}^`);
    const session = `ordinary-${process.pid}-${sessions++}`;
    try {
      for (const step of stepsOf(commit, tree.dir, (f) => files.has(f))) {
        const r = land(tree.dir, session, step);
        taken++;
        say({ kind: "ordinary", commit: commit.slice(0, 12), file: step.file, tool: step.tool, fired: r.context !== "", ms: r.ms, lookupMs: r.lookupMs, exit: r.exit, message: r.context, refreshMs: tree.refreshMs, warm: tree.warm, homes: tree.homes });
        tsv(commit.slice(0, 12), step.file, r.fired);
      }
    } finally {
      drop(tree.dir);
    }
  }
}
