/**
 * Preemptible worker-thread host for third-party plugins invoked by hooks and CI.
 *
 * Every runtime plugin call on hooks (`contributes.hooks`, custom `boundaries`,
 * custom `mirrors`) and CI (`contributes.ciDelta`) runs inside an isolated
 * `node:worker_threads` Worker keyed by `(root, registrationEpoch, scope)`.
 *
 * Why a Worker instead of in-process `Promise.race`:
 * - A synchronous infinite loop (`while (true) {}`) in JS blocks the V8 event
 *   loop on the thread running it, so in-process timers can never fire.
 * - Here, the main thread owns the timeout timer; when `timeoutMs` elapses,
 *   the main thread evicts the worker and calls `worker.terminate()`, which
 *   invokes V8's `Isolate::TerminateExecution()` immediately so a hanging or
 *   runaway plugin cannot hang a hook.
 * - Idle workers are `unref()`'d so one-shot CLI hook invocations exit
 *   immediately with zero leaked handles, while warm processes reuse them.
 * - Projects with no custom plugins for a role never spawn a worker (zero
 *   overhead on the default fast path).
 */

import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { cliArgs } from "../core/index.ts";
import { DEFAULT_PLUGIN_TIMEOUT_MS, type PluginInvokeResult } from "../plugins/invoke.ts";
import { pluginRegistrationEpoch, registeredPluginsOf } from "../plugins/languages.ts";
import type { LoadedPlugin } from "../plugins/plugin.ts";
import type { MainRpcResponse, WorkerOpPayload, WorkerOutgoing, WorkerRequest } from "./plugin-worker.ts";

/** Timeout for cold full-tree boundary scans (e.g. SessionStart cache seed or cold PreToolUse fallback) so large repos finish cleanly while infinite loops are still terminated well before the 60 s host limit. */
export const COLD_BOUNDARY_TIMEOUT_MS = 15_000;

/** Hard upper bound for a synchronous plugin `commit()` running inside a worker. */
const COMMIT_WAIT_MS = 500;

const WORKER_URL = new URL(`./plugin-worker${extname(fileURLToPath(import.meta.url))}`, import.meta.url);

interface PendingCall {
  resolve: (result: PluginInvokeResult<unknown>) => void;
  pluginName: string;
  started: number;
  timer: ReturnType<typeof setTimeout>;
  onMainRpc?: ((method: "changed" | "cli") => Promise<unknown>) | undefined;
}

interface PooledWorker {
  key: string;
  root: string;
  scope: string;
  epoch: number;
  worker: Worker;
  pending: Map<number, PendingCall>;
  dead: boolean;
}

const pool = new Map<string, PooledWorker>();
let reqSeq = 0;

function poolKeyOf(root: string, epoch: number, scope: string): string {
  return `${resolve(root)}\0${epoch}\0${scope}`;
}

function failAllPending(entry: PooledWorker, reason: string, timedOut = false): void {
  const calls = [...entry.pending.values()];
  entry.pending.clear();
  for (const call of calls) {
    clearTimeout(call.timer);
    call.resolve({
      ok: false,
      plugin: call.pluginName,
      reason,
      ...(timedOut ? { timedOut: true } : {}),
      elapsedMs: Date.now() - call.started,
    });
  }
}

function killEntry(entry: PooledWorker, reason?: string, timedOut = false): void {
  if (entry.dead) return;
  entry.dead = true;
  if (pool.get(entry.key) === entry) pool.delete(entry.key);
  if (reason !== undefined) failAllPending(entry, reason, timedOut);
  void entry.worker.terminate().catch(() => {});
}

