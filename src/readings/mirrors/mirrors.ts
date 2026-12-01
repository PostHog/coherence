/**
 * The mirror reading: the lists a project keeps by hand that must mirror
 * something defined elsewhere (the lexicon's defect family `hand-list`),
 * whose drift fails silently. Built from the spike of PR #94 (d-520846aa).
 *
 * Three steps. Candidates are literal collections of names, read with the
 * TypeScript compiler's parser: string arrays and sets, object keys and
 * values, columns of an array of tuples or records, regular-expression and
 * string alternations (`Bash|Edit|Write`, `<review|ci|probe>`), string
 * literal unions, switch case labels, and in Markdown, alternations, table
 * key columns and prose enumerations. Universes are what a list may mirror
 * and code derives: a folder's files, the import closure of a list of files,
 * a module's exports, the keys a file reads off one object. Every candidate
 * is matched against every other set by overlap; equal sets cluster, close
 * literal pairs join one group, and git history says which pairs grew
 * together, which were caught up later, and which commit grew one side alone.
 *
 * Everything is read from git objects at one revision, never the working
 * tree, so the reading holds still while an agent edits. It is advisory and
 * costs about a second on Coherence: no hook ever computes it (recorded.ts
 * keeps the last one for orient, and a detached process takes a new one).
 *
 * The compiler's parser is loaded on demand: it is an optional dependency of
 * the package, and a project without it gets a reading that says so.
 */

import { execFileSync, spawn } from "../../lifecycle/work-meter.ts";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, posix } from "node:path";
import type * as TS from "typescript";
import { declaredLanguageOf, type DeclaredLanguage } from "../../adapters/declared-config.ts";
import { languageOfFile } from "../../adapters/language-files.ts";
import { isTestPath } from "../../adapters/adapter.ts";
import { installedPackage, projectFrom } from "../../adapters/installed.ts";
import { underIgnored } from "../../adapters/project-files.ts";
import { MODULE_FILE } from "../../enforcement/code-fingerprint.ts";
import { DEFAULT_TEST_FOLDERS, readEnforcementConfig } from "../../enforcement/config.ts";
import { MANIFEST } from "../../plugins/plugin.ts";
import { parseSpec } from "../../spec/grammar.ts";
import { regexWords, wordsIn } from "./predicates.ts";
import { Counts, Rarity, RARITY_MIN, wordsOf } from "./rarity.ts";
import { ADVICE_VERSION, mostlyFacts, pathEntry, tuningOf, type AdviceIndex, type AdviceUniverse } from "./advice.ts";
import { adviceMigrationsOf, readMigrations } from "./migrations.ts";
import { effectMotifsOf, extractEffectFunctions, type FunctionEffects } from "./motifs.ts";
import { ownerOf, DIFFERS, restatementsOf, type DeclaredPair, type EqualsChainSite, type Exclusions, type ImportFact, type ParserSite, type Shape, type ValueSite } from "./restatements.ts";
import { DERIVED, DOC_FORMS, EXCLUSION_KEYS, type EffectMotif, type Finding, type Form, type Group, type MigrationArrow, type MirrorHistory, type MirrorReading, type Restatement, type SetRef, type Verdict } from "./model.ts";

export type { EffectMotif, Finding, Group, MigrationArrow, MirrorReading, SetRef, Verdict };

type Ts = typeof TS;

export interface MirrorOptions {
  /** HEAD when absent. */
  rev?: string;
  /** False skips the git history pass. */
  history?: boolean;
  /** Override whether migration arrows are mined (defaults to `history !== false`). */
  migrations?: boolean;
  /** True keeps the pairs no verdict holds (loose overlaps), for study. */
  all?: boolean;
}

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

/**
 * Frozen fixtures: their literals copy the lists on purpose, like a test's.
 * A test file itself is read by the rule every reading shares (isTestPath:
 * `.test.`, `.spec.`, `.e2e.`, a language plugin's own naming, and the
 * config's test folders), so a project's tests count as tests here too.
 */
const FIXTURE = /fixture/;
/** JSX modules, read beside the rest: a React project keeps its lists in them too. */
const JSX_FILE = /\.[jt]sx$/;
/** The modules the reading parses: JavaScript and TypeScript, the module extensions Coherence's own code is written in, and JSX. */
const CODE_FILE = { test: (file: string): boolean => MODULE_FILE.test(file) || JSX_FILE.test(file) };
const DOC_FILE = /\.md$/;
/** The Markdown read for candidates: the docs folder, every spec, the README. */
const READ_DOC = /(^docs\/|\.spec\.md$|^README\.md$)/;
/** Never the project's code wherever they sit, besides the folders the config ignores. */
const ALWAYS_IGNORED = ["node_modules", ".coherence"];

interface ModuleFacts {
  /** `names`: the names the import binds, type-only ones too, for the restatements' held check. */
  imports: { spec: string; typeOnly: boolean; names: string[] }[];
  /** The modules it loads by `import("…")`: part of its program, though no name is bound at the top. */
  dynamic?: string[];
  /** The module holds facts and nothing else: imports, types, and constants bound to literals (strings, numbers, lists, sets, patterns, objects of literals). */
  factsOnly?: boolean;
}

interface Context {
  ts: Ts;
  root: string;
  rev: string;
  sets: NameSet[];
  modules: Map<string, ModuleFacts>;
  /** Literal values, by value, with every site that writes one. */
  values: Map<string, ValueSite[]>;
  /** The strings literal types name: the compiler holds them. */
  typed: Set<string>;
  /** Code files the compiler does not check. */
  untyped: Set<string>;
  /** The fields of each type an interface or a type alias declares, by name. */
  shapes: Map<string, Shape[]>;
  /** A test file, by the project's own test folders and every language's naming, or a frozen fixture. */
  isTest: (file: string) => boolean;
  /** The project's tokens, the background rarity is weighed against. */
  counts: Counts;
  /** `||`-joined `===` string-literal chains on one receiver, compared against named sets. */
  chains: EqualsChainSite[];
  parsers: ParserSite[];
  declarations: Map<string, { line: number; home: string; why: string }[]>;
  /** Direct-body bounded side-effect calls per function in non-test production code. */
  effects: FunctionEffects[];
  /** Exported string-literal unions, string enums, and registry object keys in non-test production code. */
  universes: AdviceUniverse[];
}

/**
 * The rules the reading applies, as a digest of the modules that apply them:
 * a count is compared with another only under the same rules, and a change
 * to any of them is a change of rules, whatever its commit says.
 */
export const RULES: string = (() => {
  const here = fileURLToPath(import.meta.url);
  const hash = createHash("sha256");
  for (const name of ["mirrors", "restatements", "predicates", "rarity", "migrations", "motifs", "model", "advice", "import-scan"]) {
    try {
      hash.update(readFileSync(join(dirname(here), `${name}${extname(here)}`)));
    } catch {
      hash.update(name);
    }
  }
  return hash.digest("hex").slice(0, 12);
})();

/**
 * The platform's own strings: every string a declaration file of TypeScript's
 * library or of the project's @types/node writes (`"pipe" | "ignore"`, a
 * RequestCache's `"no-store"`). A value the platform's typings name is the
 * platform's, not the project's. Read once per process and project.
 */
const PLATFORM = new Map<string, Set<string>>();
function platformOf(root: string): Set<string> {
  const kept = PLATFORM.get(root);
  if (kept !== undefined) return kept;
  const out = new Set<string>();
  const scan = (dir: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (name.endsWith(".d.ts") && (dir !== libDir() || /^lib\./.test(name))) {
        try {
          for (const m of readFileSync(path, "utf8").matchAll(/"([^"\\\n]{1,60})"/g)) out.add(m[1]!);
        } catch {
          // An unreadable typing names nothing.
        }
      } else if (depth > 0 && !name.includes(".") && name !== "node_modules") scan(path, depth - 1);
    }
  };
  const lib = libDir();
  if (lib !== undefined) scan(lib, 0);
  const node = installedPackage("@types/node", projectFrom(root));
  if (node !== undefined) scan(node.dir, 2);
  PLATFORM.set(root, out);
  return out;
}

/** The compiler's library folder, where its lib.*.d.ts files are. */
function libDir(): string | undefined {
  try {
    return dirname(createRequire(import.meta.url).resolve("typescript"));
  } catch {
    return undefined;
  }
}

/** The prior: the identifiers TypeScript's library typings use, read once per process from the compiler the reading loaded. */
let PRIOR: Counts | undefined;
function priorOf(): Counts {
  if (PRIOR !== undefined) return PRIOR;
  const prior = new Counts();
  try {
    const lib = dirname(createRequire(import.meta.url).resolve("typescript"));
    for (const name of readdirSync(lib)) if (/^lib\..*\.d\.ts$/.test(name)) for (const w of wordsOf(readFileSync(join(lib, name), "utf8"))) prior.add(w);
  } catch {
    // Without the typings the project's own counts are the whole background.
  }
  PRIOR = prior;
  return prior;
}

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

