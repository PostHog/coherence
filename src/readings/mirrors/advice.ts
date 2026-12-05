/**
 * Write-time advice: what a tool is about to write, looked up against the
 * advice index the last mirror reading kept, so a copy of a fact the project
 * already names is told its home before it lands, never after the count rose.
 *
 * The full reading never runs here. A hook reads the kept index once per
 * process (and again only when the file changed) and looks the incoming text
 * up through the language plugin's hook-fast `syntax.mirrorsAdvice` slot:
 * no parser, no compiler, plain text in a few milliseconds.
 *
 * When a project configures a custom Mirrors plugin (`provides: { mirrors: true }`
 * or `extends: "mirrors"`), `sessionAdvice` routes writes through that provider's
 * `advise` method while keeping caching, session deduping, declines, and tuning
 * proposals intact.
 *
 * It adds context and never blocks or denies, on any host.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileStemOf, writeAtomically, type Advice, type AdviceBoundaries, type AdviceClass, type AdviceIndex, type AdviceRule, type AdviceTuning, type AdviceUniverse, type AdviceUniverseKind, type Home } from "../../core/index.ts";
export type { Advice, AdviceBoundaries, AdviceClass, AdviceIndex, AdviceRule, AdviceTuning, AdviceUniverse, AdviceUniverseKind, Home };
import { globPattern } from "../../records/index.ts";
import { invokePluginSync } from "../../plugins/invoke.ts";
import { coreLanguageOfExtension, forProject, hasCustomMirrorsPlugin, languageOfFile, LANGUAGES, mirrorsExtenderPlugins, mirrorsSwapPlugin, registerProjectPlugins } from "../../plugins/languages.ts";
import type { LoadedPlugin } from "../../plugins/plugin.ts";
import { readPlugins } from "../../plugins/registry.ts";
import { adviceSyntaxForFile, formatMigrationImport, hasProjectImport, inScope, isBuildConfigFile, isSameFolderBarrelCaller, splitImport } from "./import-scan.ts";
import type { MigrationArrow } from "./model.ts";
import type { MirrorAdviceInput, MirrorAdviceSyntax, MirrorsProvider } from "./plugin-types.ts";
import { exactRegexKey, setKey } from "./predicates.ts";

export const ADVICE_DIR = join(".coherence", "mirrors");
const INDEX_FILE = "advice.json";
const SESSIONS_DIR = "advised";
export const ADVICE_VERSION = 2;

function indexPath(root: string): string {
  return join(root, ADVICE_DIR, INDEX_FILE);
}

/** Keep the index for the hooks. */
export function recordAdviceIndex(root: string, index: AdviceIndex): void {
  writeAtomically(indexPath(root), JSON.stringify(index));
}

/** The kept index, read once per process and again only when its file changed; undefined when none is kept, it cannot be read, or it is of another version. */
const LOADED = new Map<string, { mtime: number; index: Loaded | undefined }>();

export interface Loaded {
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

const TUNED = new Map<string, { mtime: number; tuning: AdviceTuning | string; pluginsRegistered: boolean }>();

/**
 * The tuning the project's config holds now, read from the working tree at the
 * hook, cached by the file's mtime. Also registers any project plugins declared
 * under `plugins` once per config mtime (and touches zero plugin files when
 * `plugins` is absent) so custom language plugins and custom Mirrors providers
 * work in fresh hook processes.
 */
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
  let pluginsRegistered = false;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    tuning = tuningOf(raw);
    if (raw["plugins"] !== undefined) {
      const read = readPlugins(root, raw["plugins"], "coherence.config.json", LANGUAGES, coreLanguageOfExtension);
      if (read.problems.length === 0) {
        registerProjectPlugins(root, read.plugins);
        pluginsRegistered = true;
      }
    } else {
      registerProjectPlugins(root, []);
      pluginsRegistered = true;
    }
  } catch (error) {
    tuning = `coherence.config.json does not parse (${(error as Error).message})`;
  }
  TUNED.set(root, { mtime, tuning, pluginsRegistered });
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
  for (const cls of ADVICE_CLASSES) {
    const n = byClass.get(cls)?.size ?? 0;
    if (n >= 3) add({ key: "restatements.advice.off", entry: cls, why: `${n} ${cls} messages were declined` });
  }
  return out;
}

export function tuningText(proposals: readonly TuningProposal[]): string {
  if (proposals.length === 0) return "";
  const lines = proposals.slice(0, 8).map((p) => `${p.key} ${JSON.stringify(p.entry)} (${p.why})`);
  return `Tuning: declined advice; the coherence.config.json entries that would have silenced it, to propose to the owner and write only once confirmed: ${lines.join("; ")}${proposals.length > 8 ? "; and more" : ""}.`;
}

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

/**
 * The homes a written file defines at its top level, read from its text alone
 * through its language plugin's `syntax.mirrorsAdvice` slot.
 */
export function homesIn(loaded: Loaded, file: string, text: string): Overlay[string] {
  const empty: Overlay[string] = { constants: [], lists: [], rules: [], parsers: [] };
  if (quietFile(loaded, file, text)) return empty;
  const found = adviceSyntaxForFile(file);
  if (found?.syntax.extractHomes === undefined) return empty;
  return found.syntax.extractHomes(file, text);
}

