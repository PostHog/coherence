/**
 * The kept answers: what the language server said to each question a
 * component interface reading asked it (a name resolved to its definition,
 * a definition's reference sites), kept under .coherence/structure beside
 * the recorded reading, so the next reading asks the server only what the
 * tree's changes could have changed.
 *
 * An answer depends on source text and nothing a spec says: which
 * declarations are asked, which component a site belongs to, every
 * entrance's handler, reach, guards and chokepoints are worked out by the
 * reading over the answers, from the specs as they stand. So a spec edit
 * (an entrance declared, a guard: line, a chokepoint) leaves every answer
 * standing, and the reading that follows asks the server only for a
 * question no earlier reading asked, such as a new handler's name.
 *
 * Each language's answers are kept with the content hash of every project
 * file in that language's extensions, as the reading that asked them
 * started. A later reading compares the tree with those hashes, and every
 * file that changed, appeared or went (the changed files) drops each answer
 * that could depend on it: one whose definition, candidates or reference
 * sites sit in a changed file; one whose name (or an alias it is given) a
 * changed file now spells, since a server reports a declaration or a
 * reference only where the text names it; one a changed file star-imports
 * or wildcard re-exports, where no name is spelled; and a default export,
 * imported under any name, on any change at all. What survives is reused
 * without starting the server; what was dropped is asked again. One source
 * edit rereads only what that file touches.
 *
 * A references question the server refused with an error of its own is kept
 * too, so an unchanged tree never starts the server only to be refused again;
 * a refusal names no files it rests on, so any change to the tree drops it. A
 * failure that may pass on its own (an exit, a timeout, a transient protocol
 * code, a tsserver assertion) is never kept: see lastingRefusal.
 *
 * What the server's answers rest on beyond the project's source (the
 * project's language configuration, manifests and lockfiles, the config's
 * bounds and test folders, and the adapter's own code and Coherence's
 * version) is the answers' basis: when it differs, nothing kept is used and
 * the reading says why it asks everything again. Kept answers are never
 * used silently: the reading carries how many it reused and asked, and how
 * many files had changed.
 *
 * Every save also keeps the answers in the repository's git common folder,
 * which all its worktrees share, named by the project's folder within the
 * repository and the basis; a worktree with no answers of its own that hold
 * starts from that copy, so a new worktree asks only what its tree changed.
 * Only a folder the repository tracks shares: one that merely lies inside
 * some checkout writes nothing into it.
 *
 * Node-only; the browser bundle never imports it.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Definition, ReferenceSite, ResolveHint, Resolved } from "../adapters/adapter.ts";
import type { Language } from "../adapters/index.ts";
import { RpcError } from "../adapters/jsonrpc.ts";
import { closureOf } from "../enforcement/code-fingerprint.ts";
import { isBasisFile, languageCode, parsedOf, serverExtensions } from "../plugins/languages.ts";
import type { KeptReport } from "./types.ts";
import { sharedStructureDir } from "./shared-structure.ts";
import { PACKAGE_ROOT, writeAtomically } from "../core/index.ts";
import { STRUCTURE_DIR } from "./refresh.ts";

/** Where each language's kept answers live: transient, beside the recorded reading. */
const KEPT_DIR = STRUCTURE_DIR;

const KEPT_VERSION = 2;


/** Where the language adapters are entered: every module it reaches is code an answer comes from. */
const ADAPTER_ENTRY = "adapters/index.ts";

/**
 * The adapter code an answer comes from, a change to any of which may change
 * any answer: every module the adapters' entry imports and every module the
 * language plugins answer from, followed to the end, as this installation
 * holds them (the sources in a checkout, the compiled modules in the
 * published package, which ships no sources).
 */
export function adapterCode(): string[] {
  return closureOf([ADAPTER_ENTRY, ...languageCode()]);
}

const COHERENCE_ROOT = PACKAGE_ROOT;

const TOKEN = /[A-Za-z_$][A-Za-z0-9_$]*/g;
/**
 * The identifier tokens a text spells, in order, repeats kept: the tokens a
 * changed file is read for here, the component interface reading's word index
 * and the scaffold's candidates for a module's declarations. One tokenizer,
 * so a kept answer is dropped by a change to any token the word index would
 * find. A function over a private global pattern: match resets its lastIndex,
 * and no caller holds the pattern to leave one behind.
 */
