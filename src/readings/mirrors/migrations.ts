/**
 * Scoped git-mined migration arrows (migrations.ts): directional import
 * replacements `A ==> B` mined from first-parent git history at one revision.
 *
 * Unlike static snapshots, git history records directionality: when files
 * repeatedly drop import `A` and add import `B` in the same commit (and almost
 * never reverse it), the project has already voted on which paradigm replaces
 * which. Scoping each arrow to the lowest common ancestor folder of the files
 * that migrated keeps boundary migrations (e.g. plugins -> plugins/api) from
 * misfiring outside their cohort.
 *
 * Language-agnostic: any active language plugin supplying `syntax.mirrorsAdvice`
 * contributes its file extensions, import scanner, canonical file path, and
 * suggestion formatter automatically.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { writeAtomically } from "../../core/index.ts";
import { languageFileRules, mirrorsRuleFiles } from "../../plugins/languages.ts";
import { storeVersion } from "../../records/index.ts";
import { gitLog, gitText, logShapeOf, sharedDir, sweep, touch } from "./kept-log.ts";
import { adviceSyntaxForFile, canonicalFile, extractImports, fileDelegatesToTarget, formatMigrationImport, inScope, isIndexFile, isSameFolderFacadeCaller, isSameLogicalSymbol, lcaFolder, migrationPathspecs, splitImport } from "./import-scan.ts";
import type { MigrationArrow, StackedMigration } from "./model.ts";

export { formatMigrationImport };

/** Default first-parent history horizon: streamed and bounded so monorepos stay fast while reaching weeks of migrations. */
export const DEFAULT_MIGRATION_COMMITS = 2500;
export const DEFAULT_MIGRATION_LINES = 1_500_000;

const MIN_DIRECTIONALITY = 0.85;
const SAME_SYMBOL_MIN_FILES = 3;
const EXTERNAL_WRAP_MIN_FILES = 2;
const GENERAL_MIN_FILES = 4;
const GENERAL_MIN_COMMITS = 2;
const SURGICAL_MAX_UNMATCHED = 1;

const SKIP_PATH = /(?:^|\/)(?:tests?|__tests__|__mocks__|fixtures?|migrations?|generated|dist|node_modules)\/|\.(?:test|spec|stories|e2e|e2e-spec)\.[^/.]+$|(?:-fixture\.[^/.]+)$/i;

export function isMigrationProdFile(file: string): boolean {
  const found = adviceSyntaxForFile(file);
  if (found === undefined) return false;
  if (SKIP_PATH.test(file)) return false;
  const base = posix.basename(file);
  if (found.syntax.isTestBaseName?.(base) === true) return false;
  return true;
}

export interface FileImportDiff {
  file: string;
  language: string;
  isNew: boolean;
  removed: Set<string>;
  added: Set<string>;
}

export interface CommitImportDiff {
  /** Abbreviated 7-char commit SHA. */
  sha: string;
  files: FileImportDiff[];
}

export interface TsAliasRule {
  /** Path-alias prefix (e.g. "~/" from `"~/*"` or "scenes/" from `"scenes/*"`). */
  prefix: string;
  /** Repo-relative canonical target directory prefixes (ending with "/" or ""). */
  targetDirs: string[];
}

export interface TsAliasMap {
  /** Prefix rules from `compilerOptions.paths` (`foo/*`), sorted longest-prefix-first. */
  prefixes: TsAliasRule[];
  /** Exact path aliases from `compilerOptions.paths` (no `*`). */
  exact: Map<string, string[]>;
  /** Repo-relative `compilerOptions.baseUrl` directories (e.g. `"frontend/src"`, `""`). */
  baseUrls: string[];
}

const EMPTY_ALIASES: TsAliasMap = { prefixes: [], exact: new Map(), baseUrls: [] };

/** Strip JSONC comments (`//`, `/* *\/`) and trailing commas while preserving quoted strings (so `"~/*"` is untouched). */
function stripJsonc(text: string): string {
  return text
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m.startsWith('"') ? m : ""))
    .replace(/,\s*([}\]])/g, "$1");
}

