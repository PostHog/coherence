/**
 * The mirror reading: the lists a project keeps by hand that must mirror
 * something defined elsewhere (the lexicon's defect family `hand-list`),
 * whose drift fails silently. Built from the spike of PR #94 (d-520846aa).
 *
 * Language-agnostic core: every tracked code file whose language plugin
 * supplies `syntax.mirrors` is extracted into `FileMirrorFacts` (off-loop),
 * and files in languages without a `mirrors` extractor are counted honestly in
 * `unread`. Projects may also wrap or replace the reading and advice engine
 * via `extends: "mirrors"` or `provides: { mirrors: true }` (e.g. after
 * `coherence plugin eject mirrors`).
 *
 * Everything is read from git objects at one revision, never the working
 * tree, so the reading holds still while an agent edits. It is advisory:
 * no hook ever computes it (recorded.ts keeps the last one for orient, and
 * a detached process takes a new one).
 */

import { execFileSync } from "../../core/index.ts";
import { readFileSync } from "node:fs";
import { basename, dirname, extname, join, posix } from "node:path";
import { declaredLanguageOf, type DeclaredLanguage } from "../../adapters/declared-config.ts";
import { isTestPath } from "../../adapters/adapter.ts";
import { underIgnored } from "../../adapters/project-files.ts";
import { DEFAULT_TEST_FOLDERS, readEnforcementConfig, storeVersion } from "../../records/index.ts";
import { invokePlugin } from "../../plugins/invoke.ts";
import { rulesDigest } from "./rules-digest.ts";
import { activeLanguages, forProject, isBundledSlot, languageOfFile, mirrorsExtenderPlugins, mirrorsSwapPlugin, syntaxOf } from "../../plugins/languages.ts";
import { MANIFEST, type LoadedPlugin } from "../../plugins/plugin.ts";
import { parseSpec } from "../../spec/grammar.ts";
import { regexWords } from "./predicates.ts";
import { Counts, Rarity, RARITY_MIN } from "./rarity.ts";
import { ADVICE_VERSION, adviceForProvider, isMigrationPath, mostlyFacts, pathEntry, tuningOf, type AdviceBoundaries, type AdviceIndex, type AdviceUniverse } from "./advice.ts";
import { adviceSyntaxForFile, migrationPathspecs } from "./import-scan.ts";
import { factsCache } from "./facts-cache.ts";
import { keptPacks, type Pack } from "./kept-log.ts";
import { adviceMigrationsOf, annotateMigrationProgress, detectStackedMigrations, readMigrations } from "./migrations.ts";
import { effectMotifsOf, type FunctionEffects } from "./motifs.ts";
import { ownerOf, restatementsOf, type DeclaredPair, type EqualsChainSite, type Exclusions, type ImportFact, type ParserSite, type Shape, type ValueSite } from "./restatements.ts";
import { DERIVED, DOC_FORMS, EXCLUSION_KEYS, type EffectMotif, type Finding, type Form, type Group, type MigrationArrow, type MirrorHistory, type MirrorReading, type Restatement, type SetRef, type Verdict } from "./model.ts";
import type { FileMirrorFacts, MirrorExtractor, MirrorOptions, MirrorsProvider } from "./plugin-types.ts";

export type { EffectMotif, Finding, Group, MigrationArrow, MirrorOptions, MirrorReading, SetRef, Verdict };

/** Why no reading could be taken. */
export class MirrorUnable extends Error {}

/* ---------------------------------------------------------------- reading */

interface NameSet {
  id: number;
  file: string;
  line: number;
  name: string;
  form: Form;
  members: string[];
  /** Declarations that came from one source node (an object's keys and its values) never pair. */
  origin: string;
  checked: boolean;
  /** A switch with a default clause: a label it lacks is handled, not missed. */
  open?: boolean;
  /** An object's keys: the named type the object is declared as or satisfies. */
  type?: string;
  /** An object's keys, read only by property access where it is declared. */
  record?: boolean;
  /** A list's declared member type. */
  elementType?: string;
  /** An alternation's surrounding words in its pattern. */
  context?: string[];
  /** A list bound at the module's top level, exported or not, and asked for membership, iterated or spread there (or exported). */
  topLevel?: boolean;
  exported?: boolean;
  usedAsSet?: boolean;
}

const FIXTURE = /fixture/;
const DOC_FILE = /\.md$/;
/** The Markdown read for candidates: the docs folder, every spec, the README. */
const READ_DOC = /(^docs\/|\.spec\.md$|^README\.md$)/;
/** Never the project's code wherever they sit, besides the folders the config ignores. */
const ALWAYS_IGNORED = ["node_modules", ".coherence"];

interface ModuleFacts {
  imports: { spec: string; typeOnly: boolean; names: string[] }[];
  dynamic?: string[];
  factsOnly?: boolean;
}

interface Context {
  root: string;
  rev: string;
  sets: NameSet[];
  modules: Map<string, ModuleFacts>;
  values: Map<string, ValueSite[]>;
  typed: Set<string>;
  untyped: Set<string>;
  shapes: Map<string, Shape[]>;
  isTest: (file: string) => boolean;
  counts: Counts;
  chains: EqualsChainSite[];
  parsers: ParserSite[];
  declarations: Map<string, { line: number; home: string; why: string }[]>;
  effects: FunctionEffects[];
  universes: AdviceUniverse[];
  /** Code files extracted by a language plugin's `syntax.mirrors`. */
  codeFiles: ReadonlySet<string>;
  /** Per-file language extractor, for import resolution and language-specific metadata. */
  extractorsByFile: ReadonlyMap<string, MirrorExtractor>;
  /** Distinct active language extractors used during this reading. */
  activeExtractors: readonly MirrorExtractor[];
}

/** The default (bundled) Mirrors rules digest. */
export const RULES: string = rulesDigest();

