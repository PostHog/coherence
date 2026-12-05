/**
 * Pure agent-host tool metadata: for each host, the tools that write files and
 * how each names what it writes, and the tools whose reading the read trace
 * records. Zero `node:*` imports so Layer 0 (`core/pure.ts`), the economy read
 * trace, install, hooks, and mods all read one declaration.
 */

import type { Host } from "./hosts.ts";

/** How a tool names what it writes: an input field holding one path, a patch body, or a shell command read for its writes. */
export type Naming = "file_path" | "notebook_path" | "path" | "patch" | "command";

/**
 * The tools that write files, per host, each with how it names them. Claude
 * Code's are those of 2.1.296 (MultiEdit is kept for the releases that still
 * have it); Codex's are its patch tool and its shell tools, under the names
 * its tool calls and its hooks give them; Antigravity's are those of agy
 * 1.5.14, whose Path and CommandLine arguments hook-antigravity renames.
 */
export const WRITERS: Readonly<Record<Host, Readonly<Record<string, Naming>>>> = {
  claude: { Bash: "command", Edit: "file_path", Write: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path", PowerShell: "command", Monitor: "command" },
  codex: { apply_patch: "patch", shell: "command", local_shell: "command", shell_command: "command", exec_command: "command", Bash: "command" },
  antigravity: { write_file: "path", edit_file: "path", create_file: "path", run_command: "command" },
};

/** The tools whose reading of a file the read trace records, per host, each with the field naming the file. */
export const READERS: Readonly<Record<Host, Readonly<Record<string, Exclude<Naming, "patch" | "command">>>>> = {
  claude: { Read: "file_path", NotebookRead: "notebook_path" },
  codex: { read_file: "path" },
  antigravity: { read_file: "path" },
};

/** A tool's own name: Codex may namespace one (functions.apply_patch). */
function bare(tool: unknown): string {
  return typeof tool === "string" ? tool.split(".").at(-1)! : "";
}

function lookup<T>(table: Readonly<Record<Host, Readonly<Record<string, T>>>>, tool: unknown): T | undefined {
  const name = bare(tool);
  for (const tools of Object.values(table)) if (Object.hasOwn(tools, name)) return tools[name];
  return undefined;
}

/** How a declared writer names what it writes; undefined for every other tool. */
export function writerNaming(tool: unknown): Naming | undefined {
  return lookup(WRITERS, tool);
}

/** The field a declared reader names its file in; undefined for every other tool. */
export function readerNaming(tool: unknown): Exclude<Naming, "patch" | "command"> | undefined {
  return lookup(READERS, tool);
}

/** A tool whose event names the files it writes, so the files, not the cwd, say which project it is about. */
export function namesWrittenFiles(tool: unknown): boolean {
  const naming = writerNaming(tool);
  return naming !== undefined && naming !== "command";
}

/** The PreToolUse matcher install writes for Claude Code: every tool of its that writes, since a practice fires on a command or a written file. */
export const CLAUDE_WRITER_MATCHER = Object.keys(WRITERS.claude).join("|");

/** The PreToolUse matcher install writes for Antigravity, which reads a matcher as a regular expression: its tools that write. */
export const ANTIGRAVITY_WRITER_MATCHER = `^(?:${Object.keys(WRITERS.antigravity).join("|")})$`;

/** The PostToolUse matcher install writes for Antigravity: its tools that write and those that read, which the read trace records. */
export const ANTIGRAVITY_TRACED_MATCHER = `^(?:${[...Object.keys(WRITERS.antigravity), ...Object.keys(READERS.antigravity)].join("|")})$`;

/**
 * Whether a Claude Code hook matcher runs the hook for `tool`: no matcher,
 * an empty one or `*` match every tool; one of letters, digits, _ and | is a
 * list of exact names; anything else is a regular expression.
 */
export function matcherCovers(matcher: unknown, tool: string): boolean {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  if (typeof matcher !== "string") return false;
  if (/^[\w|]+$/.test(matcher)) return matcher.split("|").includes(tool);
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return false;
  }
}

/** The Claude Code tools that write files which `matcher` would not run the hook for, in declared order. */
export function writersUnmatched(matcher: unknown): string[] {
  return Object.keys(WRITERS.claude).filter((tool) => !matcherCovers(matcher, tool));
}