function normDir(dir: string): string {
  const n = posix.normalize(dir).replace(/^\.\//, "").replace(/\/+$/, "");
  return n === "." ? "" : n;
}

function stripExtAndIndex(path: string): string {
  return path.replace(/\.[^/.]+$/, "").replace(/\/index$/, "");
}

/** Parse `compilerOptions.baseUrl` and `compilerOptions.paths` from tracked `tsconfig*.json` files at the revision. */
export function tsAliasesOf(tsconfigs: ReadonlyMap<string, string>): TsAliasMap {
  if (tsconfigs.size === 0) return EMPTY_ALIASES;
  const prefixMap = new Map<string, Set<string>>();
  const exact = new Map<string, Set<string>>();
  const baseUrlSet = new Set<string>();

  for (const [file, text] of tsconfigs) {
    let parsed: { compilerOptions?: { baseUrl?: unknown; paths?: unknown } };
    try {
      parsed = JSON.parse(stripJsonc(text)) as { compilerOptions?: { baseUrl?: unknown; paths?: unknown } };
    } catch {
      continue;
    }
    const opts = parsed?.compilerOptions;
    if (opts === undefined || typeof opts !== "object" || opts === null) continue;
    const cfgDir = normDir(posix.dirname(file));
    const hasBase = typeof opts.baseUrl === "string" && opts.baseUrl.trim() !== "";
    const baseDir = hasBase ? normDir(posix.join(cfgDir, opts.baseUrl as string)) : cfgDir;
    if (hasBase) baseUrlSet.add(baseDir);

    if (opts.paths !== undefined && typeof opts.paths === "object" && opts.paths !== null && !Array.isArray(opts.paths)) {
      for (const [pattern, rawTargets] of Object.entries(opts.paths as Record<string, unknown>)) {
        if (!Array.isArray(rawTargets)) continue;
        const targets = rawTargets.filter((t): t is string => typeof t === "string" && t.trim() !== "");
        if (targets.length === 0) continue;
        if (pattern.endsWith("/*")) {
          const prefix = pattern.slice(0, -1);
          let set = prefixMap.get(prefix);
          if (set === undefined) {
            set = new Set();
            prefixMap.set(prefix, set);
          }
          for (const t of targets) {
            const rawDir = t.endsWith("/*") ? t.slice(0, -1) : t.replace(/\*$/, "");
            const fromBase = normDir(posix.join(baseDir, rawDir));
            set.add(fromBase === "" ? "" : `${fromBase}/`);
            if (baseDir !== cfgDir) {
              const fromCfg = normDir(posix.join(cfgDir, rawDir));
              set.add(fromCfg === "" ? "" : `${fromCfg}/`);
            }
          }
        } else if (!pattern.includes("*")) {
          let set = exact.get(pattern);
          if (set === undefined) {
            set = new Set();
            exact.set(pattern, set);
          }
          for (const t of targets) {
            const norm = normDir(posix.join(baseDir, t));
            set.add(canonicalFile(norm) ?? stripExtAndIndex(norm));
          }
        }
      }
    }
  }

  const prefixes = [...prefixMap.entries()]
    .map(([prefix, dirs]) => ({ prefix, targetDirs: [...dirs] }))
    .sort((x, y) => y.prefix.length - x.prefix.length || x.prefix.localeCompare(y.prefix));
  return {
    prefixes,
    exact: new Map([...exact.entries()].map(([k, v]) => [k, [...v]])),
    baseUrls: [...baseUrlSet],
  };
}

export interface MineOptions {
  /** Canonical tracked project modules per migration language tag (generalized across all language plugins). */
  trackedByLang?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Real tracked file path per canonical module per migration language tag. */
  trackedFilesByLang?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** Top-level internal root prefixes per migration language tag. */
  internalRootsByLang?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Legacy / convenience fields kept for callers and unit tests. */
  trackedTs?: ReadonlySet<string>;
  trackedTsFiles?: ReadonlyMap<string, string>;
  trackedPy?: ReadonlySet<string>;
  internalTsRoots?: ReadonlySet<string>;
  internalPyRoots?: ReadonlySet<string>;
  /** Path aliases and baseUrls from tracked tsconfig files, for resolving `~/...`, `scenes/...`, `lib/...` liveness. */
  tsAliases?: TsAliasMap;
  /** First path segments of tracked files under configured `baseUrl` roots (e.g. `scenes`, `lib`). */
  baseUrlRoots?: ReadonlySet<string>;
}

interface ResolvedSpec {
  internal: boolean;
  canonical?: string;
  targetFile?: string;
}

function trackedFor(language: string, options: MineOptions): ReadonlySet<string> | undefined {
  const generic = options.trackedByLang?.get(language);
  if (generic !== undefined) return generic;
  if (language === "ts") return options.trackedTs;
  if (language === "py") return options.trackedPy;
  return undefined;
}

function trackedFilesFor(language: string, options: MineOptions): ReadonlyMap<string, string> | undefined {
  const generic = options.trackedFilesByLang?.get(language);
  if (generic !== undefined) return generic;
  if (language === "ts") return options.trackedTsFiles;
  return undefined;
}

function internalRootsFor(language: string, options: MineOptions): ReadonlySet<string> | undefined {
  const generic = options.internalRootsByLang?.get(language);
  if (generic !== undefined) return generic;
  if (language === "ts") return options.internalTsRoots;
  if (language === "py") return options.internalPyRoots;
  return undefined;
}

function resolveTsSpec(mod: string, options: MineOptions): ResolvedSpec {
  const tracked = trackedFor("ts", options);
  const files = trackedFilesFor("ts", options);
  if (tracked?.has(mod) === true) {
    const tf = files?.get(mod);
    return { internal: true, canonical: mod, ...(tf === undefined ? {} : { targetFile: tf }) };
  }
  const aliases = options.tsAliases;
  if (aliases !== undefined) {
    const exactTargets = aliases.exact.get(mod);
    if (exactTargets !== undefined) {
      for (const cand of exactTargets) {
        if (tracked?.has(cand) === true) {
          const tf = files?.get(cand);
          return { internal: true, canonical: cand, ...(tf === undefined ? {} : { targetFile: tf }) };
        }
      }
      return { internal: true };
    }
    for (const rule of aliases.prefixes) {
      if (!mod.startsWith(rule.prefix)) continue;
      const tail = mod.slice(rule.prefix.length);
      for (const dir of rule.targetDirs) {
        const joined = normDir(`${dir}${tail}`);
        const cand = canonicalFile(joined) ?? stripExtAndIndex(joined);
        if (tracked?.has(cand) === true) {
          const tf = files?.get(cand);
          return { internal: true, canonical: cand, ...(tf === undefined ? {} : { targetFile: tf }) };
        }
      }
      return { internal: true };
    }
    if (!mod.startsWith("node:") && !mod.startsWith("@") && mod.includes("/")) {
      for (const base of aliases.baseUrls) {
        const joined = normDir(base === "" ? mod : `${base}/${mod}`);
        const cand = canonicalFile(joined) ?? stripExtAndIndex(joined);
        if (tracked?.has(cand) === true) {
          const tf = files?.get(cand);
          return { internal: true, canonical: cand, ...(tf === undefined ? {} : { targetFile: tf }) };
        }
      }
    }
  }
  const first = mod.split("/")[0] ?? "";
  if (first !== "" && !mod.startsWith("node:") && !mod.startsWith("@") && mod.includes("/")) {
    if ((internalRootsFor("ts", options)?.has(first) ?? false) || (options.baseUrlRoots?.has(first) ?? false)) {
      return { internal: true };
    }
  }
  return { internal: false };
}

interface ReplacementBucket {
  from: string;
  to: string;
  language: string;
  sameSymbol: boolean;
  files: Set<string>;
  commits: string[];
  commitSet: Set<string>;
}

function firstSegment(mod: string): string {
  return mod.split(/[./:]|::/)[0] ?? "";
}

function isInternalSpec(mod: string, language: string, options: MineOptions): boolean {
  if (language === "ts") return resolveTsSpec(mod, options).internal;
  const tracked = trackedFor(language, options);
  if (tracked?.has(mod) === true) return true;
  const first = firstSegment(mod);
  return first !== "" && (internalRootsFor(language, options)?.has(first) ?? false);
}

function isLiveSpec(mod: string, language: string, options: MineOptions): boolean {
  if (language === "ts") {
    if (trackedFor("ts", options) === undefined) return true;
    const res = resolveTsSpec(mod, options);
    if (res.canonical !== undefined) return true;
    return !res.internal;
  }
  const tracked = trackedFor(language, options);
  if (tracked === undefined) return true;
  if (tracked.has(mod)) return true;
  const first = firstSegment(mod);
  return !(internalRootsFor(language, options)?.has(first) ?? false);
}

/**
 * Mine scoped, directional migration arrows from chronological commit import diffs
 * (oldest first). Pure over `commits` and `options`, so unit tests and replay
 * benchmarks can run without touching git.
 */
export function mineMigrations(commits: readonly CommitImportDiff[], options: MineOptions = {}): MigrationArrow[] {
  const buckets = new Map<string, ReplacementBucket>();
  const additions = new Map<string, number>();
  const removals = new Map<string, number>();

  const bump = (map: Map<string, number>, key: string): void => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };

  const record = (from: string, to: string, language: string, file: string, sha: string, sameSymbol: boolean): void => {
    if (from === to) return;
    const key = `${language}\u0000${from}\u0000${to}`;
    let b = buckets.get(key);
    if (b === undefined) {
      b = { from, to, language, sameSymbol, files: new Set(), commits: [], commitSet: new Set() };
      buckets.set(key, b);
    }
    b.files.add(file);
    if (!b.commitSet.has(sha)) {
      b.commitSet.add(sha);
      b.commits.push(sha);
    }
  };

  for (const commit of commits) {
    for (const fd of commit.files) {
      for (const a of fd.added) bump(additions, `${fd.language}\u0000${a}`);
      for (const r of fd.removed) bump(removals, `${fd.language}\u0000${r}`);
      if (fd.isNew || fd.removed.size === 0 || fd.added.size === 0) continue;

      const matchedRem = new Set<string>();
      const matchedAdd = new Set<string>();
      for (const a of fd.added) {
        for (const r of fd.removed) {
          if (isSameLogicalSymbol(r, a)) {
            record(r, a, fd.language, fd.file, commit.sha, true);
            matchedRem.add(r);
            matchedAdd.add(a);
          }
        }
      }

      const uRem = [...fd.removed].filter((x) => !matchedRem.has(x));
      const uAdd = [...fd.added].filter((x) => !matchedAdd.has(x));
      if (uRem.length >= 1 && uRem.length <= SURGICAL_MAX_UNMATCHED && uAdd.length >= 1 && uAdd.length <= SURGICAL_MAX_UNMATCHED) {
        for (const r of uRem) {
          for (const a of uAdd) record(r, a, fd.language, fd.file, commit.sha, false);
        }
      }
    }
  }

  const out: MigrationArrow[] = [];
  for (const b of buckets.values()) {
    const rev = buckets.get(`${b.language}\u0000${b.to}\u0000${b.from}`);
    const revFiles = rev?.files.size ?? 0;
    const directionality = b.files.size / (b.files.size + revFiles);
    if (directionality < MIN_DIRECTIONALITY) continue;

    const [fromMod] = splitImport(b.from);
    const [toMod] = splitImport(b.to);
    const fromInternal = isInternalSpec(fromMod, b.language, options);
    const toInternal = isInternalSpec(toMod, b.language, options);
    const netDelta = (additions.get(`${b.language}\u0000${b.from}`) ?? 0) - (removals.get(`${b.language}\u0000${b.from}`) ?? 0);

    if (b.sameSymbol) {
      const minFiles = !fromInternal && toInternal ? EXTERNAL_WRAP_MIN_FILES : SAME_SYMBOL_MIN_FILES;
      if (b.files.size < minFiles) continue;
    } else {
      if (b.files.size < GENERAL_MIN_FILES || b.commits.length < GENERAL_MIN_COMMITS) continue;
      if (netDelta >= 0) continue;
    }

    const liveTarget = isLiveSpec(toMod, b.language, options);
    if (!liveTarget) continue;
    const liveSource = isLiveSpec(fromMod, b.language, options);
    const targetFile = b.language === "ts" ? resolveTsSpec(toMod, options).targetFile : trackedFilesFor(b.language, options)?.get(toMod);

    out.push({
      from: b.from,
      to: b.to,
      language: b.language,
      sameSymbol: b.sameSymbol,
      files: b.files.size,
      commits: [...b.commits].reverse(),
      directionality: Math.round(directionality * 100) / 100,
      netDelta,
      scope: lcaFolder([...b.files]),
      liveSource,
      liveTarget,
      ...(targetFile === undefined ? {} : { targetFile }),
    });
  }

  return out.sort(
    (x, y) =>
      Number(y.liveSource) - Number(x.liveSource) ||
      Number(y.sameSymbol) - Number(x.sameSymbol) ||
      y.files - x.files ||
      y.commits.length - x.commits.length ||
      x.from.localeCompare(y.from)
  );
}

