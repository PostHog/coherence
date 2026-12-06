import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { crc32, gunzipSync, gzipSync } from "node:zlib";
import { execFileSync, spawn } from "../../core/index.ts";
import { storeVersion } from "../../records/index.ts";
import { MIRRORS_DIR } from "./recorded.ts";

const MAX_SEGMENTS = 32;
const ANCESTRY_WALK = 10_000;
const PACK = "pack";
const PACK_SHAPE = "kept-pack-4";
const INDEX_LENGTH_BYTES = 4;
const UNUSED_SEGMENT_MS = 3 * 24 * 60 * 60 * 1000;
const UNFINISHED_WRITE_MS = 60 * 60 * 1000;
const LEGACY_SEGMENT = /^\.[0-9a-f]{12}\.(pack|log\.gz)$/;

interface Segment {
  file: string;
  top: string;
  base: string | undefined;
}

export interface LogRead {
  lines: AsyncIterable<string>;
  ended(): { error?: Error; code: number | null };
}

function gitText(root: string, args: readonly string[]): string | undefined {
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

function logShapeOf(root: string): string {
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

interface Ancestry {
  positions: Map<string, number>;
  newestMerge: number;
}

function firstParentAncestry(root: string, commit: string): Ancestry {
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
  for (const file of files) if (file.startsWith(`${name}.`)) removeOlderThan(join(dir, file), file.endsWith(".tmp") ? UNFINISHED_WRITE_MS : UNUSED_SEGMENT_MS, now);
}

function removeOlderThan(path: string, ageMs: number, now: number): void {
  try {
    if (now - statSync(path).mtimeMs >= ageMs) rmSync(path, { force: true });
  } catch {
    return;
  }
}

function removeLegacy(root: string, name: string): void {
  const dir = join(root, MIRRORS_DIR);
  try {
    for (const file of readdirSync(dir)) if (file === `${name}.json` || (file.startsWith(`${name}.`) && LEGACY_SEGMENT.test(file.slice(name.length)))) rmSync(join(dir, file), { force: true });
  } catch {
    return;
  }
}

export interface Pack<Row> {
  rows: readonly Row[];
  tail: number | undefined;
  order: readonly string[] | undefined;
  groupNames(): string[];
  group(name: string): unknown[];
}

export interface PackContent<Row> {
  rows: readonly Row[];
  tail: number | undefined;
  order?: readonly string[] | undefined;
  groups: ReadonlyMap<string, readonly unknown[]>;
}

export interface KeptPacks<Row> {
  fresh: LogRead | undefined;
  packs: readonly Pack<Row>[];
  order: readonly string[] | undefined;
  keep(content: PackContent<Row>, packsReached: number, isCut: boolean): void;
}

interface GitLog extends LogRead {
  isFailed(): boolean;
}

export interface Walk<Row> {
  options: readonly string[];
  shaOf(row: Row): string;
}

async function* noLines(): AsyncGenerator<string> {
  yield* [];
}

const emptyLog = (): GitLog => ({ lines: noLines(), ended: () => ({ code: 0 }), isFailed: () => false });

function gitLog(root: string, args: readonly string[], input?: string): GitLog {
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
    const closed = new Promise<void>((resolve) => {
      child.on("error", (err) => {
        error = err;
        exited = true;
        resolve();
      });
      child.on("close", (exit) => {
        code = exit;
        exited = true;
        resolve();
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

function isGroupIndex(entry: unknown): entry is [string, number, number, number] {
  return Array.isArray(entry) && entry.length === 4 && typeof entry[0] === "string" && Number.isSafeInteger(entry[1]) && Number.isSafeInteger(entry[2]) && Number.isSafeInteger(entry[3]);
}

interface PackHeader {
  key: string;
  top: string;
  base: string | null;
}

function readPack<Row>(path: string, header: PackHeader, isRow: (row: unknown) => row is Row): Pack<Row> | undefined {
  try {
    const bytes = readFileSync(path);
    const indexEnd = INDEX_LENGTH_BYTES + bytes.readUInt32BE(0);
    const index = JSON.parse(gunzipSync(bytes.subarray(INDEX_LENGTH_BYTES, indexEnd)).toString("utf8")) as Partial<PackHeader> & { rows?: unknown; tail?: unknown; groups?: unknown };
    if (index.key !== header.key || index.top !== header.top || index.base !== header.base) return undefined;
    const order = (index as { order?: unknown }).order;
    if (!Array.isArray(index.rows) || !index.rows.every(isRow) || (index.tail !== null && !Number.isSafeInteger(index.tail)) || !Array.isArray(index.groups) || !index.groups.every(isGroupIndex)) return undefined;
    if (order !== null && !(Array.isArray(order) && order.every((sha) => typeof sha === "string"))) return undefined;
    const blocks = bytes.subarray(indexEnd);
    if (index.groups.reduce((end, [, offset, length]) => (offset === end ? end + length : Number.NaN), 0) !== blocks.length) return undefined;
    if (!index.groups.every(([, offset, length, checksum]) => crc32(blocks.subarray(offset, offset + length)) === checksum)) return undefined;
    const groups = new Map(index.groups.map(([name, offset, length]) => [name, blocks.subarray(offset, offset + length)]));
    return {
      rows: index.rows,
      tail: index.tail === null ? undefined : (index.tail as number),
      order: order === null ? undefined : (order as string[]),
      groupNames: () => [...groups.keys()],
      group(name) {
        const block = groups.get(name);
        if (block === undefined) return [];
        try {
          const entries = JSON.parse(gunzipSync(block).toString("utf8")) as unknown;
          if (Array.isArray(entries)) return entries;
        } catch (error) {
          rmSync(path, { force: true });
          throw error;
        }
        rmSync(path, { force: true });
        throw new Error(`kept pack ${path} holds a block that is not a list`);
      },
    };
  } catch {
    return undefined;
  }
}

function writePack<Row>(dir: string, file: string, header: PackHeader, content: PackContent<Row>): string | undefined {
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
    const index = gzipSync(JSON.stringify({ ...header, rows: content.rows, tail: content.tail ?? null, order: content.order ?? null, groups }), { level: 1 });
    const indexLength = Buffer.alloc(INDEX_LENGTH_BYTES);
    indexLength.writeUInt32BE(index.length);
    mkdirSync(dir, { recursive: true });
    const unfinished = join(dir, `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    writeFileSync(unfinished, Buffer.concat([indexLength, index, ...blocks]));
    renameSync(unfinished, join(dir, file));
    return file;
  } catch {
    return undefined;
  }
}

function walkOrder(root: string, options: readonly string[], commit: string, paths: readonly string[]): string[] | undefined {
  return gitText(root, ["log", ...options, "--format=@@@%H", "--end-of-options", commit, "--", ...paths])
    ?.split("\n")
    .filter((line) => line.startsWith("@@@"))
    .map((line) => line.slice(3));
}

function adoptedReading<Row>(root: string, dir: string, commit: string, paths: readonly string[], chain: readonly Segment[], isLinear: boolean, header: (segment: Segment) => PackHeader, isRow: (row: unknown) => row is Row, walk: Walk<Row> | undefined): { adopted: readonly Segment[]; packs: Pack<Row>[]; order: string[] | undefined } {
  const opened = chain.map((segment) => readPack(join(dir, segment.file), header(segment), isRow));
  if (chain.length === 0 || !opened.every((pack) => pack !== undefined)) return { adopted: [], packs: [], order: undefined };
  if (isLinear || walk === undefined) return { adopted: chain, packs: opened as Pack<Row>[], order: undefined };
  const order = walkOrder(root, walk.options, commit, paths);
  return order === undefined ? { adopted: [], packs: [], order: undefined } : { adopted: chain, packs: opened as Pack<Row>[], order };
}

function uncoveredLog<Row>(root: string, options: readonly string[], paths: readonly string[], order: readonly string[], packs: readonly Pack<Row>[], shaOf: (row: Row) => string): GitLog {
  const covered = new Set(packs.flatMap((pack) => pack.rows.map(shaOf)));
  const uncovered = order.filter((sha) => !covered.has(sha));
  return uncovered.length === 0 ? emptyLog() : gitLog(root, [...options, "--no-walk=unsorted", "--stdin", "--", ...paths], `${uncovered.join("\n")}\n`);
}

export function keptPacks<Row>(root: string, name: string, options: readonly string[], rev: string, paths: readonly string[], keyOf: () => string, isRow: (row: unknown) => row is Row, walk?: Walk<Row>): KeptPacks<Row> {
  removeLegacy(root, name);
  const dir = sharedDir(root);
  const commit = gitText(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
  if (dir === undefined || commit === undefined) return { fresh: gitLog(root, [...options, "--end-of-options", commit ?? rev, "--", ...paths]), packs: [], order: undefined, keep: () => undefined };
  const fullKey = JSON.stringify({ options, paths, key: keyOf(), writer: storeVersion(root, PACK_SHAPE, ["readings/mirrors/kept-log.ts"]), logShape: logShapeOf(root) });
  const keyHash = createHash("sha256").update(fullKey).digest("hex").slice(0, 16);
  const { chain, isLinear } = adoptableChain(root, commit, segmentsByTop(dir, segmentPattern(name, keyHash)));
  const { adopted, packs, order } = adoptedReading(root, dir, commit, paths, chain, isLinear, (segment) => ({ key: fullKey, top: segment.top, base: segment.base ?? null }), isRow, walk);
  const adoptedTop = adopted[0]?.top;
  const rangeLog = (): GitLog | undefined => (adoptedTop === commit ? undefined : gitLog(root, [...options, "--end-of-options", adoptedTop === undefined ? commit : `${adoptedTop}..${commit}`, "--", ...paths]));
  const fresh = order !== undefined && walk !== undefined ? uncoveredLog(root, options, paths, order, packs, walk.shaOf) : rangeLog();
  return {
    fresh,
    packs,
    order,
    keep(content, packsReached, isCut) {
      const now = new Date();
      for (const segment of adopted) touch(join(dir, segment.file), now);
      if (fresh !== undefined && !fresh.isFailed()) {
        const base = adoptedTop === undefined || (isCut && packsReached === 0) ? null : adoptedTop;
        writePack(dir, `${name}.${keyHash}.${commit}.${base ?? "root"}.${PACK}`, { key: fullKey, top: commit, base }, content);
      }
      sweep(dir, name, now.getTime());
    },
  };
}