function git(root: string, args: string[], input?: string): Buffer {
  return execFileSync("git", args, { cwd: root, maxBuffer: 1024 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"], ...(input === undefined ? {} : { input }) });
}

/** Every file's text at the revision, through one cat-file process; paths relative to the root. */
function readAll(root: string, rev: string, files: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (files.length === 0) return out;
  const buf = git(root, ["cat-file", "--batch"], files.map((f) => `${rev}:./${f}`).join("\n") + "\n");
  let at = 0;
  for (const file of files) {
    const nl = buf.indexOf(10, at);
    const header = buf.subarray(at, nl).toString("utf8");
    const size = Number(header.split(" ")[2]);
    if (header.endsWith("missing") || Number.isNaN(size)) {
      at = nl + 1;
      continue;
    }
    out.set(file, buf.subarray(nl + 1, nl + 1 + size).toString("utf8"));
    at = nl + 1 + size + 1;
  }
  return out;
}

function configAt(root: string, rev: string): Record<string, unknown> {
  const text = readAll(root, rev, ["coherence.config.json"]).get("coherence.config.json");
  try {
    const parsed: unknown = text === undefined ? undefined : JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function ignoredAt(config: Record<string, unknown>): string[] {
  const ignore = config["ignore"];
  const own = Array.isArray(ignore) ? ignore.filter((v): v is string => typeof v === "string") : [];
  return own.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")).filter((f) => f !== "" && f !== ".");
}

export function exclusionsOf(config: Record<string, unknown>): Exclusions {
  const raw = config["restatements"];
  if (raw === undefined) return { data: [], scripts: [], values: [] };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new MirrorUnable(`coherence.config.json: restatements is an object of ${EXCLUSION_KEYS.join(", ")}`);
  const record = raw as Record<string, unknown>;
  const unknown = Object.keys(record).filter((k) => k !== "advice" && !(EXCLUSION_KEYS as readonly string[]).includes(k));
  if (unknown.length > 0) throw new MirrorUnable(`coherence.config.json: restatements has no key ${unknown.join(", ")}; it takes ${[...EXCLUSION_KEYS, "advice"].join(", ")}`);
  const strings = (key: string): string[] => {
    const v = record[key];
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.every((x): x is string => typeof x === "string" && x !== "")) throw new MirrorUnable(`coherence.config.json: restatements.${key} is a list of ${key === "values" ? "regular expressions" : "globs"}`);
    return v;
  };
  const glob = (entry: string): { entry: string; test: (file: string) => boolean } => ({ entry, test: pathEntry(entry) });
  const values = strings("values").map((entry) => {
    try {
      const re = new RegExp(entry);
      return { entry, test: (value: string) => re.test(value) };
    } catch (error) {
      throw new MirrorUnable(`coherence.config.json: restatements.values ${JSON.stringify(entry)} is not a regular expression (${(error as Error).message})`);
    }
  });
  const tuning = tuningOf(config);
  if (typeof tuning === "string") throw new MirrorUnable(`coherence.config.json: ${tuning}`);
  return { data: strings("data").map(glob), scripts: strings("scripts").map(glob), values };
}

function addValue(ctx: Context, value: string, site: ValueSite): void {
  const at = ctx.values.get(value);
  if (at === undefined) ctx.values.set(value, [site]);
  else at.push(site);
}

function addSet(ctx: Context, s: Omit<NameSet, "id" | "members"> & { members: readonly string[] }): void {
  const members = [...new Set(s.members)];
  if (members.length < 2) return;
  if (!members.every(nameLike)) return;
  ctx.sets.push({ ...s, members, id: ctx.sets.length });
}

function nameLike(value: string): boolean {
  if (value === "" || value.length > 60) return false;
  if (/[\n`{}()<>\\^$*+?[\]]/.test(value)) return false;
  return value.trim().split(/\s+/).length <= 3;
}

/* --------------------------------------------------- shared pattern helpers */

function plainAlternative(alt: string): string | undefined {
  const unescaped = alt.replace(/\\([.\-/])/g, "$1");
  return /^[\w.\-/ ]+$/.test(unescaped) && /\w/.test(unescaped) ? unescaped : undefined;
}

function splitTopLevel(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === "|" && depth === 0) {
      out.push(body.slice(from, i));
      from = i + 1;
    }
  }
  out.push(body.slice(from));
  return out;
}

/** The alternations in a regular expression's source: every group, and the whole pattern, whose alternatives are all plain. */
export function regexAlternations(source: string): string[][] {
  const out: string[][] = [];
  const consider = (body: string): void => {
    const alts = splitTopLevel(body);
    if (alts.length < 2) return;
    const plain = alts.map(plainAlternative);
    if (plain.every((a) => a !== undefined)) out.push(plain as string[]);
  };
  const stack: number[] = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "[") {
      while (i < source.length && source[i] !== "]") i += source[i] === "\\" ? 2 : 1;
      continue;
    }
    if (ch === "(") stack.push(i);
    else if (ch === ")" && stack.length > 0) {
      const open = stack.pop()!;
      consider(source.slice(open + 1, i).replace(/^\?(?::|<?[=!]|<\w+>)/, ""));
    }
  }
  consider(source.replace(/^\^|\$$/g, "").replace(/^\\b|\\b$/g, ""));
  return out;
}

/** Alternations written in a string: the whole string (`Bash|Edit|Write`) or a placeholder (`<review|ci|probe>`), with the flag before it. */
export function stringAlternations(text: string): { members: string[]; label: string }[] {
  const out: { members: string[]; label: string }[] = [];
  if (text.includes("|") && text.split("|").every((p) => /^[\w.-]+$/.test(p))) out.push({ members: text.split("|"), label: "" });
  for (const m of text.matchAll(/<([^<>\n]+)>/g)) {
    const inner = m[1]!;
    if (!inner.includes("|")) continue;
    const parts = inner.split("|");
    if (!parts.every((p) => /^[\w.\- ]+$/.test(p))) continue;
    const before = text.slice(Math.max(0, (m.index ?? 0) - 64), m.index ?? 0);
    const flag = /(--[\w-]+)\s+$/.exec(before)?.[1] ?? "";
    out.push({ members: parts.map((s) => s.trim()), label: flag });
  }
  return out;
}

/**
 * Validate a language plugin extractor's `FileMirrorFacts` payload so a field
 * typo (such as `{ name }` instead of `{ fn }` on `effects`) fails loudly at
 * `readMirrors` and `plugin check` instead of rendering `undefined:line`.
 */
export function fileMirrorFactsProblems(file: string, facts: unknown): string[] {
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isObj(facts) || !Array.isArray(facts["sets"]) || !Array.isArray(facts["values"]) || !Array.isArray(facts["imports"])) {
    return [`mirrors.extract(${file}) did not return { sets, values, imports }`];
  }
  const problems: string[] = [];
  for (let i = 0; i < facts["sets"].length; i++) {
    const s = facts["sets"][i];
    if (!isObj(s) || typeof s["line"] !== "number" || typeof s["name"] !== "string" || typeof s["form"] !== "string" || !Array.isArray(s["members"]) || typeof s["origin"] !== "string" || typeof s["checked"] !== "boolean") {
      problems.push(`mirrors.extract(${file}).sets[${i}] must have { line: number, name: string, form: string, members: string[], origin: string, checked: boolean }`);
      break;
    }
  }
  for (let i = 0; i < facts["values"].length; i++) {
    const v = facts["values"][i];
    if (!isObj(v) || typeof v["value"] !== "string" || !isObj(v["site"]) || typeof v["site"]["file"] !== "string" || typeof v["site"]["line"] !== "number") {
      problems.push(`mirrors.extract(${file}).values[${i}] must have { value: string, site: { file: string, line: number } }`);
      break;
    }
  }
  for (let i = 0; i < facts["imports"].length; i++) {
    const imp = facts["imports"][i];
    if (!isObj(imp) || typeof imp["spec"] !== "string" || typeof imp["typeOnly"] !== "boolean" || !Array.isArray(imp["names"])) {
      problems.push(`mirrors.extract(${file}).imports[${i}] must have { spec: string, typeOnly: boolean, names: string[] }`);
      break;
    }
  }
  if (facts["effects"] !== undefined) {
    if (!Array.isArray(facts["effects"])) {
      problems.push(`mirrors.extract(${file}).effects must be an array`);
    } else {
      for (let i = 0; i < facts["effects"].length; i++) {
        const e = facts["effects"][i];
        if (!isObj(e)) {
          problems.push(`mirrors.extract(${file}).effects[${i}] must be an object`);
          break;
        }
        if (typeof e["fn"] !== "string" || e["fn"] === "") {
          const hint = typeof e["name"] === "string" ? " (found `name`; use `fn`)" : "";
          problems.push(`mirrors.extract(${file}).effects[${i}] must have a non-empty string \`fn\`${hint}`);
          break;
        }
        if (typeof e["file"] !== "string" || typeof e["line"] !== "number" || typeof e["exported"] !== "boolean" || !Array.isArray(e["primitives"]) || !e["primitives"].every((p) => typeof p === "string")) {
          problems.push(`mirrors.extract(${file}).effects[${i}] must have { file: string, fn: string, line: number, exported: boolean, primitives: string[] }`);
          break;
        }
      }
    }
  }
  if (facts["universes"] !== undefined) {
    if (!Array.isArray(facts["universes"])) {
      problems.push(`mirrors.extract(${file}).universes must be an array`);
    } else {
      for (let i = 0; i < facts["universes"].length; i++) {
        const u = facts["universes"][i];
        if (!isObj(u) || typeof u["kind"] !== "string" || typeof u["name"] !== "string" || typeof u["file"] !== "string" || typeof u["line"] !== "number" || !Array.isArray(u["members"])) {
          problems.push(`mirrors.extract(${file}).universes[${i}] must have { kind, name, file, line, members }`);
          break;
        }
      }
    }
  }
  const strArray = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === "string");
  if (facts["chains"] !== undefined) {
    if (!Array.isArray(facts["chains"])) {
      problems.push(`mirrors.extract(${file}).chains must be an array`);
    } else {
      for (let i = 0; i < facts["chains"].length; i++) {
        const ch = facts["chains"][i];
        if (!isObj(ch) || typeof ch["file"] !== "string" || typeof ch["line"] !== "number" || !strArray(ch["members"]) || typeof ch["text"] !== "string") {
          problems.push(`mirrors.extract(${file}).chains[${i}] must have { file: string, line: number, members: string[], text: string }`);
          break;
        }
      }
    }
  }
  if (facts["parsers"] !== undefined) {
    if (!Array.isArray(facts["parsers"])) {
      problems.push(`mirrors.extract(${file}).parsers must be an array`);
    } else {
      for (let i = 0; i < facts["parsers"].length; i++) {
        const p = facts["parsers"][i];
        if (!isObj(p) || typeof p["file"] !== "string" || typeof p["line"] !== "number" || typeof p["name"] !== "string" || typeof p["exported"] !== "boolean" || typeof p["type"] !== "string" || !strArray(p["fields"])) {
          problems.push(`mirrors.extract(${file}).parsers[${i}] must have { file: string, line: number, name: string, exported: boolean, type: string, fields: string[] }`);
          break;
        }
      }
    }
  }
  if (facts["declarations"] !== undefined) {
    if (!Array.isArray(facts["declarations"])) {
      problems.push(`mirrors.extract(${file}).declarations must be an array`);
    } else {
      for (let i = 0; i < facts["declarations"].length; i++) {
        const d = facts["declarations"][i];
        if (!isObj(d) || typeof d["line"] !== "number" || typeof d["home"] !== "string" || typeof d["why"] !== "string") {
          problems.push(`mirrors.extract(${file}).declarations[${i}] must have { line: number, home: string, why: string }`);
          break;
        }
      }
    }
  }
  if (facts["shapes"] !== undefined) {
    if (!isObj(facts["shapes"])) {
      problems.push(`mirrors.extract(${file}).shapes must be a record of shape arrays`);
    } else {
      outer: for (const [shapeName, list] of Object.entries(facts["shapes"])) {
        if (!Array.isArray(list)) {
          problems.push(`mirrors.extract(${file}).shapes[${JSON.stringify(shapeName)}] must be an array`);
          break;
        }
        for (let i = 0; i < list.length; i++) {
          const sh = list[i];
          if (!isObj(sh) || !strArray(sh["fields"]) || !strArray(sh["optional"]) || typeof sh["indexed"] !== "boolean" || !strArray(sh["bases"])) {
            problems.push(`mirrors.extract(${file}).shapes[${JSON.stringify(shapeName)}][${i}] must have { fields: string[], optional: string[], indexed: boolean, bases: string[] }`);
            break outer;
          }
        }
      }
    }
  }
  return problems;
}

function mergeFileFacts(ctx: Context, file: string, facts: FileMirrorFacts): void {
  const problems = fileMirrorFactsProblems(file, facts);
  if (problems.length > 0) throw new MirrorUnable(problems.join("; "));
  const mod: ModuleFacts = {
    imports: facts.imports,
    ...(facts.dynamic === undefined || facts.dynamic.length === 0 ? {} : { dynamic: facts.dynamic }),
    ...(facts.factsOnly === undefined ? {} : { factsOnly: facts.factsOnly }),
  };
  ctx.modules.set(file, mod);
  if (facts.untyped === true) ctx.untyped.add(file);
  for (const s of facts.sets) addSet(ctx, { ...s, file });
  for (const v of facts.values) addValue(ctx, v.value, v.site);
  for (const t of facts.typed ?? []) ctx.typed.add(t);
  if (facts.shapes !== undefined) {
    for (const [name, list] of Object.entries(facts.shapes)) {
      ctx.shapes.set(name, [...(ctx.shapes.get(name) ?? []), ...list]);
    }
  }
  for (const ch of facts.chains ?? []) ctx.chains.push(ch);
  for (const p of facts.parsers ?? []) ctx.parsers.push(p);
  if (facts.declarations !== undefined && facts.declarations.length > 0) ctx.declarations.set(file, facts.declarations);
  for (const e of facts.effects ?? []) ctx.effects.push(e);
  for (const u of facts.universes ?? []) ctx.universes.push(u);
  for (const id of facts.identifiers ?? []) ctx.counts.add(id);
  for (const str of facts.strings ?? []) ctx.counts.addText(str);
}

/* -------------------------------------------------------- docs: candidates */