/** The config at the revision, as an object; none when it is absent or not a JSON object. */
function configAt(root: string, rev: string): Record<string, unknown> {
  const text = readAll(root, rev, ["coherence.config.json"]).get("coherence.config.json");
  try {
    const parsed: unknown = text === undefined ? undefined : JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The ignore entries of the config at the revision, each a name or a project-relative path, as underIgnored compares them. */
function ignoredAt(config: Record<string, unknown>): string[] {
  const ignore = config["ignore"];
  const own = Array.isArray(ignore) ? ignore.filter((v): v is string => typeof v === "string") : [];
  return own.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")).filter((f) => f !== "" && f !== ".");
}

/**
 * The config's restatements key at the revision: data and scripts are globs
 * from the project root, values regular expressions. A key the reading does
 * not know, an entry that is not a string, or a pattern that does not compile
 * makes no reading, naming it: an exclusion read wrongly would lower the count
 * unseen.
 */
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
  // The advice's own entry is the advice's to read; a wrong one makes no reading either, so the owner hears of it here too.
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

/** A name, not prose or a pattern: up to three words, none of them long, no markup. */
function nameLike(value: string): boolean {
  if (value === "" || value.length > 60) return false;
  if (/[\n`{}()<>\\^$*+?[\]]/.test(value)) return false;
  return value.trim().split(/\s+/).length <= 3;
}

/* ------------------------------------------------------- code: candidates */

function scriptKind(ts: Ts, file: string): TS.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  return /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

/** The named type an object is declared as (`const x: Command = {…}`) or satisfies, by the name it is written with; none for an object written without one. */
function annotatedType(ts: Ts, node: TS.Node): string | undefined {
  const top = outer(ts, node);
  const candidates: (TS.TypeNode | undefined)[] = [ts.isVariableDeclaration(top.parent) ? top.parent.type : undefined];
  for (let at: TS.Node = node; at !== top; at = at.parent) if (ts.isSatisfiesExpression(at.parent) || ts.isAsExpression(at.parent)) candidates.push(at.parent.type);
  for (const type of candidates) if (type !== undefined && ts.isTypeReferenceNode(type)) return type.typeName.getText();
  return undefined;
}

/** A type's fields as one declaration writes them: an interface, or a type alias of an object type or an intersection of them. */
function shapeOf(ts: Ts, node: TS.InterfaceDeclaration | TS.TypeAliasDeclaration): Shape | undefined {
  const shape: Shape = { fields: [], optional: [], indexed: false, bases: [] };
  const members = (list: readonly TS.TypeElement[]): void => {
    for (const m of list) {
      if (ts.isIndexSignatureDeclaration(m)) shape.indexed = true;
      else if ((ts.isPropertySignature(m) || ts.isMethodSignature(m)) && m.name !== undefined) {
        const name = propName(ts, m.name);
        if (name === undefined) continue;
        shape.fields.push(name);
        if (m.questionToken !== undefined) shape.optional.push(name);
      }
    }
  };
  if (ts.isInterfaceDeclaration(node)) {
    members(node.members);
    for (const h of node.heritageClauses ?? []) for (const t of h.types) shape.bases.push(t.expression.getText());
    return shape;
  }
  const parts = ts.isIntersectionTypeNode(node.type) ? node.type.types : [node.type];
  for (const part of parts) {
    if (ts.isTypeLiteralNode(part)) members(part.members);
    else if (ts.isTypeReferenceNode(part)) shape.bases.push(part.typeName.getText());
    else if (ts.isMappedTypeNode(part)) shape.indexed = true;
    else return undefined;
  }
  return shape;
}

/** An initializer without the wrappers that do not change it: `as const`, `satisfies`, parentheses. */
function outerless(ts: Ts, node: TS.Expression): TS.Expression {
  let at = node;
  while (ts.isAsExpression(at) || ts.isSatisfiesExpression(at) || ts.isParenthesizedExpression(at) || ts.isTypeAssertionExpression(at)) at = at.expression;
  return at;
}

/** Steps through wrappers that do not change what a literal is: `as const`, `satisfies`, parentheses, `new Set(…)`. */
function outer(ts: Ts, node: TS.Node): TS.Node {
  let at = node;
  for (;;) {
    const p = at.parent;
    if (p === undefined) return at;
    if (ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isParenthesizedExpression(p) || ts.isTypeAssertionExpression(p)) at = p;
    else if (ts.isNewExpression(p) && p.arguments?.[0] === at) at = p;
    else return at;
  }
}

function enclosingFunction(ts: Ts, node: TS.Node): string {
  for (let at: TS.Node | undefined = node.parent; at !== undefined; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name !== undefined) return at.name.getText();
    if ((ts.isArrowFunction(at) || ts.isFunctionExpression(at)) && ts.isVariableDeclaration(at.parent)) return at.parent.name.getText();
    if (ts.isSourceFile(at)) return "module";
  }
  return "module";
}

function declName(ts: Ts, node: TS.Node): string {
  const top = outer(ts, node);
  const p = top.parent;
  if (p === undefined) return "<anon>";
  if (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) return p.name.getText();
  if (ts.isBinaryExpression(p) && p.right === top) return p.left.getText().slice(0, 40);
  if (ts.isTypeAliasDeclaration(p)) return p.name.text;
  return `<in ${enclosingFunction(ts, node)}>`;
}

function atModuleScope(ts: Ts, node: TS.Node): boolean {
  const top = outer(ts, node);
  const decl = top.parent;
  if (decl === undefined || !ts.isVariableDeclaration(decl)) return false;
  const stmt = decl.parent?.parent;
  return stmt !== undefined && ts.isVariableStatement(stmt) && ts.isSourceFile(stmt.parent);
}

/** Whether the declared type is a `Record<K, …>` over anything but string or number: the compiler then checks the keys. */
function checkedKeys(ts: Ts, node: TS.Node): boolean {
  const top = outer(ts, node);
  const typeNode = (ts.isVariableDeclaration(top.parent) ? top.parent.type : undefined) ?? (ts.isSatisfiesExpression(node.parent) ? node.parent.type : undefined);
  if (typeNode === undefined || !ts.isTypeReferenceNode(typeNode) || typeNode.typeName.getText() !== "Record") return false;
  const key = typeNode.typeArguments?.[0];
  return key !== undefined && key.kind !== ts.SyntaxKind.StringKeyword && key.kind !== ts.SyntaxKind.NumberKeyword;
}

function stringValue(ts: Ts, node: TS.Node | undefined): string | undefined {
  if (node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) return node.text;
  return undefined;
}

function propName(ts: Ts, name: TS.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

/** The member type a list is declared with, when it names one: `new Set<HookEvent>(…)`, `ReadonlySet<HookEvent>`, `HookEvent[]`, or `satisfies readonly HookEvent[]`. */
function elementTypeOf(ts: Ts, node: TS.Node): string | undefined {
  const top = outer(ts, node);
  const element = (type: TS.TypeNode | undefined): string | undefined => {
    if (type === undefined) return undefined;
    if (ts.isTypeOperatorNode(type)) return element(type.type);
    if (ts.isArrayTypeNode(type)) return type.elementType.getText();
    if (ts.isTypeReferenceNode(type) && /^(?:ReadonlySet|Set|ReadonlyArray|Array)$/.test(type.typeName.getText())) return type.typeArguments?.[0]?.getText();
    return undefined;
  };
  for (let at: TS.Node = node; at !== top.parent && at !== undefined; at = at.parent) {
    if (ts.isNewExpression(at) && at.typeArguments?.[0] !== undefined) return at.typeArguments[0].getText();
    if (ts.isSatisfiesExpression(at)) {
      const e = element(at.type);
      if (e !== undefined) return e;
    }
  }
  return ts.isVariableDeclaration(top.parent) ? element(top.parent.type) : undefined;
}

/** Types no parser produces a fact of: the language's own. */
const PRIMITIVE = /^(?:string|number|boolean|unknown|any|object|Record|Partial|Array|ReadonlyArray|Map|Set|Promise)$/;

/** What a function reads text into: the named type its JSON.parse is cast to (or it returns), and the fields its guard checks with typeof, equality or `in`; undefined for a function that parses nothing or checks fewer than two fields. */
function parserOf(ts: Ts, fn: TS.FunctionLikeDeclaration): { name: string; type: string; fields: string[] } | undefined {
  const name = fn.name !== undefined && ts.isIdentifier(fn.name) ? fn.name.text : ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent.name.text : undefined;
  if (name === undefined || fn.body === undefined || !fn.body.getText().includes("JSON.parse")) return undefined;
  let parses = false;
  const types = new Map<string, number>();
  const fields = new Set<string>();
  const named = (t: TS.TypeNode): string | undefined => {
    if (ts.isArrayTypeNode(t)) return named(t.elementType);
    if (ts.isUnionTypeNode(t)) return t.types.map(named).find((x) => x !== undefined);
    if (!ts.isTypeReferenceNode(t)) return undefined;
    const base = t.typeName.getText();
    if (/^(?:Partial|Readonly|Required)$/.test(base) && t.typeArguments?.[0] !== undefined) return named(t.typeArguments[0]);
    return PRIMITIVE.test(base) ? undefined : base;
  };
  const walk = (n: TS.Node): void => {
    if (n !== fn && (ts.isFunctionDeclaration(n) || (ts.isVariableDeclaration(n.parent) && (ts.isArrowFunction(n) || ts.isFunctionExpression(n))))) return;
    if (ts.isCallExpression(n) && n.expression.getText() === "JSON.parse") parses = true;
    if (ts.isAsExpression(n)) {
      const t = named(n.type);
      if (t !== undefined) types.set(t, (types.get(t) ?? 0) + 1);
    }
    if (ts.isTypeOfExpression(n) && ts.isPropertyAccessExpression(n.expression)) fields.add(n.expression.name.text);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword) {
      const key = stringValue(ts, n.left);
      if (key !== undefined) fields.add(key);
    }
    ts.forEachChild(n, walk);
  };
  walk(fn.body);
  if (!parses || fields.size < 2) return undefined;
  const type = [...types].sort((x, y) => y[1] - x[1])[0]?.[0] ?? (fn.type === undefined ? undefined : named(fn.type));
  return type === undefined ? undefined : { name, type, fields: [...fields] };
}

/** A `||`-joined chain of `===` string-literal checks on one receiver (`e === "A" || e === "B"`). */
function equalsChainOf(ts: Ts, node: TS.BinaryExpression): { members: string[]; text: string } | undefined {
  if (node.operatorToken.kind !== ts.SyntaxKind.BarBarToken) return undefined;
  const operands: TS.Expression[] = [];
  const flatten = (e: TS.Expression): void => {
    const inner = ts.isParenthesizedExpression(e) ? e.expression : e;
    if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      flatten(inner.left);
      flatten(inner.right);
    } else operands.push(inner);
  };
  flatten(node);
  if (operands.length < 2) return undefined;
  let receiver: string | undefined;
  const members: string[] = [];
  for (const o of operands) {
    if (!ts.isBinaryExpression(o) || o.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return undefined;
    const right = stringValue(ts, o.right);
    const left = stringValue(ts, o.left);
    const value = right ?? left;
    if (value === undefined || (right !== undefined && left !== undefined)) return undefined;
    const target = (right !== undefined ? o.left : o.right).getText();
    if (receiver !== undefined && receiver !== target) return undefined;
    receiver = target;
    members.push(value);
  }
  const unique = [...new Set(members)];
  if (unique.length < 2) return undefined;
  return { members: unique, text: unique.map((v) => `equals(${JSON.stringify(v)})`).join(" || ") };
}

/** A plain alternative: a name, maybe with escaped dots or dashes, and nothing a pattern means. */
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
function stringAlternations(text: string): { members: string[]; label: string }[] {
  const out: { members: string[]; label: string }[] = [];
  if (/^[\w.-]+(\|[\w.-]+)+$/.test(text)) out.push({ members: text.split("|"), label: "" });
  for (const m of text.matchAll(/(--[\w-]+\s+)?<([\w.\- ]+(?:\|[\w.\- ]+)+)>/g)) out.push({ members: m[2]!.split("|").map((s) => s.trim()), label: m[1]?.trim() ?? "" });
  return out;
}

/**
 * A switch the compiler holds to its discriminant's type: no default, every
 * clause leaves by return or throw, the switch ends its function, and the
 * function declares a return type without undefined. A case missing from such
 * a switch over a union is a compile error (TS2366), so its labels are not
 * kept by hand. Syntactic: without the checker the discriminant's type is
 * assumed to be a union.
 */
function exhaustiveSwitch(ts: Ts, node: TS.SwitchStatement): boolean {
  const clauses = node.caseBlock.clauses;
  if (clauses.some(ts.isDefaultClause)) return false;
  const leaves = (c: TS.CaseOrDefaultClause): boolean => {
    const last = c.statements[c.statements.length - 1];
    if (last === undefined) return true;
    if (ts.isBlock(last)) {
      const inner = last.statements[last.statements.length - 1];
      return inner !== undefined && (ts.isReturnStatement(inner) || ts.isThrowStatement(inner));
    }
    return ts.isReturnStatement(last) || ts.isThrowStatement(last);
  };
  if (!clauses.every(leaves)) return false;
  const block = node.parent;
  if (!ts.isBlock(block) || block.statements[block.statements.length - 1] !== node) return false;
  const fn = block.parent;
  if (fn === undefined || !(ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return false;
  const type = fn.type?.getText();
  return type !== undefined && type !== "void" && !/\bundefined\b|\bvoid\b/.test(type);
}

function readCode(ctx: Context, file: string, text: string): void {
  const { ts } = ctx;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(ts, file));
  const lineOf = (node: TS.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const facts: ModuleFacts = { imports: [] };
  ctx.modules.set(file, facts);
  // Whether every top-level statement is an import, an export of names, a type, or a constant bound to a literal.
  const literal = (e: TS.Expression | undefined): boolean => {
    if (e === undefined) return false;
    while (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || ts.isNumericLiteral(e) || ts.isRegularExpressionLiteral(e) || e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return true;
    if (ts.isPrefixUnaryExpression(e)) return literal(e.operand);
    if (ts.isArrayLiteralExpression(e)) return e.elements.every((x) => literal(x));
    if (ts.isObjectLiteralExpression(e)) return e.properties.every((p) => ts.isPropertyAssignment(p) && literal(p.initializer));
    if (ts.isNewExpression(e) && ts.isIdentifier(e.expression) && (e.expression.text === "Set" || e.expression.text === "Map")) return (e.arguments ?? []).every((x) => literal(x));
    if (ts.isIdentifier(e)) return true;
    return false;
  };
  facts.factsOnly = sf.statements.every((s) => ts.isImportDeclaration(s) || ts.isExportDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isEnumDeclaration(s) || (ts.isVariableStatement(s) && s.declarationList.declarations.every((d) => literal(d.initializer))));
  const exported: string[] = [];
  const reads = new Map<string, { keys: string[]; line: number }>();
  const isTest = ctx.isTest(file);
  if (!isTest) ctx.effects.push(...extractEffectFunctions(ts, sf, file));
  const firstSet = ctx.sets.length;
  if (scriptKind(ts, file) === ts.ScriptKind.JS || scriptKind(ts, file) === ts.ScriptKind.JSX || /^(?:\s*\/\/[^\n]*\n)*\s*\/\/\s*@ts-nocheck/.test(text)) ctx.untyped.add(file);
  const add = (s: Omit<NameSet, "id" | "members" | "file"> & { members: readonly string[] }): void => addSet(ctx, { ...s, file });
  /** How each module-scope name is used in its own file: by property access alone, or otherwise (iterated, keyed, passed, spread). */
  const uses = new Map<string, { prop: number; other: number }>();
  // Only the names a module-scope object is bound to are worth following; and the lists a module binds, to see which it uses as sets.
  const objectNames = new Set<string>();
  const listNames = new Set<string>();
  const usedAsSet = new Set<string>();
  const exportedNames = new Set<string>();
  for (const st of sf.statements) if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) {
    if (!ts.isIdentifier(d.name) || d.initializer === undefined) continue;
    const init = outerless(ts, d.initializer);
    if (ts.isArrayLiteralExpression(init) || (ts.isNewExpression(init) && init.expression.getText() === "Set")) listNames.add(d.name.text);
    if (ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true) exportedNames.add(d.name.text);
  }
  for (const st of sf.statements) if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer !== undefined && ts.isObjectLiteralExpression(outerless(ts, d.initializer))) objectNames.add(d.name.text);
  const keySets: { index: number; name: string }[] = [];
  if (!isTest) {
    // A comment at a copy that declares it different on purpose, on its line or the line before it.
    const marks: { line: number; home: string; why: string }[] = [];
    text.split("\n").forEach((l, i) => {
      const m = DIFFERS.exec(l);
      if (m !== null) marks.push({ line: i + 1, home: m[1]!, why: m[2]!.trim() });
    });
    if (marks.length > 0) ctx.declarations.set(file, marks);
  }

  const visit = (node: TS.Node): void => {
    // Imports and exports: the facts universes are made of; read in every file, tests too.
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      // `import type …`, or `import { type A, type B }` with no default: erased when the module is stripped.
      const typeOnly = clause !== undefined && (clause.isTypeOnly || (clause.name === undefined && named !== undefined && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly)));
      // Type-only names too: `import type { FOOT_KEYS }` read as `typeof FOOT_KEYS` holds a copy to the list as an import of its value does.
      const names = clause === undefined ? [] : [...(clause.name === undefined ? [] : [clause.name.text]), ...(named !== undefined && ts.isNamedImports(named) ? named.elements.map((e) => (e.propertyName ?? e.name).text) : [])];
      facts.imports.push({ spec: node.moduleSpecifier.text, typeOnly, names });
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])) (facts.dynamic ??= []).push(node.arguments[0].text);
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause;
      const names = clause === undefined || !ts.isNamedExports(clause) ? [] : clause.elements.map((e) => (e.propertyName ?? e.name).text);
      facts.imports.push({ spec: node.moduleSpecifier.text, typeOnly: node.isTypeOnly, names });
    }
    if (node.parent !== undefined && ts.isSourceFile(node.parent) && ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isVariableStatement(node)) for (const d of node.declarationList.declarations) exported.push(d.name.getText());
      else if ("name" in node && node.name !== undefined && ts.isIdentifier(node.name as TS.Node)) exported.push((node.name as TS.Identifier).text);
    }
    if (isTest) {
      ts.forEachChild(node, visit);
      return;
    }

    // Parsers: a named function that reads text (JSON.parse) into a named type, and the fields its guard checks.
    if (ts.isFunctionDeclaration(node) || ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isVariableDeclaration(node.parent))) {
      const parser = parserOf(ts, node);
      if (parser !== undefined) {
        const holder = ts.isFunctionDeclaration(node) ? node : node.parent.parent.parent;
        const isExported = holder !== undefined && ts.canHaveModifiers(holder) && (ts.getModifiers(holder)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
        ctx.parsers.push({ file, line: lineOf(node), ...parser, exported: isExported });
      }
    }

    // `===` string-literal chains joined by `||` over one receiver: compared against named sets.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const parentJoin = ts.isBinaryExpression(node.parent) ? node.parent.operatorToken.kind : undefined;
      if (parentJoin !== ts.SyntaxKind.BarBarToken) {
        const chain = equalsChainOf(ts, node);
        if (chain !== undefined) {
          const fn = enclosingFunction(ts, node);
          ctx.chains.push({ file, line: lineOf(node), members: chain.members, text: chain.text, ...(fn === "module" ? {} : { bound: fn }) });
        }
      }
    }

    // The fields each type declares: two objects of one type have its keys, not a list kept twice.
    if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && ts.isSourceFile(node.parent)) {
      const shape = shapeOf(ts, node);
      if (shape !== undefined) ctx.shapes.set(node.name.text, [...(ctx.shapes.get(node.name.text) ?? []), shape]);
    }

    // The project's background for rarity: every identifier and every string's words it writes, tests aside.
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      ctx.counts.add(node.text);
      const p = node.parent;
      // A list asked for membership, iterated or spread is used as a set.
      if (listNames.has(node.text) && ((ts.isPropertyAccessExpression(p) && p.expression === node && /^(?:has|includes|indexOf|some|every|find|filter|map|forEach|flatMap)$/.test(p.name.text)) || (ts.isForOfStatement(p) && p.expression === node) || ts.isSpreadElement(p) || (ts.isCallExpression(p) && p.arguments.includes(node as TS.Expression)))) usedAsSet.add(node.text);
      if (objectNames.has(node.text) && !(ts.isVariableDeclaration(p) && p.name === node) && !(ts.isPropertyAccessExpression(p) && p.name === node)) {
        const u = uses.get(node.text) ?? { prop: 0, other: 0 };
        if (ts.isPropertyAccessExpression(p) && p.expression === node) u.prop++;
        else u.other++;
        uses.set(node.text, u);
      }
    }
    else if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) ctx.counts.addText(node.text);

    // Literal values for the restatements: a string or a regular expression written as a value, weighed later by its rarity, not its length.
    if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) ctx.typed.add(node.literal.text);
    else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isRegularExpressionLiteral(node)) {
      const isRegex = ts.isRegularExpressionLiteral(node);
      const value = isRegex ? node.text.slice(1, node.text.lastIndexOf("/")) : node.text;
      const flags = isRegex ? node.text.slice(node.text.lastIndexOf("/") + 1) : undefined;
      const p = node.parent;
      const specifier = ts.isLiteralTypeNode(p) || ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isExternalModuleReference(p) || (ts.isCallExpression(p) && p.expression.kind === ts.SyntaxKind.ImportKeyword);
      // A key (an object's property name, an element read by name, a switch's label) and a list's member are read as sets, never as values; a JSX attribute's value is markup's (a class name, alt text, a label), the page's copy rather than a fact the code keeps.
      const keyed = (ts.isPropertyAssignment(p) && p.name === node) || (ts.isElementAccessExpression(p) && p.argumentExpression === node) || ts.isCaseClause(p) || ts.isComputedPropertyName(p);
      const member = ts.isArrayLiteralExpression(p) && p.elements.filter((e) => ts.isStringLiteralLike(e)).length >= 2;
      const styling = ts.isJsxAttribute(p);
      if (value !== "" && !specifier && !keyed && !member && !styling && !value.includes("\n") && !/^\.\.?\//.test(value)) {
        const top = outer(ts, node);
        const decl = top.parent;
        const bound = decl !== undefined && ts.isVariableDeclaration(decl) && decl.initializer === top && ts.isIdentifier(decl.name) ? decl.name.text : undefined;
        const stmt = bound === undefined ? undefined : decl!.parent?.parent;
        const exported = stmt !== undefined && ts.isVariableStatement(stmt) && (ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
        const topLevel = stmt !== undefined && ts.isVariableStatement(stmt) && ts.isSourceFile(stmt.parent);
        addValue(ctx, value, { file, line: lineOf(node), ...(bound === undefined ? {} : { bound }), exported, ...(topLevel ? { topLevel } : {}), ...(isRegex ? { regex: true, ...(flags === undefined ? {} : { flags }) } : {}) });
      }
    }

    if (ts.isArrayLiteralExpression(node)) {
      const top = outer(ts, node);
      const argOfCall = ts.isCallExpression(top.parent) && top.parent.arguments.includes(top as TS.Expression);
      const strings = node.elements.map((e) => stringValue(ts, e));
      // An argument vector mixes flags with words (`["diff", "--name-only", "-z"]`): a command, not a list.
      const argvLike = strings.some((s) => s?.startsWith("-")) && !strings.every((s) => s?.startsWith("-"));
      if (!argOfCall && !argvLike && strings.length >= 2 && strings.every((s) => s !== undefined)) {
        const isSet = top !== node && ts.isNewExpression(top);
        const elementType = elementTypeOf(ts, node);
        add({ line: lineOf(node), name: declName(ts, node), form: isSet ? "set" : "array", members: strings as string[], origin: `${file}:${node.pos}`, checked: false, ...(elementType === undefined ? {} : { elementType }) });
      }
      // Columns: an array of tuples, or of records, holding a string in the same place.
      const rows = node.elements;
      const argvRows = rows.some((r) => ts.isArrayLiteralExpression(r) && r.elements.some((e) => stringValue(ts, e)?.startsWith("-") === true));
      if (rows.length >= 2 && !argvRows && rows.every((r) => ts.isArrayLiteralExpression(r))) {
        const width = Math.min(...rows.map((r) => (r as TS.ArrayLiteralExpression).elements.length));
        for (let c = 0; c < width; c++) {
          const col = rows.map((r) => stringValue(ts, (r as TS.ArrayLiteralExpression).elements[c]));
          if (col.every((s) => s !== undefined)) add({ line: lineOf(node), name: `${declName(ts, node)}[][${c}]`, form: "column", members: col as string[], origin: `${file}:${node.pos}`, checked: false });
        }
      }
      if (rows.length >= 2 && rows.every((r) => ts.isObjectLiteralExpression(r))) {
        const first = rows[0] as TS.ObjectLiteralExpression;
        for (const prop of first.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const key = propName(ts, prop.name);
          if (key === undefined) continue;
          const col = rows.map((r) => {
            const p = (r as TS.ObjectLiteralExpression).properties.find((q) => ts.isPropertyAssignment(q) && propName(ts, q.name) === key) as TS.PropertyAssignment | undefined;
            return p === undefined ? undefined : stringValue(ts, p.initializer);
          });
          if (col.every((s) => s !== undefined)) add({ line: lineOf(node), name: `${declName(ts, node)}[].${key}`, form: "column", members: col as string[], origin: `${file}:${node.pos}`, checked: false });
        }
      }
    }

    if (ts.isObjectLiteralExpression(node)) {
      const props = node.properties.filter(ts.isPropertyAssignment);
      const keys = props.map((p) => propName(ts, p.name));
      const literalValues = props.every((p) => {
        const v = p.initializer;
        return ts.isStringLiteralLike(v) || ts.isNumericLiteral(v) || ts.isArrayLiteralExpression(v) || v.kind === ts.SyntaxKind.TrueKeyword || v.kind === ts.SyntaxKind.FalseKeyword || v.kind === ts.SyntaxKind.NullKeyword;
      });
      // Inside a function an object literal is a shape (an answer, an options bag), not a list.
      const kept = atModuleScope(ts, node) && props.length === node.properties.length;
      if (kept && keys.every((k) => k !== undefined)) {
        // A dispatch table, whose every value calls the function its key names, is bound by code: the keys are the dispatch's verbs.
        const dispatch = props.filter((p) => new RegExp(`\\b${(propName(ts, p.name) ?? "").replace(/[^\w$]/g, "")}\\b`).test(p.initializer.getText())).length >= 0.8 * props.length && !literalValues;
        const type = annotatedType(ts, node);
        keySets.push({ index: ctx.sets.length, name: declName(ts, node) });
        add({ line: lineOf(node), name: `${declName(ts, node)} keys`, form: "keys", members: keys as string[], origin: `${file}:${node.pos}`, checked: checkedKeys(ts, node) || dispatch, ...(type === undefined ? {} : { type }) });
        const values = props.map((p) => stringValue(ts, p.initializer));
        if (values.every((v) => v !== undefined)) add({ line: lineOf(node), name: `${declName(ts, node)} values`, form: "values", members: values as string[], origin: `${file}:${node.pos}`, checked: false });
      }
    }

    if (ts.isRegularExpressionLiteral(node)) {
      const source = node.text.slice(1, node.text.lastIndexOf("/"));
      const words = regexWords(source);
      for (const alts of regexAlternations(source)) {
        const own = new Set(wordsIn(alts));
        const context = words.filter((w) => !own.has(w)).sort();
        add({ line: lineOf(node), name: `${declName(ts, node)} /…/`, form: "alternation", members: alts, origin: `${file}:${node.pos}:${alts.join("|")}`, checked: false, ...(context.length === 0 ? {} : { context }) });
      }
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (!ts.isImportDeclaration(node.parent) && !ts.isExportDeclaration(node.parent)) {
        for (const alt of stringAlternations(node.text)) add({ line: lineOf(node), name: `${declName(ts, node)} ${alt.label}`.trim(), form: "alternation", members: alt.members, origin: `${file}:${node.pos}:${alt.members.join("|")}`, checked: false });
      }
    }

    // A union passed as a type argument (`Omit<T, "from" | "to">`) names members of another type: a selection, not a list.
    if (ts.isUnionTypeNode(node) && !ts.isTypeReferenceNode(node.parent) && !ts.isExpressionWithTypeArguments(node.parent)) {
      const lits = node.types.map((t) => (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal) ? t.literal.text : undefined));
      if (lits.every((l) => l !== undefined)) {
        let name = "<union>";
        for (let at: TS.Node = node.parent; at !== undefined && !ts.isSourceFile(at); at = at.parent) {
          if (ts.isTypeAliasDeclaration(at) || ts.isPropertySignature(at) || ts.isParameter(at) || ts.isVariableDeclaration(at)) {
            name = at.name.getText();
            break;
          }
        }
        add({ line: lineOf(node), name, form: "union", members: lits as string[], origin: `${file}:${node.pos}`, checked: false });
      }
    }

    if (ts.isSwitchStatement(node)) {
      const labels = node.caseBlock.clauses.filter(ts.isCaseClause).map((c) => stringValue(ts, c.expression));
      const strings = labels.filter((l): l is string => l !== undefined);
      if (strings.length >= 2 && strings.length === labels.length) {
        add({ line: lineOf(node), name: `${enclosingFunction(ts, node)}: switch (${node.expression.getText().slice(0, 30)})`, form: "cases", members: strings, origin: `${file}:${node.pos}`, checked: scriptKind(ts, file) === ts.ScriptKind.TS && exhaustiveSwitch(ts, node), open: node.caseBlock.clauses.some(ts.isDefaultClause) });
      }
    }

    // The keys one file reads off one object by string: `record["testMatch"]`.
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
      const target = node.expression.getText();
      const entry = reads.get(target) ?? { keys: [], line: lineOf(node) };
      entry.keys.push(node.argumentExpression.text);
      reads.set(target, entry);
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);

  // A list another file imports is used, as far as this file can tell: what the importer does with it is the importer's.
  for (const s of ctx.sets.slice(firstSet)) if ((s.form === "array" || s.form === "set") && listNames.has(s.name)) {
    s.topLevel = true;
    s.exported = exportedNames.has(s.name);
    if (usedAsSet.has(s.name) || exportedNames.has(s.name)) s.usedAsSet = true;
  }
  // An object read only as `X.field` where it is declared, and not exported, is a record: its keys are attributes, not members.
  for (const { index, name } of keySets) {
    const u = uses.get(name);
    const set = ctx.sets[index];
    if (set !== undefined && u !== undefined && u.prop > 0 && u.other === 0 && !exported.includes(name)) set.record = true;
  }

  if (!isTest) {
    if (exported.length >= 2) add({ line: 1, name: "exports", form: "exports", members: exported, origin: `${file}:exports`, checked: false });
    for (const [target, entry] of reads) add({ line: entry.line, name: `${target}["…"]`, form: "reads", members: entry.keys, origin: `${file}:reads:${target}`, checked: false });
    // Exported string-literal unions, string enums, and registry object keys: declared derivation sources for write-time hand-list advice.
    for (const stmt of sf.statements) {
      const hasExport = (ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
      if (!hasExport) continue;
      if (ts.isTypeAliasDeclaration(stmt) && ts.isUnionTypeNode(stmt.type)) {
        const members = stmt.type.types.map((t) => (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal) ? t.literal.text : undefined));
        if (members.length >= 3 && members.length <= 40 && members.every((m): m is string => m !== undefined)) {
          const unique = [...new Set(members)];
          if (unique.length >= 3) ctx.universes.push({ kind: "union", name: stmt.name.text, file, line: lineOf(stmt), members: unique });
        }
      } else if (ts.isEnumDeclaration(stmt)) {
        const members = stmt.members.map((m) => (m.initializer !== undefined ? stringValue(ts, m.initializer) : undefined));
        if (members.length >= 3 && members.length <= 40 && members.every((m): m is string => m !== undefined)) {
          const unique = [...new Set(members)];
          if (unique.length >= 3) ctx.universes.push({ kind: "enum", name: stmt.name.text, file, line: lineOf(stmt), members: unique });
        }
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) continue;
          let init: TS.Expression = decl.initializer;
          while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
          if (!ts.isObjectLiteralExpression(init)) continue;
          const keys: string[] = [];
          let allLiteral = true;
          for (const prop of init.properties) {
            if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) {
              const k = propName(ts, prop.name);
              if (k !== undefined) keys.push(k);
              else { allLiteral = false; break; }
            } else { allLiteral = false; break; }
          }
          const typeAnn = decl.type?.getText(sf);
          const isNamedShape = typeAnn !== undefined && !/^(?:Readonly<)?Record</.test(typeAnn);
          if (allLiteral && !isNamedShape && keys.length >= 3 && keys.length <= 40) {
            const unique = [...new Set(keys)];
            if (unique.length >= 3) ctx.universes.push({ kind: "keys", name: decl.name.text, file, line: lineOf(decl), members: unique });
          }
        }
      }
    }
  }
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
    // Tables: the backticked names in each row's first cell.
    if (/^\|/.test(raw)) {
      const cell = raw.split("|")[1] ?? "";
      const names = [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
      if (names.length > 0) {
        table ??= { line: n, keys: [], heading };
        table.keys.push(...names);
      }
    } else flushTable();
    for (const alt of stringAlternations(raw)) addSet(ctx, { file, line: n, name: `${heading} ${alt.label}`.trim(), form: "doc-alternation", members: alt.members, origin: `${file}:${n}:${alt.members.join("|")}`, checked: false });
    // Prose enumerations of short single tokens: "review, ci, probe, adopter, self or test".
    for (const m of raw.matchAll(/(?:\b[\w-]{1,24}\b, ){2,}\b[\w-]{1,24}\b,? (?:or|and) \b[\w-]{1,24}\b/g)) {
      const members = m[0].split(/,? (?:or|and) |, /).map((s) => s.trim());
      addSet(ctx, { file, line: n, name: `${heading} (prose)`, form: "prose", members, origin: `${file}:${n}:${m.index}`, checked: false });
    }
  });
  flushTable();
}

/* ---------------------------------------------------- manifests: candidates */

/**
 * A plugin manifest's data: each array of strings is a set, each string of
 * its string a value, placed at the line its key or its
 * text is first written on.
 */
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

/** The declared mirrors of every spec at the revision whose partner is a literal, each side as `<file>:<NAME>`: a pair a spec declares is held by the edit-time alarm. */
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
  /** A universe's id to its files, by the name it spells each with. */
  closureFiles: Map<number, Map<string, string>>;
  /** The lists of files that have an import closure: read against it, not against their folder. */
  hasClosure: Set<number>;
  /** An import closure's id to the files it starts from, as the list spells them, and the list's file:line when a list named them. */
  closureOf: Map<number, { of: string[]; list?: string }>;
}

/** The project file a relative import names, or undefined for a package, a built-in or a file not tracked. */
function resolveIn(tracked: ReadonlySet<string>, from: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = posix.normalize(posix.join(dirname(from), spec));
  for (const c of [base, base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"), `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`, `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`]) if (tracked.has(c)) return c;
  return undefined;
}

function universes(ctx: Context, paths: readonly string[]): Universes {
  const isTest = ctx.isTest;
  const tracked = new Set(paths);
  const filesByDir = new Map<string, string[]>();
  for (const p of paths) {
    if (!CODE_FILE.test(p) && !DOC_FILE.test(p)) continue;
    const d = dirname(p);
    filesByDir.set(d, [...(filesByDir.get(d) ?? []), p]);
  }
  for (const [dir, files] of filesByDir) {
    const own = files.filter((f) => !isTest(f) && CODE_FILE.test(f));
    addSet(ctx, { file: dir, line: 0, name: `files in ${dir}/`, form: "folder", members: own.map((f) => basename(f)), origin: `folder:${dir}`, checked: false });
  }

  const resolveImport = (from: string, spec: string): string | undefined => resolveIn(tracked, from, spec);

  /** Every file the starts import at run time, transitively, staying inside the folders they are in. */
  const closure = (starts: string[], dirs: ReadonlySet<string>): string[] => {
    const seen = new Set(starts);
    const queue = [...starts];
    while (queue.length > 0) {
      const at = queue.pop()!;
      for (const imp of ctx.modules.get(at)?.imports ?? []) {
        if (imp.typeOnly) continue;
        const to = resolveImport(at, imp.spec);
        if (to === undefined || !dirs.has(dirname(to)) || isTest(to) || seen.has(to)) continue;
        seen.add(to);
        queue.push(to);
      }
    }
    return [...seen];
  };

  /** A list of files: every member resolves to a tracked code file from one home folder, or from src/. */
  const filesNamed = (members: string[]): { home: string; files: string[]; spell: (file: string) => string } | undefined => {
    if (!members.every((m) => CODE_FILE.test(m))) return undefined;
    for (const home of filesByDir.keys()) {
      const files = members.map((m) => posix.normalize(`${home}/${m}`));
      if (files.every((f) => tracked.has(f))) return { home, files, spell: (f) => posix.relative(home, f) };
    }
    const fromSrc = members.map((m) => `src/${m}`);
    if (fromSrc.every((f) => tracked.has(f))) return { home: "src", files: fromSrc, spell: (f) => posix.relative("src", f) };
    return undefined;
  };

  const out: Universes = { closureFiles: new Map(), hasClosure: new Set(), closureOf: new Map() };
  const literalCount = ctx.sets.length;
  for (const s of ctx.sets.slice(0, literalCount)) {
    if (DERIVED.has(s.form)) continue;
    const named = filesNamed(s.members);
    if (named === undefined) continue;
    const reach = closure(named.files, new Set(named.files.map((f) => dirname(f))));
    // Kept even when equal: a list that equals its closure is the latent case, right today and kept by hand.
    const id = ctx.sets.length;
    addSet(ctx, { file: named.home, line: 0, name: `import closure of ${s.name} (${s.file}:${s.line})`, form: "closure", members: reach.map(named.spell), origin: `closure:${s.id}`, checked: false });
    if (ctx.sets.length > id) {
      out.closureFiles.set(id, new Map(reach.map((f) => [named.spell(f), f])));
      out.closureOf.set(id, { of: s.members, list: `${s.file}:${s.line}` });
    }
    out.hasClosure.add(s.id);
  }
  for (const [dir, files] of filesByDir) {
    const index = files.find((f) => basename(f) === "index.ts");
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

/** Strip the affix every member shares (`.coherence/`, `-`, `.ts`) so `.coherence/journal` meets `journal`. */
export function stripped(members: readonly string[]): string[] | undefined {
  if (members.length < 2) return undefined;
  let pre = members[0]!;
  let suf = members[0]!;
  for (const m of members) {
    while (!m.startsWith(pre)) pre = pre.slice(0, -1);
    while (!m.endsWith(suf)) suf = suf.slice(1);
  }
  // Only affixes that end (or start) at a separator, so `runs`/`run-index` keep their stems.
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

  // Rarity: a member few sets hold is evidence; `id` or `name` is not.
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
      // Prose against prose is two documents agreeing; a mirror reading wants code on one side.
      if (DOC_FORMS.has(A.form) && DOC_FORMS.has(B.form)) continue;
      // A list of files that has its own import closure is read against that, not against its whole folder.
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
    // The hand-kept side first.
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
    // A switch with a default that handles a subset of a list is choosing, not mirroring.
    const openSubset = (s: NameSet, only: string[]): boolean => s.form === "cases" && s.open === true && only.length === 0;
    if (openSubset(A, onlyA) || openSubset(B, onlyB)) verdict = undefined;
    if ((DOC_FORMS.has(A.form) || DOC_FORMS.has(B.form)) && jaccard < 0.6) verdict = undefined;
    if (verdict === undefined && !all) continue;
    findings.push({ a: A, b: B, verdict: verdict ?? "drifted", shared, onlyA, onlyB, jaccard, containment, overlap, score: 0, overlapScore: 0, historyScore: 0, copiesA: [], copiesB: [] });
  }

  // Copies: sets equal to one another form one cluster, so twelve copies of KINDS are one finding, not sixty-six.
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
    // A cluster all of whose copies are bound by code is not kept by hand.
    if (literals.length === 0) continue;
    // One literal and the rest held to it by the compiler (`Record<Kind, …>`, an exhaustive switch): the type is the derivation.
    const derived = every.filter((s) => DERIVED.has(s.form));
    if (literals.length === 1 && derived.length === 0 && f.onlyA.length === 0 && f.onlyB.length === 0) continue;
    if (f.copiesB.length === 0) f.verdict = literals.length >= 2 ? "duplicate" : "latent";
    out.push(f);
  }
  // A difference another set accounts for: RECORD_ID's alternation is KINDS' values together with WORK_KINDS'.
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

/** One `git log -p --unified=0` pass over the code and Markdown the reading reads, up to the revision, paths relative to the root. */
/**
 * How much history the reading reads: the newest commits, up to a count and
 * a number of diff lines, read as a stream. A repository of any size is read
 * in bounded memory and time, and its oldest history is what is left out.
 */
export const HISTORY_COMMITS = 5000;
export const HISTORY_LINES = 3_000_000;

/** The history as commits, newest first: streamed from `git log -p`, line by line, never held as one string; stopped at the bounds. */
export async function readCommits(root: string, rev: string, ignored: readonly string[], bounds: { commits: number; lines: number } = { commits: HISTORY_COMMITS, lines: HISTORY_LINES }): Promise<{ commits: Commit[]; truncated: boolean }> {
  const specs = ["*.ts", "*.mts", "*.cts", "*.js", "*.mjs", "*.cjs", "*.tsx", "*.jsx", "*.md"].map((g) => `:(glob)**/${g}`);
  // As underIgnored reads an entry: a bare name is a folder or a file of that name anywhere, a path is from the root.
  const excludes = ignored.flatMap((f) => (f.includes("/") ? [`:(exclude)${f}`] : [`:(exclude,glob)**/${f}`, `:(exclude,glob)**/${f}/**`]));
  const child = spawn("git", ["log", "-p", "--unified=0", "--no-merges", "--no-renames", "--relative", "--no-color", `--max-count=${bounds.commits + 1}`, "--format=@@@%H%x09%s", rev, "--", ...specs, ...excludes], { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
  let spawnErr: Error | undefined;
  let exitCode: number | null = null;
  const closed = new Promise<void>((resolve) => {
    child.on("error", (err) => {
      spawnErr = err;
      resolve();
    });
    child.on("close", (code) => {
      exitCode = code;
      resolve();
    });
  });
  const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  const commits: Commit[] = [];
  let commit: Commit | undefined;
  let file: FileDiff | undefined;
  let read = 0;
  let commitRead = 0;
  let truncated = false;
  for await (const line of lines) {
    if (line.startsWith("@@@")) {
      // Both bounds are checked at a commit's start, so no commit is kept half read and exact-count repos are not marked truncated.
      if (commits.length >= bounds.commits || read >= bounds.lines) {
        truncated = true;
        break;
      }
      const [sha, subject] = line.slice(3).split("\t");
      commit = { sha: sha!, subject: subject ?? "", files: new Map() };
      commits.push(commit);
      commitRead = 0;
      file = undefined;
    } else if (line.startsWith("diff --git ") && commit !== undefined) {
      file = { added: [], removed: [], created: false };
      commit.files.set(line.slice(line.lastIndexOf(" b/") + 3), file);
    } else if (file === undefined) continue;
    else if (line.startsWith("new file mode")) file.created = true;
    else if (line.startsWith("+++") || line.startsWith("---")) continue;
    else if (line.startsWith("+") || line.startsWith("-")) {
      read++;
      commitRead++;
      // If a single giant commit alone exceeds the line bound, drop that partial commit and stop immediately.
      if (commitRead > bounds.lines) {
        commits.pop();
        truncated = true;
        break;
      }
      if (line.startsWith("+")) file.added.push(line.slice(1));
      else file.removed.push(line.slice(1));
    }
  }
  lines.close();
  if (truncated) child.kill();
  await closed;
  if (!truncated && (spawnErr !== undefined || (exitCode !== null && exitCode !== 0 && commits.length === 0))) {
    throw new MirrorUnable(`git log failed at ${rev}: ${spawnErr?.message ?? `exit ${exitCode}`}`);
  }
  return { commits, truncated };
}

/**
 * The advice index the hooks look writes up against: the project's named
 * homes in the four classes write-time advice speaks for, each with the files
 * that already copy it. Only a home a reader could import (bound at a
 * module's top level), in production code no exclusion leaves out, rare
 * enough to be one fact, and never prose or another party's value.
 */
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
    // Named sets/arrays of 2+ rare members match `===` chains (e.g. TOOLHOOKS, START_EVENTS), recording existing chain and set copies so known copies are not re-advised.
    const ruleCopies = [...new Set([...(byMembers.get(key) ?? []), ...(chainFiles.get(key) ?? [])].filter((f) => f !== s.file))];
    rules.push({ kind: "set", members: s.members, name: s.name, file: s.file, line: s.line, exported: s.exported === true, copies: ruleCopies });
    if (s.usedAsSet !== true || s.members.length < 3) continue;
    const copies = (byMembers.get(key) ?? []).filter((f) => f !== s.file);
    lists.push({ members: s.members, name: s.name, file: s.file, line: s.line, exported: s.exported === true, copies: [...new Set(copies)], ...(s.form === "array" ? { ordered: true } : {}) });
  }
  // Exact-copy lists (`kind === "copy"`): if any site is named, never promote as unnamed — route a named top-level array/Set
  // through the named-list path (pointing to its existing name and adding the export step when unexported). Only when all sites
  // are unnamed inline array/Set literals in 2+ live non-story production files of the same package do we emit an unnamed-list home.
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
  // The example apps, as patterns over a path: where the advice stays silent. The config's own entries the hook reads from the working tree, so a confirmed entry counts from the next write.
  const quiet: string[] = [];
  for (const p of a.paths) if (derived(p)?.key === "examples") {
    const folder = p.split("/").slice(0, -1).join("/");
    const pattern = `^${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`;
    if (!quiet.includes(pattern)) quiet.push(pattern);
  }
  let withExtension = 0;
  let without = 0;
  for (const facts of ctx.modules.values()) for (const i of facts.imports) if (i.spec.startsWith(".")) {
    if (/\.[cm]?[jt]sx?$/.test(i.spec)) withExtension++;
    else without++;
  }
  // What each home's file imports, followed through the project: where a copy importing the home back would close a cycle.
  const direct = new Map<string, string[]>();
  const typeDirect = new Map<string, string[]>();
  const known = new Set(a.paths);
  // A module loaded by import("…") is as much the program's as one imported at the top.
  for (const [from, facts] of ctx.modules) {
    direct.set(from, [...new Set([...facts.imports.filter((i) => !i.typeOnly).map((i) => i.spec), ...(facts.dynamic ?? [])].map((spec) => resolveIn(known, from, spec)).filter((t): t is string => t !== undefined))]);
    const tDeps = [...new Set(facts.imports.filter((i) => i.typeOnly).map((i) => resolveIn(known, from, i.spec)).filter((t): t is string => t !== undefined))];
    if (tDeps.length > 0) typeDirect.set(from, tDeps);
  }
  // Declared derivation sources (exported string unions, string enums, registry object keys) whose exact member set is not already covered by a named runtime list in the same package.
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
  const reaches: Record<string, string[]> = {};
  for (const file of new Set([...constants, ...lists, ...rules, ...parsers, ...universes].map((h) => h.file))) {
    const seen = new Set<string>();
    const stack = [...(direct.get(file) ?? [])];
    while (stack.length > 0 && seen.size < 400) {
      const next = stack.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(...(direct.get(next) ?? []));
    }
    if (seen.size > 0) reaches[file] = [...seen];
  }
  return {
    version: ADVICE_VERSION,
    commit: a.commit,
    reaches,
    importsOf: Object.fromEntries([...direct].filter(([, to]) => to.length > 0)),
    // A test is no program: one reaching both files would make every pair one program.
    programs: programsOf(ctx.root, ctx.rev, a.paths, ctx.isTest),
    runs: scriptsRun(ctx.root, ctx.rev, a.paths),
    factLike: [...a.texts].filter(([file, text]) => ctx.modules.has(file) && live(file) && mostlyFacts(text)).map(([file]) => file),
    factModules: [...ctx.modules].filter(([file, facts]) => facts.factsOnly === true && live(file)).map(([file]) => file),
    packageDirs,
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

/** A generated file, by its name (`*.gen.ts`, `generated.ts`) or a header that says so. */
const GENERATED_NAME = /(?:\.gen|(?:^|[/._-])generated)\.[^/.]+$/;
const GENERATED_HEAD = /@generated|auto-?generated|do not (?:edit|modify)|automatically generated|(?:is|was|has been) generated|generated (?:by|using|with|from) /i;
/** A file's leading comment, where a generator says what it wrote: the comment lines before the first line of code. */
function leadingComment(text: string): string {
  const out: string[] = [];
  for (const line of text.split("\n", 20)) {
    if (/^\s*(?:\/\/|\/\*|\*|#!|$)/.test(line)) out.push(line);
    else break;
  }
  return out.join("\n");
}
/** A migration: a file in a migrations folder whose name starts with its number or its time. */
const MIGRATION = /(?:^|\/)migrations?\/(?:.*\/)?(?:\d{3,}|V\d+[._])[^/]*$/;
/** The folders an example app lives in. */
const EXAMPLE_FOLDER = /^(?:examples?|example-[\w.-]+|playgrounds?|demos?)$/;

/**
 * The programs a project builds, each by the files it starts from, read from
 * its manifests and build configs as they are at the revision. A package is
 * one program: its package.json's main, module, browser, bin and exports and
 * the code files its scripts run, which run together under one runtime. A
 * build config (vite, webpack, rollup, tsup, esbuild, electron-vite) is one
 * program: its entries and the module scripts of the HTML it builds, one
 * bundle. A wrangler config's main is one program, a worker. A file named
 * here that the tree does not hold is left out.
 */
function programsOf(root: string, rev: string, paths: readonly string[], isTest: (file: string) => boolean): string[][] {
  const known = new Set(paths);
  const CODE_OR_HTML = /\.(?:[cm]?[jt]sx?|html)$/;
  const resolveIn = (dir: string, spec: string): string | undefined => {
    const clean = spec.replace(/^\.\//, "").replace(/[?#].*$/, "");
    const base = posix.normalize(posix.join(dir, clean));
    const candidates = [base, ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts"].map((e) => base + e), ...["index.ts", "index.tsx", "index.js", "index.html"].map((i) => posix.join(base, i)), base.replace(/\.js$/, ".ts")];
    return candidates.find((c) => known.has(c));
  };
  const manifests = paths.filter((p) => posix.basename(p) === "package.json" && !p.includes("node_modules/"));
  const configs = paths.filter((p) => /(?:^|\/)(?:vite|webpack|rollup|rolldown|tsup|esbuild|electron\.vite)(?:\.[\w-]+)?\.config\.[cm]?[jt]s$|(?:^|\/)vite\.[\w-]+\.[cm]?[jt]s$/.test(p));
  const wranglers = paths.filter((p) => /(?:^|\/)wrangler\.(?:toml|json|jsonc)$/.test(p));
  const texts = readAll(root, rev, [...manifests, ...configs, ...wranglers]);
  const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : v !== null && typeof v === "object" ? Object.values(v as Record<string, unknown>).flatMap(strings) : []);
  // An HTML entrance starts the module scripts it loads.
  const expand = (files: (string | undefined)[]): string[] =>
    [...new Set(files.filter((f): f is string => f !== undefined).flatMap((f) => (f.endsWith(".html") ? [...(readAll(root, rev, [f]).get(f) ?? "").matchAll(/<script[^>]*\bsrc=["']([^"']+)["']/g)].map((m) => resolveIn(posix.dirname(f), m[1]!.replace(/^\//, ""))).filter((x): x is string => x !== undefined) : [f])))].filter((f) => /\.[cm]?[jt]sx?$/.test(f) && !isTest(f));
  const out: string[][] = [];
  for (const m of manifests) {
    const dir = posix.dirname(m);
    try {
      const json = JSON.parse(texts.get(m) ?? "") as Record<string, unknown>;
      const specs = [...["main", "module", "browser", "bin", "exports"].flatMap((key) => strings(json[key])), ...strings(json["scripts"]).flatMap((script) => script.split(/\s+/).filter((w) => CODE_OR_HTML.test(w) && !w.startsWith("-")))];
      out.push(expand(specs.map((s) => resolveIn(dir, s))));
    } catch {
      // A manifest that does not parse names no program.
    }
  }
  for (const c of configs) {
    const dir = posix.dirname(c);
    const text = texts.get(c) ?? "";
    const rootDir = /\broot\s*:\s*["'`]([^"'`]+)["'`]/.exec(text)?.[1];
    const base = rootDir === undefined ? dir : posix.normalize(posix.join(dir, rootDir));
    out.push(expand([...[...text.matchAll(/["']([^"'\s]+\.(?:[cm]?[jt]sx?|html))["']/g)].map((m) => resolveIn(dir, m[1]!)), known.has(posix.join(base, "index.html")) ? posix.join(base, "index.html") : undefined]));
  }
  for (const w of wranglers) {
    const main = /^\s*"?main"?\s*[=:]\s*"([^"]+)"/m.exec(texts.get(w) ?? "")?.[1];
    if (main !== undefined) out.push(expand([resolveIn(posix.dirname(w), main)]));
  }
  return out.filter((p) => p.length > 0);
}

/** The code files a package's bin or scripts run directly, as they are at the revision: each runs its work when it is imported. */
function scriptsRun(root: string, rev: string, paths: readonly string[]): string[] {
  const known = new Set(paths);
  const manifests = paths.filter((p) => posix.basename(p) === "package.json" && !p.includes("node_modules/"));
  const out = new Set<string>();
  for (const [m, text] of readAll(root, rev, manifests)) {
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      const bin = json["bin"];
      const specs = [...(typeof bin === "string" ? [bin] : bin !== null && typeof bin === "object" ? Object.values(bin as Record<string, unknown>).filter((v): v is string => typeof v === "string") : [])];
      const scripts = json["scripts"];
      if (scripts !== null && typeof scripts === "object") for (const s of Object.values(scripts as Record<string, unknown>)) if (typeof s === "string") specs.push(...s.split(/\s+/).filter((w) => /\.[A-Za-z0-9]+$/.test(w) && !w.startsWith("-") && !w.includes("://")));
      for (const spec of specs) {
        const file = posix.normalize(posix.join(posix.dirname(m), spec.replace(/^\.\//, "")));
        if (known.has(file)) out.add(file);
      }
    } catch {
      // A manifest that does not parse runs nothing.
    }
  }
  return [...out].sort();
}

/**
 * The classes of file the reading derives and leaves out of a restatement's
 * sites, each counted as excluded under its class so it stays visible: a
 * generated file, which its generator holds; a migration, frozen on purpose;
 * and an example app (a folder named examples, example-…, playground or demo
 * whose files sit under a package.json of their own, and that no file
 * outside it imports from), which states its own copy. Also every package
 * name the project's package.json files name, the registry's vocabulary.
 */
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
      // A package.json that does not parse names no package.
    }
  }
  /** The example folder a file is in, when it is one: the outermost example-named folder that holds the file's own package.json. */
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
    if (MIGRATION.test(file)) return { key: "migrations", entry: "a numbered migration" };
    if (!examples.has(file)) examples.set(file, exampleOf(file));
    const folder = examples.get(file);
    if (folder === undefined) return undefined;
    if (!outsideUse.has(folder)) outsideUse.set(folder, usedOutside(folder));
    return outsideUse.get(folder) === true ? undefined : { key: "examples", entry: `${folder}/` };
  };
  return { derived, packages };
}

/**
 * Where history places a restatement's copies, by the commits that wrote or
 * removed a line naming it in each site's file (the value itself, or two of
 * the members or atoms the copies share): 2 when a later
 * commit changed one copy and not another (an inconsistent change, or one
 * caught up late), 3 when the copies only ever changed together, 4 when
 * neither changed after it was written. For ranking alone, never an alarm.
 */
function standingBy(commits: readonly Commit[]): (needles: readonly string[], files: readonly string[]) => number {
  // Oldest first: git log lists the newest first.
  const ordered = [...commits].reverse();
  const index = new Map(ordered.map((c, i) => [c.sha, i]));
  return (needles, files) => {
    const want = Math.min(2, needles.length);
    if (want === 0) return 4;
    const names = (l: string): boolean => needles.filter((n) => l.includes(n)).length >= want;
    const touches = files.map((f) => ordered.filter((c) => {
      const d = c.files.get(f);
      return d !== undefined && (d.added.some(names) || d.removed.some(names));
    }).map((c) => index.get(c.sha)!));
    if (touches.some((t) => t.length === 0)) return 4;
    const born = Math.max(...touches.map((t) => t[0]!));
    const later = touches.map((t) => new Set(t.filter((i) => i > born)));
    const all = new Set(later.flatMap((s) => [...s]));
    if (all.size === 0) return 4;
    return [...all].some((i) => later.some((s) => !s.has(i))) ? 2 : 3;
  };
}

function history(findings: Working[], commits: readonly Commit[], u: Universes): void {
  const bySha = new Map(commits.map((c) => [c.sha, c]));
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

  /** The commits that added the member to the set: a line naming it appeared where the set lives, and none naming it left. */
  const growth = (s: NameSet, member: string): string[] => {
    const out: string[] = [];
    for (const c of commits) {
      if (s.form === "folder") {
        if (c.files.get(`${s.file}/${member}`)?.created === true) out.push(c.sha);
      } else if (s.form === "closure") {
        // The closure grew by the member when a file of the closure began importing it.
        const files = u.closureFiles.get(s.id);
        const target = files?.get(member);
        if (files === undefined || target === undefined) continue;
        const within = new Set(files.values());
        for (const [path, d] of c.files) {
          if (!within.has(path) || path === target) continue;
          if (d.added.some((l) => /^\s*(import|export)\b.*from\s+["']/.test(l) && !/^\s*(import|export)\s+type\b/.test(l) && l.includes(`/${basename(target)}"`))) {
            out.push(c.sha);
            break;
          }
        }
      } else {
        const d = c.files.get(s.file);
        if (d === undefined) continue;
        const quoted = !["doc-alternation", "doc-table", "prose", "exports", "alternation"].includes(s.form);
        const re = mention(member, quoted);
        if (d.added.some((l) => re.test(l)) && !d.removed.some((l) => re.test(l))) out.push(c.sha);
      }
    }
    return out;
  };

  const touches = (s: NameSet, sha: string): boolean => {
    const c = bySha.get(sha);
    if (c === undefined) return false;
    return DERIVED.has(s.form) || c.files.has(s.file);
  };

  const cache = new Map<string, string[]>();
  const grown = (s: NameSet, member: string, raw: readonly string[]): string[] => {
    const key = `${s.id}:${member}`;
    let out = cache.get(key);
    if (out === undefined) {
      // The member as the set spells it, when matching used the stripped form.
      const i = raw.indexOf(member);
      out = growth(s, i >= 0 ? s.members[i] ?? member : member);
      cache.set(key, out);
    }
    return out;
  };

  /** The commits that added most of a set at once: where it was written, or copied, not where it was kept. */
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
      // Grew by the same name in the same commit, which was the birth of neither: someone kept them together.
      const both = ga.filter((c) => gb.includes(c) && !bornA.has(c) && !bornB.has(c));
      for (const c of both) if (!h.together.includes(c)) h.together.push(c);
      // Grew by the same name in different commits, neither a birth: someone caught one up to the other.
      const keptBy = (g: string[], born: Set<string>): boolean => g.some((c) => !born.has(c));
      if (both.length === 0 && keptBy(ga, bornA) && keptBy(gb, bornB) && !ga.some((c) => gb.includes(c))) h.lagged.push(m);
    }
    for (const [side, only, s, other] of [["b", f.onlyB, f.b, f.a], ["a", f.onlyA, f.a, f.b]] as const) {
      for (const m of only) {
        for (const sha of grown(s, m, view(s, m))) {
          if (!touches(other, sha)) h.missed.push({ commit: sha.slice(0, 7), subject: bySha.get(sha)!.subject.slice(0, 70), member: m, side });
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
    // A copy in another file is out of the editor's sight; one beside it is not.
    const spread = literalFiles.size > 1 || every.some((s) => DERIVED.has(s.form)) ? 1 : 0.5;
    const copies = Math.max(0, new Set(every).size - 2);
    f.score = overlapScore * spread * (1 + 0.25 * Math.min(copies, 4)) + historyScore;
    f.overlapScore = overlapScore;
    f.historyScore = historyScore;
  }
  findings.sort((x, y) => y.score - x.score);
  // Only a close pairing of two hand-kept lists joins groups; a universe or a loose overlap would chain everything.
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
  // Findings are sorted, so each group's first is its strongest.
  return [...groups.values()].sort((x, y) => y[0]!.score - x[0]!.score);
}

function refOf(s: NameSet, u: Universes): SetRef {
  const closure = u.closureOf.get(s.id);
  return { file: s.file, line: s.line, name: s.name, form: s.form, checked: s.checked, members: s.members, ...(closure === undefined ? {} : closure), ...(s.type === undefined ? {} : { type: s.type }), ...(s.record === true ? { record: true } : {}), ...(s.elementType === undefined ? {} : { elementType: s.elementType }), ...(s.context === undefined ? {} : { context: s.context }) };
}

const round = (n: number): number => Math.round(n * 100) / 100;

/**
 * The reading at one revision (HEAD by default), from git objects alone.
 * Throws MirrorUnable when the root is no git repository, the revision is
 * unknown, or the compiler's parser is not installed.
 */
export async function readMirrors(root: string, options: MirrorOptions = {}): Promise<MirrorReading> {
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
  let ts: Ts;
  try {
    const loaded = (await import("typescript")) as Ts & { default?: Ts };
    ts = loaded.default ?? loaded;
  } catch {
    throw new MirrorUnable("the TypeScript compiler is not installed (an optional dependency): the mirror reading parses with it; npm install --save-dev typescript");
  }
  phase("load");

  // The one rule every walk applies to the ignore list (underIgnored), over the config as it stood at the revision.
  const config = configAt(root, commit);
  const ignored = new Set([...ALWAYS_IGNORED, ...ignoredAt(config)]);
  const exclusions = exclusionsOf(config);
  const isIgnored = (p: string): boolean => underIgnored(p, ignored);
  const paths: string[] = [];
  for (const entry of git(root, ["ls-tree", "-r", "-z", commit]).toString("utf8").split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const path = entry.slice(tab + 1);
    if (!isIgnored(path)) paths.push(path);
  }
  // A language a config declares (its language server answers chokepoint checks) is code the reading leaves unread too; its test folders are what makes a file a test.
  let declared: readonly DeclaredLanguage[] = [];
  let testFolders: readonly string[] = DEFAULT_TEST_FOLDERS;
  try {
    const enforcement = readEnforcementConfig(root);
    declared = enforcement.declared;
    testFolders = enforcement.testFolders;
  } catch {
    // An unreadable config is reported by the commands that read it; the count then names the built-in languages alone, and the built-in test folders.
  }
  const isTest = (file: string): boolean => FIXTURE.test(file) || isTestPath(file, testFolders);
  const manifests = paths.filter((p) => basename(p) === MANIFEST && !isTest(p));
  const wanted = [...paths.filter((p) => (CODE_FILE.test(p) && !p.endsWith(".d.ts")) || (DOC_FILE.test(p) && READ_DOC.test(p))), ...manifests];
  // No silent skip: a file in a language the reading does not parse is counted, so a Python project learns its code went unread.
  const unread: Record<string, number> = {};
  for (const p of paths) if (!CODE_FILE.test(p) && (languageOfFile(p) !== undefined || declaredLanguageOf(p, declared) !== undefined)) unread[extname(p)] = (unread[extname(p)] ?? 0) + 1;
  const texts = readAll(root, commit, wanted);
  phase("read");

  const ctx: Context = { ts, root, rev: commit, sets: [], modules: new Map(), values: new Map(), typed: new Set(), untyped: new Set(), shapes: new Map(), isTest, counts: new Counts(), chains: [], parsers: [], declarations: new Map(), effects: [], universes: [] };
  for (const [file, text] of texts) {
    if (CODE_FILE.test(file)) readCode(ctx, file, text);
    else if (basename(file) === MANIFEST) readManifest(ctx, file, text);
    else readDoc(ctx, file, text);
  }
  phase("candidates");
  const u = universes(ctx, paths);
  phase("universes");
  const { findings, find } = match(ctx, u, options.all === true);
  phase("matching");
  const commits = options.history === false ? undefined : (await readCommits(root, commit, [...ignored])).commits;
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
  for (const [file, facts] of ctx.modules) if (!isTest(file)) imports.set(file, facts.imports.map((i) => ({ to: resolveIn(tracked, file, i.spec), names: i.names, typeOnly: i.typeOnly })));
  // Every pair, the loose ones too: two equal switches that each keep a default are no mirror of a list, and are one value written twice.
  // Equal copies cluster into one finding; every two of them are a pair, and each copy is counted once, so three copies are two restatements, not one.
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
  const { restatements, held, testNamed, unnamed, excluded, declared: differ } = restatementsOf({
    pairs,
    values: ctx.values,
    typed: ctx.typed,
    // The tests themselves, without Markdown specs/docs or fixtures: what can name copies.
    tests: new Map([...texts].filter(([file]) => !DOC_FILE.test(file) && isTest(file) && !FIXTURE.test(file))),
    imports,
    untyped: ctx.untyped,
    plugins: manifests.map((m) => dirname(m)),
    manifests: new Set(manifests),
    declared: declaredMirrors(texts, tracked),
    shapes: ctx.shapes,
    exclusions,
    rarity: new Rarity(ctx.counts, priorOf()),
    parsers: ctx.parsers,
    chains: ctx.chains,
    namedSets,
    declarations: ctx.declarations,
    derived,
    packages,
    platform: platformOf(root),
    ...(commits === undefined ? {} : { standingOf: standingBy(commits) }),
  });
  phase("restatements");
  // Bounded side-effect motifs over live non-test, non-excluded production code files.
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
  phase("paradigms");
  const precedent = testNamed[0]?.test;
  const advice = adviceIndexOf({ commit, ctx, testFolders, derived, packages, platform: platformOf(root), rarity: new Rarity(ctx.counts, priorOf()), ...(precedent === undefined ? {} : { precedent }), paths, texts, migrations: adviceMigrationsOf(mig.arrows), restatements });
  phase("advice");
  return { advice, rev, commit, ms: Math.round(performance.now() - t0), phases, sets: ctx.sets.length, read: wanted.filter((p) => CODE_FILE.test(p)).length, unread, groups, restatements, held, testNamed, ...(unnamed.length === 0 ? {} : { unnamed }), excluded, declared: differ, rules: RULES, migrations: mig.arrows, ...(mig.note === undefined ? {} : { migrationsNote: mig.note }), motifs };
}
