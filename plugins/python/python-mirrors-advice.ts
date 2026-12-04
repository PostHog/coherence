/**
 * Hook-fast Mirrors migration-arrow syntax for Python (`syntax.mirrorsAdvice`).
 *
 * Pure JavaScript with zero compiler or tree-sitter imports so hooks stay
 * inside their millisecond latency budget. Scoped to git-mined migration arrows
 * (`migrationsOnly: true`) until full Python Mirrors extraction passes a
 * held-out measurement.
 */

import type { MirrorAdviceSyntax } from "../../src/plugins/sdk/api.ts";

const PY_INIT_EXT = /\/__init__\.py$/;
const PY_EXT = /\.py$/;
const PY_TEST_NAME = /^(?:test_.*\.py|.*_test\.py|conftest\.py)$/;
const PY_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

const PY_FROM_OPEN = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\s*\((.*)$/;
const PY_FROM_SINGLE = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\s+(.+)$/;
const PY_IMPORT = /^\s*import\s+([A-Za-z_][\w.]*(?:\s+as\s+[A-Za-z_]\w*)?(?:\s*,\s*[A-Za-z_][\w.]*(?:\s+as\s+[A-Za-z_]\w*)?)*)$/;

function canonicalPyFile(file: string): string {
  return file.replace(PY_INIT_EXT, "").replace(PY_EXT, "").replaceAll("/", ".");
}

/** Whether a dotted Python module path consists solely of valid Python package identifiers (rejecting dot-folders like `.agents`, hyphens, or standalone script paths). */
function isValidPyModulePath(mod: string): boolean {
  if (mod === "") return false;
  const parts = mod.split(".");
  return parts.every((seg) => PY_IDENT.test(seg));
}

function extractPyImports(_file: string, text: string): Set<string> {
  const out = new Set<string>();
  const rawLines = text.split("\n");
  const lines: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i]!.split("#")[0]!;
    while (line.trimEnd().endsWith("\\") && i + 1 < rawLines.length) {
      line = line.trimEnd().slice(0, -1) + " " + rawLines[++i]!.split("#")[0]!;
    }
    lines.push(line);
  }
  let openMod: string | undefined;
  const addNames = (mod: string, chunk: string): void => {
    for (const part of chunk.split(",")) {
      const cleaned = part.replace(/[()]/g, "").trim();
      if (cleaned === "" || cleaned === "*") continue;
      const orig = cleaned.split(/\s+as\s+/)[0]!.trim();
      if (PY_IDENT.test(orig)) out.add(`${mod}::${orig}`);
    }
  };
  for (const line of lines) {
    if (openMod !== undefined) {
      const closeAt = line.indexOf(")");
      if (closeAt >= 0) {
        addNames(openMod, line.slice(0, closeAt));
        openMod = undefined;
      } else {
        addNames(openMod, line);
      }
      continue;
    }
    const opened = PY_FROM_OPEN.exec(line);
    if (opened !== null) {
      const mod = opened[1]!;
      const rest = opened[2]!;
      const closeAt = rest.indexOf(")");
      if (closeAt >= 0) addNames(mod, rest.slice(0, closeAt));
      else {
        addNames(mod, rest);
        openMod = mod;
      }
      continue;
    }
    const single = PY_FROM_SINGLE.exec(line);
    if (single !== null) {
      addNames(single[1]!, single[2]!);
      continue;
    }
    const imp = PY_IMPORT.exec(line);
    if (imp !== null) {
      for (const part of imp[1]!.split(",")) {
        const mod = part.trim().split(/\s+as\s+/)[0]!.trim();
        if (mod !== "") out.add(`${mod}::*`);
      }
    }
  }
  return out;
}

export const PYTHON_MIRRORS_ADVICE: MirrorAdviceSyntax = {
  migrationLanguage: "py",
  migrationPathspecs: ["*.py"],
  migrationsOnly: true,
  acceptsFile: (file) => file.endsWith(".py"),
  commentLead: /^\s*#/,
  extractImports: extractPyImports,
  canonicalFile: canonicalPyFile,
  isIndexFile: (file) => PY_INIT_EXT.test(file),
  formatMigrationImport(arrow) {
    const at = arrow.to.lastIndexOf("::");
    const [mod, sym] = at < 0 ? [arrow.to, ""] : [arrow.to.slice(0, at), arrow.to.slice(at + 2)];
    if (!isValidPyModulePath(mod)) {
      return sym === "" || sym === "*" ? `\`${arrow.targetFile ?? mod}\`` : `\`${sym}\` from \`${arrow.targetFile ?? mod}\``;
    }
    if (sym === "" || sym === "*") return `import ${mod}`;
    return `from ${mod} import ${sym}`;
  },
  isTestBaseName: (base) => PY_TEST_NAME.test(base),
};