function readDoc(ctx: Context, file: string, text: string): void {
  let table: { line: number; keys: string[]; heading: string } | undefined;
  let heading = "";
  const flushTable = (): void => {
    if (table !== undefined) addSet(ctx, { file, line: table.line, name: `table under "${table.heading}"`, form: "doc-table", members: table.keys, origin: `${file}:table:${table.line}`, checked: false });
    table = undefined;
  };
  text.split("\n").forEach((raw, index) => {
    const n = index + 1;
    if (/^#+ /.test(raw)) heading = raw.replace(/^#+ /, "").slice(0, 50);
    if (/^\|/.test(raw)) {
      const cell = raw.split("|")[1] ?? "";
      const names = [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
      if (names.length > 0) {
        table ??= { line: n, keys: [], heading };
        table.keys.push(...names);
      }
    } else flushTable();
    for (const alt of stringAlternations(raw)) addSet(ctx, { file, line: n, name: `${heading} ${alt.label}`.trim(), form: "doc-alternation", members: alt.members, origin: `${file}:${n}:${alt.members.join("|")}`, checked: false });
    for (const m of raw.matchAll(/(?:\b[\w-]{1,24}\b, ){2,}\b[\w-]{1,24}\b,? (?:or|and) \b[\w-]{1,24}\b/g)) {
      const members = m[0].split(/,? (?:or|and) |, /).map((s) => s.trim());
      addSet(ctx, { file, line: n, name: `${heading} (prose)`, form: "prose", members, origin: `${file}:${n}:${m.index}`, checked: false });
    }
  });
  flushTable();
}

/* ---------------------------------------------------- manifests: candidates */

function readManifest(ctx: Context, file: string, text: string): void {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return;
  }
  const lines = text.split("\n");
  const lineOf = (needle: string): number => lines.findIndex((l) => l.includes(needle)) + 1;
  const walk = (v: unknown, path: string): void => {
    if (typeof v === "string") {
      ctx.counts.addText(v);
      if (v !== "") addValue(ctx, v, { file, line: lineOf(JSON.stringify(v)), exported: false });
    } else if (Array.isArray(v)) {
      if (v.length >= 2 && v.every((x) => typeof x === "string")) {
        const key = path.slice(path.lastIndexOf(".") + 1);
        addSet(ctx, { file, line: lineOf(JSON.stringify(key)) || 1, name: path, form: "array", members: v as string[], origin: `${file}:${path}`, checked: false });
      }
      v.forEach((x, i) => walk(x, `${path}[${i}]`));
    } else if (v !== null && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) walk(x, path === "" ? k : `${path}.${k}`);
    }
  };
  walk(data, "");
}

function declaredMirrors(texts: ReadonlyMap<string, string>, tracked: ReadonlySet<string>): DeclaredPair[] {
  const out: DeclaredPair[] = [];
  for (const [file, text] of texts) {
    if (!file.endsWith(".spec.md")) continue;
    const folder = dirname(file);
    const at = (f: string): string => [posix.normalize(posix.join(folder, f)), posix.normalize(f)].find((c) => tracked.has(c)) ?? f;
    for (const m of parseSpec(text, file).mirrors) {
      if (m.recipe === undefined || m.recipe.kind === "closure") continue;
      out.push({ list: `${at(m.file)}:${m.name}`, partner: `${at(m.recipe.file)}:${m.recipe.name}` });
    }
  }
  return out;
}

/* --------------------------------------------------------- the universes */

interface Universes {
  closureFiles: Map<number, Map<string, string>>;
  hasClosure: Set<number>;
  closureOf: Map<number, { of: string[]; list?: string }>;
}

function resolveImportOf(ctx: Context, tracked: ReadonlySet<string>, from: string, spec: string): string | undefined {
  return ctx.extractorsByFile.get(from)?.resolveImport?.(tracked, from, spec);
}

function universes(ctx: Context, paths: readonly string[]): Universes {
  const isTest = ctx.isTest;
  const tracked = new Set(paths);
  const filesByDir = new Map<string, string[]>();
  for (const p of paths) {
    if (!ctx.codeFiles.has(p) && !DOC_FILE.test(p)) continue;
    const d = dirname(p);
    filesByDir.set(d, [...(filesByDir.get(d) ?? []), p]);
  }
  for (const [dir, files] of filesByDir) {
    const own = files.filter((f) => !isTest(f) && ctx.codeFiles.has(f));
    addSet(ctx, { file: dir, line: 0, name: `files in ${dir}/`, form: "folder", members: own.map((f) => basename(f)), origin: `folder:${dir}`, checked: false });
  }

  const closure = (starts: string[], dirs: ReadonlySet<string>): string[] => {
    const seen = new Set(starts);
    const queue = [...starts];
    while (queue.length > 0) {
      const at = queue.pop()!;
      for (const imp of ctx.modules.get(at)?.imports ?? []) {
        if (imp.typeOnly) continue;
        const to = resolveImportOf(ctx, tracked, at, imp.spec);
        if (to === undefined || !dirs.has(dirname(to)) || isTest(to) || seen.has(to)) continue;
        seen.add(to);
        queue.push(to);
      }
    }
    return [...seen];
  };

  const filesNamed = (members: string[]): { home: string; files: string[]; spell: (file: string) => string } | undefined => {
    if (!members.every((m) => languageOfFile(m) !== undefined)) return undefined;
    for (const home of filesByDir.keys()) {
      const files = members.map((m) => posix.normalize(`${home}/${m}`));
      if (files.every((f) => tracked.has(f) && ctx.codeFiles.has(f))) return { home, files, spell: (f) => posix.relative(home, f) };
    }
    const fromSrc = members.map((m) => `src/${m}`);
    if (fromSrc.every((f) => tracked.has(f) && ctx.codeFiles.has(f))) return { home: "src", files: fromSrc, spell: (f) => posix.relative("src", f) };
    return undefined;
  };

  const out: Universes = { closureFiles: new Map(), hasClosure: new Set(), closureOf: new Map() };
  const literalCount = ctx.sets.length;
  for (const s of ctx.sets.slice(0, literalCount)) {
    if (DERIVED.has(s.form)) continue;
    const named = filesNamed(s.members);
    if (named === undefined) continue;
    const reach = closure(named.files, new Set(named.files.map((f) => dirname(f))));
    const id = ctx.sets.length;
    addSet(ctx, { file: named.home, line: 0, name: `import closure of ${s.name} (${s.file}:${s.line})`, form: "closure", members: reach.map(named.spell), origin: `closure:${s.id}`, checked: false });
    if (ctx.sets.length > id) {
      out.closureFiles.set(id, new Map(reach.map((f) => [named.spell(f), f])));
      out.closureOf.set(id, { of: s.members, list: `${s.file}:${s.line}` });
    }
    out.hasClosure.add(s.id);
  }
  for (const [dir, files] of filesByDir) {
    const index = files.find((f) => ctx.codeFiles.has(f) && adviceSyntaxForFile(f)?.syntax.isIndexFile?.(f) === true);
    if (index === undefined) continue;
    const id = ctx.sets.length;
    const reach = closure([index], new Set([dir]));
    addSet(ctx, { file: index, line: 0, name: `import closure of ${index}`, form: "closure", members: reach.map((f) => basename(f)), origin: `closure:${index}`, checked: false });
    if (ctx.sets.length > id) {
      out.closureFiles.set(id, new Map(reach.map((f) => [basename(f), f])));
      out.closureOf.set(id, { of: [basename(index)] });
    }
  }
  return out;
}

/* --------------------------------------------------------------- matching */

export function stripped(members: readonly string[]): string[] | undefined {
  if (members.length < 2) return undefined;
  let pre = members[0]!;
  let suf = members[0]!;
  for (const m of members) {
    while (!m.startsWith(pre)) pre = pre.slice(0, -1);
    while (!m.endsWith(suf)) suf = suf.slice(1);
  }
  pre = pre.replace(/[^/.\-_:]*$/, "");
  suf = suf.replace(/^[^/.\-_:]*/, "");
  if (pre === "" && suf === "") return undefined;
  const out = members.map((m) => m.slice(pre.length, m.length - suf.length));
  if (out.some((m) => m === "") || new Set(out).size !== out.length) return undefined;
  return out;
}

interface Variant {
  set: number;
  members: string[];
}

interface Working {
  a: NameSet;
  b: NameSet;
  verdict: Verdict;
  shared: string[];
  onlyA: string[];
  onlyB: string[];
  union?: NameSet;
  jaccard: number;
  containment: number;
  overlap: number;
  copiesA: NameSet[];
  copiesB: NameSet[];
  score: number;
  overlapScore: number;
  historyScore: number;
  history?: MirrorHistory;
}

const literal = (s: NameSet): boolean => !DERIVED.has(s.form) && !s.checked;

