/**
 * Where a project keeps its lexicon, where Coherence keeps its own, and
 * loading the composed lexicon stack and vocabulary facts from config.
 *
 * `coherence.config.json` at the project root may name the project lexicon
 * under `lexicon`; otherwise `lexicon.json` at the root is used when it
 * exists. Coherence's own lexicon travels with this package.
 */

import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { CONFIG_FILE } from "../core/index.ts";
import { loadLexicon, rejectedNames, type Lexicon } from "./lexicon.ts";
import { COHERENCE_LEXICON, composeStack, pluginLayers, type LayerClash } from "../plugins/lexicon.ts";
import { DEFAULT_PROJECT_LEXICON, configuredName, effectiveConfig, projectName } from "../adapters/project-config.ts";
import { coreLanguageOfExtension, LANGUAGES } from "../adapters/language-files.ts";
import { readPlugins } from "../plugins/registry.ts";

export { COHERENCE_LEXICON, DEFAULT_PROJECT_LEXICON };

export interface ProjectLexicons {
  root: string;
  /** Coherence's layer, with each plugin's composed into it (each such concept carries its layer). */
  coherence: Lexicon;
  /** Absent when the project declares none; identical to `coherence` is folded away. */
  project: Lexicon | undefined;
  /** The plugin concepts left out because another layer holds their name, for the project to settle. */
  clashes?: LayerClash[];
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** The project lexicon path the config names, or the default when present, or undefined. */
export async function projectLexiconPath(root: string): Promise<string | undefined> {
  return (await lexiconPlace(root)).path;
}

/**
 * Where the project's lexicon is, and the config's plugins value, from one
 * read of the project's own config: both keys are the project's own, never
 * inherited from a registry, so only its own file is read here.
 */
async function lexiconPlace(root: string): Promise<{ path: string | undefined; plugins: unknown }> {
  const configPath = resolve(root, CONFIG_FILE);
  let plugins: unknown;
  if (await exists(configPath)) {
    let config: unknown;
    try {
      config = JSON.parse(await readFile(configPath, "utf8"));
    } catch (error) {
      throw new Error(`${configPath}: not valid JSON (${(error as Error).message})`);
    }
    if (typeof config === "object" && config !== null && !Array.isArray(config)) {
      const record = config as Record<string, unknown>;
      for (const old of await retiredLexiconNames()) {
        if (old in record) throw new Error(`${configPath}: the key "${old}" names the project lexicon under its retired name; rename the key to "lexicon"`);
      }
      plugins = record["plugins"];
      const named = record["lexicon"];
      if (typeof named === "string") return { path: resolve(root, named), plugins };
    }
  }
  return { path: await fallbackLexiconPath(root), plugins };
}

/** The default project lexicon when present, refusing a retired file name; undefined when there is none. */
async function fallbackLexiconPath(root: string): Promise<string | undefined> {
  const fallback = resolve(root, DEFAULT_PROJECT_LEXICON);
  if (await exists(fallback)) return fallback;
  for (const old of await retiredLexiconNames()) {
    const file = `${old}.json`;
    if (await exists(resolve(root, file))) {
      throw new Error(`${resolve(root, file)}: the project lexicon is now ${DEFAULT_PROJECT_LEXICON}; migrate with: git mv ${file} ${DEFAULT_PROJECT_LEXICON}`);
    }
  }
  return undefined;
}

/**
 * The names the lexicon concept was known by before it was renamed, read from
 * Coherence's own lexicon (its rejected single-word names), so the old
 * spelling lives only as data. A project still carrying its file or config key
 * under one of them is told the one-line migration; the old name is never read
 * as a fallback.
 */
export async function retiredLexiconNames(): Promise<string[]> {
  const own = await loadLexicon(COHERENCE_LEXICON);
  return rejectedNames(own)
    .filter((r) => r.concept === "lexicon" && /^[a-z]+$/.test(r.name))
    .map((r) => r.name);
}

/**
 * The project facts vocabulary coverage reads from the config: the project's
 * own name (`name`) and the names it vouches for as well known (`wellKnown`),
 * which no tool could derive. A missing or partial config is no facts.
 */
export interface VocabularyFacts {
  name: string | undefined;
  wellKnown: string[];
}

export async function vocabularyFacts(root: string): Promise<VocabularyFacts> {
  const facts: VocabularyFacts = { name: undefined, wellKnown: [] };
  // wellKnown is inherited from a registry and added to; name is the project's own.
  const found = effectiveConfig(root);
  if (found === undefined) return facts;
  const record = found.record;
  facts.name = configuredName(root);
  const named = record["wellKnown"];
  if (Array.isArray(named)) facts.wellKnown = named.filter((n): n is string => typeof n === "string" && n.trim() !== "").map((n) => n.trim());
  return facts;
}

/**
 * The lexicon stack for a project root: Coherence's layer with each plugin's
 * composed into it in the config's order (src/plugins/lexicon.ts), then the
 * project's. A project that runs no plugins reads exactly what it did before.
 */
export async function loadProjectLexicons(root: string): Promise<ProjectLexicons> {
  const own = await loadLexicon(COHERENCE_LEXICON);
  own.project ??= "coherence";
  const { path, plugins: value } = await lexiconPlace(root);
  const project = path === undefined || path === COHERENCE_LEXICON ? undefined : await loadLexicon(path);
  // The project's name is the config's (projectName); a name the file stored is read only where the config gives none.
  if (project !== undefined) project.project = projectName(root, project.project);
  if (value === undefined) return { root, coherence: own, project, clashes: [] };
  // A config whose plugins are refused composes none here: the spec check and every command that reads the config say why.
  const { plugins } = readPlugins(root, value, CONFIG_FILE, LANGUAGES, coreLanguageOfExtension);
  const { coherence, clashes } = composeStack(own, pluginLayers(plugins), project);
  return { root, coherence, project, clashes };
}