/** Parse a single-stream `git log --unified=0 --format=COHERENCE_COMMIT %H` output into CommitImportDiffs. */
export function parseGitMigrationLog(logText: string, isIgnored: (file: string) => boolean = () => false): CommitImportDiff[] {
  const commits: CommitImportDiff[] = [];
  let current: CommitImportDiff | undefined;
  let file: string | undefined;
  let isNew = false;
  let minus: string[] = [];
  let plus: string[] = [];

  const flush = (): void => {
    if (current === undefined || file === undefined) return;
    if (!isMigrationProdFile(file) || isIgnored(file)) return;
    const found = adviceSyntaxForFile(file);
    if (found === undefined) return;
    const language = found.syntax.migrationLanguage;
    const remAll = extractImports(file, minus.join("\n"));
    const addAll = extractImports(file, plus.join("\n"));
    const removed = new Set([...remAll].filter((x) => !addAll.has(x)));
    const added = new Set([...addAll].filter((x) => !remAll.has(x)));
    if (removed.size > 0 || added.size > 0) current.files.push({ file, language, isNew, removed, added });
  };

  for (const line of logText.split("\n")) {
    if (line.startsWith("COHERENCE_COMMIT ")) {
      flush();
      file = undefined;
      isNew = false;
      minus = [];
      plus = [];
      current = { sha: line.slice("COHERENCE_COMMIT ".length, "COHERENCE_COMMIT ".length + 7), files: [] };
      commits.push(current);
    } else if (line.startsWith("diff --git ")) {
      flush();
      file = undefined;
      isNew = false;
      minus = [];
      plus = [];
    } else if (line.startsWith("new file mode")) {
      isNew = true;
    } else if (line.startsWith("+++ b/")) {
      file = line.slice(6);
    } else if (file !== undefined) {
      if (line.startsWith("-") && !line.startsWith("---")) minus.push(line.slice(1));
      else if (line.startsWith("+") && !line.startsWith("+++")) plus.push(line.slice(1));
    }
  }
  flush();
  return commits;
}