export function identifierTokens(text: string): string[] {
  return text.match(TOKEN) ?? [];
}
/** The module files a changed file star-imports or wildcard re-exports, as the component interface reading reads them (the parsed interfaces reading's wildcardModules). */
function keptModules(language: Language, file: string, text: string): string[] {
  return parsedOf(language, "interfaces")?.wildcardModules(file, text) ?? [];
}

/** Protocol codes that mean "ask again", never "this question has no answer": request cancelled, content modified, server cancelled, server not initialized. */
const TRANSIENT_CODES = new Set([-32800, -32801, -32802, -32002]);

/** A tsserver assertion: it fires on the session's history (what was opened and asked before), which a later reading does not repeat. */
const SESSION_FAILURE = /Debug Failure/;

/**
 * Whether a failure is the server refusing the question as the tree stands, so an unchanged tree would be
 * refused again: an error the server itself returned (never an exit, a spawn failure or a timeout), with
 * no transient protocol code and no tsserver assertion in its words.
 */
export function lastingRefusal(error: unknown): error is RpcError {
  return error instanceof RpcError && !TRANSIENT_CODES.has(error.code) && !SESSION_FAILURE.test(error.detail);
}

/**
 * `words` with every spelling of `root` in them (its path and its real path, each also as a file URL) made
 * project-relative: a file under it by its relative path, the root itself as ".". A refusal's words are the
 * server's, which may name the file it was asked about by its absolute path; kept so, a worktree that reused
 * them would name the folder of the worktree that asked.
 */
export function rootless(root: string, words: string): string {
  const roots = new Set([resolve(root)]);
  try {
    roots.add(realpathSync(root));
  } catch {
    // A root that cannot be resolved is named as given.
  }
  let said = words;
  for (const at of [...roots].sort((a, b) => b.length - a.length)) {
    if (dirname(at) === at) continue;
    for (const form of [pathToFileURL(at).href, at]) {
      for (const separator of new Set(["/", sep])) said = said.split(`${form}${separator}`).join("");
      said = said.split(form).join(".");
    }
  }
  return said;
}

/** One kept answer and what it depends on: the files it names and the names that, spelled in a changed file, could change it. */
interface Kept<T> {
  answer: T;
  files: string[];
  spellings: string[];
  /** A default export: imported under any name, so any changed file may reference it. */
  broad?: boolean;
  /** The file whose declarations a star import or wildcard re-export reaches. */
  module?: string;
}

interface KeptFile {
  version: number;
  language: Language;
  basis: Record<string, string>;
  hashes: Record<string, string>;
  resolves: Record<string, Kept<Resolved>>;
  references: Record<string, Kept<ReferenceSite[]>>;
  failures: Record<string, Kept<string>>;
}

function keptPath(root: string, language: Language): string {
  return join(root, KEPT_DIR, `answers-${language}.json`);
}

/** How many sets of answers the repository keeps per project and language, each for one basis: the rest, least recently saved, are removed. */
const SHARED_KEPT = 4;

/**
 * The answers any worktree of `root`'s repository kept for this project and
 * this basis, which seed a worktree that has none of its own that hold. Named
 * by a digest of the project's folder within the repository and one of the
 * basis, which a reading works out from files alone before it
 * asks anything, so two projects of one repository, or two branches whose
 * manifests or lockfiles differ, each keep their own and never overwrite the
 * other's.
 */
function sharedKeptPath(root: string, language: Language, basis: Record<string, string>): string | undefined {
  const shared = sharedStructureDir(root);
  if (shared === undefined) return undefined;
  const project = digest(shared.prefix).slice(0, 8);
  const key = digest(JSON.stringify(Object.entries(basis).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))).slice(0, 16);
  return join(shared.dir, `answers-${language}-${project}-${key}.json`);
}

/** Remove the repository's answers for this project and language beyond the SHARED_KEPT most recently saved; `path` is the one just saved. */
function pruneShared(path: string): void {
  const dir = dirname(path);
  const project = basename(path).replace(/[0-9a-f]{16}\.json$/, "");
  const own = (file: string): boolean => file.startsWith(project) && /^[0-9a-f]{16}\.json$/.test(file.slice(project.length));
  const kept: { file: string; at: number }[] = [];
  for (const file of readdirSync(dir)) {
    if (!own(file)) continue;
    try {
      kept.push({ file, at: statSync(join(dir, file)).mtimeMs });
    } catch {
      // Removed by another worktree's save meanwhile.
    }
  }
  kept.sort((a, b) => b.at - a.at || a.file.localeCompare(b.file));
  for (const { file } of kept.slice(SHARED_KEPT)) if (join(dir, file) !== path) rmSync(join(dir, file), { force: true });
}

