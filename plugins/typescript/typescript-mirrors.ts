/**
 * Off-loop Mirrors extractor for TypeScript and JavaScript (`syntax.mirrors`).
 * Parses `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs` using
 * the TypeScript compiler's parser (loaded on demand), weighs platform strings
 * against TypeScript's library typings and `@types/node`, and reads JS/TS
 * program entrypoints from `package.json`, bundler configs, and wrangler configs.
 */

import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";
import type * as TS from "typescript";
import {
  DIFFERS,
  MirrorUnable,
  extractEffectFunctions,
  installedPackage,
  projectFrom,
  regexAlternations,
  regexWords,
  stringAlternations,
  wordsIn,
  wordsOf,
  type AdviceUniverse,
  type EqualsChainSite,
  type FileMirrorFacts,
  type MirrorExtractor,
  type MirrorFileInput,
  type MirrorModuleImport,
  type MirrorSetCandidate,
  type ParserSite,
  type Shape,
  type ValueSite,
} from "../../src/plugins/sdk/api.ts";

type Ts = typeof TS;

let cachedTs: Ts | undefined;

async function loadTs(): Promise<Ts> {
  if (cachedTs !== undefined) return cachedTs;
  try {
    const loaded = (await import("typescript")) as Ts & { default?: Ts };
    cachedTs = loaded.default ?? loaded;
    return cachedTs;
  } catch {
    throw new MirrorUnable("the TypeScript compiler is not installed (an optional dependency): the mirror reading parses with it; npm install --save-dev typescript");
  }
}

const TS_EXT = /\.[cm]?[jt]sx?$/;

function scriptKind(ts: Ts, file: string): TS.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  return /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

function outerless(ts: Ts, node: TS.Expression): TS.Expression {
  let at = node;
  while (ts.isAsExpression(at) || ts.isSatisfiesExpression(at) || ts.isParenthesizedExpression(at) || ts.isTypeAssertionExpression(at)) at = at.expression;
  return at;
}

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

function annotatedType(ts: Ts, node: TS.Node): string | undefined {
  const top = outer(ts, node);
  const candidates: (TS.TypeNode | undefined)[] = [ts.isVariableDeclaration(top.parent) ? top.parent.type : undefined];
  for (let at: TS.Node = node; at !== top; at = at.parent) if (ts.isSatisfiesExpression(at.parent) || ts.isAsExpression(at.parent)) candidates.push(at.parent.type);
  for (const type of candidates) if (type !== undefined && ts.isTypeReferenceNode(type)) return type.typeName.getText();
  return undefined;
}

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

const PRIMITIVE = /^(?:string|number|boolean|unknown|any|object|Record|Partial|Array|ReadonlyArray|Map|Set|Promise)$/;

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

function libDir(): string | undefined {
  try {
    return dirname(createRequire(import.meta.url).resolve("typescript"));
  } catch {
    return undefined;
  }
}

const PLATFORM = new Map<string, Set<string>>();

function platformOf(root: string): ReadonlySet<string> {
  const kept = PLATFORM.get(root);
  if (kept !== undefined) return kept;
  const out = new Set<string>();
  const lib = libDir();
  const scan = (dir: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (name.endsWith(".d.ts") && (dir !== lib || /^lib\./.test(name))) {
        try {
          for (const m of readFileSync(path, "utf8").matchAll(/"([^"\\\n]{1,60})"/g)) out.add(m[1]!);
        } catch {
          // An unreadable typing names nothing.
        }
      } else if (depth > 0 && !name.includes(".") && name !== "node_modules") scan(path, depth - 1);
    }
  };
  if (lib !== undefined) scan(lib, 0);
  const node = installedPackage("@types/node", projectFrom(root));
  if (node !== undefined) scan(node.dir, 2);
  PLATFORM.set(root, out);
  return out;
}

let PRIOR_WORDS: string[] | undefined;

