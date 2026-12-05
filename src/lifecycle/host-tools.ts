/**
 * The agent hosts' tools: pure metadata and matchers live in Layer 0
 * (`src/core/host-tools.ts`, re-exported below), while `writtenNames` joins
 * them with `shell-writes.ts` to read paths written by shell commands.
 */

import { writerNaming, type ToolEvent } from "../core/pure.ts";
import { shellCommandOf, shellWrittenPaths } from "./shell-writes.ts";

export {
  ANTIGRAVITY_TRACED_MATCHER,
  ANTIGRAVITY_WRITER_MATCHER,
  CLAUDE_WRITER_MATCHER,
  READERS,
  WRITERS,
  matcherCovers,
  namesWrittenFiles,
  readerNaming,
  writerNaming,
  writersUnmatched,
  writtenTexts,
  writtenEditSpecs,
  applyWrittenEdit,
  type Naming,
  type ToolEvent,
  type WrittenEditSpec,
} from "../core/pure.ts";

/**
 * What a tool event writes, as the event spells it, never resolved: the
 * named files of a declared writer, the files a patch adds, updates, deletes
 * or moves to, and what a shell command writes, read from its words (`shell`,
 * against the folder it runs in). A tool not declared a writer writes
 * nothing unless its input carries a shell command that writes. Words only.
 */
export function writtenNames(input: ToolEvent): { named: string[]; shell: string[] } {
  const naming = writerNaming(input.tool_name);
  const record = typeof input.tool_input === "object" && input.tool_input !== null ? (input.tool_input as Record<string, unknown>) : {};
  if (naming === "patch") {
    const patch = typeof input.tool_input === "string" ? input.tool_input : [record["patch"], record["input"], record["command"]].find((v): v is string => typeof v === "string");
    const named: string[] = [];
    if (patch?.trimStart().startsWith("*** Begin Patch") && patch.trimEnd().endsWith("*** End Patch")) {
      for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) named.push(match[1]!.trim());
    }
    return { named, shell: [] };
  }
  if (naming !== undefined && naming !== "command") {
    const value = record[naming];
    return { named: typeof value === "string" && value !== "" ? [value] : [], shell: [] };
  }
  // A declared shell tool, or any other tool whose input carries a command: what its words write.
  const command = shellCommandOf(record);
  return { named: [], shell: command === undefined ? [] : shellWrittenPaths(command) };
}
