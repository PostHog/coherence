import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, utimesSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { crc32, gunzipSync, gzipSync } from "node:zlib";
import { execFileSync, spawn, writeAtomically } from "../../core/index.ts";
import { storeVersion } from "../../records/index.ts";

const MAX_SEGMENTS = 32;
const ANCESTRY_WALK = 10_000;
const PACK = "pack";
const PACK_SHAPE = "kept-pack-5";
const INDEX_LENGTH_BYTES = 4;
const UNUSED_SEGMENT_MS = 3 * 24 * 60 * 60 * 1000;
const UNFINISHED_WRITE_MS = 60 * 60 * 1000;

export type HistoryRow = [sha: string, subject: string, lines: number];
export type PathEntry = [row: number, created: 0 | 1, added: string[], removed: string[]];

interface Segment {
  file: string;
  top: string;
  base: string | undefined;
}

export interface LogRead {
  lines: AsyncIterable<string>;
  ended(): { error?: Error; code: number | null };
  isFailed(): boolean;
}

export interface HistoryPack {
  rows: readonly HistoryRow[];
  tail: number | undefined;
  order: readonly string[] | undefined;
  groupNames(): string[];
  group(name: string): PathEntry[];
}

export interface HistoryPackContent {
  rows: readonly HistoryRow[];
  tail: number | undefined;
  order?: readonly string[] | undefined;
  groups: ReadonlyMap<string, readonly PathEntry[]>;
}

export interface KeptHistory {
  fresh: LogRead | undefined;
  packs: readonly HistoryPack[];
  order: readonly string[] | undefined;
  keep(content: HistoryPackContent, packsReached: number, isCut: boolean): void;
}

export function gitText(root: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

export function logShapeOf(root: string): string {
  const [top, prefix, infoAttributes, shallow] = (gitText(root, ["rev-parse", "--show-toplevel", "--show-prefix", "--git-path", "info/attributes", "--git-path", "shallow"]) ?? "").split("\n");
  const attributeFiles = top === undefined || top === "" ? [] : (gitText(top, ["ls-files", "-z", "--", ":(glob)**/.gitattributes"]) ?? "").split("\0").filter((file) => file !== "");
  const attributes = attributeFiles.map((file) => `${file}\0${readText(resolve(top!, file))}`);
  const infoText = infoAttributes === undefined ? "" : readText(resolve(root, infoAttributes));
  const config = gitText(root, ["config", "-z", "--get-regexp", "^(diff\\.|core\\.attributesfile$)"]) ?? "";
  const shallowEdge = shallow === undefined ? "" : readText(resolve(root, shallow));
  return createHash("sha256").update([prefix ?? "", config, shallowEdge, infoText, ...attributes].join("\0")).digest("hex");
}

export function sharedDir(root: string): string | undefined {
  const common = gitText(root, ["rev-parse", "--git-common-dir"]);
  return common === undefined || common === "" ? undefined : join(resolve(root, common), "coherence", "mirrors");
}

function segmentPattern(name: string, keyHash: string): RegExp {
  return new RegExp(`^${name}\\.${keyHash}\\.([0-9a-f]{40,64})\\.([0-9a-f]{40,64}|root)\\.${PACK}$`);
}

function segmentsByTop(dir: string, pattern: RegExp): Map<string, Segment[]> {
  const byTop = new Map<string, Segment[]>();
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return byTop;
  }
  for (const file of files) {
    const match = pattern.exec(file);
    if (match === null) continue;
    const segment = { file, top: match[1]!, base: match[2] === "root" ? undefined : match[2] };
    byTop.set(segment.top, [...(byTop.get(segment.top) ?? []), segment]);
  }
  return byTop;
}

function firstParentAncestry(root: string, commit: string): { positions: Map<string, number>; newestMerge: number } {
  const listed = gitText(root, ["rev-list", "--first-parent", "--parents", `--max-count=${ANCESTRY_WALK}`, "--end-of-options", commit]) ?? "";
  const positions = new Map<string, number>();
  let newestMerge = Number.POSITIVE_INFINITY;
  for (const row of listed.split("\n")) {
    const shas = row.split(" ");
    if (shas[0] === undefined || shas[0] === "") break;
    if (shas.length > 2) newestMerge = Math.min(newestMerge, positions.size);
    positions.set(shas[0], positions.size);
  }
  return { positions, newestMerge };
}