/** The parts of a tool event read for file paths or written text. */
export interface ToolEvent {
  tool_name?: unknown;
  tool_input?: unknown;
  [key: string]: unknown;
}

/**
 * What a writing tool is about to write, as text, by the name it writes it
 * under: Claude Code's Write content, Edit new_string and MultiEdit edits;
 * the lines a Codex patch adds to each file; Antigravity's content fields.
 * Words only, for write-time advice: nothing is read or stat'd.
 */
export function writtenTexts(input: ToolEvent): { name: string; text: string }[] {
  const naming = writerNaming(input.tool_name);
  const record = typeof input.tool_input === "object" && input.tool_input !== null ? (input.tool_input as Record<string, unknown>) : {};
  if (naming === "patch") {
    const patch = typeof input.tool_input === "string" ? input.tool_input : [record["patch"], record["input"], record["command"]].find((v): v is string => typeof v === "string");
    if (patch === undefined) return [];
    const out: { name: string; text: string }[] = [];
    let current: { name: string; lines: string[] } | undefined;
    for (const line of patch.split("\n")) {
      const head = /^\*\*\* (?:Add File|Update File|Move to): (.+)$/.exec(line);
      if (head !== null) {
        if (current !== undefined) out.push({ name: current.name, text: current.lines.join("\n") });
        current = { name: head[1]!.trim(), lines: [] };
      } else if (current !== undefined && line.startsWith("+")) current.lines.push(line.slice(1));
    }
    if (current !== undefined) out.push({ name: current.name, text: current.lines.join("\n") });
    return out.filter((w) => w.text !== "");
  }
  if (naming === undefined || naming === "command") return [];
  const name = record[naming];
  if (typeof name !== "string" || name === "") return [];
  const texts: string[] = [];
  for (const key of ["content", "new_string", "newString", "CodeContent", "ReplacementContent", "text"]) if (typeof record[key] === "string") texts.push(record[key] as string);
  for (const key of ["edits", "ReplacementChunks"]) {
    const edits = record[key];
    if (Array.isArray(edits)) for (const e of edits) if (typeof e === "object" && e !== null) for (const k of ["new_string", "newString", "ReplacementContent"]) if (typeof (e as Record<string, unknown>)[k] === "string") texts.push((e as Record<string, unknown>)[k] as string);
  }
  return texts.length === 0 ? [] : [{ name, text: texts.join("\n") }];
}

/** Structured write intent extracted from a writing tool event, for projecting post-edit file content without running the tool. */
export interface WrittenEditSpec {
  name: string;
  /** Complete new file content when the tool replaces the whole file. */
  fullText?: string;
  /** Targeted string replacements when the tool edits slices of an existing file. */
  replacements?: { oldText: string; newText: string; replaceAll?: boolean }[];
}

function pairOf(obj: Record<string, unknown>): { oldText: string; newText: string; replaceAll?: boolean } | undefined {
  const oldText = [obj["old_string"], obj["oldString"], obj["Target"], obj["TargetContent"]].find((v): v is string => typeof v === "string");
  const newText = [obj["new_string"], obj["newString"], obj["Replacement"], obj["ReplacementContent"]].find((v): v is string => typeof v === "string");
  if (oldText === undefined || newText === undefined) return undefined;
  return { oldText, newText, ...(obj["replace_all"] === true ? { replaceAll: true } : {}) };
}

/**
 * Extract structured write/edit specs from a PreToolUse event so callers can
 * project post-edit file content against an existing file on disk (e.g. to check
 * whether an edit removes or renames an exported declaration). Words only.
 */
