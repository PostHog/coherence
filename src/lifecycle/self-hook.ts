#!/usr/bin/env node
/**
 * Self-hosting hook wrapper for Coherence's own repository: loads the checkout's
 * `src/cli.ts` in-process with buffered stdin, direct host stdout/stderr, and
 * the process's own `performance.timeOrigin`, forwarding exit codes and
 * delivery semantics (`OUTPUT_LOST_EXIT = 74`, commit-after-write, OS signals)
 * verbatim with zero extra child-process spawn.
 *
 * When editing `src/` mid-refactor leaves a broken export, missing module, or
 * syntax error — either in `src/cli.ts`'s static imports or in a dynamically
 * imported hook module inside `main()` — this wrapper catches the module-load
 * error:
 *   - If it happened before `runHook` started (zero side effects) and a fresh
 *     `dist/cli.js` build exists for this commit, it falls back to `dist/cli.js`
 *     with the exact same buffered stdin.
 *   - Otherwise (mid-hook dynamic import failure, or `dist/cli.js` absent,
 *     stale, or also broken), it never re-runs side effects:
 *     - On `Stop` / `SubagentStop` first attempt, it refuses ONCE naming the
 *       load error so a session cannot finish on a tree that fails to load
 *       (while `PreToolUse` is degraded so the agent can still edit and fix it);
 *       on retry (`stop_hook_active` / `executionNum > 0`) it degrades to 0.
 *     - On every other hook event (`PreToolUse`, `PostToolUse`, `SessionStart`,
 *       etc.) it prints a concise advisory on stderr and exits 0 so the agent
 *       is never deadlocked.
 *
 * Real hook outcomes — exit 0, exit 2 (refusal), exit 64 (usage), exit 70
 * (runtime error inside main), exit 74 (output lost), exit 78 (outside root) —
 * are ALWAYS forwarded verbatim and never degraded.
 *
 * Zero imports from `src/` or `node_modules/`: this wrapper must stay runnable
 * even while `src/` does not compile or in a fresh worktree without packages.
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const IN_PROCESS_SYMBOL = Symbol.for("coherence.cli.in-process");
const ENTERED_SYMBOL = Symbol.for("coherence.self-hook.entered");

/** Node ESM / CJS / TypeScript-stripping error codes thrown when a module fails to load. */
const MODULE_LOAD_CODES: ReadonlySet<string> = new Set([
  "ERR_MODULE_NOT_FOUND",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
  "ERR_INVALID_TYPESCRIPT_SYNTAX",
  "ERR_IMPORT_ATTRIBUTE_MISSING",
  "ERR_INVALID_PACKAGE_CONFIG",
  "MODULE_NOT_FOUND",
]);

/**
 * Whether an error thrown during module loading is a Node module/syntax load
 * failure rather than a runtime exception (such as `JSON.parse`, invalid
 * `RegExp`, `new Function`, or `CommandExit`).
 *
 * When `allowMissingPackage` is false (inside `main()`), missing npm packages
 * (`Cannot find package '...'`) are treated as runtime errors (exit 70) rather
 * than broken local checkout files.
 */
export function isModuleLoadError(error: unknown, options: { allowMissingPackage?: boolean } = {}): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && MODULE_LOAD_CODES.has(code)) {
    if (options.allowMissingPackage === false && code === "ERR_MODULE_NOT_FOUND" && error.message.startsWith("Cannot find package '")) {
      return false;
    }
    return true;
  }
  if (error instanceof SyntaxError) {
    const stack = error.stack ?? "";
    return stack.includes("node:internal/modules/") || error.message.includes("does not provide an export named");
  }
  return false;
}

function summarizeError(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const first = raw.split("\n").map((l) => l.trim()).find(Boolean) ?? "module load failure";
  return first.length > 200 ? `${first.slice(0, 197)}...` : first;
}