function match(ctx: Context, u: Universes, all: boolean): { findings: Working[]; find: (i: number) => number } {
  const { sets } = ctx;
  const variants: Variant[] = [];
  for (const s of sets) {
    variants.push({ set: s.id, members: s.members });
    const st = stripped(s.members);
    if (st !== undefined) variants.push({ set: s.id, members: st });
  }

  const df = new Map<string, number>();
  for (const s of sets) for (const m of new Set([...s.members, ...(stripped(s.members) ?? [])])) df.set(m, (df.get(m) ?? 0) + 1);
  const n = sets.length;
  const idf = (m: string): number => Math.log(1 + n / (df.get(m) ?? 1));

  const index = new Map<string, number[]>();
  variants.forEach((v, i) => {
    for (const m of v.members) {
      const at = index.get(m);
      if (at === undefined) index.set(m, [i]);
      else at.push(i);
    }
  });

  const pairBest = new Map<string, { va: Variant; vb: Variant; shared: string[] }>();
  for (let i = 0; i < variants.length; i++) {
    const va = variants[i]!;
    const counts = new Map<number, number>();
    for (const m of va.members) for (const j of index.get(m) ?? []) if (j > i) counts.set(j, (counts.get(j) ?? 0) + 1);
    for (const [j, count] of counts) {
      if (count < 2) continue;
      const vb = variants[j]!;
      if (va.set === vb.set) continue;
      const A = sets[va.set]!;
      const B = sets[vb.set]!;
      if (A.origin === B.origin) continue;
      if (!literal(A) && !literal(B)) continue;
      if (DOC_FORMS.has(A.form) && DOC_FORMS.has(B.form)) continue;
      if ((A.form === "folder" && u.hasClosure.has(B.id)) || (B.form === "folder" && u.hasClosure.has(A.id))) continue;
      const key = `${Math.min(A.id, B.id)}:${Math.max(A.id, B.id)}`;
      const setB = new Set(vb.members);
      const shared = va.members.filter((m) => setB.has(m));
      const prev = pairBest.get(key);
      if (prev === undefined || shared.length > prev.shared.length) pairBest.set(key, { va, vb, shared });
    }
  }

  const findings: Working[] = [];
  for (const { va, vb, shared } of pairBest.values()) {
    let A = sets[va.set]!;
    let B = sets[vb.set]!;
    let ma = va.members;
    let mb = vb.members;
    if (!literal(A) && literal(B)) {
      [A, B] = [B, A];
      [ma, mb] = [mb, ma];
    }
    const sb = new Set(mb);
    const sa = new Set(ma);
    const onlyA = ma.filter((m) => !sb.has(m));
    const onlyB = mb.filter((m) => !sa.has(m));
    const jaccard = shared.length / new Set([...ma, ...mb]).size;
    const containment = shared.length / Math.min(ma.length, mb.length);
    const overlap = shared.reduce((sum, m) => sum + idf(m), 0);
    const bothLiteral = literal(A) && literal(B);
    let verdict: Verdict | undefined;
    if (onlyA.length === 0 && onlyB.length === 0) verdict = bothLiteral ? "duplicate" : "latent";
    else if (containment >= 0.8 && jaccard >= 0.3) verdict = bothLiteral && jaccard >= 0.6 ? "duplicate" : "drifted";
    const openSubset = (s: NameSet, only: string[]): boolean => s.form === "cases" && s.open === true && only.length === 0;
    if (openSubset(A, onlyA) || openSubset(B, onlyB)) verdict = undefined;
    if ((DOC_FORMS.has(A.form) || DOC_FORMS.has(B.form)) && jaccard < 0.6) verdict = undefined;
    if (verdict === undefined && !all) continue;
    findings.push({ a: A, b: B, verdict: verdict ?? "drifted", shared, onlyA, onlyB, jaccard, containment, overlap, score: 0, overlapScore: 0, historyScore: 0, copiesA: [], copiesB: [] });
  }

  const parent = sets.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  for (const f of findings) if (f.onlyA.length === 0 && f.onlyB.length === 0) parent[find(f.a.id)] = find(f.b.id);
  const clusterOf = new Map<number, NameSet[]>();
  for (const s of sets) clusterOf.set(find(s.id), [...(clusterOf.get(find(s.id)) ?? []), s]);
  const kept = new Map<string, Working>();
  for (const f of findings) {
    const ka = find(f.a.id);
    const kb = find(f.b.id);
    const key = ka === kb ? `${ka}` : `${Math.min(ka, kb)}:${Math.max(ka, kb)}`;
    f.copiesA = clusterOf.get(ka)!;
    f.copiesB = ka === kb ? [] : clusterOf.get(kb)!;
    const prev = kept.get(key);
    if (prev === undefined || f.overlap > prev.overlap || (f.overlap === prev.overlap && f.a.checked && !prev.a.checked)) kept.set(key, f);
  }
  const out: Working[] = [];
  for (const f of kept.values()) {
    const every = [...f.copiesA, ...f.copiesB];
    const literals = every.filter((s) => literal(s) && !DOC_FORMS.has(s.form));
    if (literals.length === 0) continue;
    const derived = every.filter((s) => DERIVED.has(s.form));
    if (literals.length === 1 && derived.length === 0 && f.onlyA.length === 0 && f.onlyB.length === 0) continue;
    if (f.copiesB.length === 0) f.verdict = literals.length >= 2 ? "duplicate" : "latent";
    out.push(f);
  }
  for (const f of out) {
    if (f.onlyA.length === 0 && f.onlyB.length === 0) continue;
    const extra = f.onlyA.length > 0 && f.onlyB.length === 0 ? f.onlyA : f.onlyB.length > 0 && f.onlyA.length === 0 ? f.onlyB : undefined;
    if (extra === undefined) continue;
    const whole = new Set(extra === f.onlyA ? [...f.shared, ...f.onlyA] : [...f.shared, ...f.onlyB]);
    for (const vi of index.get(extra[0]!) ?? []) {
      const v = variants[vi]!;
      const C = sets[v.set]!;
      if (C === f.a || C === f.b || find(C.id) === find(f.a.id) || find(C.id) === find(f.b.id)) continue;
      if (extra.every((m) => v.members.includes(m)) && v.members.every((m) => whole.has(m))) {
        f.union = C;
        f.verdict = "latent";
        break;
      }
    }
  }
  return { findings: out, find };
}

/* ---------------------------------------------------------------- history */

interface FileDiff {
  added: string[];
  removed: string[];
  created: boolean;
}
interface Commit {
  sha: string;
  subject: string;
  files: Map<string, FileDiff>;
}

export const HISTORY_COMMITS = 5000;
const HISTORY_PACK_SHAPE = "history-pack-1";
export const HISTORY_LINES = 3_000_000;

type HistoryRow = [sha: string, subject: string, lines: number];
type PathEntry = [row: number, created: 0 | 1, added: string[], removed: string[]];

export interface CommitHistory {
  size: number;
  truncated: boolean;
  shaOf(ordinal: number): string;
  subjectOf(ordinal: number): string;
  paths(): string[];
  diffsOf(path: string): readonly { ordinal: number; diff: FileDiff }[];
}

function isHistoryRow(row: unknown): row is HistoryRow {
  return Array.isArray(row) && row.length === 3 && typeof row[0] === "string" && typeof row[1] === "string" && Number.isSafeInteger(row[2]);
}

function isPathEntry(entry: unknown): entry is PathEntry {
  return Array.isArray(entry) && entry.length === 4 && Number.isSafeInteger(entry[0]) && (entry[1] === 0 || entry[1] === 1) && Array.isArray(entry[2]) && Array.isArray(entry[3]);
}

export async function readHistory(root: string, rev: string, ignored: readonly string[], bounds: { commits: number; lines: number } = { commits: HISTORY_COMMITS, lines: HISTORY_LINES }): Promise<CommitHistory> {
  const specs = [...new Set([...migrationPathspecs(), "*.md"])].map((g) => `:(glob)**/${g}`);
  const excludes = ignored.flatMap((f) => (f.includes("/") ? [`:(exclude)${f}`] : [`:(exclude,glob)**/${f}`, `:(exclude,glob)**/${f}/**`]));
  const selection = ["--no-merges", "--no-renames", "--relative", `--max-count=${bounds.commits + 1}`];
  const chain = keptPacks(root, "history", ["-p", "--unified=0", ...selection, "--no-color", "--format=@@@%H%x09%s"], rev, [...specs, ...excludes], () => `lines=${bounds.lines}+${storeVersion(root, HISTORY_PACK_SHAPE, ["readings/mirrors/mirrors.ts"])}`, isHistoryRow, { options: selection, shaOf: ([sha]) => sha });
  const rows: HistoryRow[] = [];
  const groups = new Map<string, PathEntry[]>();
  let tail: number | undefined;
  let freshCommits = 0;
  let freshLines = 0;
  const isPastBounds = (): boolean => freshCommits >= bounds.commits || freshLines >= bounds.lines;
  if (chain.fresh !== undefined) {
    let row: HistoryRow | undefined;
    let entry: PathEntry | undefined;
    for await (const line of chain.fresh.lines) {
      if (line.startsWith("@@@")) {
        if (isPastBounds()) {
          tail = 0;
          break;
        }
        const [sha, subject] = line.slice(3).split("\t");
        row = [sha!, subject ?? "", 0];
        rows.push(row);
        freshCommits++;
        entry = undefined;
        continue;
      }
      if (row === undefined) continue;
      if (line.startsWith("diff --git ")) {
        const path = line.slice(line.lastIndexOf(" b/") + 3);
        entry = [rows.length - 1, 0, [], []];
        const list = groups.get(path) ?? [];
        if (list[list.length - 1]?.[0] === entry[0]) list.pop();
        list.push(entry);
        groups.set(path, list);
        continue;
      }
      if (entry === undefined) continue;
      if (line.startsWith("new file mode")) {
        entry[1] = 1;
        continue;
      }
      if (line.startsWith("+++") || line.startsWith("---") || (!line.startsWith("+") && !line.startsWith("-"))) continue;
      freshLines++;
      row[2]++;
      if (row[2] > bounds.lines) {
        rows.pop();
        freshCommits--;
        for (const list of groups.values()) if (list[list.length - 1]?.[0] === rows.length) list.pop();
        tail = row[2];
        break;
      }
      (line.startsWith("+") ? entry[2] : entry[3]).push(line.slice(1));
    }
  }
  const { error: spawnErr, code: exitCode } = chain.fresh?.ended() ?? { code: 0 };
  const isFreshCut = tail !== undefined;
  const isFreshFailed = spawnErr !== undefined || (!isFreshCut && exitCode !== 0);
  const packs = isFreshFailed || (isFreshCut && chain.order === undefined) ? [] : chain.packs;
  const sources: (readonly HistoryRow[])[] = [rows, ...packs.map((pack) => pack.rows)];
  const { placed, isCutShort } = isFreshFailed ? { placed: rows.map((_, row): RowAt => [0, row]), isCutShort: isFreshCut } : placedRows(sources, packs, chain.order, isFreshCut);
  let commitsTaken = 0;
  let linesRead = 0;
  for (const [source, row] of placed) {
    const lines = sources[source]![row]![2];
    if (commitsTaken >= bounds.commits || linesRead >= bounds.lines || lines > bounds.lines) break;
    commitsTaken++;
    linesRead += lines;
  }
  const isCut = isCutShort || commitsTaken < placed.length;
  chain.keep({ rows, tail, order: chain.order, groups }, packs.length, isCut);
  if (!isCut && (spawnErr !== undefined || (exitCode !== null && exitCode !== 0 && rows.length === 0))) {
    throw new MirrorUnable(`git log failed at ${rev}: ${spawnErr?.message ?? `exit ${exitCode}`}`);
  }
  const ordinalsBySource = sources.map((source) => new Array<number | undefined>(source.length));
  placed.slice(0, commitsTaken).forEach(([source, row], ordinal) => {
    ordinalsBySource[source]![row] = ordinal;
  });
  const isUsed = ordinalsBySource.map((ordinals) => ordinals.some((ordinal) => ordinal !== undefined));
  const entriesOf = (source: number, path: string): readonly unknown[] => (source === 0 ? (groups.get(path) ?? []) : packs[source - 1]!.group(path));
  const rowAt = (ordinal: number): HistoryRow => {
    const [source, row] = placed[ordinal]!;
    return sources[source]![row]!;
  };
  const toDiff = ([, created, added, removed]: PathEntry): FileDiff => ({ added, removed, created: created === 1 });
  const diffsByPath = new Map<string, { ordinal: number; diff: FileDiff }[]>();
  return {
    size: commitsTaken,
    truncated: isCut,
    shaOf: (ordinal) => rowAt(ordinal)[0],
    subjectOf: (ordinal) => rowAt(ordinal)[1],
    paths: () => [...new Set([...groups.keys(), ...packs.filter((_, index) => isUsed[index + 1]).flatMap((pack) => pack.groupNames())])],
    diffsOf(path) {
      const known = diffsByPath.get(path);
      if (known !== undefined) return known;
      const diffs: { ordinal: number; diff: FileDiff }[] = [];
      for (let source = 0; source < sources.length; source++) {
        if (!isUsed[source]) continue;
        for (const entry of entriesOf(source, path)) {
          const ordinal = isPathEntry(entry) ? ordinalsBySource[source]![entry[0]] : undefined;
          if (ordinal !== undefined) diffs.push({ ordinal, diff: toDiff(entry as PathEntry) });
        }
      }
      diffs.sort((left, right) => left.ordinal - right.ordinal);
      diffsByPath.set(path, diffs);
      return diffs;
    },
  };
}

