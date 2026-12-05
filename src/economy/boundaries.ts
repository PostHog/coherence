/**
 * Normative component boundaries, shrink-only journal baseline, write-time
 * import steering, and cohesion readings (gravity wells and split clusters).
 *
 * Reliance between components is computed from source imports, never declared
 * by hand. What is normative is tiny and mechanical:
 *   1. Acyclicity by default: component-level import cycles are structural
 *      boundary findings without any configuration.
 *   2. Optional ## layers in the entry spec + layer: on components: imports
 *      between layers must follow the declared downward order.
 *   3. Optional exposes: on components: outside components import only the
 *      declared surface, never internal files.
 *
 * Existing repositories adopt without a big-bang rewrite via a shrink-only
 * journal baseline (`boundaries baseline`): existing findings are frozen by
 * file pair, any new cycle, upward import, or reach-in fails immediately, and
 * fixing debt shrinks the baseline on the next `boundaries baseline` run.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { gitEnvironment, registryOf } from "../adapters/project-config.ts";
import { configIgnore, exclusionOf, walkBounds } from "../adapters/project-files.ts";
import { languageOfFile, readEnforcementConfig } from "../records/index.ts";
import { computeFileHealthDelta } from "./file-health.ts";
import { execFileSync, JournalError, parseFlags, writeAtomically, type Io } from "../core/index.ts";
import type {
  AnalyzeBoundariesOptions as PureAnalyzeBoundariesOptions,
  BoundariesProvider,
  BoundaryBaselineSummary,
  BoundaryCache,
  BoundaryDelta,
  BoundaryDeltaOptions as PureBoundaryDeltaOptions,
  BoundaryFinding,
  BoundaryFindingKind,
  BoundaryLanguagesRead,
  BoundaryReport,
  CachedHub,
  ComponentCycle,
  FileBloatDelta,
  GravityWell,
  HubContextInput,
  HubContextNudge,
  MetricDelta,
  ModuleStateDelta,
  SplitCluster,
  WriteInput,
} from "../core/pure.ts";
import { loadJournal } from "../journal/store.ts";
import { decide } from "../journal/verbs.ts";
import { invokePluginSync } from "../plugins/invoke.ts";
import type { LoadedPlugin } from "../plugins/plugin.ts";
import { boundariesExtenderPlugins, boundariesSwapPlugin, languageDataTable, pluginRegistrationEpoch } from "../plugins/languages.ts";
import type { LayerDeclaration } from "../spec/grammar.ts";
import { CONFIG_FILE, loadSpecModel, type Component, type SpecModel } from "../spec/model.ts";
import { componentOf, declarationsOf, importsOf, isSourceFile, isTest, sourceFiles } from "./source.ts";

export type {
  BoundariesProvider,
  BoundaryBaselineSummary,
  BoundaryCache,
  BoundaryDelta,
  BoundaryFinding,
  BoundaryFindingKind,
  BoundaryLanguagesRead,
  BoundaryReport,
  CachedHub,
  ComponentCycle,
  FileBloatDelta,
  GravityWell,
  HubContextInput,
  HubContextNudge,
  MetricDelta,
  ModuleStateDelta,
  SplitCluster,
  WriteInput,
};

export type AnalyzeBoundariesOptions = PureAnalyzeBoundariesOptions<SpecModel>;
export type BoundaryDeltaOptions = PureBoundaryDeltaOptions<SpecModel>;

export interface BoundaryBaseline {
  id: string;
  keys: Set<string>;
}

/** External components importing a non-exposed file before it is flagged as a gravity well. */
export const GRAVITY_WELL_FAN_IN = 3;
/** External files (from any other component) importing a file before PreToolUse treats it as a high-blast-radius hub even in 2-component projects. */
export const HUB_EXTERNAL_FILE_FAN_IN = 8;
/** Minimum code files in a component before split-cluster cohesion analysis runs. */
export const SPLIT_MIN_FILES = 12;
/** Minimum modularity Q (Clauset-Newman-Moore) before a component is flagged as holding separable clusters. */
export const SPLIT_MIN_MODULARITY = 0.3;
/** Minimum files in each reported separable cluster. */
export const SPLIT_MIN_CLUSTER = 3;

export const BOUNDARY_BASELINE_CHOSE = /^boundaries baseline (\{.*\})$/s;
export const BOUNDARY_BASELINE_FILE_CHOSE = /^boundaries baseline v(\d+) \(sha256:([0-9a-f]{16}), (\d+) keys\) in (.+)$/;
export const BASELINE_FILE = ".coherence/journal/boundaries-baseline.json";
const BASELINE_VERSION = 1;
const CACHE_FILE = join(".coherence", "cache", "boundaries.json");
const HUB_NUDGE_DIR = join(".coherence", "cache", "hub-nudged");
const CACHE_VERSION = 3;

export function findingKey(kind: BoundaryFindingKind, fromFile: string, toFile: string): string {
  return `${kind}:${fromFile}->${toFile}`;
}

/**
 * The key frozen in the shrink-only baseline:
 * - `layer` and `surface` findings freeze by file pair (`<kind>:<fromFile>-><toFile>`), so every new upward import or internal reach-in fails immediately.
 * - `cycle` findings freeze by component pair (`cycle:<fromComponent>-><toComponent>`), so new component cycles fail immediately without blocking ordinary files inside an already-baselined same-layer cycle.
 */
export function baselineKeyOf(f: Pick<BoundaryFinding, "kind" | "fromFile" | "toFile" | "fromComponent" | "toComponent">): string {
  return f.kind === "cycle" ? `cycle:${f.fromComponent}->${f.toComponent}` : findingKey(f.kind, f.fromFile, f.toFile);
}

/* -------------------------------------------------- Tarjan SCC & BFS path */

/** Strongly connected components of size >= 2, sorted deterministically. */
export function findComponentCycles(adjacency: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const nodes = [...adjacency.keys()].sort();
  const strongConnect = (v: string): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    const neighbors = [...(adjacency.get(v) ?? [])].sort();
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length >= 2) sccs.push(scc.sort());
    }
  };

  for (const node of nodes) if (!indices.has(node)) strongConnect(node);
  return sccs.sort((a, b) => a[0]!.localeCompare(b[0]!));
}

/** Shortest directed path from `start` to `goal` over component adjacency, or undefined when unreachable. */
export function shortestPath(adjacency: ReadonlyMap<string, ReadonlySet<string>> | Record<string, readonly string[]>, start: string, goal: string): string[] | undefined {
  if (start === goal) return [start];
  const visited = new Set<string>([start]);
  const queue: string[][] = [[start]];
  while (queue.length > 0) {
    const path = queue.shift()!;
    const last = path[path.length - 1]!;
    const raw = adjacency instanceof Map ? adjacency.get(last) : (adjacency as Record<string, readonly string[]>)[last];
    const nexts = raw === undefined ? [] : [...raw].sort();
    for (const next of nexts) {
      if (next === goal) return [...path, next];
      if (!visited.has(next)) {
        visited.add(next);
        queue.push([...path, next]);
      }
    }
  }
  return undefined;
}

function isDisallowedLayerEdge(
  fromLayer: string | undefined,
  toLayer: string | undefined,
  allowsByLayer: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (fromLayer === undefined || toLayer === undefined || fromLayer === toLayer) return false;
  const allowed = allowsByLayer.get(fromLayer);
  return allowed !== undefined && !allowed.has(toLayer);
}

function isAllowedDownwardLayerEdge(
  fromLayer: string | undefined,
  toLayer: string | undefined,
  allowsByLayer: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (fromLayer === undefined || toLayer === undefined || fromLayer === toLayer) return false;
  const allowed = allowsByLayer.get(fromLayer);
  if (allowed === undefined || !allowed.has(toLayer)) return false;
  return shortestPath(allowsByLayer, toLayer, fromLayer) === undefined;
}

function layerLegalAdjacency(
  compAdj: ReadonlyMap<string, ReadonlySet<string>>,
  layerByFolder: ReadonlyMap<string, string | undefined>,
  allowsByLayer: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const legal = new Map<string, Set<string>>();
  for (const [from, targets] of compAdj) {
    const kept = new Set<string>();
    const fromLayer = layerByFolder.get(from);
    for (const to of targets) {
      if (!isDisallowedLayerEdge(fromLayer, layerByFolder.get(to), allowsByLayer)) kept.add(to);
    }
    legal.set(from, kept);
  }
  return legal;
}

/* ------------------------------------------- Deterministic split clusters */

/**
 * Clauset-Newman-Moore greedy modularity over internal undirected file imports.
 * Deterministic: tie-breaks by community id (which follows sorted file paths).
 */