/** Resolve the git HEAD (and its loose branch ref, if any) mtime for a normal repo or git worktree. */
function gitHeadMtimeMs(checkout: string): number | undefined {
  const dotGit = join(checkout, ".git");
  if (!existsSync(dotGit)) return undefined;
  try {
    let gitDir = dotGit;
    if (!statSync(dotGit).isDirectory()) {
      const content = readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/.exec(content);
      if (match === null) return undefined;
      gitDir = resolve(checkout, match[1]!.trim());
    }
    const headPath = join(gitDir, "HEAD");
    if (!existsSync(headPath)) return undefined;
    let latest = statSync(headPath).mtimeMs;
    const headText = readFileSync(headPath, "utf8").trim();
    const refMatch = /^ref:\s*(.+)$/.exec(headText);
    if (refMatch !== null) {
      const refName = refMatch[1]!.trim();
      const candidates = [join(gitDir, refName)];
      const commonDirPath = join(gitDir, "commondir");
      if (existsSync(commonDirPath)) {
        const commonDir = resolve(gitDir, readFileSync(commonDirPath, "utf8").trim());
        candidates.push(join(commonDir, refName));
      }
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          latest = Math.max(latest, statSync(candidate).mtimeMs);
        }
      }
    }
    return latest;
  } catch {
    return undefined;
  }
}

/** Whether `dist/cli.js` exists and was built no earlier than the checkout's current git HEAD. */
export function isFreshDist(checkout: string, distCli: string): boolean {
  if (!existsSync(distCli)) return false;
  const headMtime = gitHeadMtimeMs(checkout);
  if (headMtime === undefined) return true;
  try {
    return statSync(distCli).mtimeMs >= headMtime;
  } catch {
    return false;
  }
}

export interface OutputStream {
  write(text: string, done?: (error?: Error | null) => void): boolean;
  once?(event: "error", listener: (error: Error) => void): unknown;
}

export interface SelfHookOptions {
  /** Checkout root containing `src/cli.ts` and optionally `dist/cli.js`. */
  checkout: string;
  args: readonly string[];
  stdin: Buffer;
  stdout?: OutputStream;
  stderr?: OutputStream;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  startedAt?: number;
}

export interface SelfHookOutcome {
  code: number;
  /** Which path answered: checkout source, fresh dist fallback, once-refused stop, or degraded exit 0. */
  mode: "source" | "fallback" | "refused-stop" | "degraded";
}

interface CliModule {
  main?: (
    argv: string[],
    call: {
      stdout: OutputStream;
      stderr: OutputStream;
      stdin: NodeJS.ReadableStream;
      cwd: string;
      env: NodeJS.ProcessEnv;
      startedAt: number;
    },
  ) => Promise<number>;
  endedAt?: (error: unknown) => { code: number; text: string };
}