type RowAt = [source: number, row: number];

function placedBy(order: readonly string[], sources: readonly (readonly HistoryRow[])[], from: number): { placed: RowAt[]; isCutShort: boolean } {
  const rowBySha = new Map<string, RowAt>();
  for (let source = from; source < sources.length; source++) sources[source]!.forEach(([sha], row) => rowBySha.set(sha, [source, row]));
  const placed: RowAt[] = [];
  for (const sha of order) {
    const found = rowBySha.get(sha);
    if (found === undefined) return { placed, isCutShort: true };
    placed.push(found);
  }
  return { placed, isCutShort: false };
}

function placedRows(sources: readonly (readonly HistoryRow[])[], packs: readonly Pack<HistoryRow>[], order: readonly string[] | undefined, isFreshCut: boolean): { placed: RowAt[]; isCutShort: boolean } {
  if (order !== undefined) return placedBy(order, sources, 0);
  const placed = sources[0]!.map((_, row): RowAt => [0, row]);
  if (isFreshCut) return { placed, isCutShort: true };
  for (const [index, pack] of packs.entries()) {
    if (pack.order !== undefined) {
      const below = placedBy(pack.order, sources, index + 1);
      return { placed: [...placed, ...below.placed], isCutShort: below.isCutShort };
    }
    placed.push(...pack.rows.map((_, row): RowAt => [index + 1, row]));
    if (pack.tail !== undefined) return { placed, isCutShort: true };
  }
  return { placed, isCutShort: false };
}

export async function readCommits(root: string, rev: string, ignored: readonly string[], bounds?: { commits: number; lines: number }): Promise<{ commits: Commit[]; truncated: boolean }> {
  const history = await readHistory(root, rev, ignored, bounds);
  const commits: Commit[] = Array.from({ length: history.size }, (_, ordinal) => ({ sha: history.shaOf(ordinal), subject: history.subjectOf(ordinal), files: new Map() }));
  for (const path of history.paths()) for (const { ordinal, diff } of history.diffsOf(path)) commits[ordinal]!.files.set(path, diff);
  return { commits, truncated: history.truncated };
}

const STORY_OR_MOCK = /\.(?:stories|mocks?)\.[^./]+$/i;

function adviceIndexOf(a: { commit: string; ctx: Context; testFolders: readonly string[]; derived: (file: string) => { key: string } | undefined; packages: ReadonlySet<string>; platform: ReadonlySet<string>; rarity: Rarity; precedent?: string; paths: readonly string[]; texts: ReadonlyMap<string, string>; migrations: readonly MigrationArrow[]; restatements: readonly Restatement[] }): AdviceIndex {
  const { ctx, derived, rarity } = a;
  const excluded = (file: string): boolean => derived(file) !== undefined;
  const live = (file: string): boolean => !ctx.isTest(file) && !excluded(file);
  const packageDirs = [...new Set(a.paths.filter((p) => posix.basename(p) === "package.json" && p.includes("/") && !p.includes("node_modules/")).map((p) => posix.dirname(p)))];
  const packageOf = (file: string): string => packageDirs.filter((d) => file.startsWith(`${d}/`)).sort((x, y) => y.length - x.length)[0] ?? "";
  const constants: AdviceIndex["constants"] = [];
  const rules: AdviceIndex["rules"] = [];
  for (const [value, sites] of ctx.values) {
    if (sites.some((s) => s.regex === true)) {
      const homes = sites.filter((s) => s.regex === true && s.topLevel === true && s.bound !== undefined && live(s.file));
      if (homes.length === 0) continue;
      const atoms = regexWords(value);
      if (atoms.length === 0 || rarity.shared(atoms, 2) < RARITY_MIN) continue;
      const home = homes.find((s) => s.exported) ?? homes[0]!;
      rules.push({ kind: "regex", pattern: value, flags: home.flags ?? "", name: home.bound!, file: home.file, line: home.line, exported: home.exported, copies: [...new Set(sites.map((s) => s.file).filter((f) => f !== home.file))] });
      continue;
    }
    if (/\s/.test(value) || ctx.typed.has(value) || ownerOf(value, a.packages, a.platform) !== undefined) continue;
    const homes = sites.filter((s) => s.topLevel === true && s.bound !== undefined && live(s.file));
    if (homes.length === 0 || rarity.value(value, 2) < RARITY_MIN) continue;
    const home = homes.find((s) => s.exported) ?? homes[0]!;
    constants.push({ value, name: home.bound!, file: home.file, line: home.line, exported: home.exported, copies: [...new Set(sites.map((s) => s.file).filter((f) => f !== home.file))] });
  }
  const lists: AdviceIndex["lists"] = [];
  const byMembers = new Map<string, string[]>();
  const listSetsByKey = new Map<string, NameSet[]>();
  for (const s of ctx.sets) if ((s.form === "array" || s.form === "set") && s.line > 0) {
    const key = [...s.members].sort().join("\u0000");
    byMembers.set(key, [...(byMembers.get(key) ?? []), s.file]);
    listSetsByKey.set(key, [...(listSetsByKey.get(key) ?? []), s]);
  }
  const chainFiles = new Map<string, string[]>();
  for (const ch of ctx.chains) {
    const key = [...new Set(ch.members)].sort().join("\u0000");
    chainFiles.set(key, [...(chainFiles.get(key) ?? []), ch.file]);
  }
  for (const s of ctx.sets) {
    if (s.topLevel !== true || (s.form !== "array" && s.form !== "set") || s.members.length < 2 || !live(s.file)) continue;
    if (s.members.every((m) => ownerOf(m, a.packages, a.platform) !== undefined) || rarity.shared(s.members, 2) < RARITY_MIN) continue;
    const key = [...s.members].sort().join("\u0000");
    const ruleCopies = [...new Set([...(byMembers.get(key) ?? []), ...(chainFiles.get(key) ?? [])].filter((f) => f !== s.file))];
    rules.push({ kind: "set", members: s.members, name: s.name, file: s.file, line: s.line, exported: s.exported === true, copies: ruleCopies });
    if (s.usedAsSet !== true || s.members.length < 3) continue;
    const copies = (byMembers.get(key) ?? []).filter((f) => f !== s.file);
    lists.push({ members: s.members, name: s.name, file: s.file, line: s.line, exported: s.exported === true, copies: [...new Set(copies)], ...(s.form === "array" ? { ordered: true } : {}) });
  }
  const namedListKeys = new Set(lists.map((l) => [...l.members].sort().join("\u0000")));
  const seenUnnamed = new Set<string>();
  for (const rs of a.restatements) {
    if (rs.kind !== "copy" || rs.members === undefined || rs.members.length < 3) continue;
    const key = [...rs.members].sort().join("\u0000");
    if (namedListKeys.has(key)) continue;
    const liveSites = rs.sites.filter((site) => live(site.file) && !STORY_OR_MOCK.test(site.file));
    if (liveSites.length < 2) continue;
    const matchingSets = (listSetsByKey.get(key) ?? []).filter((s) => live(s.file) && !STORY_OR_MOCK.test(s.file));
    if (liveSites.some((site) => site.name !== undefined) || matchingSets.some((s) => s.topLevel === true)) {
      const namedListSites = matchingSets.filter((s) => s.topLevel === true);
      if (namedListSites.length > 0) {
        namedListKeys.add(key);
        const preferred = namedListSites.find((s) => s.exported === true) ?? namedListSites[0]!;
        const copies = [...new Set([...(byMembers.get(key) ?? []), ...liveSites.map((s) => s.file)].filter((f) => f !== preferred.file))];
        lists.push({
          members: preferred.members,
          name: preferred.name,
          file: preferred.file,
          line: preferred.line,
          exported: preferred.exported === true,
          copies,
          ...(preferred.form === "array" ? { ordered: true } : {}),
        });
      }
      continue;
    }
    const byPkg = new Map<string, Map<string, number>>();
    for (const s of matchingSets) {
      const pkg = packageOf(s.file);
      let files = byPkg.get(pkg);
      if (files === undefined) {
        files = new Map();
        byPkg.set(pkg, files);
      }
      if (!files.has(s.file)) files.set(s.file, s.line);
    }
    for (const [pkg, files] of byPkg) {
      if (files.size < 2) continue;
      const dedupeKey = `${pkg}\u0000${key}`;
      if (seenUnnamed.has(dedupeKey)) continue;
      seenUnnamed.add(dedupeKey);
      const sorted = [...files.entries()].sort((x, y) => x[0].localeCompare(y[0]));
      const [firstFile, firstLine] = sorted[0]!;
      const rest = sorted.slice(1);
      lists.push({
        members: [...rs.members],
        name: `inline list (line ${firstLine})`,
        file: firstFile,
        line: firstLine,
        exported: false,
        copies: rest.map(([f]) => f),
        copyLines: Object.fromEntries(rest),
        unnamed: true,
      });
    }
  }
  const parsers: AdviceIndex["parsers"] = [];
  for (const p of ctx.parsers) {
    if (!live(p.file)) continue;
    const same = ctx.parsers.filter((o) => o !== p && o.type === p.type && [...o.fields].sort().join() === [...p.fields].sort().join()).map((o) => o.file);
    parsers.push({ type: p.type, fields: p.fields, name: p.name, file: p.file, line: p.line, exported: p.exported, copies: [...new Set(same)] });
  }
  const quiet: string[] = [];
  for (const p of a.paths) if (derived(p)?.key === "examples") {
    const folder = p.split("/").slice(0, -1).join("/");
    const pattern = `^${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`;
    if (!quiet.includes(pattern)) quiet.push(pattern);
  }
  let withExtension = 0;
  let without = 0;
  for (const [from, facts] of ctx.modules) {
    const hasExt = ctx.extractorsByFile.get(from)?.hasImportExtension;
    if (hasExt === undefined) continue;
    for (const i of facts.imports) {
      if (!i.spec.startsWith(".")) continue;
      if (hasExt(i.spec)) withExtension++;
      else without++;
    }
  }
  const direct = new Map<string, string[]>();
  const typeDirect = new Map<string, string[]>();
  const known = new Set(a.paths);
  for (const [from, facts] of ctx.modules) {
    direct.set(from, [...new Set([...facts.imports.filter((i) => !i.typeOnly).map((i) => i.spec), ...(facts.dynamic ?? [])].map((spec) => resolveImportOf(ctx, known, from, spec)).filter((t): t is string => t !== undefined))]);
    const tDeps = [...new Set(facts.imports.filter((i) => i.typeOnly).map((i) => resolveImportOf(ctx, known, from, i.spec)).filter((t): t is string => t !== undefined))];
    if (tDeps.length > 0) typeDirect.set(from, tDeps);
  }
  const namedListKeysByPkg = new Set(lists.filter((l) => l.unnamed !== true).map((l) => `${packageOf(l.file)}\u0000${[...l.members].sort().join("\u0000")}`));
  const universes: AdviceUniverse[] = [];
  const seenUniverse = new Set<string>();
  for (const u of ctx.universes) {
    if (!live(u.file) || STORY_OR_MOCK.test(u.file)) continue;
    if (u.members.every((m) => ownerOf(m, a.packages, a.platform) !== undefined)) continue;
    if (rarity.shared(u.members, 2) < RARITY_MIN) continue;
    const pkg = packageOf(u.file);
    const memberKey = [...u.members].sort().join("\u0000");
    if (namedListKeysByPkg.has(`${pkg}\u0000${memberKey}`)) continue;
    const dedupeKey = `${u.kind}\u0000${u.file}\u0000${u.name}`;
    if (seenUniverse.has(dedupeKey)) continue;
    seenUniverse.add(dedupeKey);
    const tDeps = u.kind === "keys" ? typeDirect.get(u.file) : undefined;
    universes.push({ ...u, ...(tDeps === undefined ? {} : { typeDeps: tDeps }) });
  }
  const reader = (files: readonly string[]): Map<string, string> => readAll(ctx.root, ctx.rev, files);
  const programs = ctx.activeExtractors.flatMap((ex) => ex.programs?.(ctx.root, ctx.rev, a.paths, ctx.isTest, reader) ?? []);
  const runs = [...new Set(ctx.activeExtractors.flatMap((ex) => ex.scriptsRun?.(ctx.root, ctx.rev, a.paths, reader) ?? []))].sort();
  const boundaries = adviceBoundariesOf(a.paths, direct, reader, a.testFolders);
  return {
    version: ADVICE_VERSION,
    commit: a.commit,
    importsOf: Object.fromEntries([...direct].filter(([, to]) => to.length > 0)),
    programs,
    runs,
    factLike: [...a.texts].filter(([file, text]) => ctx.modules.has(file) && live(file) && mostlyFacts(text, file)).map(([file]) => file),
    factModules: [...ctx.modules].filter(([file, facts]) => facts.factsOnly === true && live(file)).map(([file]) => file),
    packageDirs,
    ...(boundaries === undefined ? {} : { boundaries }),
    at: new Date().toISOString(),
    importExtension: withExtension >= without,
    testFolders: [...a.testFolders],
    quiet: quiet.slice(0, 200),
    constants,
    lists,
    rules,
    parsers,
    ...(a.migrations.length === 0 ? {} : { migrations: [...a.migrations] }),
    ...(universes.length === 0 ? {} : { universes }),
    ...(a.precedent === undefined ? {} : { precedent: a.precedent }),
  };
}

