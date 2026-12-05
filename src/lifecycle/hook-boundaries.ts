/**
 * Component boundary hook handlers across session start, tool write, and stop
 * lifecycle events, extracted from `hook.ts`.
 *
 * When a project configures a custom boundaries plugin
 * (`provides: { boundaries: true }` or `extends: "boundaries"`), all hook-time
 * provider calls run inside a preemptible `node:worker_threads` sandbox
 * (`plugin-runner.ts`) with fail-loud, session-deduplicated advisories: even a
 * tight `while (true) {}` loop inside a custom provider is terminated cleanly
 * and cannot hang hooks. Built-in projects pay zero worker overhead.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { CONFIG_FILE, execFile, readProjectText, real as realSpelling, within } from "../core/index.ts";
import type { BoundaryCache, BoundaryReport } from "../core/pure.ts";
import { filesRead } from "../economy/trace.ts";
import type { Unable } from "../journal/record.ts";
import { customEnginePluginNames, hasCustomBoundariesPlugin, languageOfFile } from "../plugins/languages.ts";
import { startParsers } from "../plugins/syntax-trees.ts";
import { readEnforcementConfig } from "../records/index.ts";
import { loadSpecModel, type SpecModel } from "../spec/model.ts";
import { applyWrittenEdit, writtenEditSpecs, writtenNames, writtenTexts, type ToolEvent } from "./host-tools.ts";
import {
  boundedPluginTimeoutMs,
  dedupePluginWarnings,
  isPluginBenched,
  recordPluginSuccess,
  recordPluginTimeout,
  type PluginWarning,
} from "./plugin-hooks.ts";
import {
  activeWorkerPlugins,
  boundedColdBoundaryTimeoutMs,
  callPluginWorker,
  runWorkerCommitSync,
} from "./plugin-runner.ts";

const run = promisify(execFile);
const GIT_LISTING_LIMIT = 64 * 1024 * 1024;
const BOUNDARIES_WORKER_SCOPE = "boundaries";

export interface BoundaryHookBudget {
  deadlineAt?: number | undefined;
  perCapMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

/** Leave a small margin inside an explicit outer contributor cap so the worker timeout fires first with the plugin's name. */
function innerWorkerCap(perCapMs?: number): number | undefined {
  if (perCapMs === undefined || perCapMs <= 0) return undefined;
  return Math.max(1, perCapMs - 25);
}

function isParsersNotStarted(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "COHERENCE_PARSERS_NOT_STARTED";
}

function excusedBy(walls: readonly Unable[], keys: readonly string[]): Unable | undefined {
  const wanted = keys.map((k) => k.toLowerCase()).filter((k) => k !== "");
  return walls.find((wall) => {
    const text = `${wall.what}\n${wall.because}`.toLowerCase();
    return wanted.some((k) => text.includes(k));
  });
}

const ADVISORY = (wall: Unable): string => `advisory: recorded unable ${wall.id} (${wall.what})`;

function writtenTargetPaths(input: ToolEvent & { cwd?: string }, host: string): string[] {
  const { named, shell } = writtenNames(input);
  const ran = typeof input.cwd === "string" && isAbsolute(input.cwd) ? input.cwd : host;
  return [...new Set([...named.map((path) => resolve(host, path)), ...shell.map((path) => resolve(ran, path))])];
}

function customBoundariesLabel(root: string): string {
  const names = customEnginePluginNames("boundaries", root);
  return names.length > 0 ? names.join(", ") : "boundaries";
}

/** Active code languages for write-time boundary filtering: prefers the hook cache, falling back to project config when a custom provider runs on a cold cache. */
function boundaryLanguagesFor(root: string, cache: BoundaryCache | undefined): readonly string[] | undefined {
  if (cache !== undefined && cache.languages.length > 0) return cache.languages;
  try {
    const langs = readEnforcementConfig(root).languages;
    return langs.length > 0 ? langs : undefined;
  } catch {
    return undefined;
  }
}

/** Single built-in hook-time chokepoint for write-time boundary checks: ensures tree-sitter parsers are started before calling `checkBoundaryWritesCore`. */
async function checkBuiltInBoundariesWithParsers(
  root: string,
  writes: readonly { file: string; text: string; existing?: string }[],
  cache: BoundaryCache | undefined,
): Promise<string> {
  await startParsers();
  const { checkBoundaryWritesCore, formatWriteBoundaryFindings } = await import("../economy/boundaries.ts");
  return formatWriteBoundaryFindings(checkBoundaryWritesCore(root, writes, cache));
}