function chainFrom(top: string, byTop: ReadonlyMap<string, Segment[]>, positions: ReadonlyMap<string, number>, room: number): Segment[] | undefined {
  if (room === 0) return undefined;
  const segments = byTop.get(top) ?? [];
  const candidates = [...segments.filter((segment) => segment.base === undefined), ...segments.filter((segment) => segment.base !== undefined)];
  for (const segment of candidates) {
    if (segment.base === undefined) return [segment];
    if ((positions.get(segment.base) ?? -1) <= positions.get(top)!) continue;
    const older = chainFrom(segment.base, byTop, positions, room - 1);
    if (older !== undefined) return [segment, ...older];
  }
  return undefined;
}

function adoptableChain(root: string, commit: string, byTop: ReadonlyMap<string, Segment[]>): { chain: Segment[]; isLinear: boolean } {
  if (byTop.size === 0) return { chain: [], isLinear: true };
  const { positions, newestMerge } = firstParentAncestry(root, commit);
  const newestKept = [...positions.keys()].find((sha) => byTop.has(sha));
  if (newestKept === undefined) return { chain: [], isLinear: true };
  return { chain: chainFrom(newestKept, byTop, positions, MAX_SEGMENTS - 1) ?? [], isLinear: newestMerge >= positions.get(newestKept)! };
}

export function touch(path: string, now: Date): void {
  try {
    utimesSync(path, now, now);
  } catch {
    return;
  }
}

export function sweep(dir: string, name: string, now: number): void {
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return;
  }
  for (const file of files) {
    if (!file.startsWith(`${name}.`)) continue;
    const path = join(dir, file);
    const maxAgeMs = file.endsWith(".tmp") ? UNFINISHED_WRITE_MS : UNUSED_SEGMENT_MS;
    try {
      if (now - statSync(path).mtimeMs >= maxAgeMs) rmSync(path, { force: true });
    } catch {
      continue;
    }
  }
}

async function* noLines(): AsyncGenerator<string> {
  yield* [];
}

const emptyLog = (): LogRead => ({ lines: noLines(), ended: () => ({ code: 0 }), isFailed: () => false });

