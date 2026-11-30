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
 * Rules verified across Coherence, Mnemion, PostHog (TS + Python), posthog-js
 * and posthog.com:
 *   - Multi-line TS/JS and parenthesized Python import parsing (import-scan.ts).
 *   - Same-symbol replacements (`modA::X ==> modB::X`, with `default` requiring
 *     matching module basename): >= 3 files (or >= 2 when wrapping a built-in
 *     or external package with an internal module), >= 85% directional.
 *   - Non-same-symbol swaps (`A ==> B`, surgical file diffs of <= 2 unmatched
 *     removals and <= 2 unmatched additions): >= 4 files, >= 2 commits, >= 85%
 *     directional, and netDelta(A) < 0 (total removals exceed additions).
 */

import { posix } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "../../lifecycle/work-meter.ts";
import { canonicalTsFile, extractImports, formatMigrationImport, isPyCodeFile, isSameLogicalSymbol, isTsCodeFile, lcaFolder, splitImport } from "./import-scan.ts";
import type { MigrationArrow } from "./model.ts";

export { formatMigrationImport };

/** Default first-parent history horizon: streamed and bounded so monorepos stay fast while reaching weeks of TS and Python migrations. */
export const DEFAULT_MIGRATION_COMMITS = 2500;
export const DEFAULT_MIGRATION_LINES = 1_500_000;

const MIN_DIRECTIONALITY = 0.85;
const SAME_SYMBOL_MIN_FILES = 3;
const EXTERNAL_WRAP_MIN_FILES = 2;
const GENERAL_MIN_FILES = 4;
const GENERAL_MIN_COMMITS = 2;
const SURGICAL_MAX_UNMATCHED = 1;

const TEST_OR_SKIP_PATH = /(?:^|\/)(?:tests?|__tests__|__mocks__|fixtures?|migrations?|generated|dist|node_modules)\/|(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|conftest\.py)$|\.(?:test|spec|stories|e2e|e2e-spec)\.[cm]?[jt]sx?$|(?:-fixture\.ts|\.d\.ts)$/i;

export function isMigrationProdFile(file: string): boolean {
  return (isTsCodeFile(file) || isPyCodeFile(file)) && !TEST_OR_SKIP_PATH.test(file);
}

export interface FileImportDiff {
  file: string;
  language: "ts" | "py";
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
          const prefix = pattern.slice(0, -1); // keep trailing "/"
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
          for (const t of targets) set.add(canonicalTsFile(normDir(posix.join(baseDir, t))));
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
  /** Canonical tracked project modules at the reading's revision (TS canonical paths without ext, and Python dotted module names). */
  trackedTs?: ReadonlySet<string>;
  /** Real tracked file path per canonical TS module (e.g. "src/foo" -> "src/foo/index.ts", "src/Bar" -> "src/Bar.tsx"). */
  trackedTsFiles?: ReadonlyMap<string, string>;
  trackedPy?: ReadonlySet<string>;
  /** Top-level internal folder prefixes for TS (e.g. "src", "plugins", "frontend") or Python package roots (e.g. "posthog", "products"). */
  internalTsRoots?: ReadonlySet<string>;
  internalPyRoots?: ReadonlySet<string>;
  /** Path aliases and baseUrls from tracked tsconfig files, for resolving `~/...`, `scenes/...`, `lib/...` liveness. */
  tsAliases?: TsAliasMap;
  /** First path segments of tracked TS files under configured `baseUrl` roots (e.g. `scenes`, `lib`). */
  baseUrlRoots?: ReadonlySet<string>;
}

interface ResolvedTsSpec {
  /** True when `mod` matched an explicit tsconfig alias prefix/exact rule or a baseUrl folder root. */
  internal: boolean;
  /** Canonical tracked module path if found in `trackedTs`. */
  canonical?: string;
  /** Real tracked file path if found in `trackedTsFiles`. */
  targetFile?: string;
}

