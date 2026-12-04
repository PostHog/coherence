/**
 * Where a TypeScript or JavaScript import leads: what no parse can say, since
 * a module's place is the compiler's rule, not its syntax. What a file
 * declares and imports is read through the TSX grammar and typescript.scm
 * (the manifest's treeSitter), so this module reads no text.
 */

import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, posix, relative, resolve, sep } from "node:path";
import { isSourceFile, toRelative, type ModuleResolution } from "../../src/plugins/sdk/api.ts";
import { specifierCandidates } from "./typescript.ts";
import { INDEX_EXTENSIONS, TYPESCRIPT_EXTENSIONS } from "./module-extensions.ts";

/** One compilerOptions.paths entry: the pattern's text before and after its one `*` (none for an exact pattern), and its targets, project-relative. */
interface PathAlias {
  prefix: string;
  suffix: string | undefined;
  targets: string[];
}

/** The project tsconfig.json's path aliases, per root, kept while every file in its extends chain is unchanged. */
const ALIASES = new Map<string, { files: string[]; stamp: string; aliases: PathAlias[] }>();

/** A tsconfig's text as JSON: comments and trailing commas dropped, strings kept whole. */
function jsonOfTsconfig(text: string): unknown {
  const bare = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[^]*?\*\//g, (all, string: string | undefined) => string ?? "").replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(bare);
}

interface ParsedTsconfig {
  extends?: unknown;
  compilerOptions?: { baseUrl?: unknown; paths?: unknown };
}

interface ResolvedTsconfigPaths {
  baseUrlDir: string | undefined;
  pathsBaseDir: string | undefined;
  paths: Record<string, unknown> | undefined;
}