export function detectSplitClusters(component: string, files: readonly string[], internalPairs: readonly [string, string][]): SplitCluster | undefined {
  if (files.length < SPLIT_MIN_FILES) return undefined;
  const sorted = [...files].sort();
  const seen = new Set<string>();
  const pairs: [string, string][] = [];
  for (const [a, b] of internalPairs) {
    if (a === b) continue;
    const key = a < b ? `${a}\0${b}` : `${b}\0${a}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push(a < b ? [a, b] : [b, a]);
  }
  const m = pairs.length;
  if (m === 0) return undefined;

  const deg = new Map<string, number>(sorted.map((f) => [f, 0]));
  for (const [u, v] of pairs) {
    deg.set(u, (deg.get(u) ?? 0) + 1);
    deg.set(v, (deg.get(v) ?? 0) + 1);
  }

  const comms = new Map<number, Set<string>>(sorted.map((f, i) => [i, new Set([f])]));
  const nodeComm = new Map<string, number>(sorted.map((f, i) => [f, i]));
  const total2m = 2 * m;

  while (true) {
    const commDeg = new Map<number, number>();
    for (const [cid, members] of comms) {
      let d = 0;
      for (const f of members) d += deg.get(f) ?? 0;
      commDeg.set(cid, d);
    }
    const pairCounts = new Map<string, number>();
    for (const [u, v] of pairs) {
      const cu = nodeComm.get(u)!;
      const cv = nodeComm.get(v)!;
      if (cu === cv) continue;
      const a = Math.min(cu, cv);
      const b = Math.max(cu, cv);
      const k = `${a}:${b}`;
      pairCounts.set(k, (pairCounts.get(k) ?? 0) + 1);
    }
    let bestDq = 1e-9;
    let bestPair: [number, number] | undefined;
    for (const [k, eab] of pairCounts) {
      const [a, b] = k.split(":").map(Number) as [number, number];
      const dq = (2 * eab) / total2m - (2 * commDeg.get(a)! * commDeg.get(b)!) / (total2m * total2m);
      if (dq > bestDq) {
        bestDq = dq;
        bestPair = [a, b];
      }
    }
    if (bestPair === undefined) break;
    const [a, b] = bestPair;
    for (const f of comms.get(b)!) {
      comms.get(a)!.add(f);
      nodeComm.set(f, a);
    }
    comms.delete(b);
  }

  let q = 0;
  for (const members of comms.values()) {
    let ein = 0;
    let d = 0;
    for (const f of members) d += deg.get(f) ?? 0;
    for (const [u, v] of pairs) if (members.has(u) && members.has(v)) ein += 1;
    q += ein / m - Math.pow(d / total2m, 2);
  }

  const clusters = [...comms.values()]
    .map((s) => [...s].sort())
    .filter((c) => c.length >= SPLIT_MIN_CLUSTER)
    .sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!))
    .map((c) => ({ files: c, count: c.length }));

  if (q < SPLIT_MIN_MODULARITY || clusters.length < 2) return undefined;
  return { component, files: sorted.length, modularity: Math.round(q * 1000) / 1000, clusters };
}

/* ------------------------------------------- Shrink-only journal baseline */

function baselineKeysHash(sortedKeys: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(sortedKeys)).digest("hex").slice(0, 16);
}

function parseBaselineJson(id: string, json: string): Set<string> {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error(`boundaries baseline ${id} is unreadable; restore the verified baseline instead of replacing it`);
  }
  const keys = new Set<string>();
  const record = (value ?? {}) as Record<string, unknown>;
  if (Array.isArray(record["keys"])) {
    for (const item of record["keys"]) if (typeof item === "string") keys.add(item);
  }
  return keys;
}

function readBaselineFile(root: string, id: string, relFile: string, expectedHash: string, expectedCount: number): Set<string> {
  const full = resolve(root, relFile);
  let text: string;
  try {
    text = readFileSync(full, "utf8");
  } catch {
    throw new Error(`boundaries baseline ${id} references missing ${relFile}; restore ${relFile} from version control rather than replacing the baseline`);
  }
  const keys = parseBaselineJson(id, text);
  const sorted = [...keys].sort();
  if (sorted.length !== expectedCount || baselineKeysHash(sorted) !== expectedHash) {
    throw new Error(`boundaries baseline ${id} does not match ${relFile} (expected ${expectedCount} keys, sha256:${expectedHash}); restore ${relFile} from version control rather than editing it`);
  }
  return keys;
}

/** The project's boundary baseline from the journal, verified and intersected oldest-first so it only shrinks. */
export function readBoundaryBaseline(root: string): BoundaryBaseline | undefined {
  const { records } = loadJournal(root);
  const retracted = new Set(records.flatMap((r) => (r.kind === "retraction" ? [r.of] : [])));
  let inlineEffective: BoundaryBaseline | undefined;
  let latestFile: { id: string; hash: string; count: number; file: string } | undefined;
  let lastCount: number | undefined;
  let lastKind: "inline" | "file" | undefined;
  for (const r of records) {
    if (r.kind !== "decision" || retracted.has(r.id)) continue;
    const fileMatch = BOUNDARY_BASELINE_FILE_CHOSE.exec(r.chose);
    if (fileMatch !== null) {
      const count = Number(fileMatch[3]!);
      if (lastCount !== undefined && count > lastCount) {
        throw new Error(`boundaries baseline ${r.id} widened from ${lastCount} to ${count} keys; baselines only shrink — revert the widening decision`);
      }
      latestFile = { id: r.id, hash: fileMatch[2]!, count, file: fileMatch[4]! };
      lastCount = count;
      lastKind = "file";
      continue;
    }
    const inlineMatch = BOUNDARY_BASELINE_CHOSE.exec(r.chose);
    if (inlineMatch !== null) {
      const next = parseBaselineJson(r.id, inlineMatch[1]!);
      if (lastCount !== undefined && next.size > lastCount) {
        throw new Error(`boundaries baseline ${r.id} widened from ${lastCount} to ${next.size} keys; baselines only shrink — revert the widening decision`);
      }
      if (lastKind === "file" && latestFile !== undefined) {
        const priorFileKeys = readBaselineFile(root, latestFile.id, latestFile.file, latestFile.hash, latestFile.count);
        const base = inlineEffective === undefined ? priorFileKeys : new Set([...priorFileKeys].filter((k) => inlineEffective!.keys.has(k)));
        inlineEffective = { id: r.id, keys: new Set([...base].filter((k) => next.has(k))) };
      } else {
        inlineEffective = {
          id: r.id,
          keys: inlineEffective === undefined ? next : new Set([...inlineEffective.keys].filter((k) => next.has(k))),
        };
      }
      lastCount = inlineEffective.keys.size;
      lastKind = "inline";
    }
  }
  if (lastKind === undefined) return undefined;
  if (lastKind === "file" && latestFile !== undefined) {
    const fileKeys = readBaselineFile(root, latestFile.id, latestFile.file, latestFile.hash, latestFile.count);
    const keys = inlineEffective === undefined ? fileKeys : new Set([...fileKeys].filter((k) => inlineEffective.keys.has(k)));
    return { id: latestFile.id, keys };
  }
  return inlineEffective;
}

export function applyBoundaryBaseline(findings: BoundaryFinding[], baseline: BoundaryBaseline, whole: boolean): BoundaryBaselineSummary {
  let baselined = 0;
  const present = new Set<string>();
  for (const f of findings) {
    const bk = baselineKeyOf(f);
    present.add(bk);
    present.add(f.key);
    if (baseline.keys.has(bk) || baseline.keys.has(f.key)) {
      f.baselined = true;
      baselined += 1;
    }
  }
  const summary: BoundaryBaselineSummary = { id: baseline.id, baselined };
  if (whole) summary.gone = [...baseline.keys].filter((k) => !present.has(k)).length;
  return summary;
}

export interface Who {
  session: string;
  agent: string;
  work?: string;
  cite?: string[];
}

export function recordBoundaryBaseline(root: string, report: BoundaryReport, who: Who, because?: string): string {
  const now = new Set(report.findings.map((f) => baselineKeyOf(f)));
  const prior = readBoundaryBaseline(root);
  const next = prior === undefined ? now : new Set([...prior.keys].filter((k) => now.has(k)));
  const sorted = [...next].sort();
  const count = sorted.length;
  if (prior === undefined && count === 0) return "Nothing to baseline: component boundaries hold no findings.";
  if (prior !== undefined && prior.keys.size === count && [...prior.keys].every((k) => next.has(k))) {
    return `Boundary baseline unchanged (${prior.id}): ${count} key${count === 1 ? "" : "s"}.`;
  }
  const hash = baselineKeysHash(sorted);
  const filePath = resolve(root, BASELINE_FILE);
  writeAtomically(filePath, JSON.stringify({ version: BASELINE_VERSION, keys: sorted }, null, 2) + "\n");
  const argv = [
    `boundaries baseline v${BASELINE_VERSION} (sha256:${hash}, ${count} keys) in ${BASELINE_FILE}`,
    "--because",
    because?.trim() || (prior === undefined ? "these boundary findings predate enforcement; checks fail only on new ones" : "boundary findings fixed since the last baseline drop out of it"),
    "--over",
    prior === undefined ? "failing adoption on pre-existing coupling" : "keeping findings the code no longer holds",
    "--session",
    who.session,
    "--agent",
    who.agent,
    ...(who.work ? ["--work", who.work] : []),
    ...(who.cite ?? []).flatMap((c) => ["--cite", c]),
  ];
  const id = decide(argv, { cwd: root, now: () => new Date() }).record.id;
  invalidateBoundaryCache(root);
  return `${prior === undefined ? "Boundary baseline taken" : "Boundary baseline shrunk"} (${id}): ${count} key${count === 1 ? "" : "s"} in ${BASELINE_FILE}; checks now fail only on findings outside it.`;
}

/* ----------------------------------------------------- Core tree analysis */

function exposedSetOf(component: { folder: string; exposes?: readonly string[] }): Set<string> | undefined {
  if (component.exposes === undefined || component.exposes.length === 0) return undefined;
  return new Set(component.exposes.map((entry) => (component.folder === "." ? entry : `${component.folder}/${entry}`)));
}

function cacheStamp(root: string, model: SpecModel, baselineId: string | undefined): string {
  const hash = createHash("sha256");
  hash.update(`v${CACHE_VERSION}\0${baselineId ?? ""}\0`);
  const paths = [...model.components.map((c) => c.specPath), CONFIG_FILE].sort();
  for (const rel of paths) {
    try {
      const s = statSync(resolve(root, rel));
      hash.update(`${rel}:${s.mtimeMs}:${s.size}\0`);
    } catch {
      hash.update(`${rel}:missing\0`);
    }
  }
  return hash.digest("hex").slice(0, 16);
}

function boundaryLanguagesRead(config: { languages: readonly string[]; declared?: readonly { name: string }[] }): BoundaryLanguagesRead {
  const table = languageDataTable();
  const read: string[] = [];
  const unread: { language: string; because: string }[] = [];
  for (const lang of config.languages) {
    const reason = table[lang]?.notScanned;
    if (reason === undefined) read.push(lang);
    else unread.push({ language: lang, because: reason });
  }
  const declared = [...config.languages];
  for (const d of config.declared ?? []) {
    declared.push(d.name);
    unread.push({ language: d.name, because: "a language the config declares is read only by its language server's references, for chokepoint checks; no reading scans its text" });
  }
  return { declared, read, unread };
}

/** Core tree analysis producing both the pure BoundaryReport and the hook cache snapshot (never writes disk). */
function computeCoreAnalysis(rootGiven: string, options: AnalyzeBoundariesOptions = {}): { report: BoundaryReport; cache: BoundaryCache } {
  const root = resolve(rootGiven);
  const config = readEnforcementConfig(root);
  const languages = boundaryLanguagesRead(config);
  const model = options.model ?? loadSpecModel(root);
  const ignore = configIgnore(root);
  const allSet = new Set(languages.read.length === 1 ? sourceFiles(root, languages.read[0]!, ignore) : languages.read.flatMap((l) => sourceFiles(root, l, ignore)));
  if (options.fileOverrides !== undefined) {
    // Reuse the exact same walk-bounds + source-file eligibility predicate as `sourceFiles()` so
    // ignored folders, nested checkouts, and non-source/stub files can never enter base-revision readings.
    const bounds = walkBounds(root, ignore);
    for (const [file, content] of options.fileOverrides) {
      if (content === null) {
        allSet.delete(file);
      } else if (exclusionOf(file, bounds) === undefined && languages.read.some((l) => isSourceFile(file, l))) {
        allSet.add(file);
      }
    }
  }
  const code = [...allSet].sort().filter((f) => !isTest(f, config.testFolders));

  const layers = model.layers ?? [];
  const allowsByLayer = new Map<string, Set<string>>(layers.map((l) => [l.name, new Set(l.allows)]));
  const byFolder = new Map<string, Component>(model.components.map((c) => [c.folder, c]));
  const exposedByFolder = new Map<string, Set<string>>();
  for (const c of model.components) {
    const exp = exposedSetOf(c);
    if (exp !== undefined) exposedByFolder.set(c.folder, exp);
  }

  // Assign each code file to its owning component.
  const fileComponent = new Map<string, Component>();
  const filesByComponent = new Map<string, string[]>();
  for (const file of code) {
    const comp = componentOf(model, file);
    if (comp === undefined) continue;
    fileComponent.set(file, comp);
    filesByComponent.set(comp.folder, [...(filesByComponent.get(comp.folder) ?? []), file]);
  }

  // Component reliance map & file-level import details.
  const compAdj = new Map<string, Set<string>>(model.components.map((c) => [c.folder, new Set()]));
  const pairFiles = new Map<string, { from: string; to: string }[]>();
  const internalPairsByComp = new Map<string, [string, string][]>();
  const externalCallersByFile = new Map<string, { comps: Set<string>; files: Set<string> }>();
  const fileExternalComps = new Map<string, Set<string>>();
  const crossImports: { fromFile: string; toFile: string; fromComp: Component; toComp: Component }[] = [];

  for (const file of code) {
    const fromComp = fileComponent.get(file);
    if (fromComp === undefined) continue;
    const lang = languageOfFile(file, languages.read) ?? languages.read[0];
    if (lang === undefined) continue;
    let text: string;
    const overridden = options.fileOverrides?.get(file);
    if (overridden !== undefined) {
      if (overridden === null) continue;
      text = overridden;
    } else {
      try {
        text = readFileSync(resolve(root, file), "utf8");
      } catch {
        continue;
      }
    }
    const importedModules = new Set(importsOf(root, file, text, lang).map((i) => i.module));
    for (const target of [...importedModules].sort()) {
      const toComp = fileComponent.get(target);
      if (toComp === undefined) continue;
      if (toComp.folder === fromComp.folder) {
        const list = internalPairsByComp.get(fromComp.folder) ?? [];
        list.push([file, target]);
        internalPairsByComp.set(fromComp.folder, list);
        continue;
      }
      compAdj.get(fromComp.folder)!.add(toComp.folder);
      let fanOut = fileExternalComps.get(file);
      if (fanOut === undefined) {
        fanOut = new Set();
        fileExternalComps.set(file, fanOut);
      }
      fanOut.add(toComp.folder);
      const pk = `${fromComp.folder}\0${toComp.folder}`;
      const list = pairFiles.get(pk) ?? [];
      list.push({ from: file, to: target });
      pairFiles.set(pk, list);
      crossImports.push({ fromFile: file, toFile: target, fromComp, toComp });

      const stats = externalCallersByFile.get(target) ?? { comps: new Set<string>(), files: new Set<string>() };
      stats.comps.add(fromComp.folder);
      stats.files.add(file);
      externalCallersByFile.set(target, stats);
    }
  }

  const findings: BoundaryFinding[] = [];
  const seenKeys = new Set<string>();
  const pushFinding = (f: BoundaryFinding): void => {
    if (seenKeys.has(f.key)) return;
    seenKeys.add(f.key);
    findings.push(f);
  };

  // 1. Component cycles (Tarjan SCCs of size >= 2).
  // When ## layers is declared (a strict DAG), strictly downward allowed edges never cause cycles
  // on their own; blame only disallowed layer edges and same-layer/unlayered cycles in legalAdj.
  const layerByFolder = new Map<string, string | undefined>(model.components.map((c) => [c.folder, c.layer]));
  const legalAdj = layerLegalAdjacency(compAdj, layerByFolder, allowsByLayer);
  const sccs = findComponentCycles(compAdj);
  const sccIdByComp = new Map<string, number>();
  sccs.forEach((scc, idx) => scc.forEach((c) => sccIdByComp.set(c, idx)));
  const cycles: ComponentCycle[] = sccs.map((scc) => {
    const sccSet = new Set(scc);
    const pairs: ComponentCycle["pairs"] = [];
    for (const a of scc) {
      for (const b of [...(compAdj.get(a) ?? [])].sort()) {
        if (!sccSet.has(b)) continue;
        const files = pairFiles.get(`${a}\0${b}`) ?? [];
        pairs.push({ fromComponent: a, toComponent: b, files });
        const aLayer = byFolder.get(a)?.layer;
        const bLayer = byFolder.get(b)?.layer;
        if (isAllowedDownwardLayerEdge(aLayer, bLayer, allowsByLayer)) continue;
        const disallowed = isDisallowedLayerEdge(aLayer, bLayer, allowsByLayer);
        const back = shortestPath(disallowed ? compAdj : legalAdj, b, a);
        if (back === undefined) continue;
        const loop = `${a} -> ${back.join(" -> ")}`;
        for (const edge of files) {
          pushFinding({
            kind: "cycle",
            key: findingKey("cycle", edge.from, edge.to),
            fromFile: edge.from,
            toFile: edge.to,
            fromComponent: a,
            toComponent: b,
            detail: `component cycle (${loop})`,
            guidance: `move the shared definition to a lower layer or pass it in rather than importing ${edge.to} from ${a}`,
          });
        }
      }
    }
    return { components: scc, pairs };
  });

  // 2. Layer direction violations and 3. Exposed surface violations.
  for (const item of crossImports) {
    const { fromFile, toFile, fromComp, toComp } = item;
    if (fromComp.layer !== undefined && toComp.layer !== undefined && fromComp.layer !== toComp.layer) {
      const allowed = allowsByLayer.get(fromComp.layer);
      if (allowed !== undefined && !allowed.has(toComp.layer)) {
        const allowText = allowed.size === 0 ? "none (bottom layer)" : [...allowed].join(", ");
        pushFinding({
          kind: "layer",
          key: findingKey("layer", fromFile, toFile),
          fromFile,
          toFile,
          fromComponent: fromComp.folder,
          toComponent: toComp.folder,
          detail: `layer ${fromComp.layer} (${fromComp.folder}) may not import layer ${toComp.layer} (${toComp.folder}); allowed: ${allowText}`,
          guidance: `move the shared code down to a layer ${fromComp.layer} may import (${allowText}) or invert the call`,
        });
      }
    }
    const exposed = exposedByFolder.get(toComp.folder);
    if (exposed !== undefined && !exposed.has(toFile)) {
      pushFinding({
        kind: "surface",
        key: findingKey("surface", fromFile, toFile),
        fromFile,
        toFile,
        fromComponent: fromComp.folder,
        toComponent: toComp.folder,
        detail: `${toFile} is internal to ${toComp.folder} (exposes: ${(toComp.exposes ?? []).join(", ")})`,
        guidance: `import through ${toComp.folder}'s exposed surface (${(toComp.exposes ?? []).join(", ")}) or promote the shared symbol to a lower layer`,
      });
    }
  }

  findings.sort((a, b) => a.key.localeCompare(b.key));

  // 4. Gravity wells (high external fan-in on non-exposed files outside bottom layers)
  // and cached hubs (files with >= GRAVITY_WELL_FAN_IN external components OR >= HUB_EXTERNAL_FILE_FAN_IN external files,
  // including exposed facades, so PreToolUse can nudge an agent to read the spec or a caller before editing a hub).
  const gravityWells: GravityWell[] = [];
  const hubs: Record<string, CachedHub> = {};
  for (const [file, stats] of externalCallersByFile) {
    const isHub = stats.comps.size >= GRAVITY_WELL_FAN_IN || stats.files.size >= HUB_EXTERNAL_FILE_FAN_IN;
    if (!isHub) continue;
    const owner = fileComponent.get(file);
    if (owner === undefined) continue;
    const callers = [...stats.comps].sort();
    const ownerScc = sccIdByComp.get(owner.folder);
    const inCycle = ownerScc !== undefined && callers.some((c) => sccIdByComp.get(c) === ownerScc);
    // Pick up to 5 representative caller files spread across calling components first.
    const sortedFiles = [...stats.files].sort();
    const picked: string[] = [];
    const seenComps = new Set<string>();
    for (const f of sortedFiles) {
      const c = fileComponent.get(f)?.folder;
      if (c !== undefined && !seenComps.has(c)) {
        seenComps.add(c);
        picked.push(f);
        if (picked.length >= 5) break;
      }
    }
    if (picked.length < 5) {
      for (const f of sortedFiles) {
        if (!picked.includes(f)) {
          picked.push(f);
          if (picked.length >= 5) break;
        }
      }
    }
    const isExposed = exposedByFolder.get(owner.folder)?.has(file) === true;
    const isBottomLayer = owner.layer !== undefined && (allowsByLayer.get(owner.layer)?.size ?? -1) === 0;
    hubs[file] = {
      component: owner.folder,
      ...(owner.specPath === undefined || owner.specPath === "" ? {} : { specFile: owner.specPath }),
      callers,
      callerFiles: picked,
      externalFiles: stats.files.size,
      inCycle,
      ...(isExposed ? { isExposed: true } : {}),
      ...(isBottomLayer ? { isBottomLayer: true } : {}),
    };
    if (stats.comps.size < GRAVITY_WELL_FAN_IN) continue;
    if (isExposed || isBottomLayer) continue;
    gravityWells.push({
      file,
      component: owner.folder,
      ...(owner.layer === undefined ? {} : { layer: owner.layer }),
      callers,
      externalFiles: stats.files.size,
      inCycle,
    });
  }
  gravityWells.sort((a, b) => Number(b.inCycle) - Number(a.inCycle) || b.callers.length - a.callers.length || a.file.localeCompare(b.file));
  const fileFanOut: Record<string, number> = {};
  for (const [f, comps] of [...fileExternalComps.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (comps.size >= 1) fileFanOut[f] = comps.size;
  }

  // 5. Split clusters (god-folder cohesion).
  const splitClusters: SplitCluster[] = [];
  for (const comp of model.components) {
    const mine = filesByComponent.get(comp.folder) ?? [];
    const split = detectSplitClusters(comp.folder, mine, internalPairsByComp.get(comp.folder) ?? []);
    if (split !== undefined) splitClusters.push(split);
  }
  splitClusters.sort((a, b) => b.files - a.files || a.component.localeCompare(b.component));

  // 6. Apply shrink-only journal baseline.
  const baseline = options.raw ? undefined : readBoundaryBaseline(root);
  const baselineSummary = baseline === undefined ? undefined : applyBoundaryBaseline(findings, baseline, true);
  const unbaselined = findings.filter((f) => !f.baselined).length;

  const reliance: Record<string, string[]> = {};
  for (const [folder, targets] of [...compAdj.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    reliance[folder] = [...targets].sort();
  }
  const components = model.components.map((c) => ({
    folder: c.folder,
    name: c.name,
    ...(c.layer === undefined ? {} : { layer: c.layer }),
    ...(c.exposes === undefined ? {} : { exposes: c.exposes }),
  }));

  const cache: BoundaryCache = {
    version: CACHE_VERSION,
    stamp: cacheStamp(root, model, baseline?.id),
    languages: [...languages.read],
    testFolders: [...config.testFolders],
    layers: Object.fromEntries(layers.map((l) => [l.name, [...l.allows]])),
    components,
    componentImports: reliance,
    baseline: baseline === undefined ? [] : [...baseline.keys].sort(),
    cycles: cycles.length,
    unbaselined,
    gravityWells: gravityWells.length,
    ...(Object.keys(hubs).length === 0 ? {} : { hubs }),
  };

  const report: BoundaryReport = {
    root,
    languages,
    components,
    layers,
    reliance,
    cycles,
    findings,
    unbaselined,
    ...(baselineSummary === undefined ? {} : { baseline: baselineSummary }),
    gravityWells,
    splitClusters,
    ...(Object.keys(fileFanOut).length === 0 ? {} : { fileFanOut }),
  };
  return { report, cache };
}

/** Call-scoped cache capture for nested `defaultBoundariesProvider.analyze` calls so wrapping plugins avoid scanning the tree twice without mutable global state. */
const coreCacheScope = new AsyncLocalStorage<{ root: string; cache?: BoundaryCache }>();

/**
 * Pure core tree analysis of component boundaries (what `defaultBoundariesProvider` wraps).
 * Writes `.coherence/cache/boundaries.json` when explicitly asked (`writeCache: true`,
 * non-raw, no `fileOverrides`) outside an enclosing `analyzeBoundaries` plugin scope.
 */
export function analyzeBoundariesCore(rootGiven: string, options: AnalyzeBoundariesOptions = {}): BoundaryReport {
  const root = resolve(rootGiven);
  const { report, cache } = computeCoreAnalysis(root, options);
  // Only capture a working-tree, baseline-aware core cache so a wrapper inspecting an alternate revision (`fileOverrides`) or raw view never poisons the working-tree hook cache.
  const sink = coreCacheScope.getStore();
  if (
    sink !== undefined &&
    sink.root === root &&
    sink.cache === undefined &&
    options.fileOverrides === undefined &&
    options.raw !== true
  ) {
    sink.cache = cache;
  } else if (sink === undefined && options.writeCache === true && options.raw !== true && options.fileOverrides === undefined) {
    writeBoundaryCache(root, cache);
  }
  return report;
}

/** Overlay a provider's BoundaryReport counts/surfaces onto the core-built hook cache so cache and orient reflect the provider's report. */
function overlayReportOnCache(coreCache: BoundaryCache, report: BoundaryReport): BoundaryCache {
  return {
    ...coreCache,
    ...(report.languages.read.length > 0 ? { languages: [...report.languages.read] } : {}),
    ...(report.components.length > 0 ? { components: report.components } : {}),
    ...(Object.keys(report.reliance).length > 0 ? { componentImports: report.reliance } : {}),
    cycles: report.cycles.length,
    unbaselined: report.unbaselined,
    gravityWells: report.gravityWells.length,
  };
}

/**
 * Full tree analysis of component boundaries, dispatching through any configured
 * Boundaries plugin (`provides: { boundaries: true }` or `extends: "boundaries"`),
 * else running core directly. Core always owns writing `.coherence/cache/boundaries.json`
 * with the active provider's report counts overlaid, so neither a replacement nor a
 * wrapper can leave the hook cache absent or out of sync.
 */
export function analyzeBoundaries(rootGiven: string, options: AnalyzeBoundariesOptions = {}): BoundaryReport {
  const root = resolve(rootGiven);
  // Ensure project plugins are registered from coherence.config.json before checking for a custom provider.
  readEnforcementConfig(root);
  const provider = customBoundariesProvider(root);
  const shouldWriteCache = !options.raw && options.writeCache !== false;
  if (provider === undefined) {
    const { report, cache } = computeCoreAnalysis(root, options);
    if (shouldWriteCache) writeBoundaryCache(root, cache);
    return report;
  }
  const sink: { root: string; cache?: BoundaryCache } = { root };
  const report = coreCacheScope.run(sink, () => provider.analyze(root, { ...options, writeCache: false }));
  if (shouldWriteCache) {
    const baseCache = sink.cache ?? computeCoreAnalysis(root, { ...options, writeCache: false }).cache;
    writeBoundaryCache(root, overlayReportOnCache(baseCache, report));
  }
  return report;
}

/* ------------------------------------------- Hook-fast cache & write check */

const CACHED_IN_MEM = new Map<string, { mtime: number; cache: BoundaryCache | undefined }>();

export function writeBoundaryCache(root: string, cache: BoundaryCache): void {
  const path = join(root, CACHE_FILE);
  try {
    writeAtomically(path, JSON.stringify(cache));
    CACHED_IN_MEM.delete(resolve(root));
  } catch {
    // Unwritable cache folder never blocks a reading or hook.
  }
}

export function invalidateBoundaryCache(rootGiven: string): void {
  const root = resolve(rootGiven);
  CACHED_IN_MEM.delete(root);
  try {
    rmSync(join(root, CACHE_FILE), { force: true });
  } catch {
    // Unwritable cache folder never blocks a hook.
  }
}

/** Fast, mtime-memoized read of the cached boundary snapshot (< 0.5 ms); never loads specs or runs. */
export function loadBoundaryCache(rootGiven: string): BoundaryCache | undefined {
  const root = resolve(rootGiven);
  const path = join(root, CACHE_FILE);
  let mtime: number;
  try {
    mtime = statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
  const kept = CACHED_IN_MEM.get(root);
  if (kept !== undefined && kept.mtime === mtime) return kept.cache;
  let cache: BoundaryCache | undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as BoundaryCache;
    if (parsed.version === CACHE_VERSION) cache = parsed;
  } catch {
    cache = undefined;
  }
  CACHED_IN_MEM.set(root, { mtime, cache });
  return cache;
}

/** Core-only variant of `refreshBoundaryCache` that never dispatches to a custom Boundaries plugin (safe on the main hook thread). */
export function refreshBoundaryCacheCore(rootGiven: string, modelGiven?: SpecModel): BoundaryCache | undefined {
  const root = resolve(rootGiven);
  const model = modelGiven ?? loadSpecModel(root);
  const baseline = readBoundaryBaseline(root);
  const stamp = cacheStamp(root, model, baseline?.id);
  const existing = loadBoundaryCache(root);
  if (existing !== undefined && existing.stamp === stamp) return existing;
  if (model.components.length < 2) {
    const empty: BoundaryCache = { version: CACHE_VERSION, stamp, languages: [], testFolders: [], layers: {}, components: [], componentImports: {}, baseline: [] };
    writeBoundaryCache(root, empty);
    return empty;
  }
  analyzeBoundariesCore(root, { model, writeCache: true });
  return loadBoundaryCache(root);
}

/**
 * Refresh the on-disk boundary cache when absent or when specs, config, or the
 * journal baseline changed. Intended for SessionStart, spec edits, and Stop.
 */
export function refreshBoundaryCache(rootGiven: string, modelGiven?: SpecModel): BoundaryCache | undefined {
  const root = resolve(rootGiven);
  const model = modelGiven ?? loadSpecModel(root);
  const baseline = readBoundaryBaseline(root);
  const stamp = cacheStamp(root, model, baseline?.id);
  const existing = loadBoundaryCache(root);
  if (existing !== undefined && existing.stamp === stamp) return existing;
  if (model.components.length < 2) {
    const empty: BoundaryCache = { version: CACHE_VERSION, stamp, languages: [], testFolders: [], layers: {}, components: [], componentImports: {}, baseline: [] };
    writeBoundaryCache(root, empty);
    return empty;
  }
  analyzeBoundaries(root, { model, writeCache: true });
  return loadBoundaryCache(root);
}

/**
 * Load the boundary cache for a hot hook call: reads the cached snapshot in < 1 ms
 * when present, or builds it once on demand if no cache exists yet.
 */
export function ensureBoundaryCache(rootGiven: string): BoundaryCache | undefined {
  const root = resolve(rootGiven);
  const cached = loadBoundaryCache(root);
  if (cached !== undefined) return cached;
  return refreshBoundaryCache(root);
}

/** Compact orient line naming declared layers/surfaces, or adoption guidance when a multi-component project declares none yet. */
export function boundaryOrientText(model: SpecModel, cache?: BoundaryCache): string {
  if (model.components.length < 2) return "";
  const layers = model.layers ?? [];
  const exposed = model.components.filter((c) => c.exposes !== undefined && c.exposes.length > 0);
  if (layers.length === 0 && exposed.length === 0) {
    const summary: string[] = [`${model.components.length} components`];
    if (cache?.cycles !== undefined) {
      if (cache.cycles > 0) {
        const count = cache.unbaselined !== undefined && cache.unbaselined > 0 ? ` (${cache.unbaselined} unbaselined finding${cache.unbaselined === 1 ? "" : "s"})` : "";
        summary.push(`${cache.cycles} component cycle${cache.cycles === 1 ? "" : "s"}${count}`);
      } else {
        summary.push("acyclic");
      }
    }
    if (cache?.gravityWells !== undefined && cache.gravityWells > 0) {
      summary.push(`${cache.gravityWells} gravity well${cache.gravityWells === 1 ? "" : "s"}`);
    }
    const baselineHint = cache?.unbaselined !== undefined && cache.unbaselined > 0 ? " (`boundaries baseline` freezes legacy coupling)" : "";
    return `Boundaries: ${summary.join(", ")}; no ## layers or exposes: declared yet. Run \`boundaries\` to inspect cycles, gravity wells, and split clusters${baselineHint}; declare \`## layers\` in the entry spec, \`layer:\` on components, and \`exposes:\` to enforce architecture.\n`;
  }
  const parts: string[] = [];
  if (layers.length > 0) {
    const order = layers.map((l) => (l.allows.length === 0 ? l.name : `${l.name}->${l.allows.join(",")}`)).join("; ");
    parts.push(`layers (${order})`);
  }
  if (exposed.length > 0) {
    const sample = exposed.slice(0, 6).map((c) => `${c.folder} (${c.exposes!.join(", ")})`).join("; ");
    parts.push(`exposed surfaces: ${sample}${exposed.length > 6 ? `, +${exposed.length - 6}` : ""}`);
  }
  if (cache?.unbaselined !== undefined && cache.unbaselined > 0) {
    parts.push(`${cache.unbaselined} unbaselined finding${cache.unbaselined === 1 ? "" : "s"} (run \`boundaries\`)`);
  }
  return `Boundaries: ${parts.join(" | ")}. Component cycles and upward/internal imports are refused at subagent stop.\n`;
}

function owningComponent(components: readonly { folder: string; name: string; layer?: string; exposes?: string[] }[], file: string) {
  let best: (typeof components)[number] | undefined;
  for (const comp of components) {
    const inside = comp.folder === "." || file === comp.folder || file.startsWith(comp.folder + "/");
    if (!inside) continue;
    if (best === undefined || comp.folder.length > best.folder.length) best = comp;
  }
  return best;
}

/**
 * Core write-time boundary check over incoming or freshly written files using
 * the cached component reliance map (never scans the whole tree on warm calls).
 */
export function checkBoundaryWritesCore(rootGiven: string, writes: readonly WriteInput[], cacheGiven?: BoundaryCache): BoundaryFinding[] {
  const root = resolve(rootGiven);
  const cache = cacheGiven ?? loadBoundaryCache(root) ?? refreshBoundaryCacheCore(root);
  if (cache === undefined || cache.components.length < 2) return [];

  const baselineSet = new Set(cache.baseline);
  const allowsByLayer = new Map<string, Set<string>>(Object.entries(cache.layers).map(([k, v]) => [k, new Set(v)]));
  const exposedByFolder = new Map<string, Set<string>>();
  for (const c of cache.components) {
    const exp = exposedSetOf(c);
    if (exp !== undefined) exposedByFolder.set(c.folder, exp);
  }

  const findings: BoundaryFinding[] = [];
  const seen = new Set<string>();
  const push = (f: BoundaryFinding): void => {
    if (baselineSet.has(baselineKeyOf(f)) || baselineSet.has(f.key) || seen.has(f.key)) return;
    seen.add(f.key);
    findings.push(f);
  };

  // Fold this batch's component imports into a working adjacency copy so mutual cycles created across two newly written files in the same batch are also caught.
  const layerByFolder = new Map<string, string | undefined>(cache.components.map((c) => [c.folder, c.layer]));
  const workingAdj = new Map<string, Set<string>>(Object.entries(cache.componentImports).map(([k, v]) => [k, new Set(v)]));
  const parsedWrites: { file: string; fromComp: (typeof cache.components)[number]; checkTargets: string[] }[] = [];
  for (const w of writes) {
    if (isTest(w.file, cache.testFolders)) continue;
    const lang = languageOfFile(w.file, cache.languages);
    if (lang === undefined) continue;
    const fromComp = owningComponent(cache.components, w.file);
    if (fromComp === undefined) continue;
    const targets = [...new Set(importsOf(root, w.file, w.text, lang).map((i) => i.module))].sort();
    if (targets.length === 0) continue;
    const existingTargets = w.existing === undefined ? undefined : new Set(importsOf(root, w.file, w.existing, lang).map((i) => i.module));
    const checkTargets = existingTargets === undefined ? targets : targets.filter((t) => !existingTargets.has(t));
    for (const toFile of targets) {
      const toComp = owningComponent(cache.components, toFile);
      if (toComp === undefined || toComp.folder === fromComp.folder) continue;
      const set = workingAdj.get(fromComp.folder) ?? new Set<string>();
      set.add(toComp.folder);
      workingAdj.set(fromComp.folder, set);
    }
    if (checkTargets.length > 0) parsedWrites.push({ file: w.file, fromComp, checkTargets });
  }

  const legalAdj = layerLegalAdjacency(workingAdj, layerByFolder, allowsByLayer);

  for (const { file, fromComp, checkTargets } of parsedWrites) {
    for (const toFile of checkTargets) {
      const toComp = owningComponent(cache.components, toFile);
      if (toComp === undefined || toComp.folder === fromComp.folder) continue;

      // 1. Cycle check: strictly downward allowed layer edges never trigger cycle findings on their own.
      if (!isAllowedDownwardLayerEdge(fromComp.layer, toComp.layer, allowsByLayer)) {
        const disallowed = isDisallowedLayerEdge(fromComp.layer, toComp.layer, allowsByLayer);
        const back = shortestPath(disallowed ? workingAdj : legalAdj, toComp.folder, fromComp.folder);
        if (back !== undefined) {
          const loop = `${fromComp.folder} -> ${back.join(" -> ")}`;
          push({
            kind: "cycle",
            key: findingKey("cycle", file, toFile),
            fromFile: file,
            toFile,
            fromComponent: fromComp.folder,
            toComponent: toComp.folder,
            detail: `component cycle (${loop})`,
            guidance: `move the shared definition to a lower layer or pass it in rather than importing ${toFile} from ${fromComp.folder}`,
          });
        }
      }

      // 2. Layer check.
      if (fromComp.layer !== undefined && toComp.layer !== undefined && fromComp.layer !== toComp.layer) {
        const allowed = allowsByLayer.get(fromComp.layer);
        if (allowed !== undefined && !allowed.has(toComp.layer)) {
          const allowText = allowed.size === 0 ? "none (bottom layer)" : [...allowed].join(", ");
          push({
            kind: "layer",
            key: findingKey("layer", file, toFile),
            fromFile: file,
            toFile,
            fromComponent: fromComp.folder,
            toComponent: toComp.folder,
            detail: `layer ${fromComp.layer} (${fromComp.folder}) may not import layer ${toComp.layer} (${toComp.folder}); allowed: ${allowText}`,
            guidance: `move the shared code down to a layer ${fromComp.layer} may import (${allowText}) or invert the call`,
          });
        }
      }

      // 3. Exposed surface check.
      const exposed = exposedByFolder.get(toComp.folder);
      if (exposed !== undefined && !exposed.has(toFile)) {
        push({
          kind: "surface",
          key: findingKey("surface", file, toFile),
          fromFile: file,
          toFile,
          fromComponent: fromComp.folder,
          toComponent: toComp.folder,
          detail: `${toFile} is internal to ${toComp.folder} (exposes: ${(toComp.exposes ?? []).join(", ")})`,
          guidance: `import through ${toComp.folder}'s exposed surface (${(toComp.exposes ?? []).join(", ")}) or promote the shared symbol to a lower layer`,
        });
      }
    }
  }

  return findings;
}

/**
 * Check a set of incoming or freshly written files against component boundaries,
 * dispatching through any configured Boundaries plugin (`provides: { boundaries: true }`
 * or `extends: "boundaries"`) when present.
 */
export function checkBoundaryWrites(rootGiven: string, writes: readonly WriteInput[], cacheGiven?: BoundaryCache): BoundaryFinding[] {
  const root = resolve(rootGiven);
  const provider = customBoundariesProvider(root);
  return provider?.checkWrites === undefined ? checkBoundaryWritesCore(root, writes, cacheGiven) : provider.checkWrites(root, writes, cacheGiven);
}

/** Maximum write-time boundary findings printed in one hook turn, keeping hook context bounded. */
export const WRITE_BOUNDARY_LIMIT = 6;

/** Format write-time boundary findings for hook additionalContext or stop review. */
export function formatWriteBoundaryFindings(findings: readonly BoundaryFinding[], prefix = "Boundary"): string {
  if (findings.length === 0) return "";
  const shown = findings
    .slice(0, WRITE_BOUNDARY_LIMIT)
    .map((f) => `${prefix} (${f.kind}): ${f.fromFile} -> ${f.toFile} — ${f.detail}. ${f.guidance}.`);
  if (findings.length > WRITE_BOUNDARY_LIMIT) {
    shown.push(`${prefix}: and ${findings.length - WRITE_BOUNDARY_LIMIT} more (run \`boundaries\` for the full list, or \`boundaries baseline\` on a legacy codebase).`);
  }
  return shown.join("\n");
}

/**
 * Language-agnostic breaking export check: returns true when `afterText` removes
 * or renames an exported top-level declaration present in `existing` (via each
 * language plugin's parser `declarationsOf`), or drops a named re-exported symbol
 * from a pure re-export barrel (via `importsOf`, e.g. `index.ts`, `__init__.py`).
 */
export function hasBreakingExportEdit(
  rootGiven: string,
  file: string,
  existing: string,
  afterText: string,
  language: string,
): boolean {
  const beforeDecls = declarationsOf(existing, language).filter((d) => d.exported);
  const afterDecls = new Set(declarationsOf(afterText, language).filter((d) => d.exported).map((d) => d.name));
  if (beforeDecls.some((d) => !afterDecls.has(d.name))) return true;
  if (beforeDecls.length === 0) {
    const root = resolve(rootGiven);
    const beforeImports = importsOf(root, file, existing, language).filter((i) => i.name !== undefined);
    if (beforeImports.length > 0) {
      const afterImports = new Set(importsOf(root, file, afterText, language).map((i) => `${i.name ?? "*"} ${i.module}`));
      if (beforeImports.some((i) => !afterImports.has(`${i.name} ${i.module}`))) return true;
    }
  }
  return false;
}

/** Whether a cached hub is a clean exposed or bottom-layer facade (not in a component cycle). */
export function isCleanFacadeHub(hub: CachedHub): boolean {
  return !hub.inCycle && (hub.isExposed === true || hub.isBottomLayer === true);
}

/**
 * Pre-edit hub context check: when an edit targets a high-fan-in hub file
 * and the session has read neither its component spec nor any external caller,
 * return an advisory nudge.
 * Clean exposed/bottom-layer facades stay silent on routine additive/body edits
 * and only nudge when `breakingExportFiles` flags an export removal or rename;
 * cyclic hubs and non-exposed non-bottom hubs always nudge if unread.
 */
export function checkHubContextBeforeWrite(
  files: readonly string[],
  readFiles: ReadonlySet<string>,
  cache: BoundaryCache | undefined,
  alreadyNudged?: ReadonlySet<string>,
  breakingExportFiles?: ReadonlySet<string>,
): HubContextNudge[] {
  if (cache?.hubs === undefined) return [];
  const out: HubContextNudge[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file) || alreadyNudged?.has(file) === true) continue;
    const hub = cache.hubs[file];
    if (hub === undefined) continue;
    const breakingExport = breakingExportFiles?.has(file) === true;
    if (isCleanFacadeHub(hub) && !breakingExport) continue;
    const specRead = hub.specFile !== undefined && readFiles.has(hub.specFile);
    const callerRead =
      hub.callerFiles.some((f) => readFiles.has(f)) ||
      [...readFiles].some((rf) => {
        if (rf === file || rf === hub.specFile) return false;
        const comp = owningComponent(cache.components, rf);
        return comp !== undefined && comp.folder !== hub.component && hub.callers.includes(comp.folder);
      });
    if (specRead || callerRead) continue;
    seen.add(file);
    out.push({
      file,
      component: hub.component,
      ...(hub.specFile === undefined ? {} : { specFile: hub.specFile }),
      callers: hub.callers,
      callerFiles: hub.callerFiles,
      externalFiles: hub.externalFiles,
      inCycle: hub.inCycle,
      ...(breakingExport ? { breakingExport: true } : {}),
    });
  }
  return out;
}

