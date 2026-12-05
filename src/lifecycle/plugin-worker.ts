/**
 * Preemptible worker-thread runtime for project plugins executed inside hooks
 * and CI (`contributes.hooks`, `contributes.ciDelta`, custom `boundaries`, and
 * custom `mirrors`).
 *
 * Running third-party plugin code in a dedicated V8 isolate (`node:worker_threads`)
 * ensures that even a tight synchronous infinite loop (`while (true) {}`)
 * can be interrupted immediately by the main thread via `worker.terminate()`
 * without stalling or hanging the hook process.
 */

import { parentPort } from "node:worker_threads";
import type {
  BoundaryCache,
  BoundaryDelta,
  BoundaryReport,
  CiDeltaContext,
  PluginHookContext,
  PluginHookContributor,
  PluginHookEvent,
  PluginHookResult,
  PluginHookWrite,
  WriteInput,
} from "../core/pure.ts";
import { forProject, registerProjectPlugins } from "../plugins/languages.ts";
import type { LoadedPlugin } from "../plugins/plugin.ts";
import { moduleOf } from "../plugins/registry.ts";
import { startParsers } from "../plugins/syntax-trees.ts";
import { isHookEvent } from "./hook-events.ts";

export interface DefaultContributorSummary {
  id: string;
  events: readonly PluginHookEvent[];
  enforces?: boolean | undefined;
  priority?: Partial<Record<PluginHookEvent, number>> | undefined;
}

export interface LoadedHookContributorMeta {
  handleId: string;
  id: string;
  events: readonly PluginHookEvent[];
  enforces?: boolean | undefined;
  priority?: Partial<Record<PluginHookEvent, number>> | undefined;
}

export interface WorkerWarning {
  key: string;
  message: string;
}

export interface SerializedHookResult {
  context?: string | undefined;
  refuse?: string | undefined;
  advisory?: string | undefined;
  blockStop?: boolean | undefined;
  commitAlways?: boolean | undefined;
  commitId?: string | undefined;
}

export type WorkerOpPayload =
  | {
      op: "loadHooks";
      root: string;
      plugins: readonly LoadedPlugin[];
      plugin: LoadedPlugin;
      builtInIds: readonly string[];
      defaultSummaries: readonly DefaultContributorSummary[];
    }
  | {
      op: "runHookContributor";
      handleId: string;
      ctx: {
        event: PluginHookEvent;
        root: string;
        host: string;
        given: string;
        session: string | undefined;
        input: Record<string, unknown>;
        startedAt: number;
        writtenFiles: readonly string[];
        writtenTexts: readonly PluginHookWrite[];
        contributorIds: readonly string[];
      };
    }
  | {
      op: "runCommit";
      commitId: string;
      sab?: SharedArrayBuffer | undefined;
    }
  | {
      op: "runCiDelta";
      root: string;
      plugins: readonly LoadedPlugin[];
      plugin: LoadedPlugin;
      context: CiDeltaContext;
    }
  | {
      op: "boundariesSeedCache";
      root: string;
      plugins: readonly LoadedPlugin[];
    }
  | {
      op: "boundariesBeforeWrite";
      root: string;
      plugins: readonly LoadedPlugin[];
      session: string | undefined;
      projectTargets: readonly string[];
      readFiles: readonly string[];
      breakingExportFiles: readonly string[];
      codeWrites: readonly WriteInput[];
      cache: BoundaryCache | undefined;
    }
  | {
      op: "boundariesAfterWrite";
      root: string;
      plugins: readonly LoadedPlugin[];
      writes: readonly WriteInput[];
      cache: BoundaryCache | undefined;
    }
  | {
      op: "boundariesAnalyze";
      root: string;
      plugins: readonly LoadedPlugin[];
      writeCache: boolean;
    }
  | {
      op: "boundariesComputeDelta";
      root: string;
      plugins: readonly LoadedPlugin[];
      base: string;
      changedFiles: readonly string[];
      headReport?: BoundaryReport | undefined;
    }
  | {
      op: "mirrorsSessionAdvice";
      root: string;
      plugins: readonly LoadedPlugin[];
      session: string;
      writes: readonly {
        file: string;
        text: string;
        existing?: string;
        priorImports?: string;
        postEditText?: string | null;
      }[];
      recheck: boolean;
    }
  | {
      op: "mirrorsDelta";
      root: string;
      plugins: readonly LoadedPlugin[];
      base: string;
    };