/** Resolve one tsconfig `extends` target relative to the config file declaring it (relative file/folder or package specifier). */
function resolveExtendsPath(fromConfig: string, spec: string): string | undefined {
  const dir = dirname(fromConfig);
  const tryFile = (candidate: string): string | undefined => {
    try {
      return statSync(candidate).isFile() ? candidate : undefined;
    } catch {
      return undefined;
    }
  };
  if (spec.startsWith(".") || spec.startsWith("/")) {
    const base = resolve(dir, spec);
    return tryFile(base) ?? (base.endsWith(".json") ? undefined : tryFile(`${base}.json`)) ?? tryFile(resolve(base, "tsconfig.json"));
  }
  const req = createRequire(fromConfig);
  for (const candidate of [spec, ...(spec.endsWith(".json") ? [] : [`${spec}.json`]), `${spec}/tsconfig.json`]) {
    try {
      const resolved = req.resolve(candidate);
      if (tryFile(resolved) !== undefined) return resolved;
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

function statStamp(files: readonly string[]): string | undefined {
  const parts: string[] = [];
  for (const file of files) {
    try {
      const stat = statSync(file, { bigint: true });
      parts.push(`${file}:${stat.mtimeNs}:${stat.size}`);
    } catch {
      return undefined;
    }
  }
  return parts.join("|");
}

/** Read a tsconfig and its `extends` chain (string or string[], child overrides parent), recording every file read. */
function readTsconfigChain(configPath: string, root: string, files: string[], visited: Set<string>): ResolvedTsconfigPaths {
  const resolved = resolve(configPath);
  if (visited.has(resolved)) return { baseUrlDir: undefined, pathsBaseDir: undefined, paths: undefined };
  visited.add(resolved);
  files.push(resolved);
  const parsed = jsonOfTsconfig(readFileSync(resolved, "utf8")) as ParsedTsconfig;
  const configDir = dirname(resolved);

  let baseUrlDir: string | undefined;
  let pathsBaseDir: string | undefined;
  let paths: Record<string, unknown> | undefined;

  const parentSpecs = typeof parsed.extends === "string" ? [parsed.extends] : Array.isArray(parsed.extends) ? parsed.extends.filter((s): s is string => typeof s === "string") : [];
  for (const spec of parentSpecs) {
    const parentPath = resolveExtendsPath(resolved, spec.replace(/\$\{configDir\}/g, root));
    if (parentPath === undefined) continue;
    try {
      const parent = readTsconfigChain(parentPath, root, files, visited);
      if (parent.baseUrlDir !== undefined) baseUrlDir = parent.baseUrlDir;
      if (parent.paths !== undefined) {
        paths = parent.paths;
        pathsBaseDir = parent.pathsBaseDir;
      }
    } catch {
      // Unreadable parent config; keep what earlier entries provided.
    }
  }

  const options = parsed.compilerOptions;
  if (typeof options?.baseUrl === "string") {
    baseUrlDir = resolve(configDir, options.baseUrl.replace(/\$\{configDir\}/g, root));
  }
  if (options?.paths !== null && typeof options?.paths === "object" && !Array.isArray(options.paths)) {
    paths = options.paths as Record<string, unknown>;
    pathsBaseDir = configDir;
  }

  return { baseUrlDir, pathsBaseDir, paths };
}

/**
 * The path aliases the project's tsconfig.json (and its `extends` chain) declares
 * (`compilerOptions.paths`, resolved against the effective `baseUrl` or declaring config's folder):
 * e.g. `@/*` to `./src/*`. None when there is no tsconfig, it is unreadable, or it declares none.
 */
export function pathAliases(root: string): PathAlias[] {
  const path = resolve(root, "tsconfig.json");
  const known = ALIASES.get(root);
  if (known !== undefined) {
    const currentStamp = statStamp(known.files);
    if (currentStamp !== undefined && currentStamp === known.stamp) return known.aliases;
  }
  const files: string[] = [];
  let aliases: PathAlias[] = [];
  try {
    const resolved = readTsconfigChain(path, root, files, new Set());
    if (resolved.paths !== undefined) {
      const targetBase = resolved.baseUrlDir ?? resolved.pathsBaseDir ?? root;
      aliases = Object.entries(resolved.paths).flatMap(([pattern, targets]): PathAlias[] => {
        if (!Array.isArray(targets) || (pattern.match(/\*/g) ?? []).length > 1) return [];
        const star = pattern.indexOf("*");
        const kept = targets
          .filter((t): t is string => typeof t === "string")
          .map((t) => {
            const expanded = t.replace(/\$\{configDir\}/g, root);
            const abs = resolve(targetBase, expanded);
            return posix.normalize(relative(root, abs).split(sep).join("/"));
          });
        return [{ prefix: star === -1 ? pattern : pattern.slice(0, star), suffix: star === -1 ? undefined : pattern.slice(star + 1), targets: kept }];
      });
    }
  } catch {
    if (files.length === 0) return [];
    aliases = [];
  }
  const stamp = statStamp(files);
  if (stamp !== undefined) ALIASES.set(root, { files, stamp, aliases });
  return aliases;
}

/** Where a non-relative specifier leads through the project's path aliases, project-relative and extension-free, longest prefix first; none for a package. */
export function aliasedSpecifiers(aliases: readonly PathAlias[], specifier: string): string[] {
  const matching = aliases.filter((a) => (a.suffix === undefined ? specifier === a.prefix : specifier.startsWith(a.prefix) && specifier.endsWith(a.suffix) && specifier.length >= a.prefix.length + a.suffix.length));
  matching.sort((a, b) => b.prefix.length - a.prefix.length);
  return matching.flatMap((a) => {
    const middle = a.suffix === undefined ? "" : specifier.slice(a.prefix.length, specifier.length - a.suffix.length);
    return a.targets.map((t) => (a.suffix === undefined ? t : t.replace(/\*/g, () => middle)));
  });
}

/** A relative specifier names a project file (the file itself, its TypeScript twin of a .js specifier, or a folder's index), and so does one the project's tsconfig paths alias to such a file. */
export const TYPESCRIPT_RESOLVE: ModuleResolution = {
  resolveModule(root, from, specifier, vanished) {
    const joins = specifier.startsWith(".") ? [posix.normalize(posix.join(posix.dirname(from), specifier))] : aliasedSpecifiers(pathAliases(root), specifier);
    for (const joined of joins) {
      const found = resolveJoined(root, joined, vanished);
      if (found !== undefined) return found;
    }
    return undefined;
  },
  // Every file a wildcard re-export's specifier may name: without the file list, `./foo.js` is foo.ts in a NodeNext project and foo.js in a JavaScript one.
  modulePaths: (from, specifier) => specifierCandidates(from, specifier),
};

/** The project file a joined path names: the file itself, its TypeScript twin, or its folder's index. */
function resolveJoined(root: string, joined: string, vanished: ReadonlySet<string>): string | undefined {
  const candidates = [joined, ...[...TYPESCRIPT_EXTENSIONS].map((ext) => joined.replace(/\.js$/, "") + ext), ...INDEX_EXTENSIONS.filter((ext) => TYPESCRIPT_EXTENSIONS.has(ext)).map((ext) => posix.join(joined, "index" + ext))];
  for (const candidate of candidates) {
    const rel = toRelative(root, resolve(root, candidate));
    if (rel === undefined) continue;
    if (vanished.has(rel) && isSourceFile(rel, "typescript")) return rel;
    try {
      if (statSync(resolve(root, rel)).isFile() && isSourceFile(rel, "typescript")) return rel;
    } catch {
      // Not there; try the next.
    }
  }
  return undefined;
}