/** Write-time boundary steering before a write lands: checks incoming imports against the cached snapshot without scanning the tree, and nudges unread high-fan-in hubs once per session. */
export async function boundaryBeforeWrite(
  root: string,
  input: ToolEvent & { cwd?: string },
  host: string,
  session?: string,
  budget?: BoundaryHookBudget,
): Promise<{ text: string; commit: () => void }> {
  const raw = writtenTexts(input);
  const targetNames = raw.length > 0 ? raw.map((r) => r.name) : writtenTargetPaths(input, host);
  if (targetNames.length === 0) return { text: "", commit: () => {} };
  const hasCustomProvider = hasCustomBoundariesPlugin(root);
  const label = hasCustomProvider ? customBoundariesLabel(root) : "";
  try {
    const { hasBreakingExportEdit, hubContextForSessionCore, isCleanFacadeHub, loadBoundaryCache } = await import("../economy/boundaries.ts");
    const cache = loadBoundaryCache(root);
    if (!hasCustomProvider && (cache === undefined || cache.components.length < 2)) return { text: "", commit: () => {} };
    const projectTargets = [
      ...new Set(
        targetNames.flatMap((name) => {
          const absolute = resolve(host, name);
          if (!within(root, absolute)) return [];
          return [relative(realSpelling(root), realSpelling(absolute)).split(sep).join("/")];
        }),
      ),
    ];
    const writes = raw.flatMap(({ name, text }) => {
      const absolute = resolve(host, name);
      if (!within(root, absolute)) return [];
      const file = relative(realSpelling(root), realSpelling(absolute)).split(sep).join("/");
      let existing: string | undefined;
      try {
        existing = readFileSync(absolute, "utf8");
      } catch {
        existing = undefined;
      }
      return [{ file, text, ...(existing === undefined ? {} : { existing }) }];
    });
    const existingByFile = new Map(writes.flatMap((w) => (w.existing === undefined ? [] : [[w.file, w.existing] as const])));
    const activeLanguages = boundaryLanguagesFor(root, cache);
    const codeWrites = activeLanguages === undefined ? [] : writes.filter((w) => languageOfFile(w.file, activeLanguages) !== undefined);
    const needsBoundaryCheck = codeWrites.length > 0;
    const cleanFacadeTargets =
      session === undefined || cache?.hubs === undefined
        ? []
        : projectTargets.filter((file) => {
            const hub = cache.hubs![file];
            return hub !== undefined && isCleanFacadeHub(hub) && languageOfFile(file, cache.languages) !== undefined;
          });
    const breakingExportFiles = new Set<string>();
    if (cache !== undefined && cleanFacadeTargets.length > 0) {
      await startParsers();
      const specsByFile = new Map<string, ReturnType<typeof writtenEditSpecs>[number]>();
      for (const spec of writtenEditSpecs(input)) {
        const absolute = resolve(host, spec.name);
        if (!within(root, absolute)) continue;
        const file = relative(realSpelling(root), realSpelling(absolute)).split(sep).join("/");
        specsByFile.set(file, spec);
      }
      for (const file of cleanFacadeTargets) {
        const spec = specsByFile.get(file);
        const lang = languageOfFile(file, cache.languages);
        if (spec === undefined || lang === undefined) continue;
        const existing =
          existingByFile.get(file) ??
          (() => {
            try {
              return readFileSync(resolve(root, file), "utf8");
            } catch {
              return undefined;
            }
          })();
        if (existing === undefined) continue;
        const projected = applyWrittenEdit(existing, spec);
        if (projected !== undefined) {
          if (hasBreakingExportEdit(root, file, existing, projected, lang)) breakingExportFiles.add(file);
        } else if (spec.replacements !== undefined && spec.replacements.length > 0) {
          const oldCombined = spec.replacements.map((r) => r.oldText).join("\n");
          const newCombined = spec.replacements.map((r) => r.newText).join("\n");
          if (hasBreakingExportEdit(root, file, oldCombined, newCombined, lang)) breakingExportFiles.add(file);
        }
      }
    }

    if (hasCustomProvider) {
      const benchKey = `boundaries:${label}:tool`;
      if (isPluginBenched(root, session, benchKey)) return { text: "", commit: () => {} };
      const readFiles = session === undefined ? [] : [...filesRead(root, session)];
      // Warm cached checks are bounded to 3 s; cold-cache fallback scans get the cold-scan budget (15 s) so large repos finish cleanly while infinite loops are still terminated.
      const innerCap = innerWorkerCap(budget?.perCapMs);
      const timeoutMs =
        cache !== undefined
          ? boundedPluginTimeoutMs(budget?.deadlineAt, innerCap)
          : boundedColdBoundaryTimeoutMs(budget?.deadlineAt, innerCap);
      const res = await callPluginWorker<{ boundaryText: string; hubText: string; hubCommitId?: string }>({
        root,
        scope: BOUNDARIES_WORKER_SCOPE,
        pluginName: label,
        timeoutMs,
        signal: budget?.signal,
        payload: {
          op: "boundariesBeforeWrite",
          root,
          plugins: activeWorkerPlugins(root),
          session,
          projectTargets,
          readFiles,
          breakingExportFiles: [...breakingExportFiles],
          codeWrites,
          cache,
        },
      });
      if (!res.ok) {
        const warnings: PluginWarning[] = [
          {
            key: `boundaries:${res.plugin}:PreToolUse:${res.timedOut === true ? "timeout" : "error"}`,
            message: `Boundaries plugin "${res.plugin}" failed: ${res.reason}`,
          },
        ];
        if (res.timedOut === true) {
          const { count, justBenched } = recordPluginTimeout(root, session, benchKey);
          if (justBenched) {
            warnings.push({
              key: `boundaries:${res.plugin}:tool:benched`,
              message: `Boundaries plugin "${res.plugin}" timed out ${count} times in a row and has been benched on tool hooks for the rest of this session.`,
            });
          }
        }
        const warned = dedupePluginWarnings(root, "PreToolUse", session, warnings);
        return { text: warned.text, commit: warned.commit };
      }
      recordPluginSuccess(root, session, benchKey);
      const text = [res.value.boundaryText, res.value.hubText].filter((s) => s !== "").join("\n");
      const commit = (): void => {
        runWorkerCommitSync(root, BOUNDARIES_WORKER_SCOPE, res.value.hubCommitId);
      };
      return { text, commit };
    }

    const hub =
      session === undefined
        ? { text: "", commit: () => {} }
        : hubContextForSessionCore(root, session, projectTargets, new Set(filesRead(root, session)), cache, breakingExportFiles);
    const boundaryText = needsBoundaryCheck ? await checkBuiltInBoundariesWithParsers(root, codeWrites, cache) : "";
    const text = [boundaryText, hub.text].filter((s) => s !== "").join("\n");
    return { text, commit: hub.commit };
  } catch (error) {
    if (isParsersNotStarted(error)) throw error;
    if (hasCustomProvider) {
      const reason = error instanceof Error ? error.message : String(error);
      const warned = dedupePluginWarnings(root, "PreToolUse", session, [
        { key: `boundaries:${label}:PreToolUse:error`, message: `Boundaries plugin "${label}" failed: ${reason}` },
      ]);
      return { text: warned.text, commit: warned.commit };
    }
    return { text: "", commit: () => {} };
  }
}

