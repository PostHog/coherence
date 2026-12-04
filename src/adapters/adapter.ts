/**
 * The language adapter: the seam that lets chokepoint detection generalize
 * across languages. It answers exactly the questions enforcement asks and
 * nothing else; the spec walker and the check are language-neutral and sit
 * outside it.
 *
 *   resolve      a name from a spec (`writeClass`, `KERNEL_WRITE_POLICY in
 *                policy.ts`, `entities/Hive/policy.ts`) to a definition
 *   references   every reference to that definition across the project
 *   visibility   whether the language enforces the thing's visibility, and
 *                whether the thing is visible outside its module
 *   testFilter   the form a `via` value takes as a test filter
 *   refute       prove the instrument sees a synthetic reference from
 *                outside the chokepoint, without touching disk
 *
 * The grade ladder is the adapter's to name, rung by rung, each rung a fact
 * the adapter verifies and the name of who enforces it: TypeScript's compiler
 * refuses a reference to a symbol not exported (visibility-choked); Python's
 * interpreter refuses only a name that never becomes a module attribute
 * (closure-choked), a checker the project runs may refuse private usage
 * (checker-choked), and otherwise Coherence's own check is the enforcer
 * (reference-choked), with the underscore prefix and the module export list
 * as conventions enforced by nobody.
 */

import { testByLanguageFolder, testByLanguageName } from "../plugins/languages.ts";
export {
  COHERENCE_ENFORCER,
  type Position,
  type Range,
  type NameForm,
  type Definition,
  type SiteForm,
  type ReferenceSite,
  type Visibility,
  type CheckerBoundary,
  type Rung,
  type ChokedGrade,
  type StagedSite,
  type Refutation,
  type Ladder,
  type Occasion,
  type LanguageAdapter,
  type ServerSymbol,
  type AdapterBounds,
  type ResolveHint,
  type Resolved,
} from "../core/pure.ts";
import type { NameForm, Position, Range } from "../core/pure.ts";

/**
 * The line a top-level statement starts on, for a site inside it: the nearest
 * line at or above the site whose first character is not whitespace. An
 * import, an export-from and a wildcard re-export are all top-level
 * statements, so their continuation lines are indented and this reads forward
 * from a start it can see, never backward for a terminator it has to guess.
 */
export function statementStartLine(lines: readonly string[], line: number): number {
  for (let i = Math.min(line, lines.length - 1); i >= 0; i--) {
    const text = lines[i] ?? "";
    if (text !== "" && !/^\s/.test(text)) return i;
  }
  return 0;
}



const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const IN_FILE = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+in\s+(\S+)$/;
const MODULE_PATH = /^[A-Za-z0-9_./@-]+\.[A-Za-z]+$/;
const PACKAGE_PATH = /^[A-Za-z0-9_./@-]+\/$/;

/**
 * Whether a path stays under the project root: relative, and no segment is a
 * parent or empty. Spec text is agent-authored and never trusted about itself,
 * so a name that would read a file above the root is prose, not a module.
 */
export function contained(path: string): boolean {
  if (path.startsWith("/")) return false;
  return path.split("/").every((segment) => segment !== ".." && segment !== "");
}

/** How a spec value reads before any instrument is asked. */
export function parseName(value: string): NameForm {
  const text = value.trim();
  if (IDENTIFIER.test(text)) return { form: "symbol", name: text, fileHint: undefined };
  const inFile = IN_FILE.exec(text);
  if (inFile !== null) return { form: "symbol", name: inFile[1]!, fileHint: inFile[2]! };
  if (MODULE_PATH.test(text) && text.includes("/") && contained(text)) return { form: "module", path: text };
  // A folder with a trailing slash is a package; the adapter decides which file is its module.
  if (PACKAGE_PATH.test(text)) {
    const path = text.replace(/\/+$/, "");
    if (contained(path)) return { form: "module", path };
  }
  return { form: "prose", text };
}

export function positionBefore(a: Position, b: Position): boolean {
  return a.line < b.line || (a.line === b.line && a.character < b.character);
}

export function rangeContains(range: Range, position: Position): boolean {
  return !positionBefore(position, range.start) && !positionBefore(range.end, position);
}

/** Whether a project-relative file lies under a folder ("." holds every file). */
export function withinFolder(file: string, folder: string): boolean {
  return folder === "." || file === folder || file.startsWith(`${folder}/`);
}

/**
 * The files a name's file hint (`Name in <hint>`) names: the file whose project-relative path is the hint, when one is, else
 * every file whose path ends with `/<hint>`. An exact path never also takes a copy of the file under another folder (a
 * fixture's), which would make the name ambiguous.
 */
export function hintedFiles(files: readonly string[], hint: string): string[] {
  const path = hint.replace(/^\.\//, "");
  return files.includes(path) ? [path] : files.filter((rel) => rel.endsWith(`/${path}`));
}

/** Where a refutation stages its use from outside an exempted folder: beside the folder, in its parent; undefined when the folder is the root, which leaves no outside. */
export function outsideOfFolder(folder: string): string | undefined {
  if (folder === ".") return undefined;
  const parent = folder.includes("/") ? folder.slice(0, folder.lastIndexOf("/")) : ".";
  return parent === "." ? "" : `${parent}/`;
}

/** Whether a project-relative path lies in a test folder (the config's, or a language plugin's own: SwiftPM's `Tests`) or is a test file by name (`.test.ts`, `.spec.ts`, an end-to-end test's `.e2e.ts` or `.e2e-spec.ts`, or a language plugin's own naming: pytest's `test_*.py` and `*_test.py`). */
export function isTestPath(file: string, testFolders: readonly string[]): boolean {
  const parts = file.split("/");
  if (parts.some((part) => testFolders.includes(part))) return true;
  if (parts.slice(0, -1).some(testByLanguageFolder)) return true;
  const base = parts[parts.length - 1] ?? "";
  return /\.(test|spec|e2e|e2e-spec)\.[a-z]+$/.test(base) || testByLanguageName(base);
}
