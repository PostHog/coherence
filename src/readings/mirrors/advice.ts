/**
 * Write-time advice: what a tool is about to write, looked up against the
 * advice index the last mirror reading kept, so a copy of a fact the project
 * already names is told its home before it lands, never after the count rose.
 *
 * The full reading never runs here. A hook reads the kept index once per
 * process (and again only when the file changed) and looks the incoming text
 * up: its quoted strings in a map of named constants, its string lists in a
 * map of named lists that are used as sets, its regular expressions and
 * chains of string tests against named rules that share a word with them,
 * and a JSON.parse cast to a named type against the parsers of that type. No
 * parser, no compiler: plain text, a few milliseconds.
 *
 * It speaks only where it is sure, and once:
 *   - named constants, named lists (plus exact-copy unnamed inline array/Set
 *     lists already repeated in 2+ production files of the same package),
 *     declared derivation universes (exported string unions, string enums,
 *     registry object keys, and on-demand local folder files/subfolders),
 *     named rules, parsers of a type a named function already parses, and
 *     scoped git-mined migration arrows; never a bare scalar literal with
 *     no named home, never prose or a UI string (anything with a space in it),
 *     never a value another party owns, a generated file, a migration, an
 *     example app, a file the config's restatements key names, or a test;
 *   - never for content that already imports the home, nor in the home's own
 *     file, nor in a file the reading already knows as a copy;
 *   - one message per family per session, and nothing more on a family once
 *     the session declined it: a `differs on purpose` comment, or a second
 *     write after it was told;
 *   - silent when no index is kept or it cannot be read.
 * It adds context and never blocks or denies, on any host.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileStemOf } from "../../journal/session-token.ts";
import { globPattern } from "../../enforcement/config.ts";
import { canonicalPyFile, canonicalTsFile, extractImports, formatMigrationImport, hasRelativeTsImport, inScope, isPyCodeFile, isTsCodeFile, splitImport } from "./import-scan.ts";
import { BUILD_CONFIG, type MigrationArrow } from "./model.ts";
import { equalsChainsIn, exactRegexKey, regexWords, setKey } from "./predicates.ts";

export const ADVICE_DIR = join(".coherence", "mirrors");
const INDEX_FILE = "advice.json";
const SESSIONS_DIR = "advised";
export const ADVICE_VERSION = 2;

/** One named home the index keeps. */
export interface Home {
  name: string;
  file: string;
  line: number;
  exported: boolean;
}

export type AdviceRule = Home &
  ({ kind: "regex"; pattern: string; flags: string } | { kind: "set"; members: string[] }) & {
    copies: string[];
  };

export type AdviceUniverseKind = "union" | "enum" | "keys";

/** A declared derivation source (exported string union, string enum, or registry object's keys) that a runtime hand list would duplicate. */
export interface AdviceUniverse {
  kind: AdviceUniverseKind;
  name: string;
  file: string;
  line: number;
  members: string[];
  /** Direct type-only project imports of `file` (for `keys` universes), so an upstream source file is never flagged against a downstream `Record<SourceType, ...>`. */
  typeDeps?: string[];
}

export interface AdviceIndex {
  version: number;
  commit: string;
  at: string;
  /** Whether the project writes an import's extension (`./a.ts`) or leaves it off (`./a`). */
  importExtension: boolean;
  /** Folders whose files are tests by the project's rule: files the advice never speaks in. */
  testFolders: string[];
  /** The example apps' folders as regular expressions: files the advice never speaks in. The config's own entries are the tuning's, read at the hook. */
  quiet: string[];
  constants: (Home & { value: string; copies: string[] })[];
  /** `ordered`: an array (not a Set), whose order a copy must keep to be the same list. `unnamed`: an inline array/Set already repeated verbatim in 2+ production files of the same package with no named site yet; `copyLines` maps each file in `copies` to its line number. */
  lists: (Home & { members: string[]; copies: string[]; ordered?: boolean; unnamed?: true; copyLines?: Record<string, number> })[];
  rules: AdviceRule[];
  parsers: (Home & { type: string; fields: string[]; copies: string[] })[];
  /** Scoped git-mined migration arrows whose source is still importable: PreToolUse warns when a write resurrects `from`. */
  migrations?: MigrationArrow[];
  /** Declared derivation sources (exported string unions, string enums, and registry object keys) so first-time hand lists are steered to derive instead of enumerating. */
  universes?: AdviceUniverse[];
  /** A test that already holds a copy equal across a boundary: the precedent a file that cannot import is pointed to. */
  precedent?: string;
  /** For each home's file, the project files it imports, directly or not: a file among them importing the home back would make a cycle. */
  reaches?: Record<string, string[]>;
  /** Each project file's own imports of project files, types left out: what importing a home brings into the file that imports it. */
  importsOf?: Record<string, string[]>;
  /** The files a package's bin or scripts run directly: a script that runs when imported, so never a home to import from. */
  runs?: string[];
  /** The project's programs, each by the files it starts from: a package's mains, bins, exports and scripts; a build config's entries; a worker's main. */
  programs?: string[][];
  /** The modules that are mostly facts by their text (constants and types, no class, a function at most): where a fact copied from a module of code belongs. */
  factLike?: string[];
  /** The modules that hold facts and nothing else (imports, types, constants bound to literals): where a moved fact belongs. */
  factModules?: string[];
  /** The folders holding a package.json of their own below the root: a home in another package is not one this file can import by a relative path. */
  packageDirs?: string[];
}

function indexPath(root: string): string {
  return join(root, ADVICE_DIR, INDEX_FILE);
}

/** Keep the index for the hooks. */
export function recordAdviceIndex(root: string, index: AdviceIndex): void {
  const path = indexPath(root);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(index));
  renameSync(temporary, path);
}

/** The kept index, read once per process and again only when its file changed; undefined when none is kept, it cannot be read, or it is of another version. */
const LOADED = new Map<string, { mtime: number; index: Loaded | undefined }>();

interface Loaded {
  index: AdviceIndex;
  byValue: Map<string, AdviceIndex["constants"][number]>;
  byMember: Map<string, AdviceIndex["lists"][number][]>;
  byRegex: Map<string, Extract<AdviceRule, { kind: "regex" }>[]>;
  bySet: Map<string, Extract<AdviceRule, { kind: "set" }>[]>;
  byType: Map<string, AdviceIndex["parsers"][number][]>;
  byMigration: Map<string, MigrationArrow[]>;
  byUniverseMember: Map<string, AdviceUniverse[]>;
  quiet: RegExp[];
  /** The project root the index was loaded from, for on-demand local folder checks. */
  root?: string;
  /** The project's tuning, read from its config at the hook: none when it has no restatements key. */
  tuning?: AdviceTuning;
}