/** Build canonical tracked-module sets, resolved file maps, top-level internal roots, and tsconfig alias roots from tracked paths at `rev`. */
export function trackedModulesOf(paths: readonly string[], tsAliases?: TsAliasMap): MineOptions {
  const trackedByLang = new Map<string, Set<string>>();
  const trackedFilesByLang = new Map<string, Map<string, string>>();
  const internalRootsByLang = new Map<string, Set<string>>();
  const baseUrlRoots = new Set<string>();
  const bases = tsAliases?.baseUrls ?? [];

  for (const p of paths) {
    const found = adviceSyntaxForFile(p);
    if (found === undefined) continue;
    const tag = found.syntax.migrationLanguage;
    const canon = found.syntax.canonicalFile(p);
    if (canon === "") continue;

    let tracked = trackedByLang.get(tag);
    if (tracked === undefined) {
      tracked = new Set();
      trackedByLang.set(tag, tracked);
    }
    tracked.add(canon);

    let files = trackedFilesByLang.get(tag);
    if (files === undefined) {
      files = new Map();
      trackedFilesByLang.set(tag, files);
    }
    const prev = files.get(canon);
    if (prev === undefined || (isIndexFile(prev) && !isIndexFile(p))) {
      files.set(canon, p);
    }

    const first = firstSegment(canon);
    if (first !== "") {
      let roots = internalRootsByLang.get(tag);
      if (roots === undefined) {
        roots = new Set();
        internalRootsByLang.set(tag, roots);
      }
      roots.add(first);
    }

    if (tag === "ts") {
      for (const base of bases) {
        const prefix = base === "" ? "" : `${base}/`;
        if (prefix === "" || canon.startsWith(prefix)) {
          const under = prefix === "" ? canon : canon.slice(prefix.length);
          const seg = under.split("/")[0];
          if (seg !== undefined && seg !== "" && under.includes("/")) baseUrlRoots.add(seg);
        }
      }
    }
  }

  return {
    trackedByLang,
    trackedFilesByLang,
    internalRootsByLang,
    trackedTs: trackedByLang.get("ts") ?? new Set(),
    trackedTsFiles: trackedFilesByLang.get("ts") ?? new Map(),
    trackedPy: trackedByLang.get("py") ?? new Set(),
    internalTsRoots: internalRootsByLang.get("ts") ?? new Set(),
    internalPyRoots: internalRootsByLang.get("py") ?? new Set(),
    ...(tsAliases === undefined ? {} : { tsAliases }),
    ...(baseUrlRoots.size === 0 ? {} : { baseUrlRoots }),
  };
}

