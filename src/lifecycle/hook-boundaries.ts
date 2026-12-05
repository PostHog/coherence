/**
 * Component boundary hook handlers across session start, tool write, and stop
 * lifecycle events, extracted from `hook.ts`.
 *
 * Custom boundaries providers (`provides: { boundaries: true }` or
 * `extends: "boundaries"`) are invoked through `runPluginCallSync` with bounded
 * timeouts and fail-loud, session-deduplicated advisories — never silently
 * swallowed in a bare catch block.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { CONFIG_FILE, execFile, readProjectText, real as realSpelling, within } from "../core/index.ts";
import type { BoundaryCache } from "../core/pure.ts";
import { filesRead } from "../economy/trace.ts";
import type { Unable } from "../journal/record.ts";
import { runPluginCallSync } from "../plugins/invoke.ts";
import { customEnginePluginNames, hasCustomBoundariesPlugin, languageOfFile } from "../plugins/languages.ts";
import { startParsers } from "../plugins/syntax-trees.ts";
import { readEnforcementConfig } from "../records/index.ts";
import { loadSpecModel, type SpecModel } from "../spec/model.ts";
import type { HookEvent } from "./hook-events.ts";
import { applyWrittenEdit, writtenEditSpecs, writtenNames, writtenTexts, type ToolEvent } from "./host-tools.ts";
import { boundedPluginTimeoutMs, dedupePluginWarnings, type PluginWarning } from "./plugin-hooks.ts";

const run = promisify(execFile);
const GIT_LISTING_LIMIT = 64 * 1024 * 1024;

export interface BoundaryHookBudget {
  deadlineAt?: number | undefined;
  perCapMs?: number | undefined;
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

/**
 * Single hook-time chokepoint for write-time boundary checks: unconditionally
 * starts tree-sitter parsers before calling `checkBoundaryWrites` so neither
 * built-in nor delegating custom boundaries providers can ever throw
 * `COHERENCE_PARSERS_NOT_STARTED` on a cold cache. When a custom boundaries
 * plugin is active, routes execution through `runPluginCallSync` so missing
 * factories, runtime throws, and overruns surface visibly instead of disappearing.
 */
async function checkBoundariesWithParsers(
  root: string,
  writes: readonly { file: string; text: string; existing?: string }[],
  cache: BoundaryCache | undefined,
  hasCustomProvider: boolean,
  event: HookEvent,
  budget?: BoundaryHookBudget,
): Promise<{ text: string; warning?: PluginWarning }> {
  await startParsers();
  const { checkBoundaryWrites, formatWriteBoundaryFindings } = await import("../economy/boundaries.ts");
  if (!hasCustomProvider) {
    return { text: formatWriteBoundaryFindings(checkBoundaryWrites(root, writes, cache)) };
  }
  const label = customBoundariesLabel(root);
  const timeoutMs = boundedPluginTimeoutMs(budget?.deadlineAt, budget?.perCapMs);
  const result = runPluginCallSync(
    label,
    () => formatWriteBoundaryFindings(checkBoundaryWrites(root, writes, cache)),
    { timeoutMs, rethrow: isParsersNotStarted },
  );
  if (!result.ok) {
    return {
      text: "",
      warning: {
        key: `boundaries:${result.plugin}:${event}:${result.timedOut === true ? "timeout" : "error"}`,
        message: `Boundaries plugin "${result.plugin}" failed: ${result.reason}`,
      },
    };
  }
  return { text: result.value };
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
  const pluginWarnings: PluginWarning[] = [];
  const label = hasCustomProvider ? customBoundariesLabel(root) : "";
  try {
    const { hasBreakingExportEdit, hubContextForSession, isCleanFacadeHub, loadBoundaryCache } = await import("../economy/boundaries.ts");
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
    let hub = { text: "", commit: () => {} };
    if (session !== undefined) {
      const readSet = new Set(filesRead(root, session));
      if (hasCustomProvider) {
        const timeoutMs = boundedPluginTimeoutMs(budget?.deadlineAt, budget?.perCapMs);
        const hubRes = runPluginCallSync(
          label,
          () => hubContextForSession(root, session, projectTargets, readSet, cache, breakingExportFiles),
          { timeoutMs, rethrow: isParsersNotStarted },
        );
        if (hubRes.ok) {
          hub = hubRes.value;
        } else {
          pluginWarnings.push({
            key: `boundaries:${hubRes.plugin}:PreToolUse:${hubRes.timedOut === true ? "timeout" : "error"}`,
            message: `Boundaries plugin "${hubRes.plugin}" failed: ${hubRes.reason}`,
          });
        }
      } else {
        hub = hubContextForSession(root, session, projectTargets, readSet, cache, breakingExportFiles);
      }
    }
    let boundaryText = "";
    if (needsBoundaryCheck) {
      const checked = await checkBoundariesWithParsers(root, codeWrites, cache, hasCustomProvider, "PreToolUse", budget);
      boundaryText = checked.text;
      if (checked.warning !== undefined) pluginWarnings.push(checked.warning);
    }
    const warned = dedupePluginWarnings(root, "PreToolUse", session, pluginWarnings);
    const text = [boundaryText, hub.text, warned.text].filter((s) => s !== "").join("\n");
    const commit = (): void => {
      hub.commit();
      warned.commit();
    };
    return { text, commit };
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
    const checked = await checkBoundariesWithParsers(root, writes, cache, hasCustomProvider, "PostToolUse", budget);
    if (checked.warning !== undefined) {
      const warned = dedupePluginWarnings(root, "PostToolUse", session, [checked.warning]);
      const text = [checked.text, warned.text].filter((s) => s !== "").join("\n");
      return { text, commit: warned.commit };
    }
    return { text: checked.text, commit: () => {} };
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
    const { analyzeBoundaries } = await import("../economy/boundaries.ts");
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
    const report = analyzeBoundaries(root, { model: effectiveModel, writeCache: true });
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
 * boundary steering. Returns an advisory failure line when a configured custom
 * boundaries plugin throws or exceeds its timeout budget during seeding.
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
    const { loadBoundaryCache, refreshBoundaryCache } = await import("../economy/boundaries.ts");
    if (loadBoundaryCache(root) !== undefined) return "";
    if (!hasCustomProvider) {
      refreshBoundaryCache(root, held);
      return "";
    }
    const label = customBoundariesLabel(root);
    const timeoutMs = boundedPluginTimeoutMs(budget?.deadlineAt, budget?.perCapMs);
    const seeded = runPluginCallSync(label, () => refreshBoundaryCache(root, held), {
      timeoutMs,
      rethrow: isParsersNotStarted,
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