export function writtenEditSpecs(input: ToolEvent): WrittenEditSpec[] {
  const naming = writerNaming(input.tool_name);
  const record = typeof input.tool_input === "object" && input.tool_input !== null ? (input.tool_input as Record<string, unknown>) : {};
  if (naming === "patch") {
    const patch = typeof input.tool_input === "string" ? input.tool_input : [record["patch"], record["input"], record["command"]].find((v): v is string => typeof v === "string");
    if (patch === undefined) return [];
    const out: WrittenEditSpec[] = [];
    type PatchFile = {
      name: string;
      kind: "add" | "update" | "delete";
      addLines: string[];
      hunks: { oldLines: string[]; newLines: string[]; hasChange: boolean }[];
      currentHunk?: { oldLines: string[]; newLines: string[]; hasChange: boolean } | undefined;
    };
    let current: PatchFile | undefined;
    const closeHunk = (): void => {
      if (current?.currentHunk !== undefined) {
        if (current.currentHunk.hasChange) current.hunks.push(current.currentHunk);
        current.currentHunk = undefined;
      }
    };
    const flush = (): void => {
      if (current === undefined) return;
      closeHunk();
      if (current.kind === "delete") {
        out.push({ name: current.name, fullText: "" });
      } else if (current.kind === "add") {
        out.push({ name: current.name, fullText: current.addLines.join("\n") });
      } else if (current.hunks.length > 0) {
        out.push({
          name: current.name,
          replacements: current.hunks.map((h) => ({ oldText: h.oldLines.join("\n"), newText: h.newLines.join("\n") })),
        });
      }
    };
    for (const line of patch.split("\n")) {
      if (line.startsWith("*** End Patch")) {
        flush();
        current = undefined;
        continue;
      }
      const head = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(line);
      if (head !== null) {
        flush();
        const op = head[1]!;
        const kind = op === "Add File" ? "add" : op === "Delete File" ? "delete" : "update";
        current = { name: head[2]!.trim(), kind, addLines: [], hunks: [] };
        continue;
      }
      if (current === undefined) continue;
      if (current.kind === "add") {
        if (line.startsWith("+")) current.addLines.push(line.slice(1));
        continue;
      }
      if (current.kind === "update") {
        if (line.startsWith("@@")) {
          closeHunk();
          current.currentHunk = { oldLines: [], newLines: [], hasChange: false };
          continue;
        }
        if (line.startsWith(" ") || line.startsWith("-") || line.startsWith("+")) {
          current.currentHunk ??= { oldLines: [], newLines: [], hasChange: false };
          if (line.startsWith(" ")) {
            const text = line.slice(1);
            current.currentHunk.oldLines.push(text);
            current.currentHunk.newLines.push(text);
          } else if (line.startsWith("-")) {
            current.currentHunk.oldLines.push(line.slice(1));
            current.currentHunk.hasChange = true;
          } else {
            current.currentHunk.newLines.push(line.slice(1));
            current.currentHunk.hasChange = true;
          }
        }
      }
    }
    flush();
    return out;
  }
  if (naming === undefined || naming === "command") return [];
  const name = record[naming];
  if (typeof name !== "string" || name === "") return [];
  const replacements: { oldText: string; newText: string; replaceAll?: boolean }[] = [];
  const single = pairOf(record);
  if (single !== undefined) replacements.push(single);
  for (const key of ["edits", "Edits", "ReplacementChunks"]) {
    const edits = record[key];
    if (!Array.isArray(edits)) continue;
    for (const e of edits) {
      if (typeof e !== "object" || e === null) continue;
      const p = pairOf(e as Record<string, unknown>);
      if (p !== undefined) replacements.push(p);
    }
  }
  if (replacements.length > 0) return [{ name, replacements }];
  const fullText = [record["content"], record["Content"], record["CodeContent"], record["text"]].find((v): v is string => typeof v === "string");
  if (fullText !== undefined) return [{ name, fullText }];
  return [];
}

/**
 * Project the resulting file text after applying `spec` to `existing`.
 * Returns `undefined` when targeted replacements cannot be matched into `existing`.
 */
export function applyWrittenEdit(existing: string, spec: WrittenEditSpec): string | undefined {
  if (spec.fullText !== undefined) return spec.fullText;
  if (spec.replacements === undefined || spec.replacements.length === 0) return undefined;
  let out = existing;
  let matched = false;
  for (const r of spec.replacements) {
    if (r.oldText === "" || !out.includes(r.oldText)) continue;
    out = r.replaceAll === true ? out.split(r.oldText).join(r.newText) : out.replace(r.oldText, r.newText);
    matched = true;
  }
  return matched ? out : undefined;
}