export interface MigrationRead {
  arrows: MigrationArrow[];
  /** Present when the git log stream hit its diff-line bound or could not run: never silently reported as zero arrows. */
  note?: string;
}

/**
 * Read scoped migration arrows from git history at `rev` (never the working tree).
 * Streams `git log` newest first line by line, bounded by `maxCommits` and `maxLines`
 * at a commit's start so no commit is half read and memory stays small regardless of repo size.
 */
const MIGRATION_RECORDS_SHAPE = "migration-records-2";

type MigrationFile = [file: string, language: string, isNew: 0 | 1, removed: string[], added: string[]];
type MigrationRow = [sha: string, lines: number, files: MigrationFile[]];

interface KeptMigrations {
  top: string;
  rows: MigrationRow[];
  tail: number | undefined;
}

function readKeptMigrations(path: string): KeptMigrations | undefined {
  try {
    const parsed = JSON.parse(gunzipSync(readFileSync(path)).toString("utf8")) as Partial<KeptMigrations>;
    if (typeof parsed.top !== "string" || !Array.isArray(parsed.rows)) return undefined;
    return { top: parsed.top, rows: parsed.rows, tail: typeof parsed.tail === "number" ? parsed.tail : undefined };
  } catch {
    return undefined;
  }
}

function writeKeptMigrations(path: string, kept: KeptMigrations): void {
  try {
    writeAtomically(path, gzipSync(JSON.stringify(kept), { level: 1 }));
  } catch {
    return;
  }
}

function isFirstParentAncestor(root: string, commit: string, ancestor: string, maxCommits: number): boolean {
  const listed = gitText(root, ["rev-list", "--first-parent", `--max-count=${maxCommits + 1}`, "--end-of-options", commit]);
  return listed !== undefined && listed.split("\n").includes(ancestor);
}