export function loadAdvice(root: string): Loaded | undefined {
  const path = indexPath(root);
  let mtime: number;
  try {
    mtime = statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
  const kept = LOADED.get(root);
  if (kept !== undefined && kept.mtime === mtime) return kept.index;
  let loaded: Loaded | undefined;
  try {
    const index = JSON.parse(readFileSync(path, "utf8")) as AdviceIndex;
    loaded = index.version !== ADVICE_VERSION ? undefined : loadedOf(index, root);
  } catch {
    loaded = undefined;
  }
  LOADED.set(root, { mtime, index: loaded });
  return loaded;
}

function loadedOf(index: AdviceIndex, root?: string): Loaded {
  const byMember = new Map<string, AdviceIndex["lists"][number][]>();
  for (const l of index.lists) for (const m of l.members) byMember.set(m, [...(byMember.get(m) ?? []), l]);
  const byRegex = new Map<string, Extract<AdviceRule, { kind: "regex" }>[]>();
  const bySet = new Map<string, Extract<AdviceRule, { kind: "set" }>[]>();
  for (const r of index.rules) {
    if (r.kind === "regex") {
      const key = exactRegexKey(r.pattern, r.flags);
      byRegex.set(key, [...(byRegex.get(key) ?? []), r]);
    } else {
      const key = setKey(r.members);
      bySet.set(key, [...(bySet.get(key) ?? []), r]);
    }
  }
  const byType = new Map<string, AdviceIndex["parsers"][number][]>();
  for (const p of index.parsers) byType.set(p.type, [...(byType.get(p.type) ?? []), p]);
  const byMigration = new Map<string, MigrationArrow[]>();
  for (const m of index.migrations ?? []) {
    const key = `${m.language}\u0000${m.from}`;
    byMigration.set(key, [...(byMigration.get(key) ?? []), m]);
  }
  const byUniverseMember = new Map<string, AdviceUniverse[]>();
  for (const u of index.universes ?? []) for (const m of u.members) byUniverseMember.set(m, [...(byUniverseMember.get(m) ?? []), u]);
  return {
    index,
    byValue: new Map(index.constants.map((c) => [c.value, c])),
    byMember,
    byRegex,
    bySet,
    byType,
    byMigration,
    byUniverseMember,
    quiet: index.quiet.map((q) => new RegExp(q)),
    ...(root === undefined ? {} : { root }),
  };
}

/* ------------------------------------------------------------- the tuning */

/**
 * A project's tuning of the advice, from its config's restatements key: what
 * the count already leaves out (`data` and `scripts` files, `values`) the
 * advice leaves out too, and the key's `advice` entry adds what only the
 * advice needs: `quiet` globs of files it neither speaks in nor points to,
 * `values` patterns of values it never names, and `off`, classes it never
 * speaks for. An entry silences what it names and nothing else.
 */
export interface AdviceTuning {
  files: readonly { key: string; entry: string; test: (file: string) => boolean }[];
  /** A list is named when every member is (both `restatements.values` and `restatements.advice.values`). */
  values: readonly { key: string; entry: string; test: (value: string) => boolean }[];
  /** Patterns from `restatements.advice.values` alone: silences migration arrows without letting count-level `restatements.values` mute them. */
  adviceValues: readonly { key: string; entry: string; test: (value: string) => boolean }[];
  off: readonly AdviceClass[];
}

export const ADVICE_CLASSES: readonly AdviceClass[] = ["constant", "list", "rule", "parser", "migration", "universe"];
export const ADVICE_TUNING_KEYS = ["quiet", "values", "off"] as const;
const NO_TUNING: AdviceTuning = { files: [], values: [], adviceValues: [], off: [] };

/** A glob from the root, or a path without one: a folder holds everything under it, a file is itself. */
export function pathEntry(entry: string): (file: string) => boolean {
  const path = entry.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!/[*?[]/.test(path)) return (file) => file === path || file.startsWith(`${path}/`);
  const re = globPattern(path);
  return (file) => re.test(file);
}

/** The restatements key read as the advice's tuning, or a message naming what is wrong with it; the count's own keys are checked where the reading reads them. */
export function tuningOf(config: Record<string, unknown>): AdviceTuning | string {
  const raw = config["restatements"];
  if (raw === undefined) return NO_TUNING;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "restatements is an object";
  const record = raw as Record<string, unknown>;
  const strings = (v: unknown, what: string): string[] | string => (v === undefined ? [] : Array.isArray(v) && v.every((x): x is string => typeof x === "string" && x !== "") ? v : `${what} is a list of strings`);
  const pattern = (entry: string, what: string): RegExp | string => {
    try {
      return new RegExp(entry);
    } catch (error) {
      return `${what} ${JSON.stringify(entry)} is not a regular expression (${(error as Error).message})`;
    }
  };
  const files: AdviceTuning["files"][number][] = [];
  const values: AdviceTuning["values"][number][] = [];
  for (const key of ["data", "scripts"] as const) {
    const list = strings(record[key], `restatements.${key}`);
    if (typeof list === "string") return list;
    for (const entry of list) files.push({ key: `restatements.${key}`, entry, test: pathEntry(entry) });
  }
  const own = strings(record["values"], "restatements.values");
  if (typeof own === "string") return own;
  for (const entry of own) {
    const re = pattern(entry, "restatements.values");
    if (typeof re === "string") return re;
    values.push({ key: "restatements.values", entry, test: (v) => re.test(v) });
  }
  const advice = record["advice"];
  if (advice === undefined) return { files, values, adviceValues: [], off: [] };
  if (typeof advice !== "object" || advice === null || Array.isArray(advice)) return `restatements.advice is an object of ${ADVICE_TUNING_KEYS.join(", ")}`;
  const a = advice as Record<string, unknown>;
  const unknown = Object.keys(a).filter((k) => !(ADVICE_TUNING_KEYS as readonly string[]).includes(k));
  if (unknown.length > 0) return `restatements.advice has no key ${unknown.join(", ")}; it takes ${ADVICE_TUNING_KEYS.join(", ")}`;
  const quiet = strings(a["quiet"], "restatements.advice.quiet");
  if (typeof quiet === "string") return quiet;
  for (const entry of quiet) files.push({ key: "restatements.advice.quiet", entry, test: pathEntry(entry) });
  const patterns = strings(a["values"], "restatements.advice.values");
  if (typeof patterns === "string") return patterns;
  const adviceValues: AdviceTuning["adviceValues"][number][] = [];
  for (const entry of patterns) {
    const re = pattern(entry, "restatements.advice.values");
    if (typeof re === "string") return re;
    const compiled = { key: "restatements.advice.values", entry, test: (v: string) => re.test(v) };
    values.push(compiled);
    adviceValues.push(compiled);
  }
  const off = strings(a["off"], "restatements.advice.off");
  if (typeof off === "string") return off;
  const bad = off.filter((c) => !(ADVICE_CLASSES as readonly string[]).includes(c));
  if (bad.length > 0) return `restatements.advice.off has no class ${bad.join(", ")}; it takes ${ADVICE_CLASSES.join(", ")}`;
  return { files, values, adviceValues, off: off as AdviceClass[] };
}

const TUNED = new Map<string, { mtime: number; tuning: AdviceTuning | string }>();

/** The tuning the project's config holds now, read from the working tree at the hook, so an entry the owner confirms counts from the next write; cached by the file's time. */
export function tuningAt(root: string): AdviceTuning | string {
  const path = join(root, "coherence.config.json");
  let mtime: number;
  try {
    mtime = statSync(path).mtimeMs;
  } catch {
    return NO_TUNING;
  }
  const kept = TUNED.get(root);
  if (kept !== undefined && kept.mtime === mtime) return kept.tuning;
  let tuning: AdviceTuning | string;
  try {
    tuning = tuningOf(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
  } catch (error) {
    tuning = `coherence.config.json does not parse (${(error as Error).message})`;
  }
  TUNED.set(root, { mtime, tuning });
  return tuning;
}

/** A value the tuning names, alone or as every member of a list. */
function tunedValues(tuning: AdviceTuning | undefined, values: readonly string[]): boolean {
  return tuning !== undefined && values.length > 0 && values.every((v) => tuning.values.some((t) => t.test(v)));
}

/** A retired import matched by `restatements.advice.values` alone (never count-level `restatements.values`). */
function tunedMigrationValues(tuning: AdviceTuning | undefined, values: readonly string[]): boolean {
  return tuning !== undefined && values.length > 0 && values.every((v) => tuning.adviceValues.some((t) => t.test(v)));
}

/** Whether the project's current config already silences a recorded decline (so confirmed entries stop being re-proposed). */
function alreadySilenced(d: Decline, tuning: AdviceTuning): boolean {
  if (tuning.off.includes(d.cls)) return true;
  if (tuning.files.some((f) => f.test(d.file))) return true;
  if (d.cls === "migration") return tunedMigrationValues(tuning, d.values);
  if (d.cls === "constant" || d.cls === "list") return tunedValues(tuning, d.values);
  return false;
}

/** One message a session declined, kept so the stop and query mirrors can propose the entry that would have silenced it. */
export interface Decline {
  cls: AdviceClass;
  /** The file the declined copy was written in. */
  file: string;
  home: Home;
  values: string[];
  /** How the session declined it: a differs-on-purpose comment, or the copy written again after it was told. */
  how: "on purpose" | "again";
}

/** A config entry the owner may confirm, and why it is proposed. */
export interface TuningProposal {
  key: "restatements.advice.values" | "restatements.advice.quiet" | "restatements.advice.off";
  entry: string;
  why: string;
}

const escapeValue = (v: string): string => v.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * The config entry that would have silenced each declined message, and why:
 * the declined value itself for a constant or a list, the retired import for
 * a migration, the written file for a rule or a parser, and a class off only when three or more of its messages
 * were declined. A proposal is for the owner to confirm; nothing here writes
 * the config.
 */
export function tuningProposals(declines: readonly Decline[], current?: AdviceTuning): TuningProposal[] {
  const active = current === undefined ? declines : declines.filter((d) => !alreadySilenced(d, current));
  const out: TuningProposal[] = [];
  const byClass = new Map<AdviceClass, Set<string>>();
  const add = (p: TuningProposal, cls?: AdviceClass): void => {
    const same = out.find((o) => o.key === p.key && o.entry === p.entry);
    if (same === undefined) out.push(p);
    if (cls !== undefined) {
      let set = byClass.get(cls);
      if (set === undefined) {
        set = new Set();
        byClass.set(cls, set);
      }
      set.add(`${p.key}\u0000${p.entry}`);
    }
  };
  for (const d of active) {
    const told = `\`${d.home.name}\` in ${d.home.file}:${d.home.line}`;
    const how = d.how === "on purpose" ? `${d.file} says it differs on purpose from ${told}` : `${d.file} wrote it again after being told it is ${told}`;
    if (d.cls === "migration" && d.values.length > 0) {
      const mHow = d.how === "on purpose" ? `${d.file} says it differs on purpose` : `${d.file} imported it again after being told it was migrated to \`${d.home.name}\``;
      add({ key: "restatements.advice.values", entry: `^${escapeValue(d.values[0]!)}$`, why: `the import ${d.values[0]}: ${mHow}` }, d.cls);
    } else if ((d.cls === "constant" || d.cls === "list" || d.cls === "universe") && d.values.length > 0) {
      const entry = d.values.length === 1 ? `^${escapeValue(d.values[0]!)}$` : `^(?:${d.values.map(escapeValue).join("|")})$`;
      add({ key: "restatements.advice.values", entry, why: `${d.cls === "constant" ? JSON.stringify(d.values[0]) : "this list's members"}: ${how}` }, d.cls);
    } else add({ key: "restatements.advice.quiet", entry: d.file, why: `the ${d.cls} copy here: ${how}` }, d.cls);
  }
  // Propose turning a class off only when three or more distinct active entries in that class were declined.
  for (const cls of ADVICE_CLASSES) {
    const n = byClass.get(cls)?.size ?? 0;
    if (n >= 3) add({ key: "restatements.advice.off", entry: cls, why: `${n} ${cls} messages were declined` });
  }
  return out;
}

/** The proposals said in words: each entry, the key it joins and why, to put to the owner and never to write unasked. */
export function tuningText(proposals: readonly TuningProposal[]): string {
  if (proposals.length === 0) return "";
  const lines = proposals.slice(0, 8).map((p) => `${p.key} ${JSON.stringify(p.entry)} (${p.why})`);
  return `Tuning: declined advice; the coherence.config.json entries that would have silenced it, to propose to the owner and write only once confirmed: ${lines.join("; ")}${proposals.length > 8 ? "; and more" : ""}.`;
}

/** Every session's declines the project keeps, newest file last: what query mirrors proposes from. */
export function keptDeclines(root: string): Decline[] {
  const dir = join(root, ADVICE_DIR, SESSIONS_DIR);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json") && !n.endsWith(".overlay.json"));
  } catch {
    return [];
  }
  return names.sort().flatMap((n) => {
    try {
      return Object.values((JSON.parse(readFileSync(join(dir, n), "utf8")) as SessionAdvice).declines ?? {});
    } catch {
      return [];
    }
  });
}

/* ------------------------------------------------------------ the overlay */

/** The homes a session wrote since its index was kept, by the file that defines them: what the kept index cannot know yet. */
type Overlay = Record<string, Pick<AdviceIndex, "constants" | "lists" | "rules" | "parsers">>;

function overlayPath(root: string, session: string): string {
  return join(root, ADVICE_DIR, SESSIONS_DIR, `${fileStemOf(session)}.overlay.json`);
}

function readOverlay(root: string, session: string): Overlay {
  try {
    return JSON.parse(readFileSync(overlayPath(root, session), "utf8")) as Overlay;
  } catch {
    return {};
  }
}

const TOP_CONSTANT = /^(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(["'])((?:\\.|(?!\3)[^\\\n])*)\3\s*(?:as const\s*)?;?\s*$/;
const TOP_LIST = /^(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:new Set(?:<[^>]*>)?\(\s*)?\[([^\]]*)\]/;
const TOP_REGEX = /^(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/([dgimsuy]*)\s*;?\s*$/;
const TOP_FUNCTION = /^(export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/;

/**
 * The homes a written file defines at its top level, read from its text
 * alone as the hook has it: a constant bound to a string with no space, a
 * list of three or more strings the file exports or asks for membership, a
 * regular expression with a word of its own, and a function that parses
 * JSON into a named type checking two or more fields. The same strict
 * classes the kept index holds; a test, a generated file or a quiet file
 * defines none.
 */
export function homesIn(loaded: Loaded, file: string, text: string): Overlay[string] {
  const out: Overlay[string] = { constants: [], lists: [], rules: [], parsers: [] };
  if (quietFile(loaded, file, text)) return out;
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const c = TOP_CONSTANT.exec(line);
    if (c !== null && c[4]!.length >= 6 && !/\s/.test(c[4]!) && /[A-Za-z]/.test(c[4]!)) out.constants.push({ value: c[4]!, name: c[2]!, file, line: i + 1, exported: c[1] !== undefined, copies: [] });
    const l = TOP_LIST.exec(line);
    if (l !== null) {
      const members = [...l[3]!.matchAll(QUOTED)].map((m) => m[2]!).filter((m) => m.length >= 2);
      const unique = [...new Set(members)];
      const used = l[1] !== undefined || [".has(", ".includes(", ".indexOf(", ".some(", ".every("].some((m) => text.includes(`${l[2]!}${m}`));
      if (unique.length >= 3 && used) out.lists.push({ members, name: l[2]!, file, line: i + 1, exported: l[1] !== undefined, copies: [] });
      if (unique.length >= 2 && used) out.rules.push({ kind: "set", members: unique, name: l[2]!, file, line: i + 1, exported: l[1] !== undefined, copies: [] });
    }
    const r = TOP_REGEX.exec(line);
    if (r !== null) {
      const atoms = regexWords(r[3]!);
      if (atoms.some((a) => a.length >= 3)) out.rules.push({ kind: "regex", pattern: r[3]!, flags: r[4]!, name: r[2]!, file, line: i + 1, exported: r[1] !== undefined, copies: [] });
    }
    const f = TOP_FUNCTION.exec(line);
    if (f !== null) {
      const end = lines.findIndex((x, k) => k > i && /^}/.test(x));
      const body = lines.slice(i, end < 0 ? lines.length : end + 1).join("\n");
      const type = /\bas\s+(?:Partial<\s*)?([A-Z][\w$]*)/.exec(body)?.[1];
      const fields = [...new Set([...body.matchAll(/typeof\s+[\w$]+\.([\w$]+)/g)].map((m) => m[1]!))];
      if (body.includes("JSON.parse") && type !== undefined && fields.length >= 2) out.parsers.push({ type, fields, name: f[2]!, file, line: i + 1, exported: f[1] !== undefined, copies: [] });
    }
  });
  return out;
}

/** Fold what these writes define into the session's overlay, each file's homes replacing what that file defined before; silent and a no-op when the kept index is cold. */
export function foldWrites(root: string, session: string | undefined, files: readonly { file: string; text: string }[]): void {
  const loaded = loadAdvice(root);
  if (loaded === undefined || session === undefined || files.length === 0) return;
  const overlay = readOverlay(root, session);
  let changed = false;
  for (const { file, text } of files) {
    const homes = homesIn(loaded, file, text);
    const empty = homes.constants.length + homes.lists.length + homes.rules.length + homes.parsers.length === 0;
    if (empty && overlay[file] === undefined) continue;
    if (empty) delete overlay[file];
    else overlay[file] = homes;
    changed = true;
  }
  // A file a writing tool wrote was looked at before it was written: the shell re-check leaves it alone until it changes again.
  const state = readSessionAdvice(root, session);
  for (const { file } of files) {
    try {
      state.seen = { ...state.seen, [file]: statSync(join(root, file)).mtimeMs };
    } catch {
      continue;
    }
  }
  keepSessionAdvice(root, session, state);
  if (!changed) return;
  const path = overlayPath(root, session);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(overlay));
}

/** The kept index with the session's overlay folded in, a home the kept index has winning over the session's own; the kept one alone when the session wrote none. */
export function withOverlay(root: string, session: string | undefined, loaded: Loaded): Loaded {
  if (session === undefined) return loaded;
  const overlay = readOverlay(root, session);
  const files = Object.keys(overlay);
  if (files.length === 0) return loaded;
  const kept = new Set(loaded.index.constants.map((c) => c.value));
  const index: AdviceIndex = {
    ...loaded.index,
    constants: [...loaded.index.constants, ...files.flatMap((f) => overlay[f]!.constants.filter((c) => !kept.has(c.value)))],
    lists: [...loaded.index.lists, ...files.flatMap((f) => overlay[f]!.lists)],
    rules: [...loaded.index.rules, ...files.flatMap((f) => overlay[f]!.rules)],
    parsers: [...loaded.index.parsers, ...files.flatMap((f) => overlay[f]!.parsers)],
  };
  return loadedOf(index, loaded.root);
}

/* ------------------------------------------------------------- the lookup */

export type AdviceClass = "constant" | "list" | "rule" | "parser" | "migration" | "universe";

export interface Advice {
  /** The family: one class and one home, the unit a session is told once. */
  family: string;
  cls: AdviceClass;
  home: Home;
  /** The value the copy restates: a constant's, a list's members; none for a rule or a parser. */
  values: string[];
  text: string;
  /** The write binds the home's own name: a move as often as a copy, which the write alone cannot tell, so it is said at the stop, and only if the home still defines the name. */
  second?: true;
}

/** Whether a text binds a name at its top level, as a constant, a function or a class: read as words, never a pattern built from the name. */
export function definesName(text: string, name: string): boolean {
  return definedNames(text).has(name);
}

/** The names a text binds at its top level, read once. */
function definedNames(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split("\n")) {
    if (!/^(?:export\s+)?(?:default\s+)?(?:const|let|var|function|class|async)\b/.test(line)) continue;
    const words = line.replace(/^export\s+(?:default\s+)?/, "").match(/[\w$]+/g) ?? [];
    const at = ["const", "let", "var", "function", "class"].includes(words[0] ?? "") ? 1 : words[0] === "async" && words[1] === "function" ? 2 : -1;
    if (at > 0 && words[at] !== undefined) out.add(words[at]);
  }
  return out;
}

const GENERATED_NAME = /(?:\.gen|(?:^|[/._-])generated)\.[^/.]+$/;
const GENERATED_HEAD = /@generated|auto-?generated|do not (?:edit|modify)|automatically generated|(?:is|was|has been) generated|generated (?:by|using|with|from) /i;
const MIGRATION = /(?:^|\/)migrations?\/(?:.*\/)?(?:\d{3,}|V\d+[._])[^/]*$/;
const TEST_NAME = /\.(?:test|spec|e2e|e2e-spec)\.[a-z]+$/;
const PY_TEST_NAME = /^(?:test_.*\.py|.*_test\.py|conftest\.py)$/;
const CODE = /\.[cm]?[jt]sx?$/;

/** Whether the advice stays silent for a file, whatever it holds: a test, a generated file, a migration, or one the index says to leave quiet (the config's data and scripts, an example app). */
export function quietFile(loaded: Loaded, file: string, text: string, allowPython = false): boolean {
  const isPy = isPyCodeFile(file);
  if ((!CODE.test(file) || file.endsWith(".d.ts")) && !(allowPython && isPy)) return true;
  const parts = file.split("/");
  const base = parts[parts.length - 1] ?? "";
  if (TEST_NAME.test(base) || (isPy && PY_TEST_NAME.test(base)) || /fixture/.test(file) || parts.some((p) => loaded.index.testFolders.includes(p) || p === "tests")) return true;
  // Stories, fixtures and mocks hold made-up data the way tests do.
  if (/\.(?:stories|mocks?)\.[^/.]+$/.test(file) || parts.some((p) => p === "__fixtures__" || p === "__mocks__" || p === "mocks" || p === "mock")) return true;
  if (GENERATED_NAME.test(file) || MIGRATION.test(file) || BUILD_CONFIG.test(file)) return true;
  const commentLead = isPy ? /^\s*#/ : /^\s*(?:\/\/|\/\*|\*)/;
  if (GENERATED_HEAD.test(text.split("\n", 12).filter((l) => commentLead.test(l)).join("\n"))) return true;
  return loaded.quiet.some((q) => q.test(file));
}

/** The import a file would write to take a name from its home. */
function importLine(loaded: Loaded, from: string, home: Home): string {
  let rel = posix.relative(posix.dirname(from), home.file);
  if (!rel.startsWith(".")) rel = `./${rel}`;
  if (!loaded.index.importExtension) rel = rel.replace(/\.[cm]?[jt]sx?$/, "");
  return `import { ${home.name} } from "${rel}"`;
}

/** Every file a start reaches through the project's own imports. */
function closureOf(edges: Record<string, string[]>, start: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...start];
  while (stack.length > 0 && seen.size < 20_000) {
    const next = stack.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(edges[next] ?? []));
  }
  return seen;
}

