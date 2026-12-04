#!/usr/bin/env node
/**
 * Self-hosting hook wrapper for Coherence's own repository: runs the checkout's
 * `src/cli.ts` with the event's buffered stdin and forwards its stdout, stderr,
 * exit code, and termination signal verbatim.
 *
 * When editing `src/` mid-refactor leaves a temporary broken import or syntax
 * error, Node exits 1 before `main()` runs with a module/syntax load diagnostic
 * and empty stdout. Only in that startup-failure case does this wrapper fall
 * back to `dist/cli.js` (when present) with the same buffered stdin; if neither
 * can load, it prints a one-line advisory on stderr and exits 0 so the agent is
 * never deadlocked out of fixing the tree.
 *
 * Real hook outcomes — exit 0, exit 2 (refusal), exit 64 (usage), exit 70
 * (runtime error inside main), exit 74 (output lost), exit 78 (outside root),
 * any non-load exit 1, or signal termination — are ALWAYS forwarded verbatim
 * and never degraded.
 *
 * Zero imports from `src/` or `node_modules/`: this wrapper must stay runnable
 * even while `src/` does not compile or in a fresh worktree without packages.
 */

import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Node startup / ESM / TypeScript-stripping diagnostics emitted before `main()` runs. */
const LOAD_ERROR_PATTERN =
  /(?:\bSyntaxError:|ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED_DIR_IMPORT|ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX|ERR_INVALID_TYPESCRIPT_SYNTAX|ERR_IMPORT_ATTRIBUTE_MISSING|ERR_INVALID_PACKAGE_CONFIG|Cannot find (?:module|package)\b)/;

/** Whether a child exit was a Node startup / module-load failure before `main()` ran. */
export function isLoadFailure(result: { code: number | null; signal: NodeJS.Signals | null; stdout: Buffer; stderr: Buffer }): boolean {
  if (result.signal !== null || result.code !== 1 || result.stdout.length > 0) return false;
  return LOAD_ERROR_PATTERN.test(result.stderr.toString("utf8"));
}

/** One concise line naming the load error for the stderr advisory. */
function firstErrorLine(stderr: Buffer): string {
  const lines = stderr.toString("utf8").split("\n").map((line) => line.trim()).filter(Boolean);
  const matched = lines.find((line) => LOAD_ERROR_PATTERN.test(line)) ?? lines[0] ?? "module load failure";
  return matched.length > 200 ? `${matched.slice(0, 197)}...` : matched;
}

interface ChildRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
}

/** Run one Node entrypoint with buffered stdin, forwarding SIGINT/SIGTERM to the child. */
function runEntry(entry: string, args: readonly string[], stdin: Buffer, cwd: string, env: NodeJS.ProcessEnv): Promise<ChildRun> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [entry, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;

    const forward = (signal: NodeJS.Signals): void => {
      try {
        child.kill(signal);
      } catch {
        // Child may already be gone.
      }
    };
    const onTerm = (): void => forward("SIGTERM");
    const onInt = (): void => forward("SIGINT");
    process.on("SIGTERM", onTerm);
    process.on("SIGINT", onInt);

    const finish = (result: ChildRun): void => {
      if (settled) return;
      settled = true;
      process.off("SIGTERM", onTerm);
      process.off("SIGINT", onInt);
      done(result);
    };

    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    // A child that crashes on syntax error before reading stdin triggers EPIPE on write; ignore it.
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);

    child.on("error", (error) => {
      finish({ code: 1, signal: null, stdout: Buffer.concat(out), stderr: Buffer.from(`coherence self-hook: failed to spawn ${entry}: ${error.message}\n`) });
    });
    child.on("close", (code, signal) => {
      finish({ code, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
    });
  });
}

export interface SelfHookOptions {
  /** Checkout root containing `src/cli.ts` and optionally `dist/cli.js`. */
  checkout: string;
  args: readonly string[];
  stdin: Buffer;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface SelfHookOutcome {
  stdout: Buffer;
  stderr: Buffer;
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Which path answered: the checkout source, the built fallback, or degraded non-blocking exit 0. */
  mode: "source" | "fallback" | "degraded";
}

/**
 * Run Coherence's checkout CLI with safe degradation on startup load failure only.
 * Never swallows exit 0, exit 2 (refusal), exit 64/70/74/78, non-load exit 1, or signals.
 */
export async function runSelfHook(options: SelfHookOptions): Promise<SelfHookOutcome> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const primary = join(options.checkout, "src", "cli.ts");
  const fallback = join(options.checkout, "dist", "cli.js");

  let primaryReason: string | undefined;
  if (!existsSync(primary)) {
    primaryReason = `${primary} not found`;
  } else {
    const first = await runEntry(primary, options.args, options.stdin, cwd, env);
    if (!isLoadFailure(first)) {
      return { ...first, mode: "source" };
    }
    primaryReason = firstErrorLine(first.stderr);
  }

  if (existsSync(fallback)) {
    const second = await runEntry(fallback, options.args, options.stdin, cwd, env);
    if (!isLoadFailure(second)) {
      return { ...second, mode: "fallback" };
    }
    const secondReason = firstErrorLine(second.stderr);
    return {
      stdout: Buffer.alloc(0),
      stderr: Buffer.from(`coherence self-hook: src/cli.ts failed to load (${primaryReason}) and dist/cli.js failed to load (${secondReason}); degrading without blocking\n`),
      code: 0,
      signal: null,
      mode: "degraded",
    };
  }

  return {
    stdout: Buffer.alloc(0),
    stderr: Buffer.from(`coherence self-hook: src/cli.ts failed to load (${primaryReason}) and dist/cli.js is absent; degrading without blocking\n`),
    code: 0,
    signal: null,
    mode: "degraded",
  };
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
  const stdin = await readAllStdin();
  const outcome = await runSelfHook({ checkout, args: process.argv.slice(2), stdin, cwd: process.cwd(), env: process.env });
  if (outcome.stderr.length > 0) process.stderr.write(outcome.stderr);
  if (outcome.stdout.length > 0) process.stdout.write(outcome.stdout);
  if (outcome.signal !== null) {
    process.kill(process.pid, outcome.signal);
  } else {
    process.exitCode = outcome.code ?? 1;
  }
}
