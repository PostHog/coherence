/**
 * Standalone write-time advice CLI:
 *
 *   coherence mirrors advice --file <path> [--text <str> | --stdin] [--json]
 *
 * Evaluates a single file or candidate write directly against the kept
 * `.coherence/mirrors/advice.json` index in milliseconds, loading neither the
 * full mirror reading (`mirrors.ts`) nor `web-tree-sitter`. Always advisory
 * (exit 0 on valid input; exit 64 on usage errors; exit 1 when an unreadable
 * file is requested without `--text` or `--stdin`).
 */

import { existsSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { JournalError, parseFlags, real, within, type Io } from "../../core/index.ts";
import { adviseFile } from "./advice.ts";

export const MIRRORS_ADVICE_USAGE =
  "  mirrors advice --file <path> [--text <str> | --stdin] [--json]   run write-time advice for one file against the kept advice index without starting parsers; advisory";

async function readStream(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export async function mirrorsAdviceCommand(
  root: string,
  argv: readonly string[],
  io: Pick<Io, "out" | "err">,
  stdin: NodeJS.ReadableStream = process.stdin,
): Promise<number> {
  let parsed;
  try {
    parsed = parseFlags([...argv], { file: "one", text: "one", stdin: "switch", json: "switch" });
  } catch (error) {
    if (error instanceof JournalError) {
      io.err(`mirrors advice: ${error.message}\n${MIRRORS_ADVICE_USAGE}`);
      return 64;
    }
    throw error;
  }
  if (parsed.positionals.length > 0) {
    io.err(`mirrors advice: unexpected argument "${parsed.positionals[0]}"\n${MIRRORS_ADVICE_USAGE}`);
    return 64;
  }
  const givenFile = parsed.one.get("file");
  if (givenFile === undefined || givenFile.trim() === "") {
    io.err(`mirrors advice: --file <path> is required\n${MIRRORS_ADVICE_USAGE}`);
    return 64;
  }
  const hasText = parsed.one.has("text");
  const hasStdin = parsed.switches.has("stdin");
  if (hasText && hasStdin) {
    io.err(`mirrors advice: pass either --text or --stdin, not both\n${MIRRORS_ADVICE_USAGE}`);
    return 64;
  }
  const absolute = resolve(root, givenFile);
  if (!within(root, absolute)) {
    io.err(`mirrors advice: "${givenFile}" is outside the project root (${root})`);
    return 64;
  }
  const file = relative(real(root), real(absolute)).split(sep).join("/");
  let text: string;
  let existing = "";
  if (hasText) {
    text = parsed.one.get("text")!;
    if (existsSync(absolute)) {
      try {
        existing = readFileSync(absolute, "utf8");
      } catch {
        existing = "";
      }
    }
  } else if (hasStdin) {
    text = await readStream(stdin);
    if (existsSync(absolute)) {
      try {
        existing = readFileSync(absolute, "utf8");
      } catch {
        existing = "";
      }
    }
  } else {
    try {
      text = readFileSync(absolute, "utf8");
    } catch (error) {
      io.err(`mirrors advice: cannot read "${givenFile}": ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  const result = adviseFile(root, file, text, { existing });
  if (parsed.switches.has("json")) {
    io.out(JSON.stringify(result, null, 2));
    return result.error === undefined ? 0 : 1;
  }
  if (result.error !== undefined) {
    io.err(`mirrors advice: ${result.error}`);
    return 1;
  }
  if (!result.indexPresent) {
    io.err("mirrors advice: no advice index found at .coherence/mirrors/advice.json; run `coherence mirrors` to build it");
    return 0;
  }
  for (const item of result.advice) io.out(item.text);
  return 0;
}