/** Post-write boundary check with commit callback for session-deduplicated custom plugin warnings. */
export async function boundaryAfterWriteWithCommit(
  root: string,
  written: readonly string[],
  session?: string,
  budget?: BoundaryHookBudget,
): Promise<{ text: string; commit: () => void }> {
  if (written.length === 0) return { text: "", commit: () => {} };
  const hasCustomProvider = hasCustomBoundariesPlugin(root);
  const label = hasCustomProvider ? customBoundariesLabel(root) : "";
  try {
    const { invalidateBoundaryCache, loadBoundaryCache } = await import("../economy/boundaries.ts");
    if (written.some((f) => f.endsWith(".spec.md") || f === CONFIG_FILE)) {
      invalidateBoundaryCache(root);
      return { text: "", commit: () => {} };
    }
    const cache = loadBoundaryCache(root);
    if (!hasCustomProvider && (cache === undefined || cache.components.length < 2)) return { text: "", commit: () => {} };
    // Filter to recognized code files before running git show HEAD:<file> or starting parsers.
    const activeLanguages = boundaryLanguagesFor(root, cache);
    const codeWritten = activeLanguages === undefined ? [] : written.filter((file) => languageOfFile(file, activeLanguages) !== undefined);
    if (codeWritten.length === 0) return { text: "", commit: () => {} };
    const skipHead = cache === undefined || cache.baseline.length === 0;
    const writes = (
      await Promise.all(
        codeWritten.map(async (file) => {
          let text: string;
          try {
            text = readFileSync(resolve(root, file), "utf8");
          } catch {
            return undefined;
          }
          let existing: string | undefined;
          if (skipHead) {
            try {
              existing = (await run("git", ["show", `HEAD:${file}`], { cwd: root, maxBuffer: GIT_LISTING_LIMIT })).stdout;
            } catch {
              existing = undefined;
            }
          }
          return { file, text, ...(existing === undefined ? {} : { existing }) };
        }),
      )
    ).filter((w): w is { file: string; text: string; existing?: string } => w !== undefined);
    if (writes.length === 0) return { text: "", commit: () => {} };

    if (hasCustomProvider) {
      const benchKey = `boundaries:${label}:tool`;
      if (isPluginBenched(root, session, benchKey)) return { text: "", commit: () => {} };
      const innerCap = innerWorkerCap(budget?.perCapMs);
      const timeoutMs =
        cache !== undefined
          ? boundedPluginTimeoutMs(budget?.deadlineAt, innerCap)
          : boundedColdBoundaryTimeoutMs(budget?.deadlineAt, innerCap);
      const res = await callPluginWorker<{ text: string }>({
        root,
        scope: BOUNDARIES_WORKER_SCOPE,
        pluginName: label,
        timeoutMs,
        signal: budget?.signal,
        payload: {
          op: "boundariesAfterWrite",
          root,
          plugins: activeWorkerPlugins(root),
          writes,
          cache,
        },
      });
      if (!res.ok) {
        const warnings: PluginWarning[] = [
          {
            key: `boundaries:${res.plugin}:PostToolUse:${res.timedOut === true ? "timeout" : "error"}`,
            message: `Boundaries plugin "${res.plugin}" failed: ${res.reason}`,
          },
        ];
        if (res.timedOut === true) {
          const { count, justBenched } = recordPluginTimeout(root, session, benchKey);
          if (justBenched) {
            warnings.push({
              key: `boundaries:${res.plugin}:tool:benched`,
              message: `Boundaries plugin "${res.plugin}" timed out ${count} times in a row and has been benched on tool hooks for the rest of this session.`,
            });
          }
        }
        const warned = dedupePluginWarnings(root, "PostToolUse", session, warnings);
        return { text: warned.text, commit: warned.commit };
      }
      recordPluginSuccess(root, session, benchKey);
      return { text: res.value.text, commit: () => {} };
    }

    return { text: await checkBuiltInBoundariesWithParsers(root, writes, cache), commit: () => {} };
  } catch (error) {
    if (isParsersNotStarted(error)) throw error;
    if (hasCustomProvider) {
      const reason = error instanceof Error ? error.message : String(error);
      const warned = dedupePluginWarnings(root, "PostToolUse", session, [
        { key: `boundaries:${label}:PostToolUse:error`, message: `Boundaries plugin "${label}" failed: ${reason}` },
      ]);
      return { text: warned.text, commit: warned.commit };
    }
    return { text: "", commit: () => {} };
  }
}