function acquireWorker(rootGiven: string, scope: string): PooledWorker {
  const root = resolve(rootGiven);
  const epoch = pluginRegistrationEpoch(root);
  const key = poolKeyOf(root, epoch, scope);
  const existing = pool.get(key);
  if (existing !== undefined && !existing.dead) return existing;

  // Evict any older-epoch worker for the same (root, scope) so edits to plugins/config take effect cleanly.
  for (const stale of [...pool.values()]) {
    if (stale.root === root && stale.scope === scope && stale.epoch !== epoch) {
      killEntry(stale, "plugin configuration changed");
    }
  }

  const worker = new Worker(WORKER_URL, {
    // Use Coherence's shared node flags from cliArgs (omitting --import / --test from parent execArgv so test runners never re-execute inside plugin workers).
    execArgv: cliArgs("").slice(0, -1),
  });
  worker.unref();

  const entry: PooledWorker = {
    key,
    root,
    scope,
    epoch,
    worker,
    pending: new Map(),
    dead: false,
  };

  worker.on("message", (msg: WorkerOutgoing) => {
    if (msg.type === "rpc") {
      const call = entry.pending.get(msg.reqId);
      const handler = call?.onMainRpc;
      if (handler === undefined) {
        const errRes: MainRpcResponse = { type: "rpc-res", rpcId: msg.rpcId, ok: false, error: `unsupported main RPC "${msg.method}"` };
        worker.postMessage(errRes);
        return;
      }
      handler(msg.method).then(
        (value) => {
          if (entry.dead) return;
          const okRes: MainRpcResponse = { type: "rpc-res", rpcId: msg.rpcId, ok: true, value };
          worker.postMessage(okRes);
        },
        (error: unknown) => {
          if (entry.dead) return;
          const errRes: MainRpcResponse = {
            type: "rpc-res",
            rpcId: msg.rpcId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
          worker.postMessage(errRes);
        },
      );
      return;
    }
    const call = entry.pending.get(msg.id);
    if (call === undefined) return;
    entry.pending.delete(msg.id);
    clearTimeout(call.timer);
    if (entry.pending.size === 0) entry.worker.unref();
    const elapsedMs = Date.now() - call.started;
    if (msg.ok) {
      call.resolve({ ok: true, value: msg.value, elapsedMs });
    } else {
      call.resolve({ ok: false, plugin: call.pluginName, reason: msg.error, elapsedMs });
    }
  });

  worker.on("error", (error) => {
    killEntry(entry, error instanceof Error ? error.message : String(error));
  });

  worker.on("exit", (code) => {
    if (!entry.dead) {
      killEntry(entry, code === 0 ? "plugin worker exited unexpectedly" : `plugin worker exited with code ${code}`);
    }
  });

  pool.set(key, entry);
  return entry;
}

/** Active registered plugins for `root` (passing them explicitly ensures programmatic registrations in tests work inside the worker). */
export function activeWorkerPlugins(root: string): readonly LoadedPlugin[] {
  return registeredPluginsOf(root);
}

/** Compute a bounded timeout for a cold full-tree boundary scan inside a hook's shared deadline. */
export function boundedColdBoundaryTimeoutMs(deadlineAt?: number, perCapMs?: number): number {
  const cap =
    perCapMs !== undefined && perCapMs > 0
      ? Math.min(perCapMs, COLD_BOUNDARY_TIMEOUT_MS)
      : COLD_BOUNDARY_TIMEOUT_MS;
  if (deadlineAt === undefined) return cap;
  return Math.min(deadlineAt - Date.now(), cap);
}

/**
 * Execute one plugin operation inside its isolated worker thread with a true
 * preemptive timeout: if `timeoutMs` elapses (even inside `while (true) {}`),
 * the worker is terminated immediately via `worker.terminate()`.
 */
export function callPluginWorker<T>(options: {
  root: string;
  scope: string;
  pluginName: string;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  payload: WorkerOpPayload;
  onMainRpc?: ((method: "changed" | "cli") => Promise<unknown>) | undefined;
}): Promise<PluginInvokeResult<T>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PLUGIN_TIMEOUT_MS;
  if (options.signal?.aborted === true || timeoutMs <= 0) {
    return Promise.resolve({
      ok: false,
      plugin: options.pluginName,
      reason: `plugin deadline exceeded (${Math.max(0, timeoutMs)}ms remaining)`,
      timedOut: true,
      elapsedMs: 0,
    });
  }
  const entry = acquireWorker(options.root, options.scope);
  const id = ++reqSeq;
  const started = Date.now();
  return new Promise<PluginInvokeResult<T>>((deliver) => {
    const onAbort = (): void => {
      killEntry(entry, `timed out after ${timeoutMs}ms`, true);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      options.signal?.removeEventListener("abort", onAbort);
      killEntry(entry, `timed out after ${timeoutMs}ms`, true);
    }, timeoutMs);
    const finish = (result: PluginInvokeResult<unknown>): void => {
      options.signal?.removeEventListener("abort", onAbort);
      deliver(result as PluginInvokeResult<T>);
    };
    entry.pending.set(id, {
      resolve: finish,
      pluginName: options.pluginName,
      started,
      timer,
      onMainRpc: options.onMainRpc,
    });
    entry.worker.ref();
    const req: WorkerRequest = { type: "req", id, payload: options.payload };
    try {
      entry.worker.postMessage(req);
    } catch (error) {
      entry.pending.delete(id);
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (entry.pending.size === 0) entry.worker.unref();
      deliver({
        ok: false,
        plugin: options.pluginName,
        reason: error instanceof Error ? error.message : String(error),
        elapsedMs: Date.now() - started,
      });
    }
  });
}

/**
 * Run a stored worker-side `commit()` callback synchronously (blocking up to
 * `COMMIT_WAIT_MS` via `Atomics.wait` so file writes finish before `commit()`
 * returns, and terminating the worker if a plugin hangs inside `commit()`).
 */
export function runWorkerCommitSync(rootGiven: string, scope: string, commitId: string | undefined): void {
  if (commitId === undefined) return;
  const root = resolve(rootGiven);
  const epoch = pluginRegistrationEpoch(root);
  const entry = pool.get(poolKeyOf(root, epoch, scope));
  if (entry === undefined || entry.dead) return;
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  const req: WorkerRequest = {
    type: "req",
    id: ++reqSeq,
    payload: { op: "runCommit", commitId, sab },
  };
  try {
    entry.worker.postMessage(req);
    const waited = Atomics.wait(view, 0, 0, COMMIT_WAIT_MS);
    if (waited === "timed-out") {
      killEntry(entry, `commit timed out after ${COMMIT_WAIT_MS}ms`, true);
    }
  } catch {
    killEntry(entry);
  }
}

/** Terminate all pooled plugin workers (for clean teardown if needed). */
export function terminatePluginWorkers(): void {
  for (const entry of [...pool.values()]) {
    killEntry(entry);
  }
}