/**
 * The fact belongs where the copy is: the writing file is a module of facts
 * and nothing else, or the home's file already imports it, or imports from
 * its folder (a layer the home stands on, in a folder of its own). Then the
 * home should import the fact, never the reverse.
 */
function reversed(loaded: Loaded, from: string, home: Home, whole: string): string | undefined {
  const edges = loaded.index.importsOf ?? {};
  const homeImports = edges[home.file] ?? [];
  const here = posix.dirname(from);
  // A module of facts copying a module of code keeps the fact; between two modules of facts, the home keeps it.
  const factLike = new Set([...(loaded.index.factLike ?? []), ...(loaded.index.factModules ?? [])]);
  const facts = (factLike.has(from) || mostlyFacts(whole)) && !factLike.has(home.file);
  const imported = homeImports.includes(from);
  // A layer: the home's file imports from the writing file's folder, and nothing in that folder imports from the home's.
  const there = posix.dirname(home.file);
  // (A file the advice leaves quiet, a seed or a script the config names, says nothing of the folder's layer.)
  const layer = here !== there && homeImports.some((m) => posix.dirname(m) === here) && !Object.entries(edges).some(([f, to]) => posix.dirname(f) === here && !loaded.quiet.some((q) => q.test(f)) && to.some((m) => posix.dirname(m) === there));
  if (!facts && !imported && !layer) return undefined;
  const why = facts ? `${from} is a module of facts` : imported ? `${home.file} already imports ${from}` : `${home.file} already imports from ${here}`;
  return `Keep it here: ${why}, so name it here, export it, and have ${home.file} import it in place of its own \`${home.name}\`.`;
}