export type WorkerRequest = { type: "req"; id: number; payload: WorkerOpPayload };
export type MainRpcResponse =
  | { type: "rpc-res"; rpcId: number; ok: true; value: unknown }
  | { type: "rpc-res"; rpcId: number; ok: false; error: string };
export type IncomingMessage = WorkerRequest | MainRpcResponse;

export type WorkerOutgoing =
  | { type: "res"; id: number; ok: true; value: unknown }
  | { type: "res"; id: number; ok: false; error: string }
  | { type: "rpc"; reqId: number; rpcId: number; method: "changed" | "cli" };

if (parentPort === null) {
  throw new Error("plugin-worker must be executed inside a worker_threads Worker");
}
const port = parentPort;

const registeredSigByRoot = new Map<string, string>();
const hookHandles = new Map<string, PluginHookContributor>();
const commits = new Map<string, () => void>();
const pendingMainRpcs = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

let handleSeq = 0;
let commitSeq = 0;
let rpcSeq = 0;

function ensurePluginsRegistered(root: string, plugins: readonly LoadedPlugin[]): void {
  const sig = JSON.stringify(plugins.map((p) => [p.name, p.dir, p.source, p.version]));
  if (registeredSigByRoot.get(root) === sig) return;
  registerProjectPlugins(root, plugins);
  registeredSigByRoot.set(root, sig);
}

function storeCommit(fn: (() => void) | undefined): string | undefined {
  if (typeof fn !== "function") return undefined;
  const id = `c:${++commitSeq}`;
  commits.set(id, fn);
  return id;
}

function askMain<T>(reqId: number, method: "changed" | "cli"): Promise<T> {
  const rpcId = ++rpcSeq;
  return new Promise<T>((resolve, reject) => {
    pendingMainRpcs.set(rpcId, { resolve: (v) => resolve(v as T), reject });
    const msg: WorkerOutgoing = { type: "rpc", reqId, rpcId, method };
    port.postMessage(msg);
  });
}