/** Post-write boundary check over the full written files on disk (catches multi-line imports and shell edits); spec/config edits only invalidate the cache. */
export async function boundaryAfterWrite(root: string, written: readonly string[], session?: string): Promise<string> {
  const res = await boundaryAfterWriteWithCommit(root, written, session);
  res.commit();
  return res.text;
}

/** Boundary check at Stop / SubagentStop over changed files; recomputes exact boundaries and refreshes the cache. */
export async function boundaryStopText(
  root: string,
  changed: readonly string[],
  walls: readonly Unable[],
  model?: SpecModel,
  budget?: BoundaryHookBudget,
): Promise<{ text: string; owed: number }> {
  if (model !== undefined && model.components.length < 2) return { text: "", owed: 0 };
  if (changed.length === 0) {
    try {
      const { readBoundaryBaseline } = await import("../economy/boundaries.ts");
      readBoundaryBaseline(root);
      return { text: "", owed: 0 };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { text: `  [error] ${detail}`, owed: 1 };
    }
  }
  try {
    const { analyzeBoundariesCore } = await import("../economy/boundaries.ts");
    const { importsOf } = await import("../economy/source.ts");
    const { languageOfFile: langOf } = await import("../records/index.ts");
    let effectiveModel = model;
    if (effectiveModel === undefined) {
      try {
        effectiveModel = loadSpecModel(root);
      } catch {
        effectiveModel = undefined;
      }
    }
    let report: BoundaryReport;
    if (hasCustomBoundariesPlugin(root)) {
      const label = customBoundariesLabel(root);
      const remaining = budget?.deadlineAt === undefined ? undefined : budget.deadlineAt - Date.now();
      const innerCap = innerWorkerCap(budget?.perCapMs);
      const timeoutMs =
        innerCap !== undefined
          ? remaining === undefined
            ? innerCap
            : Math.min(remaining, innerCap)
          : remaining ?? 45_000;
      const res = await callPluginWorker<BoundaryReport>({
        root,
        scope: BOUNDARIES_WORKER_SCOPE,
        pluginName: label,
        timeoutMs,
        signal: budget?.signal,
        payload: {
          op: "boundariesAnalyze",
          root,
          plugins: activeWorkerPlugins(root),
          writeCache: true,
        },
      });
      if (!res.ok) {
        // Deliberately fail closed (`owed: 1`) when an enforcing custom boundaries provider errors or times out at Stop/SubagentStop
        // so boundary enforcement cannot silently pass on failure (`stop_hook_active` still caps SubagentStop refusals at once).
        return { text: `  [error] Boundaries plugin "${res.plugin}" failed: ${res.reason}`, owed: 1 };
      }
      report = res.value;
    } else {
      report = analyzeBoundariesCore(root, { model: effectiveModel, writeCache: true });
    }
    if (report.components.length < 2) return { text: "", owed: 0 };
    const changedSet = new Set(changed);
    const changedSpecs = changed.filter((f) => f.endsWith(".spec.md"));
    const newSpecComponents = new Set<string>();
    const exposesChangedComponents = new Set<string>();
    const layerChangedComponents = new Set<string>();
    let layersTableChanged = false;
    if (changedSpecs.length > 0 && effectiveModel !== undefined) {
      const { parseSpec } = await import("../spec/grammar.ts");
      const bySpec = new Map(effectiveModel.components.map((c) => [c.specPath, c]));
      for (const specFile of changedSpecs) {
        const comp = bySpec.get(specFile);
        if (comp === undefined) continue;
        let headText: string | undefined;
        try {
          const res = await run("git", ["show", `HEAD:./${specFile}`], { cwd: root, maxBuffer: GIT_LISTING_LIMIT });
          headText = res.stdout;
        } catch {
          headText = undefined;
        }
        if (headText === undefined) {
          // Brand-new component spec (not at HEAD): can introduce new cycles, layer, or surface rules.
          newSpecComponents.add(comp.folder);
          if (effectiveModel.entry !== undefined && comp.folder === effectiveModel.entry && (effectiveModel.layers?.length ?? 0) > 0) {
            layersTableChanged = true;
          }
          continue;
        }
        const nowParsed = parseSpec(readProjectText(join(root, specFile), "spec"), specFile);
        const headParsed = parseSpec(headText, specFile);
        if (JSON.stringify(nowParsed.exposes ?? null) !== JSON.stringify(headParsed.exposes ?? null)) {
          exposesChangedComponents.add(comp.folder);
        }
        if (nowParsed.layer !== headParsed.layer) {
          layerChangedComponents.add(comp.folder);
        }
        if (
          effectiveModel.entry !== undefined &&
          comp.folder === effectiveModel.entry &&
          JSON.stringify(nowParsed.layers ?? null) !== JSON.stringify(headParsed.layers ?? null)
        ) {
          layersTableChanged = true;
        }
      }
    }
    const specTriggers = (f: { kind: string; fromComponent: string; toComponent: string }): boolean => {
      if (newSpecComponents.has(f.fromComponent) || newSpecComponents.has(f.toComponent)) return true;
      if (f.kind === "surface") return exposesChangedComponents.has(f.toComponent);
      if (f.kind === "layer") return layersTableChanged || layerChangedComponents.has(f.fromComponent) || layerChangedComponents.has(f.toComponent);
      return false;
    };
    const active = report.findings.filter((f) => !f.baselined && (changedSet.has(f.fromFile) || specTriggers(f)));
    if (active.length === 0) return { text: "", owed: 0 };

    // When a project has no recorded boundary baseline yet, pre-existing imports already committed at HEAD stay advisory
    // so upgrading never refuses an unrelated edit in a legacy file; newly added violating imports (or imports made
    // illegal by a spec edit to exposes:/layer:/## layers) still refuse.
    const headImportsByFile = new Map<string, Set<string> | undefined>();
    const importedAtHead = async (file: string): Promise<Set<string> | undefined> => {
      if (headImportsByFile.has(file)) return headImportsByFile.get(file);
      const lang = langOf(file, report.languages.read);
      if (lang === undefined) {
        headImportsByFile.set(file, undefined);
        return undefined;
      }
      try {
        const res = await run("git", ["show", `HEAD:./${file}`], { cwd: root, maxBuffer: GIT_LISTING_LIMIT });
        const targets = new Set(importsOf(root, file, res.stdout, lang).map((i) => i.module));
        headImportsByFile.set(file, targets);
        return targets;
      } catch {
        headImportsByFile.set(file, undefined);
        return undefined;
      }
    };

    const lines: string[] = [];
    let owed = 0;
    for (const f of active) {
      const wall = excusedBy(walls, [f.fromFile, f.toFile, f.key]);
      const preExisting = !specTriggers(f) && report.baseline === undefined && (await importedAtHead(f.fromFile))?.has(f.toFile) === true;
      lines.push(`  [${f.kind}] ${f.fromFile} -> ${f.toFile}: ${f.detail}`);
      lines.push(`    ${f.guidance}`);
      if (wall !== undefined) {
        lines.push(`    ${ADVISORY(wall)}`);
      } else if (preExisting) {
        lines.push("    (advisory: pre-existing at HEAD; run `boundaries baseline` to freeze legacy coupling)");
      } else {
        owed += 1;
      }
    }
    return { text: lines.join("\n"), owed };
  } catch (error) {
    if (isParsersNotStarted(error)) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    return { text: `  [error] ${detail}`, owed: 1 };
  }
}