/**
 * Importing the home would bring into a program that reaches the writing
 * file something that program does not reach today, beyond modules of facts
 * and nothing else: a web bundle taking a worker's module, a shared layer
 * taking an entity's. Then the advice is a move, to a module of facts both
 * files already import, else one the home imports, else a new leaf module
 * beside the home. Within what the programs already reach, or when none
 * reaches the writing file, it is an import.
 */
function joinsPrograms(loaded: Loaded, from: string, home: Home): string | undefined {
  const edges = loaded.index.importsOf;
  const starts = loaded.index.programs ?? [];
  if (edges === undefined || starts.length === 0) return undefined;
  const factModules = new Set(loaded.index.factModules ?? []);
  // What the import brings: the home's file and all it imports, the modules of facts and the leaves (modules importing nothing of the project) aside.
  const factLike = new Set(loaded.index.factLike ?? []);
  const brought = [...closureOf(edges, [home.file])].filter((m) => !factModules.has(m) && !factLike.has(m) && (edges[m] ?? []).length > 0);
  if (brought.length === 0) return undefined;
  // A file no program reaches yet, a new one, belongs to the programs that reach its folder's other files.
  const here = posix.dirname(from);
  const known = Object.keys(edges).includes(from) || Object.values(edges).some((to) => to.includes(from));
  const reaches = (reach: Set<string>): boolean => reach.has(from) || (!known && [...reach].some((f) => posix.dirname(f) === here));
  const joined = starts.map((files) => ({ e: files[0]!, reach: closureOf(edges, files) })).filter((p) => reaches(p.reach) && brought.some((m) => !p.reach.has(m)));
  if (joined.length === 0) return undefined;
  const mine = new Set(edges[from] ?? []);
  const homeImports = edges[home.file] ?? [];
  const target = homeImports.find((m) => mine.has(m) && factModules.has(m)) ?? homeImports.filter((m) => factModules.has(m)).sort((x, y) => x.localeCompare(y))[0];
  const where = target === undefined ? `a new module beside ${home.file} that imports nothing` : `${target}, a module of facts ${mine.has(target) ? "both files already import" : `${home.file} imports`}`;
  const program = joined[0]!.e;
  const missing = brought.filter((m) => !joined[0]!.reach.has(m)).sort().slice(0, 2).join(", ");
  return `Importing it from ${home.file} would bring into ${program}'s program, which reaches ${known ? from : `${here}`}, what it does not reach today (${missing}): move \`${home.name}\` to ${where}, and import it in both.`;
}