/** Format pre-edit hub context nudges for PreToolUse additionalContext. */
export function formatHubContextNudges(nudges: readonly HubContextNudge[]): string {
  if (nudges.length === 0) return "";
  return nudges
    .slice(0, 3)
    .map((n) => {
      const sample = n.callerFiles.slice(0, 3).join(", ");
      const readTargets = [n.specFile, sample === "" ? undefined : `a caller (${sample})`].filter((x): x is string => x !== undefined).join(" or ");
      const cycleNote = n.inCycle ? ", in a component cycle" : "";
      const lead = n.breakingExport === true ? `removes or renames an exported symbol and is imported by` : `is imported by`;
      return `Hub context (advisory): ${n.file} ${lead} ${n.callers.length} component${n.callers.length === 1 ? "" : "s"} (${n.externalFiles} external file${n.externalFiles === 1 ? "" : "s"}${cycleNote}). This session has not read ${readTargets || "its callers"} yet — consider reading before editing to avoid unintended coupling.`;
    })
    .join("\n");
}

function hubNudgePath(root: string, session: string): string {
  const safe = session.replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(root, HUB_NUDGE_DIR, `${safe}.json`);
}

function loadHubNudged(root: string, session: string): Set<string> {
  try {
    const raw = JSON.parse(readFileSync(hubNudgePath(root, session), "utf8")) as unknown;
    return Array.isArray(raw) ? new Set(raw.filter((x): x is string => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function runHubContextForSession(
  rootGiven: string,
  session: string | undefined,
  files: readonly string[],
  readFiles: ReadonlySet<string>,
  cacheGiven: BoundaryCache | undefined,
  breakingExportFiles: ReadonlySet<string> | undefined,
  allowCustomProvider: boolean,
): { text: string; commit: () => void } {
  if (session === undefined || files.length === 0) return { text: "", commit: () => {} };
  const root = resolve(rootGiven);
  const cache = cacheGiven ?? loadBoundaryCache(root);
  const provider = allowCustomProvider ? customBoundariesProvider(root) : undefined;
  if (provider?.checkHubContext === undefined && cache?.hubs === undefined) return { text: "", commit: () => {} };
  const prior = loadHubNudged(root, session);
  const nudges =
    provider?.checkHubContext === undefined
      ? checkHubContextBeforeWrite(files, readFiles, cache, prior, breakingExportFiles)
      : provider.checkHubContext({
          root,
          files,
          readFiles,
          cache,
          alreadyNudged: prior,
          ...(breakingExportFiles === undefined ? {} : { breakingExportFiles }),
        });
  if (nudges.length === 0) return { text: "", commit: () => {} };
  const text = formatHubContextNudges(nudges);
  const commit = (): void => {
    try {
      const next = new Set(prior);
      for (const n of nudges) next.add(n.file);
      mkdirSync(join(root, HUB_NUDGE_DIR), { recursive: true });
      writeAtomically(hubNudgePath(root, session), JSON.stringify([...next].sort()));
    } catch {
      // Transient cache write failure never blocks a tool use.
    }
  };
  return { text, commit };
}

/** Core-only variant of `hubContextForSession` that never dispatches to a custom Boundaries plugin (safe on the main hook thread). */
export function hubContextForSessionCore(
  rootGiven: string,
  session: string | undefined,
  files: readonly string[],
  readFiles: ReadonlySet<string>,
  cacheGiven?: BoundaryCache,
  breakingExportFiles?: ReadonlySet<string>,
): { text: string; commit: () => void } {
  return runHubContextForSession(rootGiven, session, files, readFiles, cacheGiven, breakingExportFiles, false);
}

/**
 * Evaluate pre-edit hub context nudges for a session, deduplicated once per
 * `(session, file)`. The returned `commit()` persists the nudged files only
 * after the hook delivers the context.
 */
export function hubContextForSession(
  rootGiven: string,
  session: string | undefined,
  files: readonly string[],
  readFiles: ReadonlySet<string>,
  cacheGiven?: BoundaryCache,
  breakingExportFiles?: ReadonlySet<string>,
): { text: string; commit: () => void } {
  return runHubContextForSession(rootGiven, session, files, readFiles, cacheGiven, breakingExportFiles, true);
}

/** The bundled default BoundariesProvider: what `plugins/boundaries/` delegates to and `extends: "boundaries"` wraps. */
export const defaultBoundariesProvider: BoundariesProvider = {
  analyze: (root, options) => analyzeBoundariesCore(root, options as AnalyzeBoundariesOptions | undefined),
  checkWrites: (root, writes, cache) => checkBoundaryWritesCore(root, writes, cache),
  checkHubContext: (input) =>
    checkHubContextBeforeWrite(input.files, input.readFiles, input.cache, input.alreadyNudged, input.breakingExportFiles),
  computeDelta: (root, base, changedFiles, options) =>
    computeBoundaryDeltaCore(root, base, changedFiles, options as BoundaryDeltaOptions | undefined),
};

/** Memoized BoundariesProvider chains per root, invalidated automatically when `pluginRegistrationEpoch(root)` advances. */
const CACHED_PROVIDERS = new Map<string, { epoch: number; provider: BoundariesProvider | undefined }>();

/** Resolve the active custom BoundariesProvider chain for `root` (memoized per registration epoch), or undefined when none is configured. */
function customBoundariesProvider(rootGiven: string): BoundariesProvider | undefined {
  const root = resolve(rootGiven);
  const epoch = pluginRegistrationEpoch(root);
  const cached = CACHED_PROVIDERS.get(root);
  if (cached !== undefined && cached.epoch === epoch) return cached.provider;
  const swap = boundariesSwapPlugin(root);
  const extenders = boundariesExtenderPlugins(root);
  if (swap === undefined && extenders.length === 0) {
    CACHED_PROVIDERS.set(root, { epoch, provider: undefined });
    return undefined;
  }
  let provider: BoundariesProvider = defaultBoundariesProvider;
  const chain: { plugin: LoadedPlugin; role: "provides" | "extends" }[] = [
    ...(swap === undefined ? [] : [{ plugin: swap, role: "provides" as const }]),
    ...extenders.map((plugin) => ({ plugin, role: "extends" as const })),
  ];
  for (const { plugin, role } of chain) {
    const built = invokePluginSync(plugin, (mod) => {
      if (typeof mod.boundaries !== "function") {
        throw new Error(`plugin ${plugin.name} ${role} boundaries but its module exports no boundaries factory`);
      }
      return mod.boundaries({ root, base: provider });
    });
    if (!built.ok) throw new Error(built.reason);
    provider = built.value;
  }
  CACHED_PROVIDERS.set(root, { epoch, provider });
  return provider;
}

function readFileAtRev(root: string, rev: string, file: string): string | null {
  try {
    return execFileSync("git", ["show", `${rev}:./${file}`], {
      cwd: root,
      encoding: "utf8",
      env: gitEnvironment(),
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function resolveCommit(root: string, rev: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], {
      cwd: root,
      encoding: "utf8",
      env: gitEnvironment(),
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out === "" ? undefined : out;
  } catch {
    return undefined;
  }
}

function changedSinceRev(root: string, rev: string): string[] | undefined {
  try {
    const diff = execFileSync("git", ["diff", "--name-only", "--relative", rev], {
      cwd: root,
      encoding: "utf8",
      env: gitEnvironment(),
      stdio: ["ignore", "pipe", "ignore"],
    });
    const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      env: gitEnvironment(),
      stdio: ["ignore", "pipe", "ignore"],
    });
    return [...new Set(`${diff}\n${untracked}`.split(/\r?\n/).map((s) => s.trim()).filter((s) => s !== ""))].sort();
  } catch {
    return undefined;
  }
}

/** Map renamed/moved new relative paths -> previous relative paths at `rev` via `git diff --name-status -M -z`. */
function renamesSinceRev(root: string, rev: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const raw = execFileSync("git", ["diff", "--name-status", "-M", "-z", "--relative", rev], {
      cwd: root,
      encoding: "utf8",
      env: gitEnvironment(),
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 8 * 1024 * 1024,
    });
    const tokens = raw.split("\0");
    let i = 0;
    while (i < tokens.length) {
      const status = tokens[i++];
      if (!status) continue;
      if (status.startsWith("R") || status.startsWith("C")) {
        const oldPath = tokens[i++];
        const newPath = tokens[i++];
        if (status.startsWith("R") && oldPath && newPath) out.set(newPath, oldPath);
      } else {
        i++;
      }
    }
  } catch {
    // Best-effort rename tracking; falls back to direct path comparison.
  }
  return out;
}

/**
 * Core component boundary delta between `base` and the current working tree
 * by reading only `changedFiles` at `base` via `git show <base>:./<file>` and
 * reusing unchanged files on disk — zero worktrees, fast even on large monorepos.
 */
export function computeBoundaryDeltaCore(
  rootGiven: string,
  base: string,
  changedFiles: readonly string[],
  options: BoundaryDeltaOptions = {},
): BoundaryDelta | undefined {
  const root = resolve(rootGiven);
  const resolvedBase = resolveCommit(root, base);
  if (resolvedBase === undefined) return undefined;
  const baseOpts: AnalyzeBoundariesOptions = {
    model: options.model,
    ...(options.raw === undefined ? {} : { raw: options.raw }),
    writeCache: false,
  };
  const headReport = options.headReport ?? analyzeBoundaries(root, baseOpts);
  const renames = renamesSinceRev(root, resolvedBase);

  const overrides = new Map<string, string | null>();
  for (const file of changedFiles) {
    if (file.startsWith(".coherence/") || file.endsWith(".spec.md")) continue;
    overrides.set(file, readFileAtRev(root, resolvedBase, file));
  }
  const health = computeFileHealthDelta(root, changedFiles, overrides, {
    renames,
    readBaseFile: (oldPath) => readFileAtRev(root, resolvedBase, oldPath),
  });

  if (headReport.components.length < 2) {
    if (health.fileBloat.length === 0 && health.moduleStateGrowth.length === 0) return undefined;
    return {
      base: resolvedBase,
      findings: { before: 0, after: 0 },
      cycles: { before: 0, after: 0 },
      gravityWells: { before: 0, after: 0 },
      ...(health.fileBloat.length === 0 ? {} : { fileBloat: health.fileBloat }),
      ...(health.moduleStateGrowth.length === 0 ? {} : { moduleStateGrowth: health.moduleStateGrowth }),
    };
  }

  const baseReport =
    overrides.size === 0
      ? headReport
      : analyzeBoundaries(root, { ...baseOpts, fileOverrides: overrides });

  const importedLayers = new Set<string>(headReport.layers.flatMap((l) => l.allows));
  const topLayerNames = new Set<string>(
    headReport.layers.filter((l) => l.allows.length > 0 && !importedLayers.has(l.name)).map((l) => l.name),
  );
  const isTopComposer = (file: string): boolean => {
    const comp = owningComponent(headReport.components, file);
    if (comp === undefined) return false;
    if (comp.folder === ".") return true;
    return comp.layer !== undefined && topLayerNames.has(comp.layer);
  };

  let maxFanOutIncrease: { file: string; before: number; after: number } | undefined;
  if (headReport.fileFanOut !== undefined) {
    for (const file of changedFiles) {
      if (isTopComposer(file)) continue;
      const after = headReport.fileFanOut[file] ?? 0;
      const before = baseReport.fileFanOut?.[file] ?? 0;
      const diff = after - before;
      if (diff <= 0 || after < GRAVITY_WELL_FAN_IN) continue;
      const prevDiff = maxFanOutIncrease === undefined ? -1 : maxFanOutIncrease.after - maxFanOutIncrease.before;
      if (
        maxFanOutIncrease === undefined ||
        diff > prevDiff ||
        (diff === prevDiff && after > maxFanOutIncrease.after) ||
        (diff === prevDiff && after === maxFanOutIncrease.after && file < maxFanOutIncrease.file)
      ) {
        maxFanOutIncrease = { file, before, after };
      }
    }
  }
  return {
    base: resolvedBase,
    findings: { before: baseReport.unbaselined, after: headReport.unbaselined },
    cycles: { before: baseReport.cycles.length, after: headReport.cycles.length },
    gravityWells: { before: baseReport.gravityWells.length, after: headReport.gravityWells.length },
    ...(maxFanOutIncrease === undefined ? {} : { maxFanOutIncrease }),
    ...(health.fileBloat.length === 0 ? {} : { fileBloat: health.fileBloat }),
    ...(health.moduleStateGrowth.length === 0 ? {} : { moduleStateGrowth: health.moduleStateGrowth }),
  };
}

/**
 * Compute component boundary delta between `base` and the current working tree,
 * dispatching through any configured Boundaries plugin (`provides: { boundaries: true }`
 * or `extends: "boundaries"`) when present.
 */
export function computeBoundaryDelta(
  rootGiven: string,
  base: string,
  changedFiles: readonly string[],
  options: BoundaryDeltaOptions = {},
): BoundaryDelta | undefined {
  const root = resolve(rootGiven);
  readEnforcementConfig(root);
  const provider = customBoundariesProvider(root);
  if (provider?.computeDelta === undefined) {
    return computeBoundaryDeltaCore(root, base, changedFiles, options);
  }
  const custom = provider.computeDelta(root, base, changedFiles, options);
  if (custom === undefined) return undefined;
  if (custom.fileBloat !== undefined && custom.moduleStateGrowth !== undefined) return custom;
  const resolvedBase = resolveCommit(root, base);
  if (resolvedBase === undefined) return custom;
  const overrides = new Map<string, string | null>();
  for (const file of changedFiles) {
    if (file.startsWith(".coherence/") || file.endsWith(".spec.md")) continue;
    overrides.set(file, readFileAtRev(root, resolvedBase, file));
  }
  const health = computeFileHealthDelta(root, changedFiles, overrides, {
    renames: renamesSinceRev(root, resolvedBase),
    readBaseFile: (oldPath) => readFileAtRev(root, resolvedBase, oldPath),
  });
  return {
    ...custom,
    ...(custom.fileBloat !== undefined ? {} : health.fileBloat.length === 0 ? {} : { fileBloat: health.fileBloat }),
    ...(custom.moduleStateGrowth !== undefined
      ? {}
      : health.moduleStateGrowth.length === 0
        ? {}
        : { moduleStateGrowth: health.moduleStateGrowth }),
  };
}

function signedDelta(d: MetricDelta): string {
  const diff = d.after - d.before;
  if (diff === 0) return `${d.after} (unchanged)`;
  return `${d.before} -> ${d.after} (${diff > 0 ? `+${diff}` : String(diff)})`;
}

export function formatBoundaryDelta(delta: BoundaryDelta): string {
  const parts = [
    `findings ${signedDelta(delta.findings)}`,
    `cycles ${signedDelta(delta.cycles)}`,
    `gravity wells ${signedDelta(delta.gravityWells)}`,
  ];
  if (delta.maxFanOutIncrease !== undefined) {
    const f = delta.maxFanOutIncrease;
    parts.push(`fan-out increase: ${f.file} (${f.before} -> ${f.after} components, +${f.after - f.before})`);
  }
  if (delta.fileBloat !== undefined && delta.fileBloat.length > 0) {
    const b = delta.fileBloat[0]!;
    const more = delta.fileBloat.length > 1 ? ` (+${delta.fileBloat.length - 1} more)` : "";
    parts.push(`file bloat: ${b.file} (${b.beforeLines} -> ${b.afterLines} lines, +${b.afterLines - b.beforeLines})${more}`);
  }
  if (delta.moduleStateGrowth !== undefined && delta.moduleStateGrowth.length > 0) {
    const s = delta.moduleStateGrowth[0]!;
    const more = delta.moduleStateGrowth.length > 1 ? ` (+${delta.moduleStateGrowth.length - 1} more)` : "";
    parts.push(`module state: ${s.file} (${s.beforeStores} -> ${s.afterStores} mutable stores: ${s.addedNames.slice(0, 3).join(", ")})${more}`);
  }
  return `delta vs ${delta.base.slice(0, 7)}: ${parts.join(" | ")}`;
}

/* ----------------------------------------------------- Formatting & CLI */

const SHOWN = 12;

export function formatBoundaries(report: BoundaryReport): string {
  const lines: string[] = [];
  const active = report.findings.filter((f) => !f.baselined);
  const byKind = (kind: BoundaryFindingKind) => active.filter((f) => f.kind === kind);

  lines.push(
    `boundaries: ${active.length} unbaselined finding${active.length === 1 ? "" : "s"} (${byKind("cycle").length} cycle, ${byKind("layer").length} layer, ${byKind("surface").length} surface)` +
      (report.baseline === undefined ? "" : `; ${report.baseline.baselined} baselined (${report.baseline.id})${report.baseline.gone ? `, ${report.baseline.gone} fixed since baseline — run \`boundaries baseline\` to shrink it` : ""}`),
  );

  if (report.cycles.length > 0) {
    lines.push(`component cycles: ${report.cycles.length}`);
    for (const c of report.cycles) {
      lines.push(`  {${c.components.join(", ")}} (${c.pairs.length} directed component pair${c.pairs.length === 1 ? "" : "s"})`);
    }
  }

  for (const f of active.slice(0, SHOWN)) {
    lines.push(`  PROBLEM [${f.kind}] ${f.fromFile} -> ${f.toFile}: ${f.detail}`);
    lines.push(`    ${f.guidance}`);
  }
  if (active.length > SHOWN) lines.push(`  and ${active.length - SHOWN} more unbaselined findings`);

  if (report.gravityWells.length > 0) {
    lines.push(`gravity wells (non-exposed files imported by ${GRAVITY_WELL_FAN_IN}+ other components; consider promoting downward or exposing): ${report.gravityWells.length}`);
    for (const w of report.gravityWells.slice(0, SHOWN)) {
      lines.push(`  ${w.file} (in ${w.component}${w.layer ? `, layer ${w.layer}` : ""}): ${w.callers.length} components (${w.callers.slice(0, 6).join(", ")}${w.callers.length > 6 ? `, +${w.callers.length - 6}` : ""})${w.inCycle ? " [in cycle]" : ""}`);
    }
    if (report.gravityWells.length > SHOWN) lines.push(`  and ${report.gravityWells.length - SHOWN} more`);
  }

  if (report.splitClusters.length > 0) {
    lines.push(`split clusters (components with ${SPLIT_MIN_FILES}+ files holding weakly-connected sub-components): ${report.splitClusters.length}`);
    for (const s of report.splitClusters) {
      const sample = s.clusters.map((c) => `${c.count} (${c.files.slice(0, 3).map((f) => f.slice(s.component === "." ? 0 : s.component.length + 1)).join(", ")})`).join("; ");
      lines.push(`  ${s.component}: ${s.files} files, Q=${s.modularity.toFixed(2)}, ${s.clusters.length} clusters — ${sample}`);
    }
  }

  return lines.join("\n");
}

export const BOUNDARIES_USAGE = [
  "  boundaries [--check] [--json] [--raw]       check component cycles, declared layers, exposed surfaces, gravity wells, and split clusters (--raw ignores the baseline); exits 1 on unbaselined findings",
  "  boundaries baseline --session <id> --agent <name> [--because <reason>]   record or shrink the verified baseline (.coherence/journal/boundaries-baseline.json) so only new boundary findings fail",
].join("\n");

export function boundariesCommand(argv: string[], io: Io): number {
  if (argv[0] === "baseline") {
    let parsed;
    try {
      parsed = parseFlags(argv.slice(1), { session: "one", agent: "one", because: "one", work: "one", cite: "many" });
    } catch (error) {
      if (error instanceof JournalError) {
        io.err(`boundaries baseline: ${error.message}\n${BOUNDARIES_USAGE}`);
        return 64;
      }
      throw error;
    }
    const session = parsed.one.get("session");
    const agent = parsed.one.get("agent");
    if (!session || !agent) {
      io.err(`boundaries baseline: --session and --agent are required\n${BOUNDARIES_USAGE}`);
      return 64;
    }
    const report = analyzeBoundaries(io.cwd, { raw: true });
    const work = parsed.one.get("work");
    const cite = parsed.many.get("cite");
    io.out(
      recordBoundaryBaseline(
        io.cwd,
        report,
        { session, agent, ...(work === undefined ? {} : { work }), ...(cite === undefined ? {} : { cite }) },
        parsed.one.get("because"),
      ),
    );
    return 0;
  }

  let json = false;
  let check = false;
  let raw = false;
  let base: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") json = true;
    else if (arg === "--check") check = true;
    else if (arg === "--raw") raw = true;
    else if (arg === "--base") {
      base = argv[++i];
      if (base === undefined || base === "") {
        io.err(`boundaries: --base needs a revision\n${BOUNDARIES_USAGE}`);
        return 64;
      }
    } else if (arg.startsWith("--base=")) {
      base = arg.slice("--base=".length);
      if (base === "") {
        io.err(`boundaries: --base needs a revision\n${BOUNDARIES_USAGE}`);
        return 64;
      }
    } else {
      io.err(`boundaries: unknown argument ${arg}\n${BOUNDARIES_USAGE}`);
      return 64;
    }
  }
  if (json && check) {
    io.err("boundaries: --json or --check, not both");
    return 64;
  }
  const realRoot = (() => {
    try {
      return realpathSync(io.cwd);
    } catch {
      return resolve(io.cwd);
    }
  })();
  const registry = registryOf(io.cwd);
  if (registry !== undefined && registry.top === realRoot && !registry.leaves.includes(registry.top)) {
    const reports: { project: string; report: BoundaryReport; delta?: BoundaryDelta }[] = [];
    let exit = 0;
    for (const leaf of registry.leaves) {
      const name = relative(registry.top, leaf).split(sep).join("/") || ".";
      const report = analyzeBoundaries(leaf, { raw });
      const changed = base === undefined ? undefined : changedSinceRev(leaf, base);
      const delta = base !== undefined && changed !== undefined ? computeBoundaryDelta(leaf, base, changed, { headReport: report, raw }) : undefined;
      if (report.unbaselined > 0) exit = 1;
      reports.push({ project: name, report, ...(delta === undefined ? {} : { delta }) });
      if (!json) {
        io.out(`project ${name}:`);
        io.out(formatBoundaries(report).replace(/^/gm, "  "));
        if (delta !== undefined) io.out(`  ${formatBoundaryDelta(delta)}`);
      }
    }
    if (json) io.out(JSON.stringify(reports, null, 2));
    return exit;
  }
  const report = analyzeBoundaries(io.cwd, { raw });
  const changed = base === undefined ? undefined : changedSinceRev(io.cwd, base);
  const delta = base !== undefined && changed !== undefined ? computeBoundaryDelta(io.cwd, base, changed, { headReport: report, raw }) : undefined;
  if (json) io.out(JSON.stringify(delta === undefined ? report : { ...report, delta }, null, 2));
  else {
    io.out(formatBoundaries(report));
    if (delta !== undefined) io.out(formatBoundaryDelta(delta));
  }
  return report.unbaselined > 0 ? 1 : 0;
}