async function handleOp(reqId: number, payload: WorkerOpPayload): Promise<unknown> {
  switch (payload.op) {
    case "loadHooks": {
      ensurePluginsRegistered(payload.root, payload.plugins);
      return await forProject(payload.root, async () => {
        const mod = await moduleOf(payload.plugin);
        if (typeof mod.hooks !== "function") throw new Error("module exports no hooks factory");
        const frozenDefaults = Object.freeze(
          payload.defaultSummaries.map((d) =>
            Object.freeze({
              id: d.id,
              events: Object.freeze([...d.events]),
              ...(d.enforces === undefined ? {} : { enforces: d.enforces }),
              ...(d.priority === undefined ? {} : { priority: Object.freeze({ ...d.priority }) }),
              run() {
                throw new Error("built-in contributor defaults are read-only snapshots; contributes.hooks is strictly additive");
              },
            }),
          ),
        ) as unknown as readonly PluginHookContributor[];
        const supplied = mod.hooks({ root: payload.root, defaults: frozenDefaults });
        if (!Array.isArray(supplied)) throw new Error("hooks() must return an array of HookContributors");
        const builtInIds = new Set(payload.builtInIds);
        const contributors: LoadedHookContributorMeta[] = [];
        const warnings: WorkerWarning[] = [];
        for (const item of supplied) {
          if (
            item === null ||
            typeof item !== "object" ||
            typeof item.id !== "string" ||
            item.id === "" ||
            !Array.isArray(item.events) ||
            typeof item.run !== "function"
          ) {
            warnings.push({
              key: `hooks:${payload.plugin.name}:invalid`,
              message: `Hook plugin "${payload.plugin.name}" returned an invalid contributor (requires non-empty id, events, run)`,
            });
            continue;
          }
          if (builtInIds.has(item.id)) {
            warnings.push({
              key: `hooks:${payload.plugin.name}:claim:${item.id}`,
              message: `Hook plugin "${payload.plugin.name}" tried to claim built-in contributor id "${item.id}" — contributes.hooks is strictly additive and cannot replace built-in contributors`,
            });
            continue;
          }
          const badEvents = (item.events as readonly unknown[]).filter((e) => typeof e !== "string" || !isHookEvent(e));
          if (badEvents.length > 0) {
            warnings.push({
              key: `hooks:${payload.plugin.name}:bad-events:${item.id}`,
              message: `Hook plugin "${payload.plugin.name}" contributor "${item.id}" names unknown hook event(s): ${badEvents.join(", ")}`,
            });
            continue;
          }
          const handleId = `h:${++handleSeq}`;
          hookHandles.set(handleId, item);
          contributors.push({
            handleId,
            id: `plugin:${payload.plugin.name}:${item.id}`,
            events: [...item.events],
            ...(item.enforces === undefined ? {} : { enforces: item.enforces }),
            ...(item.priority === undefined ? {} : { priority: { ...item.priority } }),
          });
        }
        return { contributors, warnings };
      });
    }

    case "runHookContributor": {
      const contrib = hookHandles.get(payload.handleId);
      if (contrib === undefined) throw new Error("plugin worker restarted before contributor could run");
      const ids = new Set(payload.ctx.contributorIds);
      const controller = new AbortController();
      const ctx: PluginHookContext = {
        event: payload.ctx.event,
        root: payload.ctx.root,
        host: payload.ctx.host,
        given: payload.ctx.given,
        session: payload.ctx.session,
        input: payload.ctx.input,
        startedAt: payload.ctx.startedAt,
        writtenFiles: payload.ctx.writtenFiles,
        writtenTexts: payload.ctx.writtenTexts,
        signal: controller.signal,
        changed: () => askMain<{ files: string[]; failure?: string }>(reqId, "changed"),
        cli: () => askMain<string>(reqId, "cli"),
        hasContributor: (id: string) => ids.has(id),
      };
      const res: PluginHookResult | undefined = await forProject(payload.ctx.root, () => contrib.run(ctx));
      if (res === undefined || res === null) return undefined;
      const commitId = storeCommit(res.commit);
      const serialized: SerializedHookResult = {
        ...(res.context === undefined ? {} : { context: res.context }),
        ...(res.refuse === undefined ? {} : { refuse: res.refuse }),
        ...(res.advisory === undefined ? {} : { advisory: res.advisory }),
        ...(res.blockStop === undefined ? {} : { blockStop: res.blockStop }),
        ...(res.commitAlways === undefined ? {} : { commitAlways: res.commitAlways }),
        ...(commitId === undefined ? {} : { commitId }),
      };
      return serialized;
    }

    case "runCommit": {
      const fn = commits.get(payload.commitId);
      commits.delete(payload.commitId);
      try {
        fn?.();
      } finally {
        if (payload.sab !== undefined) {
          const view = new Int32Array(payload.sab);
          Atomics.store(view, 0, 1);
          Atomics.notify(view, 0);
        }
      }
      return true;
    }

    case "runCiDelta": {
      ensurePluginsRegistered(payload.root, payload.plugins);
      return await forProject(payload.root, async () => {
        const mod = await moduleOf(payload.plugin);
        if (typeof mod.ciDelta !== "function") throw new Error("module exports no ciDelta function");
        const supplied = await mod.ciDelta(payload.context);
        if (!Array.isArray(supplied) || !supplied.every((x) => typeof x === "string")) {
          throw new Error("ciDelta() must return a string[]");
        }
        return supplied.filter((l) => l.trim() !== "");
      });
    }

    case "boundariesSeedCache": {
      ensurePluginsRegistered(payload.root, payload.plugins);
      await startParsers();
      const { refreshBoundaryCache } = await import("../economy/boundaries.ts");
      forProject(payload.root, () => {
        refreshBoundaryCache(payload.root);
      });
      return true;
    }

    case "boundariesBeforeWrite": {
      ensurePluginsRegistered(payload.root, payload.plugins);
      if (payload.codeWrites.length > 0) await startParsers();
      const { checkBoundaryWrites, formatWriteBoundaryFindings, hubContextForSession } = await import("../economy/boundaries.ts");
      return forProject(payload.root, () => {
        const hub =
          payload.session === undefined
            ? { text: "", commit: () => {} }
            : hubContextForSession(
                payload.root,
                payload.session,
                payload.projectTargets,
                new Set(payload.readFiles),
                payload.cache,
                new Set(payload.breakingExportFiles),
              );
        const boundaryText =
          payload.codeWrites.length > 0
            ? formatWriteBoundaryFindings(checkBoundaryWrites(payload.root, payload.codeWrites, payload.cache))
            : "";
        const hubCommitId = hub.text === "" ? undefined : storeCommit(hub.commit);
        return { boundaryText, hubText: hub.text, ...(hubCommitId === undefined ? {} : { hubCommitId }) };
      });
    }

    case "boundariesAfterWrite": {
      ensurePluginsRegistered(payload.root, payload.plugins);
      await startParsers();
      const { checkBoundaryWrites, formatWriteBoundaryFindings } = await import("../economy/boundaries.ts");
      return forProject(payload.root, () => ({
        text: formatWriteBoundaryFindings(checkBoundaryWrites(payload.root, payload.writes, payload.cache)),
      }));
    }

    case "boundariesAnalyze": {
      ensurePluginsRegistered(payload.root, payload.plugins);
      await startParsers();
      const { analyzeBoundaries } = await import("../economy/boundaries.ts");
      const report: BoundaryReport = forProject(payload.root, () =>
        analyzeBoundaries(payload.root, { writeCache: payload.writeCache }),
      );
      return report;
    }

    case "boundariesComputeDelta": {
      ensurePluginsRegistered(payload.root, payload.plugins);
      await startParsers();
      const { computeBoundaryDelta } = await import("../economy/boundaries.ts");
      const delta: BoundaryDelta | undefined = forProject(payload.root, () =>
        computeBoundaryDelta(payload.root, payload.base, payload.changedFiles, {
          ...(payload.headReport === undefined ? {} : { headReport: payload.headReport }),
        }),
      );
      return delta;
    }

    case "mirrorsSessionAdvice": {
      ensurePluginsRegistered(payload.root, payload.plugins);
      const { sessionAdvice } = await import("../readings/mirrors/advice.ts");
      return forProject(payload.root, () => {
        const res = sessionAdvice(
          payload.root,
          payload.session,
          payload.writes,
          undefined,
          payload.recheck ? { recheck: true } : undefined,
        );
        const commitId = res.text === "" ? undefined : storeCommit(res.commit);
        return { text: res.text, ...(commitId === undefined ? {} : { commitId }) };
      });
    }

    case "mirrorsDelta": {
      ensurePluginsRegistered(payload.root, payload.plugins);
      await startParsers();
      const { readMirrors } = await import("../readings/mirrors/mirrors.ts");
      return await forProject(payload.root, async () => {
        const [headMirrors, baseMirrors] = await Promise.all([
          readMirrors(payload.root, { history: false, migrations: false }),
          readMirrors(payload.root, { rev: payload.base, history: false, migrations: false }),
        ]);
        return {
          baseCommit: baseMirrors.commit,
          before: baseMirrors.restatements.length,
          after: headMirrors.restatements.length,
        };
      });
    }
  }
}

port.on("message", (msg: IncomingMessage) => {
  if (msg.type === "rpc-res") {
    const waiter = pendingMainRpcs.get(msg.rpcId);
    if (waiter === undefined) return;
    pendingMainRpcs.delete(msg.rpcId);
    if (msg.ok) waiter.resolve(msg.value);
    else waiter.reject(new Error(msg.error));
    return;
  }
  const { id, payload } = msg;
  handleOp(id, payload).then(
    (value) => {
      const out: WorkerOutgoing = { type: "res", id, ok: true, value };
      port.postMessage(out);
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      const out: WorkerOutgoing = { type: "res", id, ok: false, error: message };
      port.postMessage(out);
    },
  );
});