function parseStdinObject(stdin: Buffer): Record<string, unknown> {
  const text = stdin.toString("utf8").trim();
  if (text === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Event-aware degradation when Coherence's source fails to load:
 * - Stop / SubagentStop fails closed ONCE naming the load error (so a session
 *   cannot finish on a broken tree while PreToolUse stays unblocked to fix it),
 *   then degrades to 0 on retry (`stop_hook_active` / `executionNum > 0`).
 * - All other events degrade to exit 0 with a concise stderr advisory.
 */
function degradeOutcome(args: readonly string[], stdin: Buffer, reason: string, stdout: OutputStream, stderr: OutputStream): SelfHookOutcome {
  const [verb, event] = args;
  const payload = parseStdinObject(stdin);
  const stopReason = `Regulate (self-hook): Coherence's source failed to load (${reason}); fix the load error before stopping.`;

  if (verb === "hook" && event === "SubagentStop" && payload["stop_hook_active"] !== true) {
    stderr.write(`${stopReason}\n`);
    return { code: 2, mode: "refused-stop" };
  }
  if (verb === "hook" && event === "Stop" && payload["stop_hook_active"] !== true) {
    stdout.write(`${JSON.stringify({ decision: "block", reason: stopReason })}\n`);
    return { code: 0, mode: "refused-stop" };
  }
  if (verb === "hook-antigravity" && event === "Stop") {
    const term = payload["terminationReason"];
    const stoppedOnItsOwn = term === undefined || term === "" || term === "NO_TOOL_CALL";
    const alreadyContinued = typeof payload["executionNum"] === "number" && payload["executionNum"] > 0;
    if (stoppedOnItsOwn && !alreadyContinued) {
      stdout.write(`${JSON.stringify({ decision: "continue", reason: stopReason })}\n`);
      return { code: 0, mode: "refused-stop" };
    }
  }

  stderr.write(`coherence self-hook: ${reason}; degrading without blocking\n`);
  return { code: 0, mode: "degraded" };
}

async function invokeEntry(
  entry: string,
  args: readonly string[],
  stdin: Buffer,
  stdout: OutputStream,
  stderr: OutputStream,
  cwd: string,
  env: NodeJS.ProcessEnv,
  startedAt: number,
): Promise<{ ok: true; code: number } | { ok: false; loadError: unknown; entered: boolean }> {
  const g = globalThis as Record<symbol, unknown>;
  const prevInProcess = g[IN_PROCESS_SYMBOL];
  const prevEntered = g[ENTERED_SYMBOL];
  const prevArgv1 = process.argv[1];
  g[IN_PROCESS_SYMBOL] = true;
  g[ENTERED_SYMBOL] = false;
  process.argv[1] = entry;
  let mod: CliModule | undefined;
  let importing = true;
  try {
    mod = (await import(pathToFileURL(entry).href)) as CliModule;
    importing = false;
    if (typeof mod.main !== "function") {
      // Standalone script without `main` export (e.g. a test stub): top-level execution already ran on import.
      return { ok: true, code: 0 };
    }
    const code = await mod.main([...args], {
      stdout,
      stderr,
      stdin: Readable.from([stdin]),
      cwd,
      env,
      startedAt,
    });
    return { ok: true, code };
  } catch (error) {
    if (isModuleLoadError(error, { allowMissingPackage: importing })) {
      return { ok: false, loadError: error, entered: g[ENTERED_SYMBOL] === true };
    }
    const ended =
      typeof mod?.endedAt === "function"
        ? mod.endedAt(error)
        : {
            code: typeof (error as { code?: unknown })?.code === "number" ? ((error as { code: number }).code) : 70,
            text: `${error instanceof Error ? error.message : String(error)}\n`,
          };
    stderr.write(ended.text);
    return { ok: true, code: ended.code };
  } finally {
    if (prevInProcess === undefined) delete g[IN_PROCESS_SYMBOL];
    else g[IN_PROCESS_SYMBOL] = prevInProcess;
    if (prevEntered === undefined) delete g[ENTERED_SYMBOL];
    else g[ENTERED_SYMBOL] = prevEntered;
    if (prevArgv1 !== undefined) process.argv[1] = prevArgv1;
  }
}

/**
 * Run Coherence's checkout CLI in-process with safe degradation on module/syntax
 * load failures only. Real exit codes (0, 2, 64, 70, 74, 78) and non-load runtime
 * errors are always forwarded verbatim.
 */
export async function runSelfHook(options: SelfHookOptions): Promise<SelfHookOutcome> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const startedAt = options.startedAt ?? Math.round(performance.timeOrigin);
  const primary = join(options.checkout, "src", "cli.ts");
  const fallback = join(options.checkout, "dist", "cli.js");

  let primaryReason: string;
  let entered = false;
  if (!existsSync(primary)) {
    primaryReason = `src/cli.ts not found at ${primary}`;
  } else {
    const first = await invokeEntry(primary, options.args, options.stdin, stdout, stderr, cwd, env, startedAt);
    if (first.ok) return { code: first.code, mode: "source" };
    primaryReason = `src/cli.ts failed to load (${summarizeError(first.loadError)})`;
    entered = first.entered;
  }

  // Never re-run through dist/cli.js if runHook had already started (avoid double side effects).
  if (entered) {
    return degradeOutcome(options.args, options.stdin, `${primaryReason} mid-hook`, stdout, stderr);
  }

  if (isFreshDist(options.checkout, fallback)) {
    const second = await invokeEntry(fallback, options.args, options.stdin, stdout, stderr, cwd, env, startedAt);
    if (second.ok) return { code: second.code, mode: "fallback" };
    return degradeOutcome(options.args, options.stdin, `${primaryReason} and dist/cli.js failed to load (${summarizeError(second.loadError)})`, stdout, stderr);
  }

  const distNote = existsSync(fallback) ? "dist/cli.js is older than HEAD" : "dist/cli.js is absent";
  return degradeOutcome(options.args, options.stdin, `${primaryReason} and ${distNote}`, stdout, stderr);
}

/** Buffer stdin once so primary and optional fallback receive identical bytes. */
async function readAllStdin(): Promise<Buffer> {
  if (process.stdin.isTTY) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const isEntrypoint = process.argv[1] !== undefined && real(process.argv[1]) === real(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const args = process.argv.slice(2);
  const stdin = await readAllStdin();
  const outcome = await runSelfHook({ checkout, args, stdin, cwd: process.cwd(), env: process.env, startedAt: Math.round(performance.timeOrigin) });
  if (args[0] === "hook-serve") process.exit(outcome.code);
  process.exitCode = outcome.code;
}