export function gitLog(root: string, args: readonly string[], input?: string): LogRead {
  let error: Error | undefined;
  let code: number | null = 0;
  let hasLogEnded = false;
  async function* lines(): AsyncGenerator<string> {
    const child = spawn("git", ["log", ...args], { cwd: root, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"] });
    child.stdin?.on("error", (err) => {
      error ??= err;
    });
    child.stdin?.end(input);
    let exited = false;
    const closed = new Promise<void>((resolveClosed) => {
      child.on("error", (err) => {
        error = err;
        exited = true;
        resolveClosed();
      });
      child.on("close", (exit) => {
        code = exit;
        exited = true;
        resolveClosed();
      });
    });
    const stream = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    try {
      for await (const line of stream) yield line;
      hasLogEnded = true;
    } finally {
      stream.close();
      if (!exited) child.kill();
      await closed;
    }
  }
  return { lines: lines(), ended: () => (error === undefined ? { code } : { error, code }), isFailed: () => error !== undefined || (hasLogEnded && code !== 0) };
}

function blockAt(path: string, position: number, length: number): Buffer | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, "r");
    const block = Buffer.allocUnsafe(length);
    return readSync(descriptor, block, 0, length, position) === length ? block : undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export const diffPathOf = (diffLine: string): string => diffLine.slice(diffLine.lastIndexOf(" b/") + 3);

function groupsFromGit(root: string, options: readonly string[], paths: readonly string[], rows: readonly HistoryRow[]): Map<string, PathEntry[]> {
  const rowBySha = new Map(rows.map(([sha], row) => [sha, row]));
  const log = execFileSync("git", ["log", ...options, "--no-walk=unsorted", "--stdin", "--", ...paths], { cwd: root, input: `${[...rowBySha.keys()].join("\n")}\n`, encoding: "utf8", maxBuffer: Number.POSITIVE_INFINITY, stdio: ["pipe", "pipe", "ignore"] });
  const groups = new Map<string, PathEntry[]>();
  let row: number | undefined;
  let entry: PathEntry | undefined;
  for (const line of log.split("\n")) {
    if (line.startsWith("@@@")) {
      row = rowBySha.get(line.slice(3).split("\t")[0]!);
      entry = undefined;
      continue;
    }
    if (row === undefined) continue;
    if (line.startsWith("diff --git ")) {
      const path = diffPathOf(line);
      entry = [row, 0, [], []];
      const list = groups.get(path) ?? [];
      if (list[list.length - 1]?.[0] === row) list.pop();
      list.push(entry);
      groups.set(path, list);
      continue;
    }
    if (entry === undefined) continue;
    if (line.startsWith("new file mode")) {
      entry[1] = 1;
      continue;
    }
    if (line.startsWith("+++") || line.startsWith("---") || (!line.startsWith("+") && !line.startsWith("-"))) continue;
    (line.startsWith("+") ? entry[2] : entry[3]).push(line.slice(1));
  }
  return groups;
}

function readPack(path: string, readFromGit: (rows: readonly HistoryRow[]) => Map<string, PathEntry[]>): HistoryPack | undefined {
  let descriptor: number | undefined;
  try {
    touch(path, new Date());
    descriptor = openSync(path, "r");
    const lengthBuffer = Buffer.allocUnsafe(INDEX_LENGTH_BYTES);
    if (readSync(descriptor, lengthBuffer, 0, INDEX_LENGTH_BYTES, 0) !== INDEX_LENGTH_BYTES) return undefined;
    const indexLength = lengthBuffer.readUInt32BE(0);
    const indexBuffer = Buffer.allocUnsafe(indexLength);
    if (readSync(descriptor, indexBuffer, 0, indexLength, INDEX_LENGTH_BYTES) !== indexLength) return undefined;
    const index = JSON.parse(gunzipSync(indexBuffer).toString("utf8")) as {
      rows: HistoryRow[];
      tail: number | null;
      order: string[] | null;
      groups: [string, number, number, number][];
    };
    const blocksOffset = INDEX_LENGTH_BYTES + indexLength;
    const expectedBlocksLength = index.groups.reduce((end, [, offset, length]) => (offset === end ? end + length : Number.NaN), 0);
    if (fstatSync(descriptor).size !== blocksOffset + expectedBlocksLength) return undefined;
    const groups = new Map<string, [number, number, number]>(index.groups.map(([name, offset, length, checksum]) => [name, [offset, length, checksum]]));
    let readInstead: Map<string, PathEntry[]> | undefined;
    return {
      rows: index.rows,
      tail: index.tail === null ? undefined : index.tail,
      order: index.order === null ? undefined : index.order,
      groupNames: () => [...groups.keys()],
      group(name) {
        const span = groups.get(name);
        if (span === undefined) return [];
        const [offset, length, checksum] = span;
        if (readInstead !== undefined) return readInstead.get(name) ?? [];
        const block = blockAt(path, blocksOffset + offset, length);
        if (block !== undefined && crc32(block) === checksum) return JSON.parse(gunzipSync(block).toString("utf8")) as PathEntry[];
        rmSync(path, { force: true });
        readInstead = readFromGit(index.rows);
        return readInstead.get(name) ?? [];
      },
    };
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function writePack(dir: string, file: string, content: HistoryPackContent): void {
  try {
    const blocks: Buffer[] = [];
    const groups: [string, number, number, number][] = [];
    let offset = 0;
    for (const [group, entries] of content.groups) {
      const block = gzipSync(JSON.stringify(entries), { level: 1 });
      groups.push([group, offset, block.length, crc32(block)]);
      blocks.push(block);
      offset += block.length;
    }
    const index = gzipSync(JSON.stringify({ rows: content.rows, tail: content.tail ?? null, order: content.order ?? null, groups }), { level: 1 });
    const indexLength = Buffer.alloc(INDEX_LENGTH_BYTES);
    indexLength.writeUInt32BE(index.length);
    writeAtomically(join(dir, file), Buffer.concat([indexLength, index, ...blocks]));
  } catch {
    return;
  }
}

function walkOrder(root: string, options: readonly string[], commit: string, paths: readonly string[]): string[] | undefined {
  return gitText(root, ["log", ...options, "--format=@@@%H", "--end-of-options", commit, "--", ...paths])
    ?.split("\n")
    .filter((line) => line.startsWith("@@@"))
    .map((line) => line.slice(3));
}

function adoptedReading(root: string, dir: string, commit: string, paths: readonly string[], chain: readonly Segment[], isLinear: boolean, options: readonly string[], walkOptions: readonly string[]): { adopted: readonly Segment[]; packs: HistoryPack[]; order: string[] | undefined } {
  const opened = chain.map((segment) => readPack(join(dir, segment.file), (rows) => groupsFromGit(root, options, paths, rows)));
  if (chain.length === 0 || !opened.every((pack) => pack !== undefined)) return { adopted: [], packs: [], order: undefined };
  if (isLinear) return { adopted: chain, packs: opened as HistoryPack[], order: undefined };
  const order = walkOrder(root, walkOptions, commit, paths);
  return order === undefined ? { adopted: [], packs: [], order: undefined } : { adopted: chain, packs: opened as HistoryPack[], order };
}

function uncoveredLog(root: string, options: readonly string[], paths: readonly string[], order: readonly string[], packs: readonly HistoryPack[]): LogRead {
  const covered = new Set(packs.flatMap((pack) => pack.rows.map(([sha]) => sha)));
  const uncovered = order.filter((sha) => !covered.has(sha));
  return uncovered.length === 0 ? emptyLog() : gitLog(root, [...options, "--no-walk=unsorted", "--stdin", "--", ...paths], `${uncovered.join("\n")}\n`);
}

export function keptHistoryPacks(root: string, options: readonly string[], walkOptions: readonly string[], rev: string, paths: readonly string[], key: string): KeptHistory {
  const dir = sharedDir(root);
  const commit = gitText(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
  if (dir === undefined || commit === undefined) return { fresh: gitLog(root, [...options, "--end-of-options", commit ?? rev, "--", ...paths]), packs: [], order: undefined, keep: () => undefined };
  const fullKey = JSON.stringify({ options, paths, key, writer: storeVersion(root, PACK_SHAPE, ["readings/mirrors/kept-log.ts"]), logShape: logShapeOf(root) });
  const keyHash = createHash("sha256").update(fullKey).digest("hex").slice(0, 16);
  const { chain, isLinear } = adoptableChain(root, commit, segmentsByTop(dir, segmentPattern("history", keyHash)));
  const { adopted, packs, order } = adoptedReading(root, dir, commit, paths, chain, isLinear, options, walkOptions);
  const adoptedTop = adopted[0]?.top;
  const rangeLog = (): LogRead | undefined => (adoptedTop === commit ? undefined : gitLog(root, [...options, "--end-of-options", adoptedTop === undefined ? commit : `${adoptedTop}..${commit}`, "--", ...paths]));
  const fresh = order !== undefined ? uncoveredLog(root, options, paths, order, packs) : rangeLog();
  return {
    fresh,
    packs,
    order,
    keep(content, packsReached, isCut) {
      const now = new Date();
      for (const segment of adopted) touch(join(dir, segment.file), now);
      if (fresh !== undefined && !fresh.isFailed()) {
        const base = adoptedTop === undefined || (isCut && packsReached === 0) ? null : adoptedTop;
        writePack(dir, `history.${keyHash}.${commit}.${base ?? "root"}.${PACK}`, content);
      }
      sweep(dir, "history", now.getTime());
    },
  };
}