function digest(text: Buffer | string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The answers' basis: every fact beyond the project's source that a server's answer rests on, each by its content. */
function basisOf(root: string, language: Language, files: readonly string[], ignore: readonly string[], testFolders: readonly string[]): Record<string, string> {
  const basis: Record<string, string> = {};
  basis["kept answers"] = String(KEPT_VERSION);
  basis["language"] = language;
  basis["the config's ignore list"] = digest(JSON.stringify([...ignore]));
  basis["the config's test folders"] = digest(JSON.stringify([...testFolders]));
  let version = "unknown";
  try {
    version = String((JSON.parse(readFileSync(join(COHERENCE_ROOT, "package.json"), "utf8")) as { version?: unknown }).version);
  } catch {
    // An unreadable package.json is one more basis value, never a reason to reuse answers it might have changed.
  }
  basis["Coherence's version"] = version;
  let code: string[] = [];
  let codeError: string | undefined;
  try {
    code = adapterCode();
  } catch (error) {
    codeError = error instanceof Error ? error.message : String(error);
  }
  // No module found (or an unreadable/missing plugin module) is never an empty basis that holds: the key says so, and differs from any reading that found its code.
  basis["the language adapter's code"] =
    codeError !== undefined
      ? `unread: ${codeError}`
      : code.length === 0
      ? `unread: no module found from ${ADAPTER_ENTRY}`
      : digest(
          code
            .map((file) => {
              const name = relative(COHERENCE_ROOT, file);
              try {
                return `${name}\u0000${readFileSync(file, "utf8")}`;
              } catch {
                return `${name}: unreadable`;
              }
            })
            .join("\u0000"),
        );
  for (const file of files) {
    if (basename(file) !== "coherence.config.json" && !isBasisFile(basename(file))) continue;
    try {
      basis[file] = digest(readFileSync(join(root, file)));
    } catch {
      basis[file] = "unreadable";
    }
  }
  return basis;
}

/** What the basis changed in, in words, or undefined when it holds. */
function basisChange(was: Record<string, string>, now: Record<string, string>): string | undefined {
  const changed = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((key) => was[key] !== now[key]).sort();
  if (changed.length === 0) return undefined;
  const shown = changed.slice(0, 3).join(", ") + (changed.length > 3 ? ` and ${changed.length - 3} more` : "");
  return `what the server's answers rest on changed (${shown})`;
}

/** The files a resolve answer names: its definition's, and each candidate's when it was ambiguous. */
function resolvedFiles(answer: Resolved): string[] {
  if (answer.ok) return [answer.definition.file];
  return (answer.candidates ?? []).map((c) => c.replace(/:\d+(?:\s.*)?$/, ""));
}

/** The key of a resolve question: the name as asked, and the hint that chooses among candidates. */
function resolveKey(query: string, hint: ResolveHint): string {
  return JSON.stringify([query, hint.component, [...hint.testFolders]]);
}

/** The key of a references question: the definition exactly as the server was asked about it. */
function referencesKey(definition: Definition): string {
  return JSON.stringify([definition.file, definition.kind, definition.name, definition.selection.line, definition.selection.character, definition.range.start.line, definition.range.end.line]);
}

/** What the changed files say about the answers: every token they spell now, and every module they star-import or wildcard re-export. */
interface Changes {
  files: Set<string>;
  tokens: Set<string>;
  modules: Set<string>;
}

function changesOf(root: string, language: Language, was: Record<string, string>, now: Record<string, string>): Changes {
  const files = new Set<string>();
  for (const file of new Set([...Object.keys(was), ...Object.keys(now)])) if (was[file] !== now[file]) files.add(file);
  const tokens = new Set<string>();
  const modules = new Set<string>();
  for (const file of files) {
    if (now[file] === undefined) continue;
    let text: string;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch {
      continue;
    }
    for (const token of identifierTokens(text)) tokens.add(token);
    for (const module of keptModules(language, file, text)) modules.add(module);
  }
  return { files, tokens, modules };
}

/** Whether a kept answer still holds over the changes: nothing it names changed, no changed file spells it, star-imports its module, or (a default) changed at all. */
function holds(kept: Kept<unknown>, changes: Changes): boolean {
  if (changes.files.size === 0) return true;
  if (kept.broad === true) return false;
  if (kept.files.some((file) => changes.files.has(file))) return false;
  if (kept.spellings.some((name) => changes.tokens.has(name))) return false;
  if (kept.module !== undefined && changes.modules.has(kept.module)) return false;
  return true;
}

/**
 * One language's kept answers for one reading: opened as the reading starts
 * (the tree hashed, the changes since the answers were kept worked out, every
 * answer they could have changed dropped), consulted before each question,
 * and saved, with what the reading asked, when it ends.
 */
export class KeptAnswers {
  private readonly hashes: Record<string, string>;
  private readonly basis: Record<string, string>;
  private readonly resolves = new Map<string, Kept<Resolved>>();
  private readonly references = new Map<string, Kept<ReferenceSite[]>>();
  private readonly failures = new Map<string, Kept<string>>();
  private reused = 0;
  private asked = 0;
  private readonly changed: number;
  private readonly dropped: number;
  private readonly whole: string | undefined;
  private readonly root: string;
  private readonly language: Language;

  private constructor(root: string, language: Language, files: readonly string[], ignore: readonly string[], testFolders: readonly string[]) {
    this.root = root;
    this.language = language;
    const extensions = serverExtensions(language);
    this.hashes = {};
    for (const file of files) {
      if (!extensions.some((ext) => file.endsWith(ext))) continue;
      try {
        this.hashes[file] = digest(readFileSync(join(root, file)));
      } catch {
        // A file that cannot be read now is one the tree no longer holds: absent from the hashes, so a kept answer naming it is dropped.
      }
    }
    this.basis = basisOf(root, language, files, ignore, testFolders);
    const loaded = this.load();
    if (typeof loaded === "string") {
      this.whole = loaded;
      this.changed = 0;
      this.dropped = 0;
      return;
    }
    this.whole = undefined;
    const changes = changesOf(root, language, loaded.hashes, this.hashes);
    this.changed = changes.files.size;
    let dropped = 0;
    for (const [key, kept] of Object.entries(loaded.resolves)) {
      if (holds(kept, changes)) this.resolves.set(key, kept);
      else dropped += 1;
    }
    for (const [key, kept] of Object.entries(loaded.references)) {
      if (holds(kept, changes)) this.references.set(key, kept);
      else dropped += 1;
    }
    for (const [key, kept] of Object.entries(loaded.failures)) {
      if (holds(kept, changes)) this.failures.set(key, kept);
      else dropped += 1;
    }
    this.dropped = dropped;
  }

  /** The answers kept for this language, the tree as it is now hashed: `files` is the project's listing the reading walks. */
  static open(root: string, language: Language, files: readonly string[], ignore: readonly string[], testFolders: readonly string[]): KeptAnswers {
    return new KeptAnswers(root, language, files, ignore, testFolders);
  }

  /** The kept file: the worktree's own, else the repository's for this project and basis; or why nothing kept is used, the own file's reason first. */
  private load(): KeptFile | string {
    const own = this.read(keptPath(this.root, this.language));
    if (typeof own !== "string") return own;
    const shared = sharedKeptPath(this.root, this.language, this.basis);
    const seeded = shared === undefined ? own : this.read(shared);
    return typeof seeded === "string" ? own : seeded;
  }

  /** One kept file, or why it is not used. */
  private read(path: string): KeptFile | string {
    if (!existsSync(path)) return "no answers were kept for this tree yet";
    let kept: KeptFile;
    try {
      kept = JSON.parse(readFileSync(path, "utf8")) as KeptFile;
    } catch {
      return "the kept answers are unreadable";
    }
    if (kept.version !== KEPT_VERSION || kept.language !== this.language || typeof kept.hashes !== "object" || typeof kept.basis !== "object" || typeof kept.failures !== "object") return "the kept answers are of another version";
    return basisChange(kept.basis, this.basis) ?? kept;
  }

  /** A kept answer to resolving `query`, or undefined: the reading asks the server. */
  resolved(query: string, hint: ResolveHint): Resolved | undefined {
    const kept = this.resolves.get(resolveKey(query, hint));
    if (kept === undefined) return undefined;
    this.reused += 1;
    return kept.answer;
  }

  /** Keep the server's answer to resolving `query`, which only a declaration spelled `name` can answer. */
  keepResolved(query: string, hint: ResolveHint, answer: Resolved, name: string): void {
    this.asked += 1;
    this.resolves.set(resolveKey(query, hint), { answer, files: resolvedFiles(answer), spellings: [name] });
  }

  /** The kept reference sites of `definition`, or undefined: the reading asks the server. */
  referenced(definition: Definition): ReferenceSite[] | undefined {
    const kept = this.references.get(referencesKey(definition));
    if (kept === undefined) return undefined;
    this.reused += 1;
    return kept.answer;
  }

  /** Keep the server's reference sites of `definition`, spelled as `spellings`; `broad` for a default export. */
  keepReferenced(definition: Definition, sites: ReferenceSite[], spellings: readonly string[], broad: boolean): void {
    this.asked += 1;
    const files = [...new Set([definition.file, ...sites.map((s) => s.file)])].sort();
    this.references.set(referencesKey(definition), { answer: sites, files, spellings: [...new Set(spellings)], module: definition.file, ...(broad ? { broad: true } : {}) });
  }

  /** The reason the server gave when it refused `definition`'s references, kept while the tree is unchanged; undefined when none is kept. */
  failed(definition: Definition): string | undefined {
    const kept = this.failures.get(referencesKey(definition));
    if (kept === undefined) return undefined;
    this.reused += 1;
    return kept.answer;
  }

  /**
   * Keep the server's refusal of `definition`'s references (a lastingRefusal), as broad: any change to the tree
   * drops it. A refusal names no files it rests on (a stack overflow may come from types in a file that never
   * spells the name), so only an unchanged tree is sure to be refused again. The reason is kept with this tree's
   * root made project-relative, since another worktree of the repository may reuse it.
   */
  keepFailed(definition: Definition, reason: string): void {
    this.asked += 1;
    this.failures.set(referencesKey(definition), { answer: rootless(this.root, reason), files: [definition.file], spellings: [], module: definition.file, broad: true });
  }

  /** A question asked of the server that failed and is not kept: still asked anew. */
  failedAnew(): void {
    this.asked += 1;
  }

  /** What this reading did with the kept answers. */
  report(): KeptReport {
    return { reused: this.reused, asked: this.asked, changed: this.changed, dropped: this.dropped, ...(this.whole === undefined ? {} : { whole: this.whole }) };
  }

  /** Keep every answer that still holds and every one this reading asked, against the tree as the reading started. */
  save(): void {
    const kept: KeptFile = {
      version: KEPT_VERSION,
      language: this.language,
      basis: this.basis,
      hashes: this.hashes,
      resolves: Object.fromEntries([...this.resolves].sort(([a], [b]) => a.localeCompare(b))),
      references: Object.fromEntries([...this.references].sort(([a], [b]) => a.localeCompare(b))),
      failures: Object.fromEntries([...this.failures].sort(([a], [b]) => a.localeCompare(b))),
    };
    const text = JSON.stringify(kept);
    const shared = sharedKeptPath(this.root, this.language, this.basis);
    for (const path of [keptPath(this.root, this.language), shared]) {
      if (path === undefined) continue;
      try {
        writeAtomically(path, text);
        if (path === shared) pruneShared(shared);
      } catch {
        // Answers that cannot be kept only mean the next reading asks the server again.
      }
    }
  }
}

/** The kept answers' report in one line, for the reader who asked for the reading. */
export function keptLine(kept: KeptReport | undefined): string | undefined {
  if (kept === undefined) return undefined;
  if (kept.whole !== undefined) return `kept language-server answers: none from an earlier reading used (${kept.whole}); every question was asked of the server (${kept.asked})`;
  const changed = kept.changed === 0 ? "no source file changed since they were kept" : `${kept.changed} file${kept.changed === 1 ? "" : "s"} changed since they were kept, which dropped ${kept.dropped} answer${kept.dropped === 1 ? "" : "s"}`;
  const unused = kept.unused === undefined ? "" : `; none from an earlier reading used for ${kept.unused.join("; ")}`;
  return `kept language-server answers: ${kept.reused} reused, ${kept.asked} asked anew; ${changed}${unused}`;
}