function resolveTsSpec(mod: string, options: MineOptions): ResolvedTsSpec {
  const tracked = options.trackedTs;
  const files = options.trackedTsFiles;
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
        const cand = canonicalTsFile(normDir(`${dir}${tail}`));
        if (tracked?.has(cand) === true) {
          const tf = files?.get(cand);
          return { internal: true, canonical: cand, ...(tf === undefined ? {} : { targetFile: tf }) };
        }
      }
      return { internal: true };
    }
    if (!mod.startsWith("node:") && !mod.startsWith("@") && mod.includes("/")) {
      for (const base of aliases.baseUrls) {
        const cand = canonicalTsFile(normDir(base === "" ? mod : `${base}/${mod}`));
        if (tracked?.has(cand) === true) {
          const tf = files?.get(cand);
          return { internal: true, canonical: cand, ...(tf === undefined ? {} : { targetFile: tf }) };
        }
      }
    }
  }
  const first = mod.split("/")[0] ?? "";
  if (first !== "" && !mod.startsWith("node:") && !mod.startsWith("@") && mod.includes("/")) {
    if ((options.internalTsRoots?.has(first) ?? false) || (options.baseUrlRoots?.has(first) ?? false)) {
      return { internal: true };
    }
  }
  return { internal: false };
}

interface ReplacementBucket {
  from: string;
  to: string;
  language: "ts" | "py";
  sameSymbol: boolean;
  files: Set<string>;
  commits: string[];
  commitSet: Set<string>;
}

function isInternalSpec(mod: string, language: "ts" | "py", options: MineOptions): boolean {
  if (language === "ts") return resolveTsSpec(mod, options).internal;
  if (options.trackedPy?.has(mod) === true) return true;
  const first = mod.split(".")[0] ?? "";
  return first !== "" && (options.internalPyRoots?.has(first) ?? false);
}