const GENERATED_NAME = /(?:\.gen|(?:^|[/._-])generated)\.[^/.]+$/;

/** Compact component boundary snapshot derived from the repo's specs and direct file imports, for layer-aware Mirrors write-time advice. */
function adviceBoundariesOf(paths: readonly string[], direct: ReadonlyMap<string, readonly string[]>, reader: (files: readonly string[]) => Map<string, string>, testFolders: readonly string[]): AdviceBoundaries | undefined {
  const excludedDir = (file: string): boolean => {
    const parts = file.split("/").slice(0, -1);
    return parts.some((seg) => seg === "fixtures" || testFolders.includes(seg));
  };
  const specFiles = paths.filter((p) => p.endsWith(".spec.md") && !excludedDir(p));
  if (specFiles.length < 2) return undefined;
  const texts = reader(specFiles);
  let layers: Record<string, string[]> | undefined;
  let layersDepth = Number.POSITIVE_INFINITY;
  const components: AdviceBoundaries["components"] = [];
  for (const file of [...specFiles].sort()) {
    const text = texts.get(file);
    if (text === undefined) continue;
    const parsed = parseSpec(text, file);
    const folder = posix.dirname(file);
    const depth = folder === "." ? 0 : folder.split("/").length;
    if (parsed.layers !== undefined && parsed.layers.length > 0 && depth < layersDepth) {
      layersDepth = depth;
      layers = Object.fromEntries(parsed.layers.map((l) => [l.name, [...l.allows]]));
    }
    components.push({
      folder,
      ...(parsed.layer === undefined ? {} : { layer: parsed.layer }),
      ...(parsed.exposes === undefined ? {} : { exposes: [...parsed.exposes] }),
    });
  }
  if (components.length < 2) return undefined;
  components.sort((a, b) => a.folder.localeCompare(b.folder));
  const ownerOf = (file: string): string | undefined => {
    let best: string | undefined;
    for (const c of components) {
      const inside = c.folder === "." || file === c.folder || file.startsWith(c.folder + "/");
      if (!inside) continue;
      if (best === undefined || c.folder.length > best.length) best = c.folder;
    }
    return best;
  };
  const compAdj = new Map<string, Set<string>>();
  for (const [from, targets] of direct) {
    const fc = ownerOf(from);
    if (fc === undefined) continue;
    for (const to of targets) {
      const tc = ownerOf(to);
      if (tc === undefined || tc === fc) continue;
      const set = compAdj.get(fc) ?? new Set<string>();
      set.add(tc);
      compAdj.set(fc, set);
    }
  }
  const componentImports = Object.fromEntries([...compAdj.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]));
  return { ...(layers === undefined ? {} : { layers }), components, componentImports };
}
const GENERATED_HEAD = /@generated|auto-?generated|do not (?:edit|modify)|automatically generated|(?:is|was|has been) generated|generated (?:by|using|with|from) /i;

function leadingComment(text: string): string {
  const out: string[] = [];
  for (const line of text.split("\n", 20)) {
    if (/^\s*(?:\/\/|\/\*|\*|#!|#|$)/.test(line)) out.push(line);
    else break;
  }
  return out.join("\n");
}

const EXAMPLE_FOLDER = /^(?:examples?|example-[\w.-]+|playgrounds?|demos?)$/;

function derivedClasses(root: string, rev: string, paths: readonly string[], texts: ReadonlyMap<string, string>, imports: ReadonlyMap<string, readonly ImportFact[]>): { derived: (file: string) => { key: "generated" | "migrations" | "examples"; entry: string } | undefined; packages: Set<string> } {
  const manifests = paths.filter((p) => basename(p) === "package.json" && !p.includes("node_modules/"));
  const packages = new Set<string>();
  const manifestDirs = new Set(manifests.map((m) => dirname(m)));
  for (const [, text] of readAll(root, rev, manifests)) {
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      if (typeof json["name"] === "string") packages.add(json["name"]);
      for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        const deps = json[key];
        if (deps !== null && typeof deps === "object") for (const name of Object.keys(deps)) packages.add(name);
      }
    } catch {
      // Unparseable manifest names no package.
    }
  }
  const exampleOf = (file: string): string | undefined => {
    const parts = file.split("/");
    let own: string | undefined;
    for (let d = dirname(file); d !== "." && d !== ""; d = dirname(d)) if (manifestDirs.has(d)) {
      own = d;
      break;
    }
    if (own === undefined) return undefined;
    for (let i = 0; i < parts.length - 1; i++) {
      const folder = parts.slice(0, i + 1).join("/");
      if (EXAMPLE_FOLDER.test(parts[i]!) && (own === folder || own.startsWith(`${folder}/`))) return folder;
    }
    return undefined;
  };
  const examples = new Map<string, string | undefined>();
  const imported = new Set<string>();
  for (const [from, list] of imports) for (const i of list) if (i.to !== undefined) imported.add(`${from}\u0000${i.to}`);
  const usedOutside = (folder: string): boolean => [...imported].some((pair) => {
    const [from, to] = pair.split("\u0000") as [string, string];
    return to.startsWith(`${folder}/`) && !from.startsWith(`${folder}/`);
  });
  const outsideUse = new Map<string, boolean>();
  const derived = (file: string): { key: "generated" | "migrations" | "examples"; entry: string } | undefined => {
    if (GENERATED_NAME.test(file) || GENERATED_HEAD.test(leadingComment(texts.get(file) ?? ""))) return { key: "generated", entry: "a generated file" };
    if (isMigrationPath(file)) return { key: "migrations", entry: "a numbered migration" };
    if (!examples.has(file)) examples.set(file, exampleOf(file));
    const folder = examples.get(file);
    if (folder === undefined) return undefined;
    if (!outsideUse.has(folder)) outsideUse.set(folder, usedOutside(folder));
    return outsideUse.get(folder) === true ? undefined : { key: "examples", entry: `${folder}/` };
  };
  return { derived, packages };
}

function standingBy(commits: CommitHistory): (needles: readonly string[], files: readonly string[]) => number {
  return (needles, files) => {
    const want = Math.min(2, needles.length);
    if (want === 0) return 4;
    const names = (l: string): boolean => needles.filter((n) => l.includes(n)).length >= want;
    const touches = files.map((f) => commits.diffsOf(f).filter(({ diff }) => diff.added.some(names) || diff.removed.some(names)).map(({ ordinal }) => commits.size - 1 - ordinal).reverse());
    if (touches.some((t) => t.length === 0)) return 4;
    const born = Math.max(...touches.map((t) => t[0]!));
    const later = touches.map((t) => new Set(t.filter((i) => i > born)));
    const all = new Set(later.flatMap((s) => [...s]));
    if (all.size === 0) return 4;
    return [...all].some((i) => later.some((s) => !s.has(i))) ? 2 : 3;
  };
}

