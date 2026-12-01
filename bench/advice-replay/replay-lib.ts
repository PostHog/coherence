/**
 * The replay machinery repos.ts and births.ts share: a repository's diffs,
 * a scratch worktree at a commit with its advice index kept as a session
 * start keeps it, and a write landed through the real hook entry points
 * (PreToolUse, the write, PostToolUse) with the in-process lookup timed and
 * each message's lines read while the tree is as it was.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const CODE = /\.[cm]?[jt]sx?$/;
export const SKIP = /(?:^|\/)(?:node_modules|dist|build|vendor|\.next|coverage)\/|\.d\.ts$|\.min\.js$|(?:^|[/._-])generated?[/._-]|\.gen\./;
export const TEST = /(?:^|\/)(?:__tests__|__mocks__|tests?|e2e|spec)\/|\.(?:test|spec|e2e|stories)\.[cm]?[jt]sx?$/;
export const code = (f: string): boolean => CODE.test(f) && !SKIP.test(f);

export interface ReplayOptions {
  cli: string;
  repo: string;
  /** A coherence.config.json copied into every worktree, as a tailored adoption keeps one. */
  config?: string;
  /**
   * A folder that keeps each commit's advice index once built, so a second
   * run at the same commits (a tuned run beside an untuned one) reads it
   * back. The index holds no config entry the tuning reads, so it is the
   * same under either config.
   */
  indexCache?: string;
}

// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
export async function replayer(options: ReplayOptions) {
  const cli = resolve(options.cli);
  const repo = resolve(options.repo);
  const env = { ...process.env, COHERENCE_TELEMETRY: "0", COHERENCE_NO_UPDATE_CHECK: "1", COHERENCE_NO_WARM_UP: "1" };
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "ignore"] });
  const tryGit = (cwd: string, ...args: string[]): string | undefined => {
    try {
      return git(cwd, ...args);
    } catch {
      return undefined;
    }
  };
  const advice = (await import(resolve(dirname(cli), "readings/mirrors/advice.ts"))) as typeof import("../../src/readings/mirrors/advice.ts");

  interface FileDiff {
    file: string;
    status: string;
    removed: { line: number; text: string }[];
    added: string[];
  }

  function diffOf(commit: string): FileDiff[] {
    const text = tryGit(repo, "show", "--format=", "-U0", "--no-renames", "--no-color", commit);
    if (text === undefined || text.length > 2_000_000) return [];
    const out: FileDiff[] = [];
    let cur: FileDiff | undefined;
    let old = 0;
    for (const line of text.split("\n")) {
      if (line.startsWith("diff --git ")) {
        cur = undefined;
        continue;
      }
      if (line.startsWith("+++ ")) {
        const file = line.slice(4).replace(/^b\//, "");
        if (file !== "/dev/null") {
          cur = { file, status: "M", removed: [], added: [] };
          out.push(cur);
        }
        continue;
      }
      if (line.startsWith("--- ")) continue;
      const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
      if (hunk !== null) {
        old = Number(hunk[1]);
        continue;
      }
      if (cur === undefined) continue;
      if (line.startsWith("-")) cur.removed.push({ line: old++, text: line.slice(1) });
      else if (line.startsWith("+")) cur.added.push(line.slice(1));
    }
    return out;
  }


  function treeAt(commit: string): { dir: string; refreshMs: number; warm: boolean; homes: number } {
    const dir = join(mkdtempSync(join(tmpdir(), "advice-repos-")), "tree");
    git(repo, "worktree", "add", "--detach", "--quiet", dir, commit);
    if (options.config !== undefined) copyFileSync(options.config, join(dir, "coherence.config.json"));
    const sha = git(dir, "rev-parse", "HEAD").trim();
    const cached = options.indexCache === undefined ? undefined : join(options.indexCache, `${sha}.json`);
    const kept = join(dir, advice.ADVICE_DIR, "advice.json");
    const t0 = performance.now();
    if (cached !== undefined && existsSync(cached)) {
      mkdirSync(dirname(kept), { recursive: true });
      copyFileSync(cached, kept);
    } else if (options.indexCache !== undefined) {
      // The index alone: skips the 5,000-commit mirror-history diff, while still mining bounded migration arrows so cached indexes match --refresh.
      const mirrors = resolve(dirname(cli), "readings/mirrors/mirrors.ts");
      const script = `const { readMirrors } = await import(${JSON.stringify(mirrors)}); const { recordAdviceIndex } = await import(${JSON.stringify(resolve(dirname(cli), "readings/mirrors/advice.ts"))}); const r = await readMirrors(process.argv[1], { history: false, migrations: true }); if (r.advice !== undefined) recordAdviceIndex(process.argv[1], r.advice);`;
      spawnSync("node", ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script, dir], { cwd: dir, env, encoding: "utf8", timeout: 600_000 });
      if (existsSync(kept)) {
        mkdirSync(options.indexCache, { recursive: true });
        copyFileSync(kept, `${cached!}.${process.pid}`);
        renameSync(`${cached!}.${process.pid}`, cached!);
      }
    } else spawnSync("node", ["--disable-warning=ExperimentalWarning", cli, "query", "mirrors", "--refresh"], { cwd: dir, env, encoding: "utf8", timeout: 600_000 });
    const refreshMs = Math.round(performance.now() - t0);
    // Warm where the hook will look: the tree's root, or a project nested in it (a folder with a config of its own), which a refresh from the root reads.
    const projects = [dir, ...(tryGit(dir, "ls-files", "*coherence.config.json") ?? "").split("\n").filter((f) => f.includes("/")).map((f) => join(dir, dirname(f)))];
    const indexes = projects.map((p) => advice.loadAdvice(p)).filter((l) => l !== undefined);
    const homes = indexes.reduce((n, l) => n + l.index.constants.length + l.index.lists.length + l.index.rules.length + l.index.parsers.length, 0);
    return { dir, refreshMs, warm: indexes.length > 0, homes };
  }

  function drop(dir: string): void {
    tryGit(repo, "worktree", "remove", "--force", dir);
    rmSync(resolve(dir, ".."), { recursive: true, force: true });
  }


  function hook(tree: string, event: string, body: Record<string, unknown>): { context: string; ms: number; exit: number } {
    const t0 = performance.now();
    const r = spawnSync("node", ["--disable-warning=ExperimentalWarning", cli, "hook", event], { cwd: tree, env, input: JSON.stringify({ cwd: tree, hook_event_name: event, ...body }), encoding: "utf8", timeout: 60_000 });
    const ms = Math.round(performance.now() - t0);
    let context = "";
    try {
      context = (JSON.parse(r.stdout || "{}") as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? "";
    } catch {
      context = "";
    }
    return { context: context.split("\n").filter((l) => l.startsWith("Restatement:")).join("\n"), ms, exit: r.status ?? -1 };
  }

  interface Step {
    file: string;
    tool: "Write" | "Edit";
    input: Record<string, unknown>;
    after: string;
  }

  /** One commit's code writes, in the order git lists its files: a new file written whole, a changed one as an edit of the lines it added. */
  function stepsOf(commit: string, tree: string, only?: (f: string) => boolean): Step[] {
    const diffs = diffOf(commit).filter((d) => code(d.file) && (only === undefined || only(d.file)));
    return diffs.flatMap((d) => {
      const after = tryGit(repo, "show", `${commit}:${d.file}`);
      if (after === undefined) return [];
      const path = join(tree, d.file);
      const isNew = !existsSync(path);
      return [isNew ? { file: d.file, tool: "Write" as const, input: { file_path: path, content: after }, after } : { file: d.file, tool: "Edit" as const, input: { file_path: path, old_string: d.removed.map((r) => r.text).join("\n"), new_string: d.added.join("\n") }, after }];
    });
  }

  interface Fired {
    message: string;
    copyLines: string;
    homeLines: string;
  }

  /** A write as a session makes it: the hook before, the write landed, the hook after; with the in-process lookup timed, and each message's lines read while the tree is as it was. */
  function land(tree: string, session: string, step: Step): { context: string; ms: number; exit: number; lookupMs: number; fired: Fired[] } {
    const path = String(step.input["file_path"]);
    const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
    const text = String(step.input["content"] ?? step.input["new_string"] ?? "");
    const before = hook(tree, "PreToolUse", { session_id: session, tool_name: step.tool, tool_input: step.input });
    // The project the hook answers for: the nearest folder above the written file that holds a config or a kept index, or the tree itself;
    // the lookup is timed at the nearest, and each message is matched against both.
    const t0 = performance.now();
    const lookups = [...new Set([projectOf(tree, step.file), tree])].map((project) => {
      const rel = project === tree ? step.file : step.file.slice(project.length - tree.length).replace(/^\//, "");
      const kept = advice.loadAdvice(project);
      return { project, kept, found: kept === undefined ? [] : advice.adviceFor(advice.withOverlay(project, session, kept), rel, text, existing) };
    });
    const lookupMs = performance.now() - t0;
    const fired = before.context === "" ? [] : before.context.split("\n").map((message) => {
      const hit = lookups.find((l) => l.found.some((a) => a.text === message)) ?? lookups.find((l) => { const f = /`[^`]+` in ([^\s:]+):\d+/.exec(message)?.[1]; return f !== undefined && existsSync(join(l.project, f)); }) ?? lookups[0]!;
      return describe(hit.project, message, text, hit.found.find((a) => a.text === message), hit.kept);
    });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, step.after);
    hook(tree, "PostToolUse", { session_id: session, tool_name: step.tool, tool_input: step.input, tool_response: {} });
    return { ...before, lookupMs, fired };
  }

  const oneLine = (s: string): string => s.replace(/\t/g, " ").replace(/\r?\n/g, " \\n ");

  function projectOf(tree: string, file: string): string {
    const parts = file.split("/").slice(0, -1);
    for (let i = parts.length; i > 0; i--) {
      const dir = join(tree, ...parts.slice(0, i));
      if (existsSync(join(dir, "coherence.config.json")) || existsSync(join(dir, ".coherence", "mirrors", "advice.json"))) return dir;
    }
    return tree;
  }

  function describe(tree: string, message: string, text: string, a: ReturnType<typeof advice.adviceFor>[number] | undefined, kept: ReturnType<typeof advice.loadAdvice>): Fired {
    const at = /`([^`]+)` in ([^\s:]+):(\d+)/.exec(message);
    let homeLines = "";
    if (at !== null) {
      try {
        const lines = readFileSync(join(tree, at[2]!), "utf8").split("\n");
        const start = Number(at[3]) - 1;
        const end = lines.findIndex((l, k) => k > start && /^[}\]]|;\s*$/.test(l));
        homeLines = lines.slice(start, Math.min(end < 0 ? start + 6 : end + 1, start + 8)).map((l, k) => `L${start + k + 1}: ${l}`).join("\n");
      } catch {
        homeLines = "";
      }
    }
    // What the copy looks like: the written lines holding the home's value, members, words, or parse.
    const needles: string[] = [];
    const index = kept?.index;
    if (a !== undefined && index !== undefined) {
      if (a.cls === "constant") needles.push(...index.constants.filter((c) => c.name === a.home.name && c.file === a.home.file).map((c) => c.value));
      if (a.cls === "list") needles.push(...index.lists.filter((l) => l.name === a.home.name && l.file === a.home.file).flatMap((l) => l.members.flatMap((m) => [`"${m}"`, `'${m}'`, `\`${m}\``])));
      if (a.cls === "rule") needles.push(...index.rules.filter((r) => r.name === a.home.name && r.file === a.home.file).flatMap((r) => r.atoms));
      if (a.cls === "parser") needles.push("JSON.parse");
    }
    if (needles.length === 0) needles.push(...[...message.matchAll(/"((?:\\.|[^"\\])+)" is `/g)].map((m) => m[1]!));
    const copyLines = text
      .split("\n")
      .map((l, k) => [l, k] as const)
      .filter(([l]) => needles.some((n) => n !== "" && l.includes(n)))
      .slice(0, 6)
      .map(([l, k]) => `L${k + 1}: ${l.trim()}`)
      .join("\n");
    return { message, copyLines, homeLines };
  }


  return { cli, repo, env, git, tryGit, advice, diffOf, treeAt, drop, hook, stepsOf, land, oneLine, projectOf };
}

export type Replayer = Awaited<ReturnType<typeof replayer>>;
export type Fired = { message: string; copyLines: string; homeLines: string };