function isLiveSpec(mod: string, language: "ts" | "py", options: MineOptions): boolean {
  if (language === "ts") {
    if (options.trackedTs === undefined) return true;
    const res = resolveTsSpec(mod, options);
    if (res.canonical !== undefined) return true;
    // External / built-in module is always live; an internal path or configured alias absent from trackedTs was deleted or moved.
    return !res.internal;
  }
  if (options.trackedPy === undefined) return true;
  if (options.trackedPy.has(mod)) return true;
  const first = mod.split(".")[0] ?? "";
  return !(options.internalPyRoots?.has(first) ?? false);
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

  const record = (from: string, to: string, language: "ts" | "py", file: string, sha: string, sameSymbol: boolean): void => {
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
      // Non-same-symbol swaps require the old source to be shrinking net across the history window.
      if (netDelta >= 0) continue;
    }

    const liveTarget = isLiveSpec(toMod, b.language, options);
    if (!liveTarget) continue;
    const liveSource = isLiveSpec(fromMod, b.language, options);
    const targetFile = b.language === "ts" ? resolveTsSpec(toMod, options).targetFile : undefined;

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
    const language: "ts" | "py" = isPyCodeFile(file) ? "py" : "ts";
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

/** Build canonical TS and Python tracked-file sets + resolved TS paths + top-level internal roots + tsconfig alias roots from tracked paths at `rev`. */
export function trackedModulesOf(paths: readonly string[], tsAliases?: TsAliasMap): MineOptions {
  const trackedTs = new Set<string>();
  const trackedTsFiles = new Map<string, string>();
  const trackedPy = new Set<string>();
  const internalTsRoots = new Set<string>();
  const internalPyRoots = new Set<string>();
  const baseUrlRoots = new Set<string>();
  const bases = tsAliases?.baseUrls ?? [];

  for (const p of paths) {
    if (isTsCodeFile(p)) {
      const canon = canonicalTsFile(p);
      trackedTs.add(canon);
      // Prefer a direct file over an index file when both share a canonical stem, otherwise keep the first seen.
      const prev = trackedTsFiles.get(canon);
      if (prev === undefined || (/\/index\.[cm]?[jt]sx?$/.test(prev) && !/\/index\.[cm]?[jt]sx?$/.test(p))) {
        trackedTsFiles.set(canon, p);
      }
      const first = canon.split("/")[0];
      if (first !== undefined && first !== "") internalTsRoots.add(first);
      for (const base of bases) {
        const prefix = base === "" ? "" : `${base}/`;
        if (prefix === "" || canon.startsWith(prefix)) {
          const under = prefix === "" ? canon : canon.slice(prefix.length);
          const seg = under.split("/")[0];
          if (seg !== undefined && seg !== "" && under.includes("/")) baseUrlRoots.add(seg);
        }
      }
    } else if (isPyCodeFile(p)) {
      const dotted = p.replace(/\/__init__\.py$/, "").replace(/\.py$/, "").replaceAll("/", ".");
      if (dotted !== "") {
        trackedPy.add(dotted);
        const first = dotted.split(".")[0];
        if (first !== undefined && first !== "") internalPyRoots.add(first);
      }
    }
  }
  return {
    trackedTs,
    trackedTsFiles,
    trackedPy,
    internalTsRoots,
    internalPyRoots,
    ...(tsAliases === undefined ? {} : { tsAliases }),
    ...(baseUrlRoots.size === 0 ? {} : { baseUrlRoots }),
  };
}

const CODE_PATHSPECS = ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.py"];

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
export async function readMigrations(
  root: string,
  rev: string,
  trackedPaths: readonly string[],
  options: { maxCommits?: number; maxLines?: number; isIgnored?: (file: string) => boolean; subpath?: string; tsconfigs?: ReadonlyMap<string, string> } = {}
): Promise<MigrationRead> {
  const maxCommits = options.maxCommits ?? DEFAULT_MIGRATION_COMMITS;
  const maxLines = options.maxLines ?? DEFAULT_MIGRATION_LINES;
  const isIgnored = options.isIgnored ?? (() => false);
  const args = ["log", "-m", "--first-parent", "-p", "-n", String(maxCommits + 1), "--unified=0", "--no-renames", "--no-color", "--format=COHERENCE_COMMIT %H", rev, "--"];
  if (options.subpath !== undefined && options.subpath !== "" && options.subpath !== ".") {
    const clean = options.subpath.replace(/\/+$/, "");
    for (const pat of CODE_PATHSPECS) args.push(`:(glob)${clean}/**/${pat}`);
  } else {
    args.push(...CODE_PATHSPECS);
  }

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return { arrows: [], note: `git log unavailable at ${rev}; migration arrows skipped` };
  }
  let spawnFailed = false;
  child.on("error", () => {
    spawnFailed = true;
  });

  const commits: CommitImportDiff[] = [];
  let current: CommitImportDiff | undefined;
  let file: string | undefined;
  let keepFile = false;
  let isNew = false;
  let minus: string[] = [];
  let plus: string[] = [];
  let diffLines = 0;
  let commitLines = 0;
  let lineTruncated = false;

  const flush = (): void => {
    if (current === undefined || file === undefined || !keepFile) return;
    const language: "ts" | "py" = isPyCodeFile(file) ? "py" : "ts";
    const remAll = extractImports(file, minus.join("\n"));
    const addAll = extractImports(file, plus.join("\n"));
    const removed = new Set([...remAll].filter((x) => !addAll.has(x)));
    const added = new Set([...addAll].filter((x) => !remAll.has(x)));
    if (removed.size > 0 || added.size > 0) current.files.push({ file, language, isNew, removed, added });
  };

  const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (line.startsWith("COHERENCE_COMMIT ")) {
        flush();
        file = undefined;
        keepFile = false;
        isNew = false;
        minus = [];
        plus = [];
        // Check bounds at a commit's start so no commit is kept half read.
        if (commits.length >= maxCommits) break;
        if (diffLines >= maxLines) {
          lineTruncated = true;
          break;
        }
        current = { sha: line.slice("COHERENCE_COMMIT ".length, "COHERENCE_COMMIT ".length + 7), files: [] };
        commits.push(current);
        commitLines = 0;
      } else if (line.startsWith("diff --git ")) {
        flush();
        file = undefined;
        keepFile = false;
        isNew = false;
        minus = [];
        plus = [];
      } else if (line.startsWith("new file mode")) {
        isNew = true;
      } else if (line.startsWith("+++ b/")) {
        file = line.slice(6);
        keepFile = isMigrationProdFile(file) && !isIgnored(file);
      } else if (file !== undefined) {
        if ((line.startsWith("-") && !line.startsWith("---")) || (line.startsWith("+") && !line.startsWith("+++"))) {
          diffLines++;
          commitLines++;
          // If a single giant commit alone exceeds maxLines, discard it mid-stream so memory stays bounded.
          if (commitLines > maxLines) {
            commits.pop();
            current = undefined;
            lineTruncated = true;
            break;
          }
          if (keepFile) {
            if (line.startsWith("-")) minus.push(line.slice(1));
            else plus.push(line.slice(1));
          }
        }
      }
    }
  } catch {
    spawnFailed = true;
  } finally {
    rl.close();
    child.kill();
  }

  flush();
  if (spawnFailed && commits.length === 0) {
    return { arrows: [], note: `git log unavailable at ${rev}; migration arrows skipped` };
  }
  // Streamed newest-first so early termination keeps the latest history; mineMigrations expects oldest-first.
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