function history(findings: Working[], commits: CommitHistory, u: Universes): void {
  const ordinalBySha = new Map(Array.from({ length: commits.size }, (_, ordinal) => [commits.shaOf(ordinal), ordinal]));
  const touchingByFile = new Map<string, Set<number>>();
  const ordinalsTouching = (file: string): Set<number> => {
    let ordinals = touchingByFile.get(file);
    if (ordinals === undefined) {
      ordinals = new Set(commits.diffsOf(file).map(({ ordinal }) => ordinal));
      touchingByFile.set(file, ordinals);
    }
    return ordinals;
  };
  const mentionCache = new Map<string, RegExp>();
  const mention = (member: string, quoted: boolean): RegExp => {
    const key = `${quoted}:${member}`;
    let re = mentionCache.get(key);
    if (re === undefined) {
      const esc = member.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      re = quoted ? new RegExp(`["'\`]${esc}["'\`]|\\b${esc}\\s*:|[|<(]${esc}[|>)]`) : new RegExp(`(^|[^\\w-])${esc}($|[^\\w-])`);
      mentionCache.set(key, re);
    }
    return re;
  };

  const shasOf = (ordinals: Iterable<number>): string[] => [...ordinals].sort((x, y) => x - y).map((ordinal) => commits.shaOf(ordinal));
  const growth = (s: NameSet, member: string): string[] => {
    if (s.form === "folder") return shasOf(commits.diffsOf(`${s.file}/${member}`).filter(({ diff }) => diff.created).map(({ ordinal }) => ordinal));
    if (s.form === "closure") {
      const files = u.closureFiles.get(s.id);
      const target = files?.get(member);
      if (files === undefined || target === undefined) return [];
      const importing = new Set<number>();
      for (const path of new Set(files.values())) {
        if (path === target) continue;
        for (const { ordinal, diff } of commits.diffsOf(path)) {
          if (diff.added.some((l) => /^\s*(import|export|from|use)\b/.test(l) && !/^\s*(import|export)\s+type\b/.test(l) && (l.includes(`/${basename(target)}"`) || l.includes(basename(target, extname(target)))))) importing.add(ordinal);
        }
      }
      return shasOf(importing);
    }
    const quoted = !["doc-alternation", "doc-table", "prose", "exports", "alternation"].includes(s.form);
    const re = mention(member, quoted);
    return shasOf(commits.diffsOf(s.file).filter(({ diff }) => diff.added.some((l) => re.test(l)) && !diff.removed.some((l) => re.test(l))).map(({ ordinal }) => ordinal));
  };

  const touches = (s: NameSet, sha: string): boolean => {
    const ordinal = ordinalBySha.get(sha);
    if (ordinal === undefined) return false;
    return DERIVED.has(s.form) || ordinalsTouching(s.file).has(ordinal);
  };

  const cache = new Map<string, string[]>();
  const grown = (s: NameSet, member: string, raw: readonly string[]): string[] => {
    const key = `${s.id}:${member}`;
    let out = cache.get(key);
    if (out === undefined) {
      const i = raw.indexOf(member);
      out = growth(s, i >= 0 ? s.members[i] ?? member : member);
      cache.set(key, out);
    }
    return out;
  };

  const births = (s: NameSet, view: readonly string[]): Set<string> => {
    const counts = new Map<string, number>();
    for (const m of view) for (const c of grown(s, m, view)) counts.set(c, (counts.get(c) ?? 0) + 1);
    return new Set([...counts].filter(([, k]) => k >= Math.max(2, 0.6 * view.length)).map(([c]) => c));
  };

  for (const f of findings) {
    const h: MirrorHistory = { together: [], lagged: [], missed: [] };
    const view = (s: NameSet, m: string): string[] => (s.members.includes(m) ? s.members : stripped(s.members) ?? s.members);
    const bornA = births(f.a, view(f.a, f.shared[0]!));
    const bornB = births(f.b, view(f.b, f.shared[0]!));
    for (const m of f.shared) {
      const ga = grown(f.a, m, view(f.a, m));
      const gb = grown(f.b, m, view(f.b, m));
      const both = ga.filter((c) => gb.includes(c) && !bornA.has(c) && !bornB.has(c));
      for (const c of both) if (!h.together.includes(c)) h.together.push(c);
      const keptBy = (g: string[], born: Set<string>): boolean => g.some((c) => !born.has(c));
      if (both.length === 0 && keptBy(ga, bornA) && keptBy(gb, bornB) && !ga.some((c) => gb.includes(c))) h.lagged.push(m);
    }
    for (const [side, only, s, other] of [["b", f.onlyB, f.b, f.a], ["a", f.onlyA, f.a, f.b]] as const) {
      for (const m of only) {
        for (const sha of grown(s, m, view(s, m))) {
          if (!touches(other, sha)) h.missed.push({ commit: sha.slice(0, 7), subject: commits.subjectOf(ordinalBySha.get(sha)!).slice(0, 70), member: m, side });
        }
      }
    }
    h.together = h.together.map((c) => c.slice(0, 7));
    f.history = h;
  }
}

/* ---------------------------------------------------------------- ranking */

const VERDICT_WEIGHT: Record<Verdict, number> = { drifted: 1.2, latent: 1, duplicate: 1 };