export async function readMigrations(
  root: string,
  rev: string,
  trackedPaths: readonly string[],
  options: { maxCommits?: number; maxLines?: number; isIgnored?: (file: string) => boolean; subpath?: string; tsconfigs?: ReadonlyMap<string, string> } = {}
): Promise<MigrationRead> {
  const pathspecs = migrationPathspecs();
  if (pathspecs.length === 0) return { arrows: [] };
  const maxCommits = options.maxCommits ?? DEFAULT_MIGRATION_COMMITS;
  const maxLines = options.maxLines ?? DEFAULT_MIGRATION_LINES;
  const isIgnored = options.isIgnored ?? (() => false);
  const subpath = options.subpath;
  const paths = subpath === undefined || subpath === "" || subpath === "." ? pathspecs : pathspecs.map((pat) => `:(glob)${subpath.replace(/\/+$/, "")}/**/${pat}`);
  const dir = sharedDir(root);
  const commit = gitText(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
  const key = JSON.stringify({
    paths,
    maxCommits,
    maxLines,
    writer: storeVersion(root, MIGRATION_RECORDS_SHAPE, ["readings/mirrors/migrations.ts", ...mirrorsRuleFiles(root)]),
    rules: languageFileRules(),
    logShape: logShapeOf(root),
  });
  const cachePath = dir === undefined ? undefined : join(dir, `migrations.${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json.gz`);
  const stored = cachePath === undefined || commit === undefined ? undefined : readKeptMigrations(cachePath);
  const kept = stored !== undefined && commit !== undefined && (stored.top === commit || isFirstParentAncestor(root, commit, stored.top, maxCommits)) ? stored : undefined;
  const logRange = kept === undefined ? (commit ?? rev) : kept.top === commit ? undefined : `${kept.top}..${commit}`;
  const fresh = logRange === undefined ? undefined : gitLog(root, ["-m", "--first-parent", "-p", "-n", String(maxCommits + 1), "--unified=0", "--no-renames", "--no-color", "--format=COHERENCE_COMMIT %H", "--end-of-options", logRange, "--", ...paths]);
  let spawnFailed = false;
  const rows: MigrationRow[] = [];
  let tail: number | undefined;
  let commitsTaken = 0;
  let linesRead = 0;
  const stopBefore = (lines: number): "commits" | "lines" | undefined => (commitsTaken >= maxCommits ? "commits" : linesRead >= maxLines || lines > maxLines ? "lines" : undefined);
  let stop: "commits" | "lines" | undefined;

  let current: MigrationRow | undefined;
  let file: string | undefined;
  let keepFile = false;
  let isNew = false;
  let minus: string[] = [];
  let plus: string[] = [];

  const flush = (): void => {
    if (current === undefined || file === undefined || !keepFile) return;
    const found = adviceSyntaxForFile(file);
    if (found === undefined) return;
    const remAll = extractImports(file, minus.join("\n"));
    const addAll = extractImports(file, plus.join("\n"));
    const removed = [...remAll].filter((x) => !addAll.has(x));
    const added = [...addAll].filter((x) => !remAll.has(x));
    if (removed.length > 0 || added.length > 0) current[2].push([file, found.syntax.migrationLanguage, isNew ? 1 : 0, removed, added]);
  };
  const startFile = (): void => {
    flush();
    file = undefined;
    keepFile = false;
    isNew = false;
    minus = [];
    plus = [];
  };

  if (fresh !== undefined) {
    try {
      for await (const line of fresh.lines) {
        if (line.startsWith("COHERENCE_COMMIT ")) {
          startFile();
          stop = stopBefore(0);
          if (stop !== undefined) {
            tail = 0;
            break;
          }
          current = [line.slice("COHERENCE_COMMIT ".length, "COHERENCE_COMMIT ".length + 7), 0, []];
          rows.push(current);
          commitsTaken++;
          continue;
        }
        if (line.startsWith("diff --git ")) {
          startFile();
          continue;
        }
        if (line.startsWith("new file mode")) {
          isNew = true;
          continue;
        }
        if (line.startsWith("+++ b/")) {
          file = line.slice(6);
          keepFile = isMigrationProdFile(file);
          continue;
        }
        if (file === undefined || current === undefined) continue;
        const isRemoved = line.startsWith("-") && !line.startsWith("---");
        const isAdded = line.startsWith("+") && !line.startsWith("+++");
        if (!isRemoved && !isAdded) continue;
        linesRead++;
        current[1]++;
        if (current[1] > maxLines) {
          rows.pop();
          commitsTaken--;
          tail = current[1];
          current = undefined;
          stop = "lines";
          break;
        }
        if (keepFile) (isRemoved ? minus : plus).push(line.slice(1));
      }
    } catch {
      spawnFailed = true;
    }
    flush();
  }
  const ended = fresh?.ended() ?? { code: 0 };
  if (ended.error !== undefined) spawnFailed = true;
  const taken: MigrationRow[] = [...rows];
  if (kept !== undefined && stop === undefined && !spawnFailed && ended.code === 0) {
    for (const row of kept.rows) {
      stop = stopBefore(row[1]);
      if (stop !== undefined) break;
      commitsTaken++;
      linesRead += row[1];
      taken.push(row);
    }
    if (stop === undefined && kept.tail !== undefined) stop = stopBefore(kept.tail) ?? "lines";
  }
  const combinedTail = tail ?? (stop !== undefined ? kept?.tail ?? 0 : undefined);
  if (dir !== undefined && cachePath !== undefined && commit !== undefined) {
    const now = new Date();
    if (fresh !== undefined && !fresh.isFailed()) writeKeptMigrations(cachePath, { top: commit, rows: taken, tail: combinedTail });
    if (fresh === undefined) touch(cachePath, now);
    sweep(dir, "migrations", now.getTime());
  }
  const lineTruncated = stop === "lines";
  const commits: CommitImportDiff[] = taken.map(([sha, , files]) => ({ sha, files: files.filter(([path]) => !isIgnored(path)).map(([path, language, created, removed, added]) => ({ file: path, language, isNew: created === 1, removed: new Set(removed), added: new Set(added) })) }));
  if (spawnFailed && commits.length === 0) {
    return { arrows: [], note: `git log unavailable at ${rev}; migration arrows skipped` };
  }
  commits.reverse();
  const aliases = options.tsconfigs === undefined ? undefined : tsAliasesOf(options.tsconfigs);
  const arrows = mineMigrations(commits, trackedModulesOf(trackedPaths, aliases));
  const note = lineTruncated ? `git log hit ${maxLines.toLocaleString("en-US")} diff-line bound after ${commits.length} commits; older history left out` : undefined;
  return note === undefined ? { arrows } : { arrows, note };
}

/**
 * Select the strongest live-source arrows for write-time advice: at most one
 * target per (language, from, scope) so PreToolUse stays crisp and deterministic.
 * Same-symbol migrations always beat weaker non-same-symbol swaps regardless of file count.
 */
export function adviceMigrationsOf(arrows: readonly MigrationArrow[]): MigrationArrow[] {
  const best = new Map<string, MigrationArrow>();
  for (const a of arrows) {
    if (!a.liveSource || !a.liveTarget) continue;
    const key = `${a.language}\u0000${a.from}\u0000${a.scope}`;
    const prev = best.get(key);
    if (
      prev === undefined ||
      Number(a.sameSymbol) > Number(prev.sameSymbol) ||
      (a.sameSymbol === prev.sameSymbol && a.files > prev.files)
    ) {
      best.set(key, a);
    }
  }
  return [...best.values()];
}

const DEFAULT_REMAINING_SAMPLE = 8;

/** Substring needle a file must contain before we scan its imports for `from`. */
function migrationNeedle(from: string): string {
  const [mod, sym] = splitImport(from);
  if (sym !== "" && sym !== "default" && sym !== "*") return sym;
  const base = posix.basename(mod);
  return base !== "" ? base : mod;
}

/**
 * Count remaining production callers still importing each live migration arrow's `from`
 * inside `arrow.scope` at the current revision. Skips files that are themselves `from`
 * or `to` (e.g. a wrapper module encapsulating a raw stdlib import). Pure over `texts`.
 */
export function annotateMigrationProgress(
  arrows: readonly MigrationArrow[],
  texts: ReadonlyMap<string, string>,
  options: { isIgnored?: (file: string) => boolean; sampleLimit?: number } = {},
): MigrationArrow[] {
  if (arrows.length === 0) return [];
  const sampleLimit = options.sampleLimit ?? DEFAULT_REMAINING_SAMPLE;
  const isIgnored = options.isIgnored ?? (() => false);

  const liveIndices: number[] = [];
  const byLangFrom = new Map<string, number[]>();
  const needlesByLang = new Map<string, Set<string>>();
  const scopesByLang = new Map<string, Set<string>>();
  const fromMods = new Map<number, string>();
  const toModsByLangFrom = new Map<string, Set<string>>();

  for (let i = 0; i < arrows.length; i++) {
    const a = arrows[i]!;
    if (!a.liveSource) continue;
    liveIndices.push(i);
    const key = `${a.language}\u0000${a.from}`;
    byLangFrom.set(key, [...(byLangFrom.get(key) ?? []), i]);
    let needles = needlesByLang.get(a.language);
    if (needles === undefined) {
      needles = new Set();
      needlesByLang.set(a.language, needles);
    }
    needles.add(migrationNeedle(a.from));
    let scopes = scopesByLang.get(a.language);
    if (scopes === undefined) {
      scopes = new Set();
      scopesByLang.set(a.language, scopes);
    }
    scopes.add(a.scope);
    fromMods.set(i, splitImport(a.from)[0]);
    let tMods = toModsByLangFrom.get(key);
    if (tMods === undefined) {
      tMods = new Set();
      toModsByLangFrom.set(key, tMods);
    }
    tMods.add(splitImport(a.to)[0]);
  }
  if (liveIndices.length === 0) return [...arrows];

  // Resolve each live arrow's `from` module file in `texts` so we only treat `from` as a local
  // facade for same-folder siblings when `from`'s actual source text imports or re-exports `to`.
  const fileByLangMod = new Map<string, string>();
  const neededFromMods = new Set<string>();
  for (const idx of liveIndices) neededFromMods.add(`${arrows[idx]!.language}\u0000${fromMods.get(idx)!}`);
  for (const file of texts.keys()) {
    const found = adviceSyntaxForFile(file);
    if (found === undefined) continue;
    const key = `${found.syntax.migrationLanguage}\u0000${found.syntax.canonicalFile(file)}`;
    if (neededFromMods.has(key) && !fileByLangMod.has(key)) fileByLangMod.set(key, file);
  }
  const delegatesByIndex = new Map<number, boolean>();
  for (const idx of liveIndices) {
    const a = arrows[idx]!;
    const fromMod = fromMods.get(idx)!;
    const [toMod] = splitImport(a.to);
    const fromFile = fileByLangMod.get(`${a.language}\u0000${fromMod}`);
    const fromText = fromFile === undefined ? undefined : texts.get(fromFile);
    delegatesByIndex.set(idx, fromFile !== undefined && fromText !== undefined && fileDelegatesToTarget(fromFile, fromText, toMod));
  }

  const remainingByIndex = new Map<number, string[]>();
  for (const idx of liveIndices) remainingByIndex.set(idx, []);

  for (const [file, text] of texts) {
    if (!isMigrationProdFile(file) || isIgnored(file)) continue;
    const found = adviceSyntaxForFile(file);
    if (found === undefined) continue;
    const lang = found.syntax.migrationLanguage;
    const scopes = scopesByLang.get(lang);
    if (scopes === undefined) continue;
    let inAnyScope = false;
    for (const s of scopes) {
      if (inScope(file, s)) {
        inAnyScope = true;
        break;
      }
    }
    if (!inAnyScope) continue;
    const needles = needlesByLang.get(lang)!;
    let hasNeedle = false;
    for (const n of needles) {
      if (text.includes(n)) {
        hasNeedle = true;
        break;
      }
    }
    if (!hasNeedle) continue;
    const imps = extractImports(file, text);
    if (imps.size === 0) continue;
    const selfMod = found.syntax.canonicalFile(file);
    for (const imp of imps) {
      const langFrom = `${lang}\u0000${imp}`;
      const idxs = byLangFrom.get(langFrom);
      if (idxs === undefined) continue;
      const tMods = toModsByLangFrom.get(langFrom);
      for (const idx of idxs) {
        const a = arrows[idx]!;
        if (!inScope(file, a.scope)) continue;
        const fromMod = fromMods.get(idx)!;
        const [toMod] = splitImport(a.to);
        if (selfMod === fromMod || tMods?.has(selfMod) === true) continue;
        if (isSameFolderFacadeCaller(selfMod, fromMod, toMod, a.scope, delegatesByIndex.get(idx) === true)) continue;
        remainingByIndex.get(idx)!.push(file);
      }
    }
  }

  return arrows.map((a, idx) => {
    const rem = remainingByIndex.get(idx);
    if (rem === undefined) return a;
    rem.sort();
    return {
      ...a,
      remaining: rem.length,
      ...(rem.length === 0 ? {} : { remainingFiles: rem.slice(0, sampleLimit) }),
    };
  });
}

function deeperScope(a: string, b: string): string | undefined {
  if (a === b) return a;
  if (a === "" || b.startsWith(`${a}/`)) return b;
  if (b === "" || a.startsWith(`${b}/`)) return a;
  return undefined;
}

/**
 * Detect stacked or competing active migrations: two or more unfinished (`remaining > 0`)
 * live arrows whose scopes overlap and share a pivot — either a chain (`A ==> B` while
 * `B ==> C` is already active) or a fork (`A ==> B` and `A ==> C` both active at once).
 */
export function detectStackedMigrations(arrows: readonly MigrationArrow[]): StackedMigration[] {
  const active = arrows.filter((a) => a.liveSource && a.liveTarget && (a.remaining ?? 0) > 0);
  if (active.length < 2) return [];
  const out: StackedMigration[] = [];
  const seen = new Set<string>();

  // 1. Chains: A ==> B and B ==> C overlapping in scope.
  for (const first of active) {
    for (const second of active) {
      if (first === second || first.language !== second.language) continue;
      if (first.to !== second.from || first.from === second.to) continue;
      const scope = deeperScope(first.scope, second.scope);
      if (scope === undefined) continue;
      const key = `chain\u0000${first.language}\u0000${first.from}\u0000${first.to}\u0000${second.to}\u0000${scope}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        kind: "chain",
        pivot: first.to,
        language: first.language,
        scope,
        arrows: [
          { from: first.from, to: first.to, files: first.files, remaining: first.remaining! },
          { from: second.from, to: second.to, files: second.files, remaining: second.remaining! },
        ],
      });
    }
  }

  // 2. Forks: A ==> B and A ==> C (distinct targets) overlapping in scope.
  const byFrom = new Map<string, MigrationArrow[]>();
  for (const a of active) {
    const key = `${a.language}\u0000${a.from}`;
    byFrom.set(key, [...(byFrom.get(key) ?? []), a]);
  }
  for (const group of byFrom.values()) {
    if (group.length < 2) continue;
    // Cluster pairs with distinct targets and overlapping scope.
    const targets = new Map<string, MigrationArrow>();
    for (const a of group) {
      const prev = targets.get(a.to);
      if (prev === undefined || a.files > prev.files) targets.set(a.to, a);
    }
    const distinct = [...targets.values()];
    if (distinct.length < 2) continue;
    // Check if at least one pair overlaps in scope; report overlapping clusters.
    const overlapping = distinct.filter((a) => distinct.some((b) => b !== a && deeperScope(a.scope, b.scope) !== undefined));
    if (overlapping.length < 2) continue;
    // Pick deepest common scope among the first overlapping pair (or shortest shared prefix).
    let scope = overlapping[0]!.scope;
    for (const a of overlapping.slice(1)) {
      const deeper = deeperScope(scope, a.scope);
      if (deeper !== undefined) scope = deeper;
    }
    const sorted = [...overlapping].sort((a, b) => b.files - a.files || a.to.localeCompare(b.to));
    const key = `fork\u0000${sorted[0]!.language}\u0000${sorted[0]!.from}\u0000${sorted.map((a) => a.to).join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind: "fork",
      pivot: sorted[0]!.from,
      language: sorted[0]!.language,
      scope,
      arrows: sorted.map((a) => ({ from: a.from, to: a.to, files: a.files, remaining: a.remaining! })),
    });
  }

  return out.sort(
    (a, b) =>
      (a.kind === b.kind ? 0 : a.kind === "chain" ? -1 : 1) ||
      b.arrows.reduce((s, x) => s + x.remaining, 0) - a.arrows.reduce((s, x) => s + x.remaining, 0) ||
      a.pivot.localeCompare(b.pivot),
  );
}