/** Fold what these writes define into the session's overlay, each file's homes replacing what that file defined before; silent and a no-op when the kept index is cold. */
export function foldWrites(root: string, session: string | undefined, files: readonly { file: string; text: string }[]): void {
  const loaded = loadAdvice(root);
  if (loaded === undefined || session === undefined || files.length === 0) return;
  tuningAt(root);
  forProject(root, () => {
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
  });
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

/** Whether a text binds a name at its top level: delegates to the file's language plugin when `file` is given. */
export function definesName(text: string, name: string, file?: string): boolean {
  const found = file === undefined ? undefined : adviceSyntaxForFile(file);
  if (found?.syntax.definedNames !== undefined) return found.syntax.definedNames(text).has(name);
  return definedNamesFallback(text).has(name);
}

function definedNamesFallback(text: string): Set<string> {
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
const TEST_NAME = /\.(?:test|spec|e2e|e2e-spec)\.[a-z]+$/;

/** Linear-time check for numbered migration files (`migrations/001_...` or `migration/V1_...`). */
export function isMigrationPath(file: string): boolean {
  const parts = file.split("/");
  const base = parts[parts.length - 1] ?? "";
  if (!/^(?:\d{3,}|V\d+[._])/.test(base)) return false;
  return parts.slice(0, -1).some((p) => p === "migration" || p === "migrations");
}

/** Whether the advice stays silent for a file, whatever it holds: a language with no mirrorsAdvice slot, a test, a generated file, a migration, a build config, or one the index says to leave quiet. */
export function quietFile(loaded: Loaded, file: string, text: string): boolean {
  const found = adviceSyntaxForFile(file);
  if (found === undefined) return true;
  const parts = file.split("/");
  const base = parts[parts.length - 1] ?? "";
  if (TEST_NAME.test(base) || found.syntax.isTestBaseName?.(base) === true || /fixture/.test(file) || parts.some((p) => loaded.index.testFolders.includes(p) || p === "tests")) return true;
  if (/\.(?:stories|mocks?)\.[^/.]+$/.test(file) || parts.some((p) => p === "__fixtures__" || p === "__mocks__" || p === "mocks" || p === "mock")) return true;
  if (GENERATED_NAME.test(file) || isMigrationPath(file) || isBuildConfigFile(file)) return true;
  if (GENERATED_HEAD.test(text.split("\n", 12).filter((l) => found.syntax.commentLead.test(l)).join("\n"))) return true;
  return loaded.quiet.some((q) => q.test(file));
}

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

function reversed(loaded: Loaded, from: string, home: Home, whole: string): string | undefined {
  const edges = loaded.index.importsOf ?? {};
  const homeImports = edges[home.file] ?? [];
  const here = posix.dirname(from);
  const factLike = new Set([...(loaded.index.factLike ?? []), ...(loaded.index.factModules ?? [])]);
  const facts = (factLike.has(from) || mostlyFacts(whole, from)) && !factLike.has(home.file);
  const imported = homeImports.includes(from);
  const there = posix.dirname(home.file);
  const layer = here !== there && homeImports.some((m) => posix.dirname(m) === here) && !Object.entries(edges).some(([f, to]) => posix.dirname(f) === here && !loaded.quiet.some((q) => q.test(f)) && to.some((m) => posix.dirname(m) === there));
  if (!facts && !imported && !layer) return undefined;
  const why = facts ? `${from} is a module of facts` : imported ? `${home.file} already imports ${from}` : `${home.file} already imports from ${here}`;
  return `Keep it here: ${why}, so name it here, export it, and have ${home.file} import it in place of its own \`${home.name}\`.`;
}

function joinsPrograms(loaded: Loaded, from: string, home: Home): string | undefined {
  const edges = loaded.index.importsOf;
  const starts = loaded.index.programs ?? [];
  if (edges === undefined || starts.length === 0) return undefined;
  const factModules = new Set(loaded.index.factModules ?? []);
  const factLike = new Set(loaded.index.factLike ?? []);
  const brought = [...closureOf(edges, [home.file])].filter((m) => !factModules.has(m) && !factLike.has(m) && (edges[m] ?? []).length > 0);
  if (brought.length === 0) return undefined;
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

/** Whether a module's text is mostly facts (delegates to the file's language plugin when `file` is given). */
export function mostlyFacts(text: string, file?: string): boolean {
  const key = `${file ?? ""}\u0000${text}`;
  if (factsOf.key === key) return factsOf.value;
  const found = file === undefined ? undefined : adviceSyntaxForFile(file);
  const value = found?.syntax.mostlyFacts !== undefined ? found.syntax.mostlyFacts(text) : factsIn(text);
  factsOf.key = key;
  factsOf.value = value;
  return value;
}

const factsOf = { key: "\u0000", value: false };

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

/** Bounded on-demand reachability over `importsOf` (falling back to optional precomputed `reaches`), so `advice.json` never pays for a materialized transitive closure. */
function doesReach(loaded: Loaded, from: string, target: string): boolean {
  if (loaded.index.reaches?.[from]?.includes(target) === true) return true;
  const edges = loaded.index.importsOf;
  if (edges === undefined) return false;
  const seen = new Set<string>();
  const stack = [...(edges[from] ?? [])];
  while (stack.length > 0 && seen.size < 400) {
    const next = stack.pop()!;
    if (next === target) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(edges[next] ?? []));
  }
  return false;
}

const APART = new Set(["plugins", "bench", "mods"]);

/** Check whether importing `home.file` from `from` would violate declared layers, create a component cycle, or bypass an exposed surface. */
function boundaryReuse(loaded: Loaded, from: string, home: Home): string | undefined {
  const b = loaded.index.boundaries;
  if (b === undefined || b.components.length < 2) return undefined;
  const ownerOf = (file: string) => {
    let best: AdviceBoundaries["components"][number] | undefined;
    for (const c of b.components) {
      const inside = c.folder === "." || file === c.folder || file.startsWith(c.folder + "/");
      if (!inside) continue;
      if (best === undefined || c.folder.length > best.folder.length) best = c;
    }
    return best;
  };
  const fromComp = ownerOf(from);
  const homeComp = ownerOf(home.file);
  if (fromComp === undefined || homeComp === undefined || fromComp.folder === homeComp.folder) return undefined;

  // 1. Declared layer direction: never advise importing upward or outside allowed layers.
  let allowedDownward = false;
  if (fromComp.layer !== undefined && homeComp.layer !== undefined && fromComp.layer !== homeComp.layer) {
    const allowed = b.layers?.[fromComp.layer];
    if (allowed !== undefined) {
      if (!allowed.includes(homeComp.layer)) {
        const target = allowed.length === 0 ? "a shared lower module with no upward imports" : `a shared lower layer (${allowed.join(", ")})`;
        return `${home.file} lives in ${homeComp.folder} (layer ${homeComp.layer}), which ${fromComp.folder} (layer ${fromComp.layer}) may not import: promote \`${home.name}\` to ${target} and import it in both.`;
      }
      allowedDownward = true;
    }
  }

  // 2. Component-level cycle: does homeComp already reach fromComp via layer-legal edges? (Skip when importing strictly downward along declared layers.)
  const compAdj = b.componentImports;
  if (!allowedDownward && compAdj !== undefined) {
    const layerByFolder = new Map<string, string | undefined>(b.components.map((c) => [c.folder, c.layer]));
    const isDisallowed = (a: string, c: string): boolean => {
      const al = layerByFolder.get(a);
      const cl = layerByFolder.get(c);
      if (al === undefined || cl === undefined || al === cl) return false;
      const allowed = b.layers?.[al];
      return allowed !== undefined && !allowed.includes(cl);
    };
    const visited = new Set<string>([homeComp.folder]);
    const queue = [homeComp.folder];
    let reaches = false;
    while (queue.length > 0 && !reaches) {
      const cur = queue.shift()!;
      for (const next of compAdj[cur] ?? []) {
        if (isDisallowed(cur, next)) continue;
        if (next === fromComp.folder) {
          reaches = true;
          break;
        }
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    if (reaches) {
      return `${homeComp.folder} already relies on ${fromComp.folder}, so importing ${home.file} would make a component cycle: promote \`${home.name}\` to a shared lower layer and import it in both.`;
    }
  }

  // 3. Exposed surface: never advise reaching past homeComp's exposes: surface.
  if (homeComp.exposes !== undefined && homeComp.exposes.length > 0) {
    const exposed = new Set(homeComp.exposes.map((p) => (homeComp.folder === "." ? p : `${homeComp.folder}/${p}`)));
    if (!exposed.has(home.file)) {
      return `${home.file} is internal to ${homeComp.folder} (exposes: ${homeComp.exposes.join(", ")}): re-export \`${home.name}\` through ${homeComp.folder}'s exposed surface or promote it to a shared lower layer.`;
    }
  }
  return undefined;
}

function reuse(loaded: Loaded, from: string, home: Home, syntax: MirrorAdviceSyntax, whole = ""): string {
  const fromLang = languageOfFile(from);
  const homeLang = languageOfFile(home.file);
  if (fromLang !== undefined && homeLang !== undefined && fromLang !== homeLang) {
    return `Keep one source (${home.file}:${home.line}) and hold ${from} equal to it by a test or generated file${loaded.index.precedent === undefined ? "" : `, as ${loaded.index.precedent} does`}.`;
  }
  const top = (f: string): string => f.split("/")[0] ?? "";
  if (APART.has(top(home.file)) && !APART.has(top(from))) return `Keep it in the core: name it in ${from}, and hold ${home.file}'s \`${home.name}\` equal to it by a test${loaded.index.precedent === undefined ? "" : `, as ${loaded.index.precedent} does`}.`;
  const boundary = boundaryReuse(loaded, from, home);
  if (boundary !== undefined) return boundary;
  const back = APART.has(top(from)) && top(from) !== top(home.file) ? undefined : reversed(loaded, from, home, whole);
  if (back !== undefined) return back;
  if (doesReach(loaded, home.file, from)) return `${home.file} imports ${from}, so importing back would make a cycle: move \`${home.name}\` to a module both can import, and import it in both.`;
  const move = joinsPrograms(loaded, from, home);
  if (move !== undefined) return move;
  const across = top(from) !== top(home.file) && (APART.has(top(from)) || APART.has(top(home.file)));
  const privatePrefix = home.exported ? "" : (syntax.formatPrivatePrefix?.(home) ?? `make \`${home.name}\` public there first, then `);
  const importStep = syntax.formatImport?.(from, home, loaded.index.importExtension) ?? `import \`${home.name}\` from ${home.file}`;
  const steps = `${privatePrefix}${importStep}`;
  if (!across) return `Reuse it: ${steps}.`;
  return `Reuse it: ${steps}; if ${from} cannot import from ${home.file}, hold the copy equal by a test${loaded.index.precedent === undefined ? "" : `, as ${loaded.index.precedent} does`}.`;
}

/** Linear-time scanner for single-line quoted strings (`"..."`, `'...'`, `` `...` ``), avoiding polynomial regex backtracking. */
function scanQuotedStrings(code: string): { value: string; index: number; length: number }[] {
  const out: { value: string; index: number; length: number }[] = [];
  for (let i = 0; i < code.length; i++) {
    const q = code[i]!;
    if (q !== '"' && q !== "'" && q !== "`") continue;
    const start = i;
    let j = i + 1;
    let closed = false;
    while (j < code.length) {
      const ch = code[j]!;
      if (ch === "\n") break;
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === q) {
        closed = true;
        break;
      }
      j++;
    }
    if (closed) {
      out.push({ value: code.slice(start + 1, j), index: start, length: j - start + 1 });
      i = j;
    }
  }
  return out;
}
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
function localFolderSets(root: string, file: string, testFolders: readonly string[], syntax: MirrorAdviceSyntax): LocalFolderSet[] {
  const dir = posix.dirname(file);
  if (dir === "." || dir === "") return [];
  let entries;
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  const stemsRaw: string[] = [];
  const subdirs: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "dist" || e.name === "build" || e.name === "__pycache__" || e.name === "target") continue;
    if (e.isDirectory()) {
      if (!testFolders.includes(e.name)) subdirs.push(e.name);
    } else if (e.isFile()) {
      const stem = syntax.fileStem?.(e.name);
      if (stem !== undefined && !TEST_NAME.test(e.name) && syntax.isTestBaseName?.(e.name) !== true && !GENERATED_NAME.test(e.name)) {
        files.push(e.name);
        if (stem !== "index" && stem !== "__init__" && stem !== "mod" && stem !== "types" && stem !== "utils") stemsRaw.push(stem);
      }
    }
  }
  const out: LocalFolderSet[] = [];
  if (files.length >= 3 && files.length <= 40) {
    out.push({ label: "files", members: new Set(files) });
    const stems = [...new Set(stemsRaw)];
    if (stems.length >= 3 && stems.length <= 40 && stems.filter((s) => !GENERIC_FOLDER_WORDS.has(s.toLowerCase())).length >= Math.ceil(stems.length * 0.6)) {
      out.push({ label: "files", members: new Set(stems) });
    }
  }
  if (subdirs.length >= 3 && subdirs.length <= 40 && subdirs.filter((s) => !GENERIC_FOLDER_WORDS.has(s.toLowerCase())).length >= Math.ceil(subdirs.length * 0.6)) {
    out.push({ label: "subfolders", members: new Set(subdirs) });
  }
  return out;
}

/** The default write-time advice implementation over one write, dispatching per-language syntax via `syntax.mirrorsAdvice`. */
export function adviceForCore(
  loaded: Loaded,
  file: string,
  text: string,
  existing = "",
  priorImports?: string,
  postEditText?: string | null,
): Advice[] {
  const found = adviceSyntaxForFile(file);
  if (found === undefined) return [];
  if (quietFile(loaded, file, existing === "" ? text : existing)) return [];
  const tuning = loaded.tuning;
  if (tuning?.files.some((f) => f.test(file)) === true) return [];
  const { syntax } = found;
  const out = new Map<string, Advice>();

  // 1. Migration arrows: warn when a write newly introduces an import `from` that history migrated to `to` inside `scope`,
  // and nudge to finish the migration when a write migrates `from` -> `to` leaving <= 5 callers left in scope.
  if (loaded.byMigration.size > 0) {
    const langTag = syntax.migrationLanguage;
    const incomingImports = syntax.extractImports(file, text);
    if (incomingImports.size > 0) {
      const priorText = priorImports ?? existing;
      const existingImports = priorText === "" ? new Set<string>() : syntax.extractImports(file, priorText);
      const selfMod = syntax.canonicalFile(file);
      const combinedText = existing === "" ? text : `${existing}\n${text}`;
      const hasLocalImport = hasProjectImport(file, combinedText);
      for (const imp of incomingImports) {
        if (existingImports.has(imp)) continue;
        for (const arrow of loaded.byMigration.get(`${langTag}\u0000${imp}`) ?? []) {
          if (!inScope(file, arrow.scope)) continue;
          const [fromMod] = splitImport(arrow.from);
          const [toMod, toSym] = splitImport(arrow.to);
          if (selfMod === fromMod || selfMod === toMod) continue;
          if (isSameFolderBarrelCaller(selfMod, fromMod, toMod)) continue;
          if (incomingImports.has(arrow.to) || existingImports.has(arrow.to)) continue;
          const fromExternal = fromMod.startsWith("node:") || fromMod.startsWith("@") || !fromMod.includes("/");
          const targetInternal = syntax.hasProjectImport !== undefined && (arrow.targetFile !== undefined || (!toMod.startsWith("node:") && !toMod.startsWith("@") && toMod.includes("/")));
          if (fromExternal && targetInternal && !hasLocalImport) continue;
          const family = `migration:${arrow.from}:${arrow.to}`;
          if (out.has(family) || tuning?.off.includes("migration") === true || tunedMigrationValues(tuning, [arrow.from])) continue;
          const commits = arrow.commits.slice(0, 2).join(", ");
          const scopeNote = arrow.scope === "" ? "" : `, under ${arrow.scope}`;
          const remNote = arrow.remaining !== undefined && arrow.remaining > 0 ? `; ${arrow.remaining} caller${arrow.remaining === 1 ? "" : "s"} left` : "";
          const suggestion = formatMigrationImport(arrow, file, loaded.index.importExtension);
          out.set(family, {
            family,
            cls: "migration",
            home: { name: toSym || posix.basename(toMod), file: arrow.targetFile ?? toMod, line: 0, exported: true },
            text: `Migration: \`${arrow.from}\` was migrated to \`${arrow.to}\` in ${arrow.files} files (${commits}${scopeNote}${remNote}). Use: ${suggestion}.`,
            values: [arrow.from],
          });
        }
      }
      // Near-finished migration nudge: only when we know the full post-edit file (`postEditText !== null`),
      // and `oldImp` is genuinely absent from the post-edit file while `arrow.to` is newly present,
      // leaving 1..5 other callers still using `from` in scope.
      const postImports =
        postEditText === null
          ? undefined
          : postEditText === undefined
            ? incomingImports
            : syntax.extractImports(file, postEditText);
      if (postImports !== undefined && existingImports.size > 0 && tuning?.off.includes("migration") !== true) {
        for (const oldImp of existingImports) {
          if (postImports.has(oldImp)) continue;
          for (const arrow of loaded.byMigration.get(`${langTag}\u0000${oldImp}`) ?? []) {
            if (!inScope(file, arrow.scope)) continue;
            if (!postImports.has(arrow.to) || existingImports.has(arrow.to)) continue;
            if (arrow.remaining === undefined) continue;
            // Never nudge finishing a migration into a target that is itself actively migrating away (stacked chain).
            if ((loaded.byMigration.get(`${langTag}\u0000${arrow.to}`) ?? []).some((next) => inScope(file, next.scope))) continue;
            const remainingAfter = Math.max(0, arrow.remaining - 1);
            if (remainingAfter < 1 || remainingAfter > 5) continue;
            const family = `migration-finish:${arrow.from}:${arrow.to}`;
            if (out.has(family) || tunedMigrationValues(tuning, [arrow.from])) continue;
            const [toMod, toSym] = splitImport(arrow.to);
            const others = (arrow.remainingFiles ?? []).filter((f) => f !== file).slice(0, 5);
            const scopeNote = arrow.scope === "" ? "" : ` under ${arrow.scope}`;
            const fileList = others.length === 0 ? "" : ` (${others.join(", ")})`;
            out.set(family, {
              family,
              cls: "migration",
              home: { name: toSym || posix.basename(toMod), file: arrow.targetFile ?? toMod, line: 0, exported: true },
              text: `Migration nearly complete: retiring \`${arrow.from}\` ==> \`${arrow.to}\` leaves only ${remainingAfter} other file${remainingAfter === 1 ? "" : "s"}${scopeNote}${fileList}. Finish migrating them now to avoid lasting dual-model debt.`,
              values: [arrow.from],
            });
          }
        }
      }
    }
  }

  // Migration-only language plugins (e.g. Python before full Mirrors calibration) stop after migration arrows.
  if (syntax.migrationsOnly === true || syntax.extractLists === undefined) return [...out.values()];

  let imported: Set<string> | undefined;
  const imports = (name: string): boolean => {
    imported ??= syntax.importedNames?.(text, existing) ?? new Set<string>();
    return imported.has(name);
  };
  const dirs = loaded.index.packageDirs ?? [];
  const packageOf = (f: string): string => dirs.filter((d) => f.startsWith(`${d}/`)).sort((x, y) => y.length - x.length)[0] ?? "";
  const mine = packageOf(file);
  const runs = new Set(loaded.index.runs ?? []);
  const skip = (home: Home & { copies: string[] }): boolean => home.file === file || home.copies.includes(file) || imports(home.name) || packageOf(home.file) !== mine || runs.has(home.file) || tuning?.files.some((f) => f.test(home.file)) === true;

  const code = syntax.stripComments !== undefined ? syntax.stripComments(text) : text;
  let bound: Set<string> | undefined;
  const add = (cls: AdviceClass, home: Home & { copies: string[] }, body: string, values: string[] = []): void => {
    const family = `${cls}:${home.file}:${home.name}`;
    if (out.has(family) || tuning?.off.includes(cls) === true || tunedValues(tuning, values)) return;
    bound ??= syntax.definedNames?.(text) ?? new Set<string>();
    out.set(family, { family, cls, home: { name: home.name, file: home.file, line: home.line, exported: home.exported }, values, text: `${body} ${reuse(loaded, file, home, syntax, existing === "" ? text : existing)}`, ...(bound.has(home.name) ? { second: true as const } : {}) });
  };

  // 2. Named constants: a quoted string the index names, written again in the role a constant holds.
  const roleOk = syntax.sameRole ?? (() => true);
  for (const m of scanQuotedStrings(code)) {
    const c = loaded.byValue.get(m.value);
    if (c !== undefined && !skip(c) && structured(c.value) && roleOk(code, m.index, m.length, c.value)) {
      add("constant", c, `Restatement: ${JSON.stringify(c.value)} is \`${c.name}\` in ${c.file}:${c.line}.`, [c.value]);
    }
  }

  // 3. Named lists, unnamed repeated inline lists, declared universes, and on-demand local folder checks.
  let folderSets: LocalFolderSet[] | undefined;
  const top = (f: string): string => f.split("/")[0] ?? "";
  for (const list of syntax.extractLists(code)) {
    const written = new Set(list.members);
    if (written.size < 3) continue;
    const seen = new Set<AdviceIndex["lists"][number]>();
    for (const member of list.members) for (const l of loaded.byMember.get(member) ?? []) seen.add(l);
    const equal = [...seen].filter((l) => !skip(l) && l.members.length === written.size && l.members.every((x) => written.has(x)) && (l.ordered !== true || list.asSet || l.members.join("\u0000") === [...written].join("\u0000")));
    if (equal.length > 0) {
      const named = equal.filter((l) => l.unnamed !== true);
      if (named.length > 0) {
        const { home: l, also } = oneHome(loaded, named, (bound ??= syntax.definedNames?.(text) ?? new Set<string>()));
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

    if (tuning?.off.includes("universe") === true || (existing !== "" && existing.includes(list.raw))) continue;
    let matchedUniverse = false;
    if (loaded.byUniverseMember.size > 0 && syntax.formatUniverseAdvice !== undefined) {
      const overlap = new Map<AdviceUniverse, number>();
      for (const mem of written) {
        for (const u of loaded.byUniverseMember.get(mem) ?? []) {
          const uLang = languageOfFile(u.file);
          if (uLang !== undefined && uLang !== found.language) continue;
          if (u.file === file || packageOf(u.file) !== mine || runs.has(u.file) || tuning?.files.some((f) => f.test(u.file)) === true) continue;
          if (doesReach(loaded, u.file, file) || loaded.index.importsOf?.[u.file]?.includes(file) === true || u.typeDeps?.includes(file) === true) continue;
          if (u.kind === "enum" && (code.includes(`Object.values(${u.name})`) || code.includes(`in ${u.name}`))) continue;
          if (u.kind === "keys" && (code.includes(`Object.keys(${u.name})`) || code.includes(`${u.name}.keys()`))) continue;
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
          const across = top(file) !== top(u.file) && (APART.has(top(file)) || APART.has(top(u.file)));
          out.set(family, {
            family,
            cls: "universe",
            home: { name: u.name, file: u.file, line: u.line, exported: true },
            values: [...u.members],
            text: syntax.formatUniverseAdvice(u, file, written.size, loaded.index.importExtension, across, missing),
          });
        }
        matchedUniverse = true;
      }
    }

    if (!matchedUniverse && loaded.root !== undefined) {
      folderSets ??= localFolderSets(loaded.root, file, loaded.index.testFolders, syntax);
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

  // 4. Named rules: exact regexes and equality chains matching named sets.
  if (syntax.extractRegexes !== undefined) {
    for (const r of syntax.extractRegexes(code)) {
      const matched = (loaded.byRegex.get(exactRegexKey(r.pattern, r.flags)) ?? []).filter((h) => !skip(h));
      if (matched.length === 0) continue;
      const { home: h, also } = oneHome(loaded, matched, (bound ??= syntax.definedNames?.(text) ?? new Set<string>()));
      add("rule", h, `Restatement: this pattern is \`${h.name}\` in ${h.file}:${h.line}${also}.`);
    }
  }
  if (syntax.extractEqualsChains !== undefined) {
    for (const members of syntax.extractEqualsChains(code)) {
      const matched = (loaded.bySet.get(setKey(members)) ?? []).filter((h) => !skip(h));
      if (matched.length === 0) continue;
      const { home: h, also } = oneHome(loaded, matched, (bound ??= syntax.definedNames?.(text) ?? new Set<string>()));
      add("rule", h, `Restatement: this chain of string tests accepts what \`${h.name}\` in ${h.file}:${h.line} accepts${also}.`);
    }
  }

  // 5. Parsers: structured JSON parser matching a named function's type and checked fields.
  if (syntax.extractParsers !== undefined) {
    for (const parsed of syntax.extractParsers(text)) {
      const fieldSet = new Set(parsed.fields);
      for (const p of loaded.byType.get(parsed.type) ?? []) {
        if (skip(p) || p.fields.length < 2 || !p.fields.every((f) => fieldSet.has(f))) continue;
        add("parser", p, `Restatement: this parses ${p.type} with the same ${p.fields.join(", ")} checks as \`${p.name}\` in ${p.file}:${p.line}.`);
      }
    }
  }
  return [...out.values()];
}

/** Backwards-compatible entry point for callers passing a Loaded index directly. */
export function adviceFor(
  loaded: Loaded,
  file: string,
  text: string,
  existing = "",
  priorImports?: string,
  postEditText?: string | null,
): Advice[] {
  return adviceForCore(loaded, file, text, existing, priorImports, postEditText);
}

/** Result of a standalone write-time advice lookup for one file. */
export interface FileAdviceResult {
  file: string;
  advice: Advice[];
  indexPresent: boolean;
  /** Present when coherence.config.json held an invalid restatements tuning block. */
  error?: string;
}

/**
 * Evaluate write-time advice for one project-relative file against the kept
 * `.coherence/mirrors/advice.json` index (and any configured custom Mirrors
 * provider). Runs in milliseconds in-process and never loads the full mirror
 * reading or tree-sitter parsers.
 */
export function adviseFile(
  root: string,
  file: string,
  text: string,
  options?: { existing?: string; priorImports?: string },
): FileAdviceResult {
  const kept = loadAdvice(root);
  if (kept === undefined) return { file, advice: [], indexPresent: false };
  const tuning = tuningAt(root);
  if (typeof tuning === "string") return { file, advice: [], indexPresent: true, error: tuning };
  return forProject(root, () => {
    const loaded: Loaded = { ...kept, tuning };
    const custom = hasCustomMirrorsPlugin(root) ? customAdviceProvider(root) : undefined;
    const advice =
      custom !== undefined
        ? custom.advise?.({
            root,
            file,
            text,
            ...(options?.existing === undefined ? {} : { existing: options.existing }),
            ...(options?.priorImports === undefined ? {} : { priorImports: options.priorImports }),
            index: loaded.index,
            tuning,
          }) ?? []
        : adviceForCore(loaded, file, text, options?.existing ?? "", options?.priorImports);
    return { file, advice, indexPresent: true };
  });
}

/** Provider-shaped advice entry point for `MirrorsProvider.advise` (exported via `@posthog/coherence/plugin`). */
export function adviceForProvider(input: MirrorAdviceInput): Advice[] {
  const loaded: Loaded = { ...loadedOf(input.index, input.root), ...(input.tuning === undefined ? {} : { tuning: input.tuning }) };
  return adviceForCore(loaded, input.file, input.text, input.existing ?? "", input.priorImports, input.postEditText);
}

/** Build the active custom MirrorsProvider for hook-time `advise()` calls (never statically imports `mirrors.ts`). */
function customAdviceProvider(root: string): MirrorsProvider | undefined {
  const swap = mirrorsSwapPlugin(root);
  const extenders = mirrorsExtenderPlugins(root);
  if (swap === undefined && extenders.length === 0) return undefined;
  const lazyRead: MirrorsProvider["read"] = async (r, options) => {
    const { readMirrorsCore } = await import("./mirrors.ts");
    return readMirrorsCore(r, options);
  };
  let provider: MirrorsProvider = { read: lazyRead, advise: adviceForProvider };
  const chain: { plugin: LoadedPlugin; role: "provides" | "extends" }[] = [
    ...(swap === undefined ? [] : [{ plugin: swap, role: "provides" as const }]),
    ...extenders.map((plugin) => ({ plugin, role: "extends" as const })),
  ];
  for (const { plugin, role } of chain) {
    const built = invokePluginSync(plugin, (mod) => {
      if (typeof mod.mirrors !== "function") {
        throw new Error(`plugin ${plugin.name} ${role} mirrors but its module exports no mirrors factory`);
      }
      return mod.mirrors({ root, base: provider });
    });
    if (!built.ok) throw new Error(`mirrors plugin "${built.plugin}" failed: ${built.reason}`);
    provider = built.value;
  }
  return provider;
}

/** A text with its comments blanked, line for line (C-style // and /* *\/ comments). */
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

/** Whether a quoted value plays the role its named constant holds (delegates to the file's plugin when provided). */
export function sameRole(text: string, at: number, length: number, value: string): boolean {
  if (/^var\(--/.test(value)) return false;
  const start = text.lastIndexOf("\n", at - 1) + 1;
  const end = text.indexOf("\n", at + length);
  const before = text.slice(start, at);
  const after = text.slice(at + length, end < 0 ? text.length : end);
  if (/^\s*[A-Za-z_$][\w$]*\s*=\s*$/.test(before) && text.lastIndexOf("enum ", at) >= 0) return false;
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
  if (/^\s*:/.test(after)) return false;
  if (/\bclass(?:Name)?\b|\b(?:clsx|cn|cva|twMerge|classnames|tw)\s*[(`]/.test(lead)) return false;
  if (/<[A-Za-z][\w.]*\s[^<>]*$/.test(lead) && /\s[A-Za-z_:][\w:.-]*\s*=\s*\{?\s*$/.test(before)) return false;
  return true;
}

export function structured(value: string): boolean {
  if (/\s/.test(value)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return true;
  if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) return true;
  if (/\//.test(value) && /[A-Za-z]/.test(value)) return true;
  if (/^(?:[\w-]+)?\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(value) || /^[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(value)) return true;
  if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(value) && /[a-z]/i.test(value)) return true;
  return /[A-Za-z]/.test(value) && /[-.:@]/.test(value);
}

function oneHome<H extends Home>(loaded: Loaded, homes: readonly H[], bound: ReadonlySet<string> = new Set()): { home: H; also: string } {
  const edges = loaded.index.importsOf ?? {};
  const counted = new Map<string, number>();
  const importers = (h: Home): number => {
    let n = counted.get(h.file);
    if (n === undefined) counted.set(h.file, (n = Object.values(edges).filter((to) => to.includes(h.file)).length));
    return n;
  };
  const again = (h: Home): number => Number(bound.has(h.name));
  const [home, ...rest] = [...homes].sort((x, y) => again(x) - again(y) || importers(y) - importers(x) || x.file.localeCompare(y.file) || x.line - y.line);
  const also = rest.length === 0 ? "" : ` (${rest.slice(0, 2).map((h) => `\`${h.name}\` in ${h.file}`).join(" and ")} ${rest.length === 1 ? "is itself a copy" : "are themselves copies"} of it)`;
  return { home: home!, also };
}

/* ------------------------------------------------------------ the session */

interface SessionAdvice {
  told: Record<string, string>;
  declined: string[];
  writes: Record<string, number>;
  checkedAt?: number;
  second?: Record<string, string>;
  seen?: Record<string, number>;
  toldFiles?: Record<string, string[]>;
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

/** Core-only variant of `sessionAdvice` that never dispatches to a custom Mirrors plugin (safe on the main hook thread). */
export function sessionAdviceCore(
  root: string,
  session: string | undefined,
  writes: readonly { file: string; text: string; existing?: string; priorImports?: string; postEditText?: string | null }[],
  now: () => number = Date.now,
  options?: { recheck?: boolean }
): { text: string; commit: () => void } {
  return runSessionAdvice(root, session, writes, now, options, false);
}

/**
 * What a session is told for these writes, and the commit that records it once
 * the line reached the host. Routes through a project's custom Mirrors provider
 * when configured (`provides: { mirrors: true }` or `extends: "mirrors"`).
 */
export function sessionAdvice(
  root: string,
  session: string | undefined,
  writes: readonly { file: string; text: string; existing?: string; priorImports?: string; postEditText?: string | null }[],
  now: () => number = Date.now,
  options?: { recheck?: boolean }
): { text: string; commit: () => void } {
  return runSessionAdvice(root, session, writes, now, options, true);
}

function runSessionAdvice(
  root: string,
  session: string | undefined,
  writes: readonly { file: string; text: string; existing?: string; priorImports?: string; postEditText?: string | null }[],
  now: () => number,
  options: { recheck?: boolean } | undefined,
  allowCustomProvider: boolean
): { text: string; commit: () => void } {
  const none = { text: "", commit: () => {} };
  const kept = loadAdvice(root);
  if (kept === undefined || session === undefined || writes.length === 0) return none;
  const tuning = tuningAt(root);
  if (typeof tuning === "string") return none;

  return forProject(root, () => {
    const loaded = { ...withOverlay(root, session, kept), tuning };
    const state = readSessionAdvice(root, session);
    const decline = (a: Advice, file: string, how: Decline["how"]): void => {
      state.declined.push(a.family);
      state.declines = { ...state.declines, [a.family]: { cls: a.cls, file, home: a.home, values: a.values, how } };
    };
    const custom = allowCustomProvider && hasCustomMirrorsPlugin(root) ? customAdviceProvider(root) : undefined;
    const say: { advice: Advice; file: string }[] = [];
    let changed = false;
    for (const w of writes) {
      const items =
        custom !== undefined
          ? custom.advise?.({ root, file: w.file, text: w.text, ...(w.existing === undefined ? {} : { existing: w.existing }), ...(w.priorImports === undefined ? {} : { priorImports: w.priorImports }), ...(w.postEditText === undefined ? {} : { postEditText: w.postEditText }), index: loaded.index, tuning }) ?? []
          : adviceForCore(loaded, w.file, w.text, w.existing ?? "", w.priorImports, w.postEditText);
      for (const a of items) {
        if (options?.recheck === true && state.told[a.family] !== undefined && state.toldFiles?.[a.family]?.includes(w.file) === true) continue;
        state.writes[a.family] = (state.writes[a.family] ?? 0) + 1;
        changed = true;
        if (state.declined.includes(a.family)) continue;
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
  });
}

export function adviceStopText(root: string, session: string | undefined): string {
  if (session === undefined || !existsSync(sessionPath(root, session))) return "";
  const state = readSessionAdvice(root, session);
  const both = Object.entries(state.second ?? {})
    .filter(([family, file]) => {
      const [, home, name] = family.split(":");
      if (home === undefined || name === undefined || state.declined.includes(family)) return false;
      try {
        return definesName(readFileSync(join(root, home), "utf8"), name, home) && definesName(readFileSync(join(root, file), "utf8"), name, file);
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

/** The files a shell command changed since this session last looked: tracked changes and untracked files, by their time, for any language with `syntax.mirrorsAdvice`. */
export function changedSince(root: string, session: string, files: readonly string[], now: () => number = Date.now): { file: string; text: string }[] {
  tuningAt(root);
  return forProject(root, () => {
    const state = readSessionAdvice(root, session);
    const since = state.checkedAt ?? now() - 10 * 60_000;
    const out: { file: string; text: string }[] = [];
    for (const file of files) {
      if (adviceSyntaxForFile(file) === undefined || out.length >= 20) continue;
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
  });
}
