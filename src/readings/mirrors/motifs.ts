/**
 * Bounded side-effect motifs (motifs.ts): repeated ad-hoc I/O, locking,
 * temp-dir, cache, storage, cookie, network, and concurrency boundaries across
 * production files, paired with any exported wrappers that already encapsulate
 * them.
 *
 * Strictly bounded to side-effect / boundary primitives in TypeScript and
 * JavaScript (never UI component kits, ORM/serializer DSLs, or pure
 * JSON.parse+JSON.stringify / useEffect+timer pairs), verified across
 * Coherence, Mnemion, PostHog (TS), posthog-js and posthog.com. Off-loop
 * reading and CI backlog only (never PreToolUse).
 */

import type * as TS from "typescript";
import type { EffectMotif, EffectSite, EffectWrapper } from "./model.ts";

type Ts = typeof TS;

const NODE_EFFECT_MODS = new Set([
  "fs", "fs/promises", "child_process", "crypto", "os",
  "http", "https", "net", "worker_threads", "sqlite", "readline", "stream",
]);

const WEB_IO_MEMBER_GLOBALS = new Set([
  "localStorage.getItem", "localStorage.setItem", "localStorage.removeItem",
  "sessionStorage.getItem", "sessionStorage.setItem", "sessionStorage.removeItem",
  "document.cookie", "crypto.subtle", "crypto.randomUUID", "navigator.sendBeacon",
]);

const WEB_SERIAL_GLOBALS = new Set(["JSON.parse", "JSON.stringify"]);

const WEB_NEW_GLOBALS = new Set([
  "URLSearchParams", "WebSocket", "AbortController", "Worker", "BroadcastChannel", "XMLHttpRequest",
]);

const WEB_BARE_CALL_GLOBALS = new Set(["fetch"]);

const WEB_HOST_PREFIXES = new Set(["window", "globalThis", "self"]);

const REACT_EFFECT_PARTNERS = new Set([
  "global::fetch",
  "global::XMLHttpRequest",
  "global::navigator.sendBeacon",
  "global::localStorage.getItem",
  "global::localStorage.setItem",
  "global::localStorage.removeItem",
  "global::sessionStorage.getItem",
  "global::sessionStorage.setItem",
  "global::sessionStorage.removeItem",
  "global::document.cookie",
  "global::new WebSocket",
  "global::new AbortController",
  "global::new URLSearchParams",
]);

/** Common read-only fs checks that carry no paradigm signal when paired only with each other. */
const UBIQUITOUS_FS = new Set(["node:fs::existsSync", "node:fs::readFileSync", "node:fs::statSync"]);

const MIN_RARE_BITS = 3.2;
const MIN_SERIAL_RARE_BITS = 4.0;
const MIN_FILES = 3;
const MAX_FN_PRIMS = 12;
/** Cap merged motif breadth and require tight Jaccard + seed cohesion so large repos never snowball into generic "does file I/O" buckets. */
const MAX_MOTIF_PRIMS = 6;
const MERGE_MIN_JACCARD = 0.6;
const MERGE_MIN_SEED_OVERLAP = 0.6;

export interface FunctionEffects {
  file: string;
  fn: string;
  line: number;
  exported: boolean;
  /** Distinct bounded side-effect primitives called directly in this function body. */
  primitives: string[];
}

function normalizeNodeMod(spec: string): string | undefined {
  const bare = spec.startsWith("node:") ? spec.slice(5) : spec;
  return NODE_EFFECT_MODS.has(bare) ? `node:${bare}` : undefined;
}

