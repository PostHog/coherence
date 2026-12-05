/**
 * Hook-fast Mirrors advice syntax for TypeScript and JavaScript
 * (`syntax.mirrorsAdvice`). Pure JavaScript with zero compiler or tree-sitter
 * imports so PreToolUse/PostToolUse hooks stay inside their millisecond budget.
 */

import { posix } from "node:path";
import type { AdviceListMatch, AdviceOverlayHomes, AdviceUniverse, Home, MirrorAdviceSyntax } from "../../src/plugins/sdk/api.ts";

const TS_EXT = /\.[cm]?[jt]sx?$/;
const TS_INDEX_EXT = /\/index\.[cm]?[jt]sx?$/;
const ASSET_EXT = /\.(?:css|scss|sass|less|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|json)$/i;
const BUILD_CONFIG = /(?:^|\/)(?:rollup|rolldown|jest|webpack|vite|vitest|tsup|babel|esbuild|eslint|prettier|postcss|tailwind|next|nuxt|svelte|astro|playwright|karma|metro|rspack|turbo|electron\.vite)\.config\.[^/.]+$|(?:^|\/)vite\.[\w-]+\.[cm]?[jt]s$/;

const QUOTED = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
const LIST = /\[\s*((?:(["'])(?:\\.|(?!\2)[^\\\n])*\2\s*,\s*){2,}(["'])(?:\\.|(?!\3)[^\\\n])*\3\s*,?)\s*\]/g;
const REGEX_LITERAL = /(?:^|=>|[=(,:!&|?{;[]|return|\n)\s*\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/([dgimsuy]*)/g;
const TS_IMPORT = /\bimport\s+(type\s+)?(?:\*\s+as\s+([\w$]+)|([\w$]+)(?:\s*,\s*\{([^}]*)\})?|\{([^}]*)\})\s+from\s+["']([^"']+)["']/g;
const TS_REEXPORT = /\bexport\s+(type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[\s\S]*?\})\s+from\s+["']([^"']+)["']/g;

const TOP_CONSTANT = /^(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(["'])((?:\\.|(?!\3)[^\\\n])*)\3\s*(?:as const\s*)?;?\s*$/;
const TOP_LIST = /^(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:new Set(?:<[^>]*>)?\(\s*)?\[([^\]]*)\]/;
const TOP_REGEX = /^(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/([dgimsuy]*)\s*;?\s*$/;
const TOP_FUNCTION = /^(export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/;

const EQ_TERM = /\s*(?:([A-Za-z_$][\w$.]*(?:\[\d+\])?)\s*===\s*(["'])((?:\\.|(?!\2)[^\\\n])*)\2|(["'])((?:\\.|(?!\4)[^\\\n])*)\4\s*===\s*([A-Za-z_$][\w$.]*(?:\[\d+\])?))\s*/g;
const STOP_WORDS = new Set(["a", "an", "and", "or", "the", "of", "to", "in", "is", "it", "for", "on", "at", "by", "as", "be", "if", "no", "not"]);

function regexWords(source: string): string[] {
  const withoutClasses = source.replace(/\\./g, (m) => (/^\\[.\-/]$/.test(m) ? m[1]! : " ")).replace(/\[[^\]]*\]/g, " ");
  const out = new Set<string>();
  for (const m of withoutClasses.matchAll(/[A-Za-z][A-Za-z0-9_-]{1,}/g)) {
    const w = m[0].toLowerCase();
    if (!STOP_WORDS.has(w)) out.add(w);
  }
  return [...out];
}

function canonicalTsModule(fromFile: string, spec: string): string {
  if (!spec.startsWith(".")) return spec;
  let norm = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  norm = norm.replace(TS_EXT, "").replace(/\/index$/, "");
  return norm;
}

function canonicalTsFile(file: string): string {
  return file.replace(TS_EXT, "").replace(/\/index$/, "");
}

function stripComments(text: string): string {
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

function extractTsImports(fromFile: string, text: string): Set<string> {
  const out = new Set<string>();
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  TS_IMPORT.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TS_IMPORT.exec(clean)) !== null) {
    if (m[1] !== undefined) continue;
    const rawSpec = m[6]!;
    if (ASSET_EXT.test(rawSpec)) continue;
    const mod = canonicalTsModule(fromFile, rawSpec);
    if (m[2] !== undefined) out.add(`${mod}::*`);
    if (m[3] !== undefined) out.add(`${mod}::default`);
    const named = m[4] ?? m[5];
    if (named !== undefined) {
      for (const part of named.split(",")) {
        const trimmed = part.trim();
        if (trimmed === "" || /^type\s+/.test(trimmed)) continue;
        const orig = trimmed.split(/\s+as\s+/)[0]!.trim();
        if (/^[\w$]+$/.test(orig)) out.add(`${mod}::${orig}`);
      }
    }
  }
  return out;
}

function extractTsReExports(fromFile: string, text: string): Set<string> {
  const out = new Set<string>();
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  TS_REEXPORT.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TS_REEXPORT.exec(clean)) !== null) {
    if (m[1] !== undefined) continue;
    const rawSpec = m[2]!;
    if (ASSET_EXT.test(rawSpec)) continue;
    out.add(canonicalTsModule(fromFile, rawSpec));
  }
  return out;
}

function extractEqualsChains(code: string): string[][] {
  const out: string[][] = [];
  const pieces = code.split(/[;\n{}]+|\&\&|\?\?|[?:]/);
  // Join lines that end or start with `||` so Prettier-wrapped chains stay intact.
  const joined: string[] = [];
  for (const raw of pieces) {
    const part = raw.trim();
    if (part === "") continue;
    if (joined.length > 0 && (joined[joined.length - 1]!.endsWith("||") || part.startsWith("||"))) {
      joined[joined.length - 1] = `${joined[joined.length - 1]} ${part}`;
    } else {
      joined.push(part);
    }
  }
  for (const chunk of joined) {
    if (!chunk.includes("||") || !chunk.includes("===")) continue;
    const branches = chunk.split("||");
    let receiver: string | undefined;
    const members: string[] = [];
    const flush = (): void => {
      const unique = [...new Set(members)];
      if (unique.length >= 2) out.push(unique);
      receiver = undefined;
      members.length = 0;
    };
    for (const branch of branches) {
      EQ_TERM.lastIndex = 0;
      const m = EQ_TERM.exec(branch.replace(/^\(+|\)+$/g, ""));
      if (m === null) {
        flush();
        continue;
      }
      const recv = m[1] ?? m[6]!;
      const val = m[3] ?? m[5]!;
      if (receiver !== undefined && receiver !== recv) flush();
      receiver = recv;
      members.push(val);
    }
    flush();
  }
  return out;
}

function formatImport(fromFile: string, home: Home, importExtension: boolean): string {
  let rel = posix.relative(posix.dirname(fromFile), home.file);
  if (!rel.startsWith(".")) rel = `./${rel}`;
  if (!importExtension) rel = rel.replace(TS_EXT, "");
  return `import { ${home.name} } from "${rel}"`;
}

export const TYPESCRIPT_MIRRORS_ADVICE: MirrorAdviceSyntax = {
  migrationLanguage: "ts",
  migrationPathspecs: ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"],
  acceptsFile: (file) => !file.endsWith(".d.ts"),
  commentLead: /^\s*(?:\/\/|\/\*|\*)/,
  stripComments,
  extractLists(code: string): AdviceListMatch[] {
    const out: AdviceListMatch[] = [];
    for (const m of code.matchAll(LIST)) {
      const members = [...m[1]!.matchAll(QUOTED)].map((q) => q[2]!);
      const index = m.index ?? 0;
      const asSet = /new\s+Set\s*(?:<[^>]*>)?\(\s*$/.test(code.slice(Math.max(0, index - 40), index));
      out.push({ raw: m[0]!, members, index, asSet });
    }
    return out;
  },
  extractImports: extractTsImports,
  extractReExports: extractTsReExports,
  canonicalFile: canonicalTsFile,
  isIndexFile: (file) => TS_INDEX_EXT.test(file),
  formatImport,
  formatPrivatePrefix: (home) => `export it there as \`${home.name}\` first, then `,
  formatPrivateSource: (home) => `; ${home.name} is not exported: export it in ${home.file} first, then import { ${home.name} } from it`,
  formatMigrationImport(arrow, fromFile, importExtension) {
    const at = arrow.to.lastIndexOf("::");
    const [mod, sym] = at < 0 ? [arrow.to, ""] : [arrow.to.slice(0, at), arrow.to.slice(at + 2)];
    let spec = mod;
    if (arrow.targetFile !== undefined && canonicalTsFile(arrow.targetFile) === mod) {
      let rel = posix.relative(posix.dirname(fromFile), arrow.targetFile);
      if (!rel.startsWith(".")) rel = `./${rel}`;
      spec = importExtension ? rel : rel.replace(TS_INDEX_EXT, "").replace(TS_EXT, "");
    }
    const ident = posix.basename(mod).replace(/[^A-Za-z0-9_$]+([A-Za-z0-9_$]?)/g, (_, c: string) => c.toUpperCase()).replace(/^(\d)/, "_$1") || "mod";
    if (sym === "default") return `import ${ident} from "${spec}"`;
    if (sym === "*" || sym === "") return `import * as ${ident} from "${spec}"`;
    return `import { ${sym} } from "${spec}"`;
  },
  formatUniverseAdvice(u: AdviceUniverse, fromFile: string, writtenSize: number, importExtension: boolean, across: boolean, missing?: string): string {
    const imp = formatImport(fromFile, { name: u.name, file: u.file, line: u.line, exported: true }, importExtension);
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
  },
  importedNames(text: string, existing: string): Set<string> {
    return new Set([text, existing].flatMap((t) => [...t.matchAll(/\bimport\b([^;]*?)\bfrom\b/g)].flatMap((m) => (m[1]!.match(/[\w$]+/g) ?? []) as string[])));
  },
  definedNames(text: string): Set<string> {
    const out = new Set<string>();
    for (const line of text.split("\n")) {
      if (!/^(?:export\s+)?(?:default\s+)?(?:const|let|var|function|class|async)\b/.test(line)) continue;
      const words = line.replace(/^export\s+(?:default\s+)?/, "").match(/[\w$]+/g) ?? [];
      const at = ["const", "let", "var", "function", "class"].includes(words[0] ?? "") ? 1 : words[0] === "async" && words[1] === "function" ? 2 : -1;
      if (at > 0 && words[at] !== undefined) out.add(words[at]);
    }
    return out;
  },
  mostlyFacts(text: string): boolean {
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
  },
  sameRole(text: string, at: number, length: number, value: string): boolean {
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
  },
  extractHomes(file: string, text: string): AdviceOverlayHomes {
    const out: AdviceOverlayHomes = { constants: [], lists: [], rules: [], parsers: [] };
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
  },
  extractRegexes(code: string) {
    return [...code.matchAll(REGEX_LITERAL)].map((m) => ({ pattern: m[1]!, flags: m[2]! }));
  },
  extractEqualsChains,
  extractParsers(text: string) {
    if (!text.includes("JSON.parse")) return [];
    const fields = [...new Set([...text.matchAll(/typeof\s+[\w$]+\.([\w$]+)/g)].map((m) => m[1]!))];
    return [...text.matchAll(/\bas\s+(?:Partial<\s*)?([A-Z][\w$]*)/g)].map((m) => ({ type: m[1]!, fields }));
  },
  isBuildConfig: (file) => BUILD_CONFIG.test(file),
  hasProjectImport(text: string): boolean {
    const clean = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
    return /\bfrom\s+["'](?:\.\.?\/|~\/|@\/|#)/.test(clean);
  },
  fileStem: (base) => (TS_EXT.test(base) && !base.endsWith(".d.ts") ? base.replace(TS_EXT, "") : undefined),
};