/** Compact orient line describing declared layers/surfaces, or adoption guidance for multi-component repos without them (reads cached summary only). */
export async function boundaryBlock(root: string, model?: SpecModel): Promise<string> {
  let held = model;
  if (held === undefined) {
    try {
      held = loadSpecModel(root);
    } catch {
      return "";
    }
  }
  if (held.components.length < 2) return "";
  try {
    const { boundaryOrientText, loadBoundaryCache } = await import("../economy/boundaries.ts");
    return boundaryOrientText(held, loadBoundaryCache(root));
  } catch {
    return "";
  }
}

/**
 * Seed the boundary hook cache once when absent so turn-1 PreToolUse has
 * boundary steering. Custom boundaries providers run inside the preemptible
 * worker with the cold-scan budget (15 s default, capped by the hook deadline)
 * so large repositories finish without false alarms while infinite loops are
 * terminated cleanly and reported visibly.
 */
export async function seedBoundaryCache(root: string, model?: SpecModel, budget?: BoundaryHookBudget): Promise<string> {
  let held = model;
  if (held === undefined) {
    try {
      held = loadSpecModel(root);
    } catch {
      return "";
    }
  }
  if (held.components.length < 2) return "";
  const hasCustomProvider = hasCustomBoundariesPlugin(root);
  try {
    const { loadBoundaryCache, refreshBoundaryCacheCore } = await import("../economy/boundaries.ts");
    if (loadBoundaryCache(root) !== undefined) return "";
    if (!hasCustomProvider) {
      refreshBoundaryCacheCore(root, held);
      return "";
    }
    const label = customBoundariesLabel(root);
    const timeoutMs = boundedColdBoundaryTimeoutMs(budget?.deadlineAt, innerWorkerCap(budget?.perCapMs));
    const seeded = await callPluginWorker<boolean>({
      root,
      scope: BOUNDARIES_WORKER_SCOPE,
      pluginName: label,
      timeoutMs,
      signal: budget?.signal,
      payload: {
        op: "boundariesSeedCache",
        root,
        plugins: activeWorkerPlugins(root),
      },
    });
    if (!seeded.ok) return `Boundaries plugin "${seeded.plugin}" failed: ${seeded.reason}`;
    return "";
  } catch (error) {
    if (isParsersNotStarted(error)) throw error;
    if (hasCustomProvider) {
      const label = customBoundariesLabel(root);
      return `Boundaries plugin "${label}" failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    // Never fail SessionStart over an advisory cache seed on the built-in path.
    return "";
  }
}