/** Extract direct-body bounded side-effect primitives for each function/method in a TypeScript/JavaScript SourceFile. */
export function extractEffectFunctions(ts: Ts, sf: TS.SourceFile, file: string): FunctionEffects[] {
  const localToExt = new Map<string, string>(); // localIdent -> "node:fs::renameSync" | "node:fs::*" | "react::useEffect"

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || stmt.importClause === undefined || stmt.importClause.isTypeOnly) continue;
    const spec = stmt.moduleSpecifier.text;
    const nodeMod = normalizeNodeMod(spec);
    const isReact = spec === "react";
    if (nodeMod === undefined && !isReact) continue;
    const mod = nodeMod ?? "react";

    const add = (orig: string, local: string, isType: boolean): void => {
      if (isType) return;
      if (isReact && orig !== "useEffect" && orig !== "*" && orig !== "default") return;
      localToExt.set(local, `${mod}::${orig}`);
    };
    if (stmt.importClause.name !== undefined) add("default", stmt.importClause.name.text, false);
    const nb = stmt.importClause.namedBindings;
    if (nb !== undefined) {
      if (ts.isNamespaceImport(nb)) add("*", nb.name.text, false);
      else if (ts.isNamedImports(nb)) {
        for (const el of nb.elements) add((el.propertyName ?? el.name).text, el.name.text, el.isTypeOnly);
      }
    }
  }

  const out: FunctionEffects[] = [];

  const collect = (fn: string, exported: boolean, node: TS.Node): void => {
    const prims = new Set<string>();
    const visit = (n: TS.Node): void => {
      if (ts.isPropertyAccessExpression(n)) {
        // Namespace/default import property: fs.renameSync, React.useEffect
        if (ts.isIdentifier(n.expression) && localToExt.has(n.expression.text)) {
          const base = localToExt.get(n.expression.text)!;
          const [mod, orig] = base.split("::");
          if (orig === "*" || orig === "default") {
            if (mod !== "react" || n.name.text === "useEffect") prims.add(`${mod}::${n.name.text}`);
            return;
          }
        }
        // Global property: localStorage.getItem, JSON.parse, window.localStorage.getItem
        let pair: string | undefined;
        if (ts.isIdentifier(n.expression)) {
          pair = `${n.expression.text}.${n.name.text}`;
        } else if (ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && WEB_HOST_PREFIXES.has(n.expression.expression.text)) {
          pair = `${n.expression.name.text}.${n.name.text}`;
        }
        if (pair !== undefined) {
          if (WEB_IO_MEMBER_GLOBALS.has(pair) || WEB_SERIAL_GLOBALS.has(pair)) {
            prims.add(`global::${pair}`);
            return;
          }
          if (WEB_HOST_PREFIXES.has(n.expression.getText(sf)) && WEB_BARE_CALL_GLOBALS.has(n.name.text)) {
            prims.add(`global::${n.name.text}`);
            return;
          }
        }
      } else if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && WEB_NEW_GLOBALS.has(n.expression.text) && !localToExt.has(n.expression.text)) {
        prims.add(`global::new ${n.expression.text}`);
      } else if (ts.isIdentifier(n)) {
        const p = n.parent;
        if ((ts.isPropertyAccessExpression(p) && p.name === n) || ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || (ts.isParameter(p) && p.name === n)) return;
        const ext = localToExt.get(n.text);
        if (ext !== undefined) {
          const [, orig] = ext.split("::");
          if (orig !== "*" && orig !== "default") prims.add(ext);
        } else if (WEB_BARE_CALL_GLOBALS.has(n.text) && ts.isCallExpression(p) && p.expression === n) {
          prims.add(`global::${n.text}`);
        } else if (n.text === "indexedDB") {
          prims.add("global::indexedDB");
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    if (prims.size >= 2 && prims.size <= MAX_FN_PRIMS) {
      out.push({ file, fn, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, exported, primitives: [...prims].sort() });
    }
  };

  for (const stmt of sf.statements) {
    const exported = ts.canHaveModifiers(stmt) && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
      collect(stmt.name.text, exported, stmt);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer !== undefined && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          collect(decl.name.text, exported, decl);
        }
      }
    } else if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) {
      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) && member.name !== undefined) {
          collect(`${stmt.name.text}.${member.name.getText(sf)}`, exported, member);
        }
      }
    }
  }
  return out;
}

const isSerialPrim = (p: string): boolean => p === "global::JSON.parse" || p === "global::JSON.stringify";