/**
 * Whether a module's text is mostly facts: of its top-level declarations,
 * two or more are constants bound to literals (or types), with no class and
 * one function at most, a type guard beside its list, say.
 */
export function mostlyFacts(text: string): boolean {
  if (factsOf.text === text) return factsOf.value;
  const value = factsIn(text);
  factsOf.text = text;
  factsOf.value = value;
  return value;
}

/** The last text mostlyFacts read, and its answer: one write asks it once per message. */
const factsOf = { text: "\u0000", value: false };

function factsIn(text: string): boolean {
  let facts = 0;
  let code = 0;
  for (const line of text.split("\n")) {
    const decl = line.replace(/^export\s+(?:default\s+)?/, "");
    if (/^(?:type|interface|enum)\s/.test(decl)) facts++;
    else if (/^(?:async\s+)?(?:function|class)\b/.test(decl)) code++;
    else if (/^(?:const|let|var)\s+[\w$]+\s*(?::[^=]+)?=\s*/.test(decl)) {
      const value = decl.replace(/^(?:const|let|var)\s+[\w$]+\s*(?::[^=]+)?=\s*/, "");
      if (/^(?:["'`\[{\/\d-]|new (?:Set|Map)\b|true\b|false\b|Object\.freeze\()/.test(value) && !/=>/.test(value)) facts++;
      else code++;
    }
  }
  return facts >= 2 && code <= 1 && !/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\b/m.test(text);
}

/** A plugin, a bench or a mod is built and loaded on its own: across one, either way, a copy is held by a test rather than imported. */
const APART = new Set(["plugins", "bench", "mods"]);

/** The steps to reuse a home, in order: keep it where the copy is when the home stands on the copy; core holds what a mod copies; a cycle or a joined program is a move; else export it there first when it is private, then import it, and across a part of the project that cannot import it, hold the copy by a test. */
function reuse(loaded: Loaded, from: string, home: Home, whole = ""): string {
  const top = (f: string): string => f.split("/")[0] ?? "";
  // Core never imports from a mod, a bench or a plugin: core holds the fact, and the other copy is held equal by a test.
  if (APART.has(top(home.file)) && !APART.has(top(from))) return `Keep it in the core: name it in ${from}, and hold ${home.file}'s \`${home.name}\` equal to it by a test${loaded.index.precedent === undefined ? "" : `, as ${loaded.index.precedent} does`}.`;
  // A mod, a bench or a plugin copying the core's fact never asks the core to import from it: its copy is held by a test.
  const back = APART.has(top(from)) && top(from) !== top(home.file) ? undefined : reversed(loaded, from, home, whole);
  if (back !== undefined) return back;
  // The home's file reaches this one: importing back would make a cycle, so the value belongs in a module both can import.
  if (loaded.index.reaches?.[home.file]?.includes(from) === true) return `${home.file} imports ${from}, so importing back would make a cycle: move \`${home.name}\` to a module both can import, and import it in both.`;
  const move = joinsPrograms(loaded, from, home);
  if (move !== undefined) return move;
  const across = top(from) !== top(home.file) && (APART.has(top(from)) || APART.has(top(home.file)));
  const steps = `${home.exported ? "" : `export it there as \`${home.name}\` first, then `}${importLine(loaded, from, home)}`;
  if (!across) return `Reuse it: ${steps}.`;
  return `Reuse it: ${steps}; if ${from} cannot import from ${home.file}, hold the copy equal by a test${loaded.index.precedent === undefined ? "" : `, as ${loaded.index.precedent} does`}.`;
}

const QUOTED = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
const LIST = /\[\s*((?:(["'])(?:\\.|(?!\2)[^\\\n])*\2\s*,\s*){2,}(["'])(?:\\.|(?!\3)[^\\\n])*\3\s*,?)\s*\]/g;
const REGEX_LITERAL = /(?:^|=>|[=(,:!&|?{;[]|return|\n)\s*\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/([dgimsuy]*)/g;
const GENERIC_FOLDER_WORDS = new Set(["src", "lib", "utils", "helpers", "components", "hooks", "types", "styles", "assets", "public", "dist", "build", "test", "tests", "scripts", "docs", "config", "common", "shared", "core", "api", "app", "pages", "views", "models", "services", "store", "state", "context", "constants", "index", "main", "client", "server", "web", "ui", "data", "images", "icons", "fonts", "css"]);

function sameDirOrParent(file: string, otherFile: string): boolean {
  const a = posix.dirname(file);
  const b = posix.dirname(otherFile);
  return a === b || a === posix.dirname(b) || posix.dirname(a) === b;
}

interface LocalFolderSet {
  label: "files" | "subfolders";
  members: Set<string>;
}

/** On-demand listing of sibling code files and immediate subfolders of `file`'s directory (0 bytes in advice.json, always live). */
function localFolderSets(root: string, file: string, testFolders: readonly string[]): LocalFolderSet[] {
  const dir = posix.dirname(file);
  if (dir === "." || dir === "") return [];
  let entries;
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  const subdirs: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "dist" || e.name === "build") continue;
    if (e.isDirectory()) {
      if (!testFolders.includes(e.name)) subdirs.push(e.name);
    } else if (e.isFile()) {
      if (CODE.test(e.name) && !e.name.endsWith(".d.ts") && !TEST_NAME.test(e.name) && !GENERATED_NAME.test(e.name)) files.push(e.name);
    }
  }
  const out: LocalFolderSet[] = [];
  if (files.length >= 3 && files.length <= 40) {
    out.push({ label: "files", members: new Set(files) });
    const stems = [...new Set(files.map((f) => f.replace(CODE, "")).filter((s) => s !== "index" && s !== "types" && s !== "utils"))];
    if (stems.length >= 3 && stems.length <= 40 && stems.filter((s) => !GENERIC_FOLDER_WORDS.has(s.toLowerCase())).length >= Math.ceil(stems.length * 0.6)) {
      out.push({ label: "files", members: new Set(stems) });
    }
  }
  if (subdirs.length >= 3 && subdirs.length <= 40 && subdirs.filter((s) => !GENERIC_FOLDER_WORDS.has(s.toLowerCase())).length >= Math.ceil(subdirs.length * 0.6)) {
    out.push({ label: "subfolders", members: new Set(subdirs) });
  }
  return out;
}

function formatUniverseAdvice(loaded: Loaded, file: string, u: AdviceUniverse, writtenSize: number, missing?: string): string {
  const top = (f: string): string => f.split("/")[0] ?? "";
  const across = top(file) !== top(u.file) && (APART.has(top(file)) || APART.has(top(u.file)));
  const imp = importLine(loaded, file, { name: u.name, file: u.file, line: u.line, exported: true });
  const missNote = missing === undefined ? "" : ` (missing ${JSON.stringify(missing)})`;
  if (u.kind === "union") {
    const match = missing === undefined ? `these match \`type ${u.name}\` in ${u.file}:${u.line}.` : `these match ${writtenSize} of ${u.members.length} members of \`type ${u.name}\` in ${u.file}:${u.line}${missNote}.`;
    return `Hand list: ${match} Export a \`const\` tuple (\`as const\`) there, derive \`type ${u.name} = (typeof …)[number]\`, and import it instead of keeping a hand list.`;
  }
  if (u.kind === "enum") {
    const match = missing === undefined ? `these match \`enum ${u.name}\` in ${u.file}:${u.line}.` : `these match ${writtenSize} of ${u.members.length} members of \`enum ${u.name}\` in ${u.file}:${u.line}${missNote}.`;
    const how = across ? `Hold it equal by a test or derive from \`Object.values(${u.name})\` instead of keeping a hand list.` : `Reuse it: ${imp}, then derive with \`Object.values(${u.name})\` instead of keeping a hand list.`;
    return `Hand list: ${match} ${how}`;
  }
  const match = missing === undefined ? `these match the keys of \`${u.name}\` in ${u.file}:${u.line}.` : `these match ${writtenSize} of ${u.members.length} keys of \`${u.name}\` in ${u.file}:${u.line}${missNote}.`;
  const how = across ? `Hold it equal by a test or derive from \`Object.keys(${u.name})\` instead of keeping a hand list.` : `Reuse it: ${imp}, then derive with \`Object.keys(${u.name})\` instead of keeping a hand list.`;
  return `Hand list: ${match} ${how}`;
}

/** The advice for one write: what it copies, in the classes the advice speaks for, each family once. */
export function adviceFor(loaded: Loaded, file: string, text: string, existing = "", priorImports?: string): Advice[] {
  const allowPy = loaded.byMigration.size > 0;
  if (quietFile(loaded, file, existing === "" ? text : existing, allowPy)) return [];
  const tuning = loaded.tuning;
  if (tuning?.files.some((f) => f.test(file)) === true) return [];
  const out = new Map<string, Advice>();

  // Migration arrows: warn when a write newly introduces an import `from` that history migrated to `to` inside `scope`.
  if (loaded.byMigration.size > 0 && (isTsCodeFile(file) || isPyCodeFile(file))) {
    const lang: "ts" | "py" = isPyCodeFile(file) ? "py" : "ts";
    const incomingImports = extractImports(file, text);
    if (incomingImports.size > 0) {
      const priorText = priorImports ?? existing;
      const existingImports = priorText === "" ? new Set<string>() : extractImports(file, priorText);
      const selfMod = lang === "ts" ? canonicalTsFile(file) : canonicalPyFile(file);
      const combinedText = existing === "" ? text : `${existing}\n${text}`;
      const tsHasRelative = lang === "ts" ? hasRelativeTsImport(combinedText) : true;
      for (const imp of incomingImports) {
        // Delta-only: an existing file that already imported `from` before this edit stays quiet.
        if (existingImports.has(imp)) continue;
        for (const arrow of loaded.byMigration.get(`${lang}\u0000${imp}`) ?? []) {
          if (!inScope(file, arrow.scope)) continue;
          const [fromMod] = splitImport(arrow.from);
          const [toMod, toSym] = splitImport(arrow.to);
          if (selfMod === fromMod || selfMod === toMod) continue;
          if (incomingImports.has(arrow.to) || existingImports.has(arrow.to)) continue;
          // Self-contained TS script (no relative or alias project imports) is never asked to replace a built-in/package import with an internal helper (d-7ff83726).
          const fromExternal = fromMod.startsWith("node:") || fromMod.startsWith("@") || !fromMod.includes("/");
          const targetInternal = lang === "ts" && (arrow.targetFile !== undefined || (!toMod.startsWith("node:") && !toMod.startsWith("@") && toMod.includes("/")));
          if (fromExternal && targetInternal && !tsHasRelative) continue;
          const family = `migration:${arrow.from}:${arrow.to}`;
          // Tuned as every class is: off by class, or silenced by a `restatements.advice.values` pattern the retired import matches.
          if (out.has(family) || tuning?.off.includes("migration") === true || tunedMigrationValues(tuning, [arrow.from])) continue;
          const commits = arrow.commits.slice(0, 2).join(", ");
          const scopeNote = arrow.scope === "" ? "" : `, under ${arrow.scope}`;
          const suggestion = formatMigrationImport(arrow, file, loaded.index.importExtension);
          out.set(family, {
            family,
            cls: "migration",
            home: { name: toSym || posix.basename(toMod), file: arrow.targetFile ?? toMod, line: 0, exported: true },
            text: `Migration: \`${arrow.from}\` was migrated to \`${arrow.to}\` in ${arrow.files} files (${commits}${scopeNote}). Use: ${suggestion}.`,
            values: [arrow.from],
          });
        }
      }
    }
  }
  if (!isTsCodeFile(file)) return [...out.values()];
  // Whether an import statement binds the name: the statements' words, compared as words, never a pattern built from the name.
  // Read once a write, on first need: a lookup per candidate would scan the write once per home.
  let imported: Set<string> | undefined;
  const imports = (name: string): boolean => {
    imported ??= new Set([text, existing].flatMap((t) => [...t.matchAll(/\bimport\b([^;]*?)\bfrom\b/g)].flatMap((m) => (m[1]!.match(/[\w$]+/g) ?? []) as string[])));
    return imported.has(name);
  };
  // A home in another package of the repository is another package's fact: a relative import across packages is no import at all.
  const dirs = loaded.index.packageDirs ?? [];
  const packageOf = (f: string): string => dirs.filter((d) => f.startsWith(`${d}/`)).sort((x, y) => y.length - x.length)[0] ?? "";
  const mine = packageOf(file);
  // A script a package's bin or scripts run does its work when imported: never a home to import from.
  const runs = new Set(loaded.index.runs ?? []);
  const skip = (home: Home & { copies: string[] }): boolean => home.file === file || home.copies.includes(file) || imports(home.name) || packageOf(home.file) !== mine || runs.has(home.file) || tuning?.files.some((f) => f.test(home.file)) === true;
  // Strings in comments are prose about the code, never a copy in it.
  const code = withoutComments(text);
  let bound: Set<string> | undefined;
  const add = (cls: AdviceClass, home: Home & { copies: string[] }, body: string, values: string[] = []): void => {
    const family = `${cls}:${home.file}:${home.name}`;
    if (out.has(family) || tuning?.off.includes(cls) === true || tunedValues(tuning, values)) return;
    bound ??= definedNames(text);
    out.set(family, { family, cls, home: { name: home.name, file: home.file, line: home.line, exported: home.exported }, values, text: `${body} ${reuse(loaded, file, home, existing === "" ? text : existing)}`, ...(bound.has(home.name) ? { second: true as const } : {}) });
  };

  // Named constants: a quoted string the index names, written again in the role a constant holds.
  for (const m of code.matchAll(QUOTED)) {
    const c = loaded.byValue.get(m[2]!);
    if (c !== undefined && !skip(c) && structured(c.value) && sameRole(code, m.index, m[0].length, c.value)) add("constant", c, `Restatement: ${JSON.stringify(c.value)} is \`${c.name}\` in ${c.file}:${c.line}.`, [c.value]);
  }

  // Named lists (and unnamed inline lists already repeated in 2+ production files of the same package):
  // a list of three or more strings with exactly a kept list's members; where order is a named array's (and the copy no Set), in its order too.
  // When no existing list matches, check declared derivation universes (exported string unions, string enums, registry object keys) and local folder files/subfolders.
  let folderSets: LocalFolderSet[] | undefined;
  for (const m of code.matchAll(LIST)) {
    const members = [...m[1]!.matchAll(QUOTED)].map((q) => q[2]!);
    const written = new Set(members);
    if (written.size < 3) continue;
    const asSet = /new\s+Set\s*(?:<[^>]*>)?\(\s*$/.test(code.slice(Math.max(0, (m.index ?? 0) - 40), m.index));
    const seen = new Set<AdviceIndex["lists"][number]>();
    for (const member of members) for (const l of loaded.byMember.get(member) ?? []) seen.add(l);
    const equal = [...seen].filter((l) => !skip(l) && l.members.length === written.size && l.members.every((x) => written.has(x)) && (l.ordered !== true || asSet || l.members.join("\u0000") === [...written].join("\u0000")));
    if (equal.length > 0) {
      const named = equal.filter((l) => l.unnamed !== true);
      if (named.length > 0) {
        // One home for one written list: the one the project imports most, else the earliest named; the others, once, as copies of it.
        const { home: l, also } = oneHome(loaded, named, (bound ??= definedNames(text)));
        add("list", l, `Restatement: this list is \`${l.name}\` in ${l.file}:${l.line}${also}.`, [...l.members]);
      } else {
        const l = equal[0]!;
        const family = `list:${l.file}:${l.name}`;
        if (out.has(family) || tuning?.off.includes("list") === true || tunedValues(tuning, l.members)) continue;
        const others = [
          `${l.file}:${l.line}`,
          ...l.copies.map((c) => {
            const line = l.copyLines?.[c];
            return line === undefined ? c : `${c}:${line}`;
          }),
        ];
        const listed = others.slice(0, 3).join(", ");
        const more = others.length > 3 ? ` (+${others.length - 3} more)` : "";
        out.set(family, {
          family,
          cls: "list",
          home: { name: l.name, file: l.file, line: l.line, exported: false },
          values: [...l.members],
          text: `Restatement: this list is already repeated inline in ${listed}${more}. Extract one named export instead of adding another inline copy.`,
        });
      }
      continue;
    }

    // Derived universes: discourage first-time hand lists that enumerate a declared union, enum, registry object, or local folder.
    if (tuning?.off.includes("universe") === true || (existing !== "" && existing.includes(m[0]!))) continue;
    let matchedUniverse = false;
    if (loaded.byUniverseMember.size > 0) {
      const overlap = new Map<AdviceUniverse, number>();
      for (const mem of written) {
        for (const u of loaded.byUniverseMember.get(mem) ?? []) {
          if (u.file === file || packageOf(u.file) !== mine || runs.has(u.file) || tuning?.files.some((f) => f.test(u.file)) === true) continue;
          // Upstream source guard: if `u.file` imports `file` (runtime or type-only), `file` is upstream of `u`, not a hand copy of it.
          if (loaded.index.reaches?.[u.file]?.includes(file) === true || loaded.index.importsOf?.[u.file]?.includes(file) === true || u.typeDeps?.includes(file) === true) continue;
          if (u.kind === "enum" && code.includes(`Object.values(${u.name})`)) continue;
          if (u.kind === "keys" && code.includes(`Object.keys(${u.name})`)) continue;
          overlap.set(u, (overlap.get(u) ?? 0) + 1);
        }
      }
      let best: { u: AdviceUniverse; missing?: string; score: number } | undefined;
      for (const [u, shared] of overlap) {
        if (shared < 3 || shared !== written.size) continue;
        const local = sameDirOrParent(file, u.file);
        const prio = (u.kind === "enum" ? 40 : u.kind === "union" ? 30 : 20) + (local ? 5 : 0);
        if (shared === u.members.length) {
          const score = 100 + prio + shared;
          if (best === undefined || score > best.score) best = { u, score };
        } else if (local && u.members.length - shared === 1 && shared / u.members.length >= 0.75) {
          const missing = u.members.find((x) => !written.has(x));
          const score = prio + shared;
          if (best === undefined || score > best.score) best = { u, ...(missing === undefined ? {} : { missing }), score };
        }
      }
      if (best !== undefined) {
        const { u, missing } = best;
        const family = `universe:${u.file}:${u.name}`;
        if (!out.has(family) && !tunedValues(tuning, u.members)) {
          out.set(family, {
            family,
            cls: "universe",
            home: { name: u.name, file: u.file, line: u.line, exported: true },
            values: [...u.members],
            text: formatUniverseAdvice(loaded, file, u, written.size, missing),
          });
        }
        matchedUniverse = true;
      }
    }

    // On-demand local folder check: catch hand-enumerated sibling filenames or immediate subfolders with 0 index overhead.
    if (!matchedUniverse && loaded.root !== undefined) {
      folderSets ??= localFolderSets(loaded.root, file, loaded.index.testFolders);
      const dir = posix.dirname(file);
      for (const fs of folderSets) {
        let shared = 0;
        for (const mem of written) if (fs.members.has(mem)) shared++;
        if (shared !== written.size) continue;
        const total = fs.members.size;
        const exact = shared === total && shared >= 3;
        const near = shared >= 5 && shared / total >= 0.7 && total - shared <= 3;
        if (!exact && !near) continue;
        const family = `universe:${dir}:${fs.label}`;
        if (!out.has(family) && !tunedValues(tuning, [...written])) {
          out.set(family, {
            family,
            cls: "universe",
            home: { name: fs.label, file: dir, line: 0, exported: false },
            values: [...written],
            text: `Hand list: these match ${shared} of ${total} ${fs.label} in \`${dir}/\`. Derive the list from the folder or a registry instead of enumerating names by hand.`,
          });
        }
        break;
      }
    }
  }

  // Named rules: an exact copy of a named regular expression, or a `===` chain matching a named set.
  for (const m of code.matchAll(REGEX_LITERAL)) {
    const matched = (loaded.byRegex.get(exactRegexKey(m[1]!, m[2]!)) ?? []).filter((r) => !skip(r));
    if (matched.length === 0) continue;
    const { home: r, also } = oneHome(loaded, matched, (bound ??= definedNames(text)));
    add("rule", r, `Restatement: this pattern is \`${r.name}\` in ${r.file}:${r.line}${also}.`);
  }
  for (const members of equalsChainsIn(code)) {
    const matched = (loaded.bySet.get(setKey(members)) ?? []).filter((r) => !skip(r));
    if (matched.length === 0) continue;
    const { home: r, also } = oneHome(loaded, matched, (bound ??= definedNames(text)));
    add("rule", r, `Restatement: this chain of string tests accepts what \`${r.name}\` in ${r.file}:${r.line} accepts${also}.`);
  }

  // Parsers: a JSON.parse cast to a type a named function already parses, checking the same fields.
  if (text.includes("JSON.parse")) {
    const fields = new Set([...text.matchAll(/typeof\s+[\w$]+\.([\w$]+)/g)].map((m) => m[1]!));
    for (const m of text.matchAll(/\bas\s+(?:Partial<\s*)?([A-Z][\w$]*)/g)) {
      for (const p of loaded.byType.get(m[1]!) ?? []) {
        if (skip(p) || p.fields.length < 2 || !p.fields.every((f) => fields.has(f))) continue;
        add("parser", p, `Restatement: this parses ${p.type} with the same ${p.fields.join(", ")} checks as \`${p.name}\` in ${p.file}:${p.line}.`);
      }
    }
  }
  return [...out.values()];
}

/** A text with its comments blanked, line for line: a scan that tracks strings and templates, so a // inside a string is kept. */
export function withoutComments(text: string): string {
  let out = "";
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== undefined) {
      out += c;
      if (c === "\\" && i + 1 < text.length) out += text[++i]!;
      else if (c === quote || (c === "\n" && quote !== "`")) quote = undefined;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const body = text.slice(i, end < 0 ? text.length : end + 2);
      out += body.replace(/[^\n]/g, " ");
      i += body.length - 1;
      continue;
    }
    out += c;
  }
  return out;
}