function rank(findings: Working[], find: (i: number) => number): Working[][] {
  for (const f of findings) {
    const shape = f.containment * (0.5 + 0.5 * f.jaccard);
    const overlapScore = f.overlap * shape * VERDICT_WEIGHT[f.verdict];
    const h = f.history;
    const historyScore = h === undefined ? 0 : 4 * Math.min(h.together.length, 5) + 2 * Math.min(h.lagged.length, 5);
    const every = [f.a, f.b, ...f.copiesA, ...f.copiesB];
    const literalFiles = new Set(every.filter((s) => !DERIVED.has(s.form)).map((s) => s.file));
    const spread = literalFiles.size > 1 || every.some((s) => DERIVED.has(s.form)) ? 1 : 0.5;
    const copies = Math.max(0, new Set(every).size - 2);
    f.score = overlapScore * spread * (1 + 0.25 * Math.min(copies, 4)) + historyScore;
    f.overlapScore = overlapScore;
    f.historyScore = historyScore;
  }
  findings.sort((x, y) => y.score - x.score);
  const groupParent = new Map<number, number>();
  const groupFind = (i: number): number => {
    const p = groupParent.get(i) ?? i;
    if (p === i) return i;
    const r = groupFind(p);
    groupParent.set(i, r);
    return r;
  };
  for (const f of findings) {
    if (f.jaccard < 0.5 || DERIVED.has(f.a.form) || DERIVED.has(f.b.form)) continue;
    const x = groupFind(find(f.a.id));
    const y = groupFind(find(f.b.id));
    if (x !== y) groupParent.set(x, y);
  }
  const groups = new Map<number, Working[]>();
  for (const f of findings) {
    const k = groupFind(find(f.a.id));
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  return [...groups.values()].sort((x, y) => y[0]!.score - x[0]!.score);
}

function refOf(s: NameSet, u: Universes): SetRef {
  const closure = u.closureOf.get(s.id);
  return { file: s.file, line: s.line, name: s.name, form: s.form, checked: s.checked, members: s.members, ...(closure === undefined ? {} : closure), ...(s.type === undefined ? {} : { type: s.type }), ...(s.record === true ? { record: true } : {}), ...(s.elementType === undefined ? {} : { elementType: s.elementType }), ...(s.context === undefined ? {} : { context: s.context }) };
}

const round = (n: number): number => Math.round(n * 100) / 100;

/**
 * The default mirror reading at one revision (HEAD by default), from git
 * objects alone, delegating per-language extraction to each language plugin's
 * `syntax.mirrors` slot.
 */
export async function readMirrorsCore(root: string, options: MirrorOptions = {}): Promise<MirrorReading> {
  let declared: readonly DeclaredLanguage[] = [];
  let testFolders: readonly string[] = DEFAULT_TEST_FOLDERS;
  try {
    const enforcement = readEnforcementConfig(root);
    declared = enforcement.declared;
    testFolders = enforcement.testFolders;
  } catch {
    // An unreadable config is reported by the commands that read it; fall back to bundled defaults.
  }

  return await forProject(root, async () => {
    const t0 = performance.now();
    const phases: Record<string, number> = {};
    let mark = t0;
    const phase = (name: string): void => {
      const now = performance.now();
      phases[name] = Math.round(now - mark);
      mark = now;
    };
    const rev = options.rev ?? "HEAD";
    let commit: string;
    try {
      commit = git(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]).toString("utf8").trim();
    } catch {
      throw new MirrorUnable(`no commit at ${rev}: the mirror reading reads git objects, so it needs a git repository with that revision`);
    }
    phase("load");

    const config = configAt(root, commit);
    const ignored = new Set([...ALWAYS_IGNORED, ...ignoredAt(config)]);
    const exclusions = exclusionsOf(config);
    const isIgnored = (p: string): boolean => underIgnored(p, ignored);
    const paths: string[] = [];
    const blobOf = new Map<string, string>();
    for (const entry of git(root, ["ls-tree", "-r", "-z", commit]).toString("utf8").split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const path = entry.slice(tab + 1);
      if (isIgnored(path)) continue;
      paths.push(path);
      blobOf.set(path, entry.slice(0, tab).split(" ")[2]!);
    }

    const isTest = (file: string): boolean => FIXTURE.test(file) || isTestPath(file, testFolders);
    const manifests = paths.filter((p) => basename(p) === MANIFEST && !isTest(p));

    const codeFiles = new Set<string>();
    const extractorsByFile = new Map<string, MirrorExtractor>();
    const keptFactsFiles = new Set<string>();
    const activeExtractorSet = new Set<MirrorExtractor>();
    const unread: Record<string, number> = {};

    for (const p of paths) {
      const lang = languageOfFile(p);
      if (lang !== undefined) {
        const extractor = syntaxOf(lang, "mirrors");
        const accepted = extractor !== undefined && syntaxOf(lang, "mirrorsAdvice")?.acceptsFile?.(p) !== false;
        if (accepted && extractor !== undefined) {
          codeFiles.add(p);
          extractorsByFile.set(p, extractor);
          activeExtractorSet.add(extractor);
          if (isBundledSlot(lang, "mirrors")) keptFactsFiles.add(p);
        } else {
          unread[extname(p)] = (unread[extname(p)] ?? 0) + 1;
        }
      } else if (declaredLanguageOf(p, declared) !== undefined) {
        unread[extname(p)] = (unread[extname(p)] ?? 0) + 1;
      }
    }

    const wanted = [...paths.filter((p) => codeFiles.has(p) || (DOC_FILE.test(p) && READ_DOC.test(p))), ...manifests];
    const texts = readAll(root, commit, wanted);
    phase("read");

    const activeExtractors = [...activeExtractorSet];
    const ctx: Context = {
      root,
      rev: commit,
      sets: [],
      modules: new Map(),
      values: new Map(),
      typed: new Set(),
      untyped: new Set(),
      shapes: new Map(),
      isTest,
      counts: new Counts(),
      chains: [],
      parsers: [],
      declarations: new Map(),
      effects: [],
      universes: [],
      codeFiles,
      extractorsByFile,
      activeExtractors,
    };

    const kept = keptFactsFiles.size === 0 ? undefined : factsCache(root, [...texts.keys()].filter((file) => keptFactsFiles.has(file)).map((file) => ({ file, blob: blobOf.get(file)!, isTest: isTest(file) })));
    const factsByFile = new Map<string, FileMirrorFacts>();
    for (const [file, text] of texts) {
      const extractor = extractorsByFile.get(file);
      if (extractor === undefined) continue;
      const blob = blobOf.get(file)!;
      const isKept = kept !== undefined && keptFactsFiles.has(file);
      const keptFacts = isKept ? kept.factsOf(file, blob, isTest(file)) : undefined;
      if (keptFacts !== undefined && fileMirrorFactsProblems(file, keptFacts).length === 0) {
        factsByFile.set(file, keptFacts);
        continue;
      }
      const facts = await extractor.extract({ root, file, text, isTest: isTest(file) });
      if (isKept) kept.keep(file, blob, isTest(file), facts);
      factsByFile.set(file, facts);
    }
    for (const [file, text] of texts) {
      const facts = factsByFile.get(file);
      if (facts !== undefined) mergeFileFacts(ctx, file, facts);
      else if (basename(file) === MANIFEST) readManifest(ctx, file, text);
      else readDoc(ctx, file, text);
    }
    phase("candidates");

    const platform = new Set<string>();
    const prior = new Counts();
    for (const ex of activeExtractors) {
      if (ex.platform !== undefined) for (const s of ex.platform(root)) platform.add(s);
      if (ex.prior !== undefined) for (const w of ex.prior()) prior.add(w);
    }
    // When no active language extractor shipped a background vocabulary prior, fall back to any registered language plugin's prior so small non-TS repos still weigh common programming words accurately.
    if (prior.total === 0) {
      for (const lang of activeLanguages()) {
        const ex = syntaxOf(lang, "mirrors");
        if (ex?.prior !== undefined) {
          for (const w of ex.prior()) prior.add(w);
          if (prior.total > 0) break;
        }
      }
    }

    const u = universes(ctx, paths);
    phase("universes");
    const { findings, find } = match(ctx, u, options.all === true);
    phase("matching");
    const commits = options.history === false ? undefined : await readHistory(root, commit, [...ignored]);
    if (commits !== undefined) {
      history(findings, commits, u);
      phase("history");
    }
    const ranked = rank(findings, find);
    phase("ranking");

    const groups: Group[] = ranked.map((fs, i) => ({
      rank: i + 1,
      score: round(fs[0]!.score),
      overlapScore: round(Math.max(...fs.map((f) => f.overlapScore))),
      historyScore: round(Math.max(...fs.map((f) => f.historyScore))),
      findings: fs.map((f) => ({
        a: refOf(f.a, u),
        b: refOf(f.b, u),
        verdict: f.verdict,
        shared: f.shared,
        onlyA: f.onlyA,
        onlyB: f.onlyB,
        ...(f.union === undefined ? {} : { union: refOf(f.union, u) }),
        jaccard: round(f.jaccard),
        containment: round(f.containment),
        score: round(f.score),
        overlapScore: round(f.overlapScore),
        historyScore: round(f.historyScore),
        copies: [...f.copiesA, ...f.copiesB].filter((c) => c !== f.a && c !== f.b).map((c) => refOf(c, u)),
        ...(f.history === undefined ? {} : { history: f.history }),
      })),
    }));
    const tracked = new Set(paths);
    const imports = new Map<string, ImportFact[]>();
    for (const [file, facts] of ctx.modules) {
      if (!isTest(file)) imports.set(file, facts.imports.map((i) => ({ to: resolveImportOf(ctx, tracked, file, i.spec), names: i.names, typeOnly: i.typeOnly })));
    }
    const pairs = (options.all === true ? findings : match(ctx, u, true).findings).flatMap((f) => {
      const first = { a: refOf(f.a, u), b: refOf(f.b, u), shared: f.shared, onlyA: f.onlyA, onlyB: f.onlyB, jaccard: f.jaccard };
      if (f.onlyA.length > 0 || f.onlyB.length > 0) return [first];
      const all = [...new Set([f.a, f.b, ...f.copiesA, ...f.copiesB])].filter((c) => !DERIVED.has(c.form)).slice(0, 24);
      const more = all.flatMap((x, i) => all.slice(i + 1).filter((y) => !(x === f.a && y === f.b) && !(x === f.b && y === f.a)).map((y) => ({ a: refOf(x, u), b: refOf(y, u), shared: f.shared, onlyA: [], onlyB: [], jaccard: 1 })));
      return [first, ...more];
    });
    const { derived, packages } = derivedClasses(root, commit, paths, texts, imports);
    const namedSets = ctx.sets
      .filter((s) => s.topLevel === true && (s.form === "array" || s.form === "set") && s.members.length >= 2 && !isTest(s.file))
      .map((s) => ({ file: s.file, line: s.line, name: s.name, members: s.members, exported: s.exported === true }));
    const rarity = new Rarity(ctx.counts, prior);
    const { restatements, held, testNamed, unnamed, excluded, declared: differ } = restatementsOf({
      pairs,
      values: ctx.values,
      typed: ctx.typed,
      tests: new Map([...texts].filter(([file]) => !DOC_FILE.test(file) && isTest(file) && !FIXTURE.test(file))),
      imports,
      untyped: ctx.untyped,
      plugins: manifests.map((m) => dirname(m)),
      manifests: new Set(manifests),
      declared: declaredMirrors(texts, tracked),
      shapes: ctx.shapes,
      exclusions,
      rarity,
      parsers: ctx.parsers,
      chains: ctx.chains,
      namedSets,
      declarations: ctx.declarations,
      derived,
      packages,
      platform,
      languageOf: (file) => languageOfFile(file),
      ...(commits === undefined ? {} : { standingOf: standingBy(commits) }),
    });
    phase("restatements");
    const symCallers = new Map<string, Set<string>>();
    for (const [from, list] of imports) {
      for (const imp of list) {
        if (imp.to === undefined || imp.typeOnly === true) continue;
        for (const name of imp.names) {
          const key = `${imp.to}::${name}`;
          let set = symCallers.get(key);
          if (set === undefined) {
            set = new Set();
            symCallers.set(key, set);
          }
          set.add(from);
        }
      }
    }
    const symCallerCounts = new Map([...symCallers].map(([k, s]) => [k, s.size]));
    const liveProdFiles = [...ctx.modules.keys()].filter((f) => !isTest(f) && derived(f) === undefined);
    const liveEffects = ctx.effects.filter((e) => derived(e.file) === undefined);
    const motifs = effectMotifsOf(liveEffects, symCallerCounts, liveProdFiles.length);
    const wantMigrations = options.migrations ?? options.history !== false;
    const tsconfigs = wantMigrations ? readAll(root, commit, paths.filter((p) => basename(p) === "tsconfig.json" && !isTest(p))) : undefined;
    const mig = wantMigrations ? await readMigrations(root, commit, paths, { isIgnored: (file) => underIgnored(file, ignored), ...(tsconfigs === undefined || tsconfigs.size === 0 ? {} : { tsconfigs }) }) : { arrows: [] };
    const annotatedMigrations = mig.arrows.length === 0 ? mig.arrows : annotateMigrationProgress(mig.arrows, texts, { isIgnored: (file) => underIgnored(file, ignored) });
    const stackedMigrations = detectStackedMigrations(annotatedMigrations);
    phase("paradigms");
    const precedent = testNamed[0]?.test;
    const advice = adviceIndexOf({ commit, ctx, testFolders, derived, packages, platform, rarity, ...(precedent === undefined ? {} : { precedent }), paths, texts, migrations: adviceMigrationsOf(annotatedMigrations), restatements });
    phase("advice");
    kept?.save();
    return { advice, rev, commit, ms: Math.round(performance.now() - t0), phases, sets: ctx.sets.length, read: codeFiles.size, unread, groups, restatements, held, testNamed, ...(unnamed.length === 0 ? {} : { unnamed }), excluded, declared: differ, rules: rulesDigest(root, { register: false }), migrations: annotatedMigrations, ...(stackedMigrations.length === 0 ? {} : { stackedMigrations }), ...(mig.note === undefined ? {} : { migrationsNote: mig.note }), motifs };
  });
}

/** The bundled default MirrorsProvider: what `plugins/mirrors/` exports and `extends: "mirrors"` wraps. */
export function defaultMirrorsProvider(): MirrorsProvider {
  return {
    read: readMirrorsCore,
    advise: adviceForProvider,
  };
}

/**
 * The reading at one revision (HEAD by default), routed through the project's
 * configured Mirrors provider (`provides: { mirrors: true }`) and wrappers
 * (`extends: "mirrors"`) when present, else `readMirrorsCore`.
 */
export async function readMirrors(root: string, options: MirrorOptions = {}): Promise<MirrorReading> {
  try {
    readEnforcementConfig(root);
  } catch {
    // Unreadable config falls back to bundled defaults inside readMirrorsCore.
  }
  return await forProject(root, async () => {
    const swap = mirrorsSwapPlugin(root);
    const extenders = mirrorsExtenderPlugins(root);
    if (swap === undefined && extenders.length === 0) return readMirrorsCore(root, options);
    let provider: MirrorsProvider = defaultMirrorsProvider();
    const chain: { plugin: LoadedPlugin; role: "provides" | "extends" }[] = [
      ...(swap === undefined ? [] : [{ plugin: swap, role: "provides" as const }]),
      ...extenders.map((plugin) => ({ plugin, role: "extends" as const })),
    ];
    for (const { plugin, role } of chain) {
      const built = await invokePlugin(plugin, (mod) => {
        if (typeof mod.mirrors !== "function") {
          throw new MirrorUnable(`plugin ${plugin.name} ${role} mirrors but its module exports no mirrors factory`);
        }
        return mod.mirrors({ root, base: provider });
      });
      if (!built.ok) throw new MirrorUnable(`mirrors plugin "${built.plugin}" failed: ${built.reason}`);
      provider = built.value;
    }
    return provider.read(root, options);
  });
}
export { rulesDigest } from "./rules-digest.ts";