function validPair(a: string, b: string, bitsOf: (p: string) => number): boolean {
  // Never pair JSON.parse + JSON.stringify without a real I/O, storage, or network boundary primitive.
  if (isSerialPrim(a) && isSerialPrim(b)) return false;
  // Never pair ubiquitous read-only fs checks with each other alone.
  if (UBIQUITOUS_FS.has(a) && UBIQUITOUS_FS.has(b)) return false;
  // react::useEffect pairs ONLY with network/storage boundary primitives (never timers, state, or JSON alone).
  if (a === "react::useEffect") return REACT_EFFECT_PARTNERS.has(b);
  if (b === "react::useEffect") return REACT_EFFECT_PARTNERS.has(a);
  const maxBits = Math.max(bitsOf(a), bitsOf(b));
  if (isSerialPrim(a) || isSerialPrim(b)) return maxBits >= MIN_SERIAL_RARE_BITS;
  return maxBits >= MIN_RARE_BITS;
}

/**
 * Cluster rare-anchored bounded side-effect motifs across production files,
 * naming any exported helpers already encapsulating each motif and counting the
 * raw sites left to consolidate. Pure over extracted function effects and
 * symbol-level caller counts.
 */
export function effectMotifsOf(
  functions: readonly FunctionEffects[],
  symCallers: ReadonlyMap<string, number>,
  totalProdFiles: number
): EffectMotif[] {
  if (totalProdFiles < MIN_FILES || functions.length === 0) return [];

  const primFiles = new Map<string, Set<string>>();
  for (const fn of functions) {
    for (const p of fn.primitives) {
      let set = primFiles.get(p);
      if (set === undefined) {
        set = new Set();
        primFiles.set(p, set);
      }
      set.add(fn.file);
    }
  }
  const bitsOf = (p: string): number => -Math.log2(Math.max(1, primFiles.get(p)?.size ?? 1) / totalProdFiles);

  const pairs = new Map<string, Map<string, EffectSite[]>>();
  for (const fn of functions) {
    const ps = fn.primitives;
    for (let i = 0; i < ps.length; i++) {
      for (let j = i + 1; j < ps.length; j++) {
        const a = ps[i]!;
        const b = ps[j]!;
        if (!validPair(a, b, bitsOf)) continue;
        const key = `${a}\u0000${b}`;
        let byFile = pairs.get(key);
        if (byFile === undefined) {
          byFile = new Map();
          pairs.set(key, byFile);
        }
        const list = byFile.get(fn.file) ?? [];
        list.push({ file: fn.file, fn: fn.fn, line: fn.line, exported: fn.exported });
        byFile.set(fn.file, list);
      }
    }
  }

  interface RawCluster {
    prims: Set<string>;
    files: Set<string>;
    /** Immutable file set of the founding pair: prevents transitive chaining from drifting into unrelated files. */
    seedFiles: ReadonlySet<string>;
    sitesByFile: Map<string, Map<string, EffectSite>>;
    score: number;
  }

  const raw = [...pairs.entries()]
    .filter(([, byFile]) => byFile.size >= MIN_FILES)
    .map(([key, byFile]) => {
      const [a, b] = key.split("\u0000") as [string, string];
      const bits = bitsOf(a) + bitsOf(b);
      return { prims: [a, b] as const, byFile, score: bits * Math.log2(byFile.size) };
    })
    .sort((x, y) => y.score - x.score);

  const clusters: RawCluster[] = [];
  for (const item of raw) {
    const fileSet = new Set(item.byFile.keys());
    let merged = false;
    for (const cl of clusters) {
      const rareOverlap = item.prims.some((p) => cl.prims.has(p) && bitsOf(p) >= MIN_RARE_BITS && !isSerialPrim(p) && p !== "react::useEffect");
      if (!rareOverlap) continue;
      let addedPrims = 0;
      for (const p of item.prims) if (!cl.prims.has(p)) addedPrims++;
      if (cl.prims.size + addedPrims > MAX_MOTIF_PRIMS) continue;
      let inter = 0;
      for (const f of fileSet) if (cl.files.has(f)) inter++;
      const union = fileSet.size + cl.files.size - inter;
      if (union === 0 || inter / union < MERGE_MIN_JACCARD) continue;
      let seedInter = 0;
      for (const f of fileSet) if (cl.seedFiles.has(f)) seedInter++;
      if (seedInter / cl.seedFiles.size < MERGE_MIN_SEED_OVERLAP) continue;
      for (const p of item.prims) cl.prims.add(p);
      for (const f of fileSet) cl.files.add(f);
      for (const [f, sites] of item.byFile) {
        let map = cl.sitesByFile.get(f);
        if (map === undefined) {
          map = new Map();
          cl.sitesByFile.set(f, map);
        }
        for (const s of sites) map.set(`${s.fn}:${s.line}`, s);
      }
      cl.score = Math.max(cl.score, item.score);
      merged = true;
      break;
    }
    if (!merged) {
      const sitesByFile = new Map<string, Map<string, EffectSite>>();
      for (const [f, sites] of item.byFile) {
        const map = new Map<string, EffectSite>();
        for (const s of sites) map.set(`${s.fn}:${s.line}`, s);
        sitesByFile.set(f, map);
      }
      clusters.push({ prims: new Set(item.prims), files: fileSet, seedFiles: new Set(fileSet), sitesByFile, score: item.score });
    }
  }

  // Drop clusters subsumed by a richer kept cluster (avoids combinatorial 2/3-primitive subset spam of the same functions).
  const siteKeysOf = (cl: RawCluster): Set<string> => {
    const keys = new Set<string>();
    for (const [f, map] of cl.sitesByFile) for (const k of map.keys()) keys.add(`${f}\u0000${k}`);
    return keys;
  };
  const rankedClusters = [...clusters]
    .sort((x, y) => y.prims.size - x.prims.size || y.score - x.score)
    .map((cl) => ({ cl, siteKeys: siteKeysOf(cl) }));
  const deduped: RawCluster[] = [];
  const keptSiteKeys: Set<string>[] = [];
  for (const { cl, siteKeys } of rankedClusters) {
    const subsumed = deduped.some((kept, idx) => {
      const primSubset = [...cl.prims].every((p) => kept.prims.has(p));
      if (primSubset) {
        let sharedFiles = 0;
        for (const f of cl.files) if (kept.files.has(f)) sharedFiles++;
        if (cl.files.size > 0 && sharedFiles / cl.files.size >= 0.6) return true;
      }
      const sharesRare = [...cl.prims].some((p) => kept.prims.has(p) && bitsOf(p) >= MIN_RARE_BITS && !isSerialPrim(p) && p !== "react::useEffect");
      if (!sharesRare || siteKeys.size === 0) return false;
      const keptKeys = keptSiteKeys[idx]!;
      let sharedSites = 0;
      for (const k of siteKeys) if (keptKeys.has(k)) sharedSites++;
      return sharedSites / siteKeys.size >= 0.75;
    });
    if (!subsumed) {
      deduped.push(cl);
      keptSiteKeys.push(siteKeys);
    }
  }

  /** Domain-specific boolean checks (isCoherenceTree, hasFlag…) are not reusable I/O wrappers. */
  const PREDICATE_WRAPPER = /^(?:is|has|can|should)[A-Z]/;

  return deduped
    .map((cl): EffectMotif => {
      const sites: EffectSite[] = [];
      const wrappers: EffectWrapper[] = [];
      const wrapperFiles = new Set<string>();
      for (const [f, map] of [...cl.sitesByFile.entries()].sort((x, y) => x[0].localeCompare(y[0]))) {
        for (const s of map.values()) {
          sites.push(s);
          if (s.exported && !PREDICATE_WRAPPER.test(s.fn)) {
            const callers = symCallers.get(`${f}::${s.fn}`) ?? 0;
            if (callers >= 2) {
              wrappers.push({ file: f, name: s.fn, callers });
              wrapperFiles.add(f);
            }
          }
        }
      }
      wrappers.sort((x, y) => y.callers - x.callers || x.file.localeCompare(y.file));
      return {
        primitives: [...cl.prims].sort((x, y) => bitsOf(y) - bitsOf(x) || x.localeCompare(y)),
        files: cl.files.size,
        wrappers,
        rawFiles: Math.max(0, cl.files.size - wrapperFiles.size),
        score: Math.round(cl.score * 10) / 10,
        sites,
      };
    })
    .sort((x, y) => y.score - x.score || y.rawFiles - x.rawFiles);
}