/**
 * Whether a quoted value plays the role its named constant holds. Not an
 * enum member's initializer (the enum is its own name for it), not a CSS
 * custom property (the stylesheet owns var(--…)), not a member of a list
 * (a list holding the value is not the value), not an object literal's key
 * (a table mapping the value to something else). A short single word, like
 * "recordings" or "unknown", is the same fact only where the copy binds it
 * to a constant of its own: anywhere else it is a word two facts share.
 */
export function sameRole(text: string, at: number, length: number, value: string): boolean {
  if (/^var\(--/.test(value)) return false;
  const start = text.lastIndexOf("\n", at - 1) + 1;
  const end = text.indexOf("\n", at + length);
  const before = text.slice(start, at);
  const after = text.slice(at + length, end < 0 ? text.length : end);
  if (/^\s*[A-Za-z_$][\w$]*\s*=\s*$/.test(before) && text.lastIndexOf("enum ", at) >= 0) return false;
  // Inside a list: more brackets open than closed since the statement began (the last line that starts at the margin), the value followed by a comma or the close.
  let statement = at;
  while (statement > 0) {
    const nl = text.lastIndexOf("\n", statement - 1);
    if (nl < 0 || /\S/.test(text[nl + 1] ?? "")) {
      statement = nl + 1;
      break;
    }
    statement = nl;
  }
  const lead = text.slice(statement, at);
  const open = (lead.match(/\[/g) ?? []).length - (lead.match(/\]/g) ?? []).length;
  if (open > 0 && /^\s*[,\]]/.test(after)) return false;
  // A key of an object literal maps the value to something: a table's row, not the constant.
  if (/^\s*:/.test(after)) return false;
  // Never in a class string or a JSX attribute: markup's tokens, not facts.
  if (/\bclass(?:Name)?\b|\b(?:clsx|cn|cva|twMerge|classnames|tw)\s*[(`]/.test(lead)) return false;
  if (/<[A-Za-z][\w.]*\s[^<>]*$/.test(lead) && /\s[A-Za-z_:][\w:.-]*\s*=\s*\{?\s*$/.test(before)) return false;
  return true;
}

/**
 * Whether a value is structured enough to be one fact wherever it is
 * written: a URL, a host, a path, a file name with its extension, a hex
 * colour, or an identifier joined by punctuation (claude-sonnet-4-6,
 * rrweb/console@1). A word, a snake_case key or an UPPER_CASE name is a word
 * two facts can share, and is left to the reading.
 */
export function structured(value: string): boolean {
  if (/\s/.test(value)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return true;
  if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) return true;
  if (/\//.test(value) && /[A-Za-z]/.test(value)) return true;
  if (/^(?:[\w-]+)?\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(value) || /^[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(value)) return true;
  if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(value) && /[a-z]/i.test(value)) return true;
  return /[A-Za-z]/.test(value) && /[-.:@]/.test(value);
}

/** Of several homes for one written value, the one the project's files import most, else the one named first (by file, then line); the rest named once as copies of it. */
function oneHome<H extends Home>(loaded: Loaded, homes: readonly H[], bound: ReadonlySet<string> = new Set()): { home: H; also: string } {
  const edges = loaded.index.importsOf ?? {};
  const counted = new Map<string, number>();
  const importers = (h: Home): number => {
    let n = counted.get(h.file);
    if (n === undefined) counted.set(h.file, (n = Object.values(edges).filter((to) => to.includes(h.file)).length));
    return n;
  };
  // A home whose name the write binds again is the one it moves or defines twice, said at the stop: another home, when there is one, is told now.
  const again = (h: Home): number => Number(bound.has(h.name));
  const [home, ...rest] = [...homes].sort((x, y) => again(x) - again(y) || importers(y) - importers(x) || x.file.localeCompare(y.file) || x.line - y.line);
  const also = rest.length === 0 ? "" : ` (${rest.slice(0, 2).map((h) => `\`${h.name}\` in ${h.file}`).join(" and ")} ${rest.length === 1 ? "is itself a copy" : "are themselves copies"} of it)`;
  return { home: home!, also };
}

/* ------------------------------------------------------------ the session */

interface SessionAdvice {
  told: Record<string, string>;
  declined: string[];
  /** How many writes this session made that copied each family, told or not. */
  writes: Record<string, number>;
  /** When files a shell command wrote were last looked at. */
  checkedAt?: number;
  /** Families a write bound again under the home's own name, by the file that bound it: said at the stop if the home still defines the name. */
  second?: Record<string, string>;
  /** Each file a writing tool wrote, by its time then: the shell re-check leaves a file alone that has not changed since its tool write was looked at. */
  seen?: Record<string, number>;
  /** Each file where a family was told in this session: so a shell formatter rewriting the same file is never mistaken for a fresh write declining it. */
  toldFiles?: Record<string, string[]>;
  /** Each declined family's message, by family: what the stop proposes a config entry for. */
  declines?: Record<string, Decline>;
}

function sessionPath(root: string, session: string): string {
  return join(root, ADVICE_DIR, SESSIONS_DIR, `${fileStemOf(session)}.json`);
}

export function readSessionAdvice(root: string, session: string): SessionAdvice {
  try {
    const kept = JSON.parse(readFileSync(sessionPath(root, session), "utf8")) as SessionAdvice;
    return { told: kept.told ?? {}, declined: kept.declined ?? [], writes: kept.writes ?? {}, ...(kept.checkedAt === undefined ? {} : { checkedAt: kept.checkedAt }), ...(kept.second === undefined ? {} : { second: kept.second }), ...(kept.seen === undefined ? {} : { seen: kept.seen }), ...(kept.toldFiles === undefined ? {} : { toldFiles: kept.toldFiles }), ...(kept.declines === undefined ? {} : { declines: kept.declines }) };
  } catch {
    return { told: {}, declined: [], writes: {} };
  }
}

function keepSessionAdvice(root: string, session: string, state: SessionAdvice): void {
  const path = sessionPath(root, session);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state));
}

/**
 * What a session is told for these writes, and the commit that records it once
 * the line reached the host. A family already told is declined by this second
 * write and said no more; one a `differs on purpose` comment names is declined
 * at once; a declined family is never said again.
 */
export function sessionAdvice(
  root: string,
  session: string | undefined,
  writes: readonly { file: string; text: string; existing?: string; priorImports?: string }[],
  now: () => number = Date.now,
  options?: { recheck?: boolean }
): { text: string; commit: () => void } {
  const none = { text: "", commit: () => {} };
  const kept = loadAdvice(root);
  // The overlay alone never speaks: with no kept index, nothing is said.
  if (kept === undefined || session === undefined || writes.length === 0) return none;
  const tuning = tuningAt(root);
  // A tuning the config cannot hold silences the advice until it is fixed, as it makes no reading: an entry read wrongly would speak where the owner silenced it.
  if (typeof tuning === "string") return none;
  const loaded = { ...withOverlay(root, session, kept), tuning };
  const state = readSessionAdvice(root, session);
  const decline = (a: Advice, file: string, how: Decline["how"]): void => {
    state.declined.push(a.family);
    state.declines = { ...state.declines, [a.family]: { cls: a.cls, file, home: a.home, values: a.values, how } };
  };
  const say: { advice: Advice; file: string }[] = [];
  let changed = false;
  for (const w of writes) {
    for (const a of adviceFor(loaded, w.file, w.text, w.existing ?? "", w.priorImports)) {
      // A shell formatter (prettier, eslint --fix) rewriting the exact file where this family was already told is not a fresh copy declining advice.
      if (options?.recheck === true && state.told[a.family] !== undefined && state.toldFiles?.[a.family]?.includes(w.file) === true) continue;
      state.writes[a.family] = (state.writes[a.family] ?? 0) + 1;
      changed = true;
      if (state.declined.includes(a.family)) continue;
      // Bound under the home's own name: a move or a second definition, which only the stop can tell apart.
      if (a.second === true) {
        state.second = { ...state.second, [a.family]: w.file };
        continue;
      }
      if (/differs on purpose from/.test(w.text) && w.text.includes(a.home.file.split("/").pop()!.replace(/\.[^.]+$/, ""))) {
        decline(a, w.file, "on purpose");
        continue;
      }
      if (state.told[a.family] !== undefined) {
        decline(a, w.file, "again");
        continue;
      }
      if (!say.some((s) => s.advice.family === a.family)) say.push({ advice: a, file: w.file });
    }
  }
  const commit = (): void => {
    for (const { advice: a, file } of say) {
      state.told[a.family] = new Date(now()).toISOString();
      const files = state.toldFiles?.[a.family] ?? [];
      if (!files.includes(file)) state.toldFiles = { ...state.toldFiles, [a.family]: [...files, file] };
    }
    if (changed || say.length > 0) keepSessionAdvice(root, session, state);
  };
  if (say.length === 0) {
    if (changed) keepSessionAdvice(root, session, state);
    return none;
  }
  return { text: say.map((s) => s.advice.text).join("\n"), commit };
}

/** The Stop's one line: every family this session wrote more than once, from the session's own state alone, never waiting on anything. */
export function adviceStopText(root: string, session: string | undefined): string {
  if (session === undefined || !existsSync(sessionPath(root, session))) return "";
  const state = readSessionAdvice(root, session);
  // A name bound again in another file is a second definition only if the home still binds it at the stop; a moved home no longer does.
  const both = Object.entries(state.second ?? {})
    .filter(([family, file]) => {
      const [, home, name] = family.split(":");
      if (home === undefined || name === undefined || state.declined.includes(family)) return false;
      try {
        return definesName(readFileSync(join(root, home), "utf8"), name) && definesName(readFileSync(join(root, file), "utf8"), name);
      } catch {
        return false;
      }
    })
    .slice(0, 5)
    .map(([family, file]) => {
      const [, home, name] = family.split(":");
      return `${name} is defined in both ${home} and ${file}`;
    });
  const twice = Object.entries(state.writes).filter(([family, n]) => n >= 2 && state.second?.[family] === undefined && !family.startsWith("migration:")).sort((x, y) => y[1] - x[1]);
  const current = tuningAt(root);
  const tuning = tuningText(tuningProposals(Object.values(state.declines ?? {}), typeof current === "string" ? undefined : current));
  if (twice.length === 0 && both.length === 0) return tuning;
  const named = twice.slice(0, 5).map(([family, n]) => {
    const [, file, name] = family.split(":");
    return `${name} (${file}, written ${n} times)`;
  });
  const parts = [
    ...(twice.length === 0 ? [] : [`this session wrote ${twice.length === 1 ? "a fact" : `${twice.length} facts`} more than once: ${named.join("; ")}${twice.length > 5 ? "; and more" : ""}`]),
    ...(both.length === 0 ? [] : [both.join("; ")]),
  ];
  return `Restatements: ${parts.join(". ")}. Give each one home, or hold the copies by a test.${tuning === "" ? "" : ` ${tuning}`}`;
}

/** The files a shell command changed since this session last looked: tracked changes and untracked files, by their time, the project's code alone. */
export function changedSince(root: string, session: string, files: readonly string[], now: () => number = Date.now): { file: string; text: string }[] {
  const state = readSessionAdvice(root, session);
  // The first look of a session reaches back ten minutes, to the command that just ran, never to files left changed before the session.
  const since = state.checkedAt ?? now() - 10 * 60_000;
  const out: { file: string; text: string }[] = [];
  for (const file of files) {
    if ((!CODE.test(file) && !isPyCodeFile(file)) || out.length >= 20) continue;
    try {
      const stat = statSync(join(root, file));
      if (stat.mtimeMs <= since || stat.size > 256 * 1024 || state.seen?.[file] === stat.mtimeMs) continue;
      out.push({ file, text: readFileSync(join(root, file), "utf8") });
    } catch {
      continue;
    }
  }
  state.checkedAt = now();
  keepSessionAdvice(root, session, state);
  return out;
}