function priorWords(): readonly string[] {
  if (PRIOR_WORDS !== undefined) return PRIOR_WORDS;
  const out: string[] = [];
  const lib = libDir();
  if (lib !== undefined) {
    try {
      for (const name of readdirSync(lib)) {
        if (/^lib\..*\.d\.ts$/.test(name)) {
          for (const w of wordsOf(readFileSync(join(lib, name), "utf8"))) out.push(w);
        }
      }
    } catch {
      // Without typings, the project's own counts are the whole background.
    }
  }
  PRIOR_WORDS = out;
  return PRIOR_WORDS;
}

function resolveTsImport(tracked: ReadonlySet<string>, from: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = posix.normalize(posix.join(dirname(from), spec));
  for (const c of [base, base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"), `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`, `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`]) {
    if (tracked.has(c)) return c;
  }
  return undefined;
}

function programsOf(
  _root: string,
  _rev: string,
  paths: readonly string[],
  isTest: (file: string) => boolean,
  readAll: (files: readonly string[]) => Map<string, string>
): string[][] {
  const known = new Set(paths);
  const CODE_OR_HTML = /\.(?:[cm]?[jt]sx?|html)$/;
  const resolveEntry = (dir: string, spec: string): string | undefined => {
    const clean = spec.replace(/^\.\//, "").replace(/[?#].*$/, "");
    const base = posix.normalize(posix.join(dir, clean));
    const candidates = [base, ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts"].map((e) => base + e), ...["index.ts", "index.tsx", "index.js", "index.html"].map((i) => posix.join(base, i)), base.replace(/\.js$/, ".ts")];
    return candidates.find((c) => known.has(c));
  };
  const manifests = paths.filter((p) => posix.basename(p) === "package.json" && !p.includes("node_modules/"));
  const configs = paths.filter((p) => /(?:^|\/)(?:vite|webpack|rollup|rolldown|tsup|esbuild|electron\.vite)(?:\.[\w-]+)?\.config\.[cm]?[jt]s$|(?:^|\/)vite\.[\w-]+\.[cm]?[jt]s$/.test(p));
  const wranglers = paths.filter((p) => /(?:^|\/)wrangler\.(?:toml|json|jsonc)$/.test(p));
  const texts = readAll([...manifests, ...configs, ...wranglers]);
  const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : v !== null && typeof v === "object" ? Object.values(v as Record<string, unknown>).flatMap(strings) : []);
  const expand = (files: (string | undefined)[]): string[] =>
    [...new Set(files.filter((f): f is string => f !== undefined).flatMap((f) => (f.endsWith(".html") ? [...(readAll([f]).get(f) ?? "").matchAll(/<script[^>]*\bsrc=["']([^"']+)["']/g)].map((m) => resolveEntry(posix.dirname(f), m[1]!.replace(/^\//, ""))).filter((x): x is string => x !== undefined) : [f])))].filter((f) => TS_EXT.test(f) && !isTest(f));
  const out: string[][] = [];
  for (const m of manifests) {
    const dir = posix.dirname(m);
    try {
      const json = JSON.parse(texts.get(m) ?? "") as Record<string, unknown>;
      const specs = [...["main", "module", "browser", "bin", "exports"].flatMap((key) => strings(json[key])), ...strings(json["scripts"]).flatMap((script) => script.split(/\s+/).filter((w) => CODE_OR_HTML.test(w) && !w.startsWith("-")))];
      out.push(expand(specs.map((s) => resolveEntry(dir, s))));
    } catch {
      // Unparseable manifest names no program.
    }
  }
  for (const c of configs) {
    const dir = posix.dirname(c);
    const text = texts.get(c) ?? "";
    const rootDir = /\broot\s*:\s*["'`]([^"'`]+)["'`]/.exec(text)?.[1];
    const base = rootDir === undefined ? dir : posix.normalize(posix.join(dir, rootDir));
    out.push(expand([...[...text.matchAll(/["']([^"'\s]+\.(?:[cm]?[jt]sx?|html))["']/g)].map((m) => resolveEntry(dir, m[1]!)), known.has(posix.join(base, "index.html")) ? posix.join(base, "index.html") : undefined]));
  }
  for (const w of wranglers) {
    const main = /^\s*"?main"?\s*[=:]\s*"([^"]+)"/m.exec(texts.get(w) ?? "")?.[1];
    if (main !== undefined) out.push(expand([resolveEntry(posix.dirname(w), main)]));
  }
  return out.filter((p) => p.length > 0);
}

function scriptsRun(
  _root: string,
  _rev: string,
  paths: readonly string[],
  readAll: (files: readonly string[]) => Map<string, string>
): string[] {
  const known = new Set(paths);
  const manifests = paths.filter((p) => posix.basename(p) === "package.json" && !p.includes("node_modules/"));
  const out = new Set<string>();
  for (const [m, text] of readAll(manifests)) {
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
      // Unparseable manifest runs nothing.
    }
  }
  return [...out].sort();
}

async function extract({ file, text, isTest }: MirrorFileInput): Promise<FileMirrorFacts> {
  const ts = await loadTs();
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(ts, file));
  const lineOf = (node: TS.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const sets: MirrorSetCandidate[] = [];
  const values: { value: string; site: ValueSite }[] = [];
  const typed: string[] = [];
  const shapes: Record<string, Shape[]> = {};
  const imports: MirrorModuleImport[] = [];
  const dynamic: string[] = [];
  const chains: EqualsChainSite[] = [];
  const parsers: ParserSite[] = [];
  const declarations: { line: number; home: string; why: string }[] = [];
  const universes: AdviceUniverse[] = [];
  const identifiers: string[] = [];
  const strings: string[] = [];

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
  const factsOnly = sf.statements.every((s) => ts.isImportDeclaration(s) || ts.isExportDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isEnumDeclaration(s) || (ts.isVariableStatement(s) && s.declarationList.declarations.every((d) => literal(d.initializer))));

  const exported: string[] = [];
  const reads = new Map<string, { keys: string[]; line: number }>();
  const effects = isTest ? [] : extractEffectFunctions(ts, sf, file);
  const untyped = scriptKind(ts, file) === ts.ScriptKind.JS || scriptKind(ts, file) === ts.ScriptKind.JSX || /^(?:\s*\/\/[^\n]*\n)*\s*\/\/\s*@ts-nocheck/.test(text);

  const uses = new Map<string, { prop: number; other: number }>();
  const objectNames = new Set<string>();
  const listNames = new Set<string>();
  const usedAsSet = new Set<string>();
  const exportedNames = new Set<string>();

  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || d.initializer === undefined) continue;
      const init = outerless(ts, d.initializer);
      if (ts.isArrayLiteralExpression(init) || (ts.isNewExpression(init) && init.expression.getText() === "Set")) listNames.add(d.name.text);
      if (ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true) exportedNames.add(d.name.text);
      if (ts.isObjectLiteralExpression(init)) objectNames.add(d.name.text);
    }
  }

  const keySets: { index: number; name: string }[] = [];
  if (!isTest) {
    text.split("\n").forEach((l, i) => {
      const m = DIFFERS.exec(l);
      if (m !== null) declarations.push({ line: i + 1, home: m[1]!, why: m[2]!.trim() });
    });
  }

  const visit = (node: TS.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const typeOnly = clause !== undefined && (clause.isTypeOnly || (clause.name === undefined && named !== undefined && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly)));
      const names = clause === undefined ? [] : [...(clause.name === undefined ? [] : [clause.name.text]), ...(named !== undefined && ts.isNamedImports(named) ? named.elements.map((e) => (e.propertyName ?? e.name).text) : [])];
      imports.push({ spec: node.moduleSpecifier.text, typeOnly, names });
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])) dynamic.push(node.arguments[0].text);
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause;
      const names = clause === undefined || !ts.isNamedExports(clause) ? [] : clause.elements.map((e) => (e.propertyName ?? e.name).text);
      imports.push({ spec: node.moduleSpecifier.text, typeOnly: node.isTypeOnly, names });
    }
    if (node.parent !== undefined && ts.isSourceFile(node.parent) && ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isVariableStatement(node)) for (const d of node.declarationList.declarations) exported.push(d.name.getText());
      else if ("name" in node && node.name !== undefined && ts.isIdentifier(node.name as TS.Node)) exported.push((node.name as TS.Identifier).text);
    }
    if (isTest) {
      ts.forEachChild(node, visit);
      return;
    }

    if (ts.isFunctionDeclaration(node) || ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isVariableDeclaration(node.parent))) {
      const parser = parserOf(ts, node);
      if (parser !== undefined) {
        const holder = ts.isFunctionDeclaration(node) ? node : node.parent.parent.parent;
        const isExported = holder !== undefined && ts.canHaveModifiers(holder) && (ts.getModifiers(holder)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
        parsers.push({ file, line: lineOf(node), ...parser, exported: isExported });
      }
    }

    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const parentJoin = ts.isBinaryExpression(node.parent) ? node.parent.operatorToken.kind : undefined;
      if (parentJoin !== ts.SyntaxKind.BarBarToken) {
        const chain = equalsChainOf(ts, node);
        if (chain !== undefined) {
          const fn = enclosingFunction(ts, node);
          chains.push({ file, line: lineOf(node), members: chain.members, text: chain.text, ...(fn === "module" ? {} : { bound: fn }) });
        }
      }
    }

    if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && ts.isSourceFile(node.parent)) {
      const shape = shapeOf(ts, node);
      if (shape !== undefined) shapes[node.name.text] = [...(shapes[node.name.text] ?? []), shape];
    }

    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      identifiers.push(node.text);
      const p = node.parent;
      if (listNames.has(node.text) && ((ts.isPropertyAccessExpression(p) && p.expression === node && /^(?:has|includes|indexOf|some|every|find|filter|map|forEach|flatMap)$/.test(p.name.text)) || (ts.isForOfStatement(p) && p.expression === node) || ts.isSpreadElement(p) || (ts.isCallExpression(p) && p.arguments.includes(node as TS.Expression)))) usedAsSet.add(node.text);
      if (objectNames.has(node.text) && !(ts.isVariableDeclaration(p) && p.name === node) && !(ts.isPropertyAccessExpression(p) && p.name === node)) {
        const u = uses.get(node.text) ?? { prop: 0, other: 0 };
        if (ts.isPropertyAccessExpression(p) && p.expression === node) u.prop++;
        else u.other++;
        uses.set(node.text, u);
      }
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      strings.push(node.text);
    }

    if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) typed.push(node.literal.text);
    else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isRegularExpressionLiteral(node)) {
      const isRegex = ts.isRegularExpressionLiteral(node);
      const value = isRegex ? node.text.slice(1, node.text.lastIndexOf("/")) : node.text;
      const flags = isRegex ? node.text.slice(node.text.lastIndexOf("/") + 1) : undefined;
      const p = node.parent;
      const specifier = ts.isLiteralTypeNode(p) || ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isExternalModuleReference(p) || (ts.isCallExpression(p) && p.expression.kind === ts.SyntaxKind.ImportKeyword);
      const keyed = (ts.isPropertyAssignment(p) && p.name === node) || (ts.isElementAccessExpression(p) && p.argumentExpression === node) || ts.isCaseClause(p) || ts.isComputedPropertyName(p);
      const member = ts.isArrayLiteralExpression(p) && p.elements.filter((e) => ts.isStringLiteralLike(e)).length >= 2;
      const styling = ts.isJsxAttribute(p);
      if (value !== "" && !specifier && !keyed && !member && !styling && !value.includes("\n") && !/^\.\.?\//.test(value)) {
        const top = outer(ts, node);
        const decl = top.parent;
        const bound = decl !== undefined && ts.isVariableDeclaration(decl) && decl.initializer === top && ts.isIdentifier(decl.name) ? decl.name.text : undefined;
        const stmt = bound === undefined ? undefined : decl!.parent?.parent;
        const isExported = stmt !== undefined && ts.isVariableStatement(stmt) && (ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
        const topLevel = stmt !== undefined && ts.isVariableStatement(stmt) && ts.isSourceFile(stmt.parent);
        values.push({ value, site: { file, line: lineOf(node), ...(bound === undefined ? {} : { bound }), exported: isExported, ...(topLevel ? { topLevel } : {}), ...(isRegex ? { regex: true, ...(flags === undefined ? {} : { flags }) } : {}) } });
      }
    }

    if (ts.isArrayLiteralExpression(node)) {
      const top = outer(ts, node);
      const argOfCall = ts.isCallExpression(top.parent) && top.parent.arguments.includes(top as TS.Expression);
      const els = node.elements.map((e) => stringValue(ts, e));
      const argvLike = els.some((s) => s?.startsWith("-")) && !els.every((s) => s?.startsWith("-"));
      if (!argOfCall && !argvLike && els.length >= 2 && els.every((s) => s !== undefined)) {
        const isSet = top !== node && ts.isNewExpression(top);
        const elementType = elementTypeOf(ts, node);
        sets.push({ line: lineOf(node), name: declName(ts, node), form: isSet ? "set" : "array", members: els as string[], origin: `${file}:${node.pos}`, checked: false, ...(elementType === undefined ? {} : { elementType }) });
      }
      const rows = node.elements;
      const argvRows = rows.some((r) => ts.isArrayLiteralExpression(r) && r.elements.some((e) => stringValue(ts, e)?.startsWith("-") === true));
      if (rows.length >= 2 && !argvRows && rows.every((r) => ts.isArrayLiteralExpression(r))) {
        const width = Math.min(...rows.map((r) => (r as TS.ArrayLiteralExpression).elements.length));
        for (let c = 0; c < width; c++) {
          const col = rows.map((r) => stringValue(ts, (r as TS.ArrayLiteralExpression).elements[c]));
          if (col.every((s) => s !== undefined)) sets.push({ line: lineOf(node), name: `${declName(ts, node)}[][${c}]`, form: "column", members: col as string[], origin: `${file}:${node.pos}`, checked: false });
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
          if (col.every((s) => s !== undefined)) sets.push({ line: lineOf(node), name: `${declName(ts, node)}[].${key}`, form: "column", members: col as string[], origin: `${file}:${node.pos}`, checked: false });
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
      const kept = atModuleScope(ts, node) && props.length === node.properties.length;
      if (kept && keys.every((k) => k !== undefined)) {
        const dispatch = props.filter((p) => new RegExp(`\\b${(propName(ts, p.name) ?? "").replace(/[^\w$]/g, "")}\\b`).test(p.initializer.getText())).length >= 0.8 * props.length && !literalValues;
        const type = annotatedType(ts, node);
        keySets.push({ index: sets.length, name: declName(ts, node) });
        sets.push({ line: lineOf(node), name: `${declName(ts, node)} keys`, form: "keys", members: keys as string[], origin: `${file}:${node.pos}`, checked: checkedKeys(ts, node) || dispatch, ...(type === undefined ? {} : { type }) });
        const vals = props.map((p) => stringValue(ts, p.initializer));
        if (vals.every((v) => v !== undefined)) sets.push({ line: lineOf(node), name: `${declName(ts, node)} values`, form: "values", members: vals as string[], origin: `${file}:${node.pos}`, checked: false });
      }
    }

    if (ts.isRegularExpressionLiteral(node)) {
      const source = node.text.slice(1, node.text.lastIndexOf("/"));
      const words = regexWords(source);
      for (const alts of regexAlternations(source)) {
        const own = new Set(wordsIn(alts));
        const context = words.filter((w) => !own.has(w)).sort();
        sets.push({ line: lineOf(node), name: `${declName(ts, node)} /…/`, form: "alternation", members: alts, origin: `${file}:${node.pos}:${alts.join("|")}`, checked: false, ...(context.length === 0 ? {} : { context }) });
      }
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (!ts.isImportDeclaration(node.parent) && !ts.isExportDeclaration(node.parent)) {
        for (const alt of stringAlternations(node.text)) sets.push({ line: lineOf(node), name: `${declName(ts, node)} ${alt.label}`.trim(), form: "alternation", members: alt.members, origin: `${file}:${node.pos}:${alt.members.join("|")}`, checked: false });
      }
    }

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
        sets.push({ line: lineOf(node), name, form: "union", members: lits as string[], origin: `${file}:${node.pos}`, checked: false });
      }
    }

    if (ts.isSwitchStatement(node)) {
      const labels = node.caseBlock.clauses.filter(ts.isCaseClause).map((c) => stringValue(ts, c.expression));
      const strs = labels.filter((l): l is string => l !== undefined);
      if (strs.length >= 2 && strs.length === labels.length) {
        sets.push({ line: lineOf(node), name: `${enclosingFunction(ts, node)}: switch (${node.expression.getText().slice(0, 30)})`, form: "cases", members: strs, origin: `${file}:${node.pos}`, checked: scriptKind(ts, file) === ts.ScriptKind.TS && exhaustiveSwitch(ts, node), open: node.caseBlock.clauses.some(ts.isDefaultClause) });
      }
    }

    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
      const target = node.expression.getText();
      const entry = reads.get(target) ?? { keys: [], line: lineOf(node) };
      entry.keys.push(node.argumentExpression.text);
      reads.set(target, entry);
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);

  for (const s of sets) {
    if ((s.form === "array" || s.form === "set") && listNames.has(s.name)) {
      s.topLevel = true;
      s.exported = exportedNames.has(s.name);
      if (usedAsSet.has(s.name) || exportedNames.has(s.name)) s.usedAsSet = true;
    }
  }
  for (const { index, name } of keySets) {
    const u = uses.get(name);
    const set = sets[index];
    if (set !== undefined && u !== undefined && u.prop > 0 && u.other === 0 && !exported.includes(name)) set.record = true;
  }

  if (!isTest) {
    if (exported.length >= 2) sets.push({ line: 1, name: "exports", form: "exports", members: exported, origin: `${file}:exports`, checked: false });
    for (const [target, entry] of reads) sets.push({ line: entry.line, name: `${target}["…"]`, form: "reads", members: entry.keys, origin: `${file}:reads:${target}`, checked: false });
    for (const stmt of sf.statements) {
      const hasExport = (ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
      if (!hasExport) continue;
      if (ts.isTypeAliasDeclaration(stmt) && ts.isUnionTypeNode(stmt.type)) {
        const members = stmt.type.types.map((t) => (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal) ? t.literal.text : undefined));
        if (members.length >= 3 && members.length <= 40 && members.every((m): m is string => m !== undefined)) {
          const unique = [...new Set(members)];
          if (unique.length >= 3) universes.push({ kind: "union", name: stmt.name.text, file, line: lineOf(stmt), members: unique });
        }
      } else if (ts.isEnumDeclaration(stmt)) {
        const members = stmt.members.map((m) => (m.initializer !== undefined ? stringValue(ts, m.initializer) : undefined));
        if (members.length >= 3 && members.length <= 40 && members.every((m): m is string => m !== undefined)) {
          const unique = [...new Set(members)];
          if (unique.length >= 3) universes.push({ kind: "enum", name: stmt.name.text, file, line: lineOf(stmt), members: unique });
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
            if (unique.length >= 3) universes.push({ kind: "keys", name: decl.name.text, file, line: lineOf(decl), members: unique });
          }
        }
      }
    }
  }

  return {
    sets,
    values,
    typed,
    untyped,
    shapes,
    imports,
    ...(dynamic.length === 0 ? {} : { dynamic }),
    factsOnly,
    chains,
    parsers,
    declarations,
    effects,
    universes,
    identifiers,
    strings,
  };
}

export const TYPESCRIPT_MIRRORS: MirrorExtractor = {
  extract,
  resolveImport: resolveTsImport,
  platform: platformOf,
  prior: priorWords,
  hasImportExtension: (spec) => TS_EXT.test(spec),
  programs: programsOf,
  scriptsRun,
};
