import { closeSync, createReadStream, createWriteStream, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createGunzip, createGzip, gunzipSync, gzipSync } from "node:zlib";
import { execFileSync, spawn, writeAtomically } from "../../core/index.ts";
import { MIRRORS_DIR } from "./recorded.ts";

const MAX_SEGMENTS = 32;
const LINES = "log.gz";
const PACK = "pack";
const INDEX_LENGTH_BYTES = 4;

interface Manifest {
  commit: string;
  key: string;
  segmentsNewestFirst: string[];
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

function isSegmentOf(name: string, extension: string, segment: unknown): segment is string {
  return typeof segment === "string" && segment.startsWith(`${name}.`) && segment.endsWith(`.${extension}`) && /^\.[0-9a-f]{12}$/.test(segment.slice(name.length, -extension.length - 1));
}

function readManifest(path: string, name: string, extension: string): Manifest | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Manifest>;
    if (typeof parsed.commit !== "string" || !/^[0-9a-f]{40,64}$/.test(parsed.commit) || typeof parsed.key !== "string" || !Array.isArray(parsed.segmentsNewestFirst)) return undefined;
    if (!parsed.segmentsNewestFirst.every((segment) => isSegmentOf(name, extension, segment))) return undefined;
    return { commit: parsed.commit, key: parsed.key, segmentsNewestFirst: parsed.segmentsNewestFirst };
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
  const [top, infoAttributes, shallow] = (gitText(root, ["rev-parse", "--show-toplevel", "--git-path", "info/attributes", "--git-path", "shallow"]) ?? "").split("\n");
  const attributeFiles = top === undefined || top === "" ? [] : (gitText(top, ["ls-files", "-z", "--", ":(glob)**/.gitattributes"]) ?? "").split("\0").filter((file) => file !== "").map((file) => resolve(top, file));
  const paths = infoAttributes === undefined ? attributeFiles : [...attributeFiles, resolve(root, infoAttributes)];
  const config = gitText(root, ["config", "-z", "--get-regexp", "^(diff\\.|core\\.attributesfile$)"]) ?? "";
  const shallowEdge = shallow === undefined ? "" : readText(resolve(root, shallow));
  return createHash("sha256").update([config, shallowEdge, ...paths.map((path) => `${path}\0${readText(path)}`)].join("\0")).digest("hex");
}

function isSingleParentChain(root: string, kept: string, commit: string): boolean {
  const listed = gitText(root, ["rev-list", "--parents", "--end-of-options", `${kept}..${commit}`]);
  if (listed === undefined || listed === "") return false;
  const rows = listed.split("\n").map((row) => row.split(" "));
  if (rows.some((row) => row.length !== 2)) return false;
  return rows[rows.length - 1]![1] === kept;
}

function openSegments(dir: string, segments: readonly string[]): number[] | undefined {
  const fds: number[] = [];
  for (const segment of segments) {
    try {
      fds.push(openSync(join(dir, segment), "r"));
    } catch {
      for (const fd of fds) closeSync(fd);
      return undefined;
    }
  }
  return fds;
}

interface SegmentWriter {
  name: string;
  write(line: string): Promise<void>;
  close(): Promise<boolean>;
}

function openSegment(dir: string, prefix: string): SegmentWriter {
  mkdirSync(dir, { recursive: true });
  const name = `${prefix}.${randomBytes(6).toString("hex")}.${LINES}`;
  const gzip = createGzip({ level: 1 });
  const file = createWriteStream(join(dir, name));
  gzip.pipe(file);
  let failed = false;
  const fail = (): void => {
    failed = true;
  };
  gzip.on("error", fail);
  file.on("error", fail);
  return {
    name,
    async write(line) {
      if (failed) return;
      if (gzip.write(`${line}\n`)) return;
      await new Promise<void>((resolve) => {
        const settle = (): void => {
          gzip.off("drain", settle);
          gzip.off("error", settle);
          file.off("close", settle);
          resolve();
        };
        gzip.on("drain", settle);
        gzip.on("error", settle);
        file.on("close", settle);
      });
    },
    async close() {
      gzip.end();
      if (!file.closed) await once(file, "close");
      return !failed;
    },
  };
}

function keepSegments(dir: string, name: string, manifestPath: string, next: Manifest | undefined): boolean {
  try {
    if (next === undefined) rmSync(manifestPath, { force: true });
    if (next !== undefined) writeAtomically(manifestPath, JSON.stringify(next));
    const live = new Set(next?.segmentsNewestFirst ?? []);
    for (const file of readdirSync(dir)) if ((isSegmentOf(name, LINES, file) || isSegmentOf(name, PACK, file)) && !live.has(file)) rmSync(join(dir, file), { force: true });
    return true;
  } catch {
    return false;
  }
}

export function keptLog(root: string, name: string, options: readonly string[], rev: string, paths: readonly string[], key: string): LogRead {
  const dir = join(root, MIRRORS_DIR);
  const manifestPath = join(dir, `${name}.json`);
  let error: Error | undefined;
  let code: number | null = 0;

  async function* lines(): AsyncGenerator<string> {
    const commit = gitText(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
    const fullKey = JSON.stringify({ options, paths, key, logShape: logShapeOf(root) });
    const kept = commit === undefined ? undefined : readManifest(manifestPath, name, LINES);
    const isChained = kept !== undefined && kept.key === fullKey && kept.segmentsNewestFirst.length < MAX_SEGMENTS && (kept.commit === commit || isSingleParentChain(root, kept.commit, commit!));
    const fds = isChained ? openSegments(dir, kept.segmentsNewestFirst) : undefined;
    const segments = fds === undefined ? [] : kept!.segmentsNewestFirst;
    const reached: string[] = [];
    const isUpToDate = fds !== undefined && kept!.commit === commit;
    let writer: SegmentWriter | undefined;
    let ranOut = false;
    let hasLogEnded = false;
    try {
      if (!isUpToDate) {
        writer = commit === undefined ? undefined : openSegment(dir, name);
        const from = fds === undefined ? (commit ?? rev) : `${kept!.commit}..${commit}`;
        const child = spawn("git", ["log", ...options, "--end-of-options", from, "--", ...paths], { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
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
          for await (const line of stream) {
            await writer?.write(line);
            yield line;
          }
          hasLogEnded = true;
        } finally {
          stream.close();
          if (!exited) child.kill();
          await closed;
        }
        if (error !== undefined || code !== 0) return;
      }
      for (const [segmentIndex, segment] of segments.entries()) {
        reached.push(segment);
        const file = createReadStream("", { fd: fds![segmentIndex]!, autoClose: true });
        const stream = createInterface({ input: file.pipe(createGunzip()), crlfDelay: Infinity });
        try {
          for await (const line of stream) yield line;
        } finally {
          stream.close();
          file.destroy();
        }
      }
      ranOut = true;
    } finally {
      for (const fd of (fds ?? []).slice(reached.length)) closeSync(fd);
      const isWritten = writer === undefined || (await writer.close());
      const isFailed = error !== undefined || (hasLogEnded && code !== 0);
      const next = commit !== undefined && !isFailed && isWritten ? { commit, key: fullKey, segmentsNewestFirst: [...(writer === undefined ? [] : [writer.name]), ...(ranOut ? segments : reached)] } : undefined;
      keepSegments(dir, name, manifestPath, next);
    }
  }

  return { lines: lines(), ended: () => (error === undefined ? { code } : { error, code }) };
}

export interface Pack<Row> {
  rows: readonly Row[];
  tail: number | undefined;
  groupNames(): string[];
  group(name: string): unknown[];
}

export interface PackContent<Row> {
  rows: readonly Row[];
  tail: number | undefined;
  groups: ReadonlyMap<string, readonly unknown[]>;
}

export interface KeptPacks<Row> {
  fresh: LogRead | undefined;
  packs: readonly Pack<Row>[];
  keep(content: PackContent<Row>, packsReached: number, isCut: boolean): void;
}

interface GitLog extends LogRead {
  isFailed(): boolean;
}

function gitLog(root: string, args: readonly string[]): GitLog {
  let error: Error | undefined;
  let code: number | null = 0;
  let hasLogEnded = false;
  async function* lines(): AsyncGenerator<string> {
    const child = spawn("git", ["log", ...args], { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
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

function isGroupIndex(entry: unknown): entry is [string, number, number] {
  return Array.isArray(entry) && entry.length === 3 && typeof entry[0] === "string" && Number.isSafeInteger(entry[1]) && Number.isSafeInteger(entry[2]);
}

function readPack<Row>(path: string, isRow: (row: unknown) => row is Row, onBrokenBlock: () => void): Pack<Row> | undefined {
  try {
    const bytes = readFileSync(path);
    const indexEnd = INDEX_LENGTH_BYTES + bytes.readUInt32BE(0);
    const index = JSON.parse(gunzipSync(bytes.subarray(INDEX_LENGTH_BYTES, indexEnd)).toString("utf8")) as { rows?: unknown; tail?: unknown; groups?: unknown };
    if (!Array.isArray(index.rows) || !index.rows.every(isRow) || (index.tail !== null && !Number.isSafeInteger(index.tail)) || !Array.isArray(index.groups) || !index.groups.every(isGroupIndex)) return undefined;
    const blocks = bytes.subarray(indexEnd);
    if (index.groups.reduce((end, [, offset, length]) => (offset === end ? end + length : Number.NaN), 0) !== blocks.length) return undefined;
    const groups = new Map(index.groups.map(([name, offset, length]) => [name, blocks.subarray(offset, offset + length)]));
    return {
      rows: index.rows,
      tail: index.tail === null ? undefined : (index.tail as number),
      groupNames: () => [...groups.keys()],
      group(name) {
        const block = groups.get(name);
        if (block === undefined) return [];
        try {
          const entries = JSON.parse(gunzipSync(block).toString("utf8")) as unknown;
          if (Array.isArray(entries)) return entries;
        } catch (error) {
          onBrokenBlock();
          throw error;
        }
        onBrokenBlock();
        throw new Error(`kept pack ${path} holds a block that is not a list`);
      },
    };
  } catch {
    return undefined;
  }
}

function writePack<Row>(dir: string, name: string, content: PackContent<Row>): string | undefined {
  try {
    const blocks: Buffer[] = [];
    const groups: [string, number, number][] = [];
    let offset = 0;
    for (const [group, entries] of content.groups) {
      const block = gzipSync(JSON.stringify(entries), { level: 1 });
      groups.push([group, offset, block.length]);
      blocks.push(block);
      offset += block.length;
    }
    const index = gzipSync(JSON.stringify({ rows: content.rows, tail: content.tail ?? null, groups }), { level: 1 });
    const indexLength = Buffer.alloc(INDEX_LENGTH_BYTES);
    indexLength.writeUInt32BE(index.length);
    mkdirSync(dir, { recursive: true });
    const segment = `${name}.${randomBytes(6).toString("hex")}.${PACK}`;
    writeFileSync(join(dir, segment), Buffer.concat([indexLength, index, ...blocks]));
    return segment;
  } catch {
    return undefined;
  }
}

export function keptPacks<Row>(root: string, name: string, options: readonly string[], rev: string, paths: readonly string[], key: string, isRow: (row: unknown) => row is Row): KeptPacks<Row> {
  const dir = join(root, MIRRORS_DIR);
  const manifestPath = join(dir, `${name}.json`);
  const commit = gitText(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
  const fullKey = JSON.stringify({ options, paths, key, logShape: logShapeOf(root) });
  const kept = commit === undefined ? undefined : readManifest(manifestPath, name, PACK);
  const isChained = kept !== undefined && kept.key === fullKey && kept.segmentsNewestFirst.length < MAX_SEGMENTS && (kept.commit === commit || isSingleParentChain(root, kept.commit, commit!));
  const opened = isChained ? kept.segmentsNewestFirst.map((segment) => readPack(join(dir, segment), isRow, () => rmSync(manifestPath, { force: true }))) : [];
  const isUsable = isChained && opened.every((pack) => pack !== undefined);
  const names = isUsable ? kept.segmentsNewestFirst : [];
  const packs = isUsable ? (opened as Pack<Row>[]) : [];
  const fresh = isUsable && kept.commit === commit ? undefined : gitLog(root, [...options, "--end-of-options", isUsable ? `${kept.commit}..${commit}` : (commit ?? rev), "--", ...paths]);
  return {
    fresh,
    packs,
    keep(content, packsReached, isCut) {
      const isFailed = fresh?.isFailed() === true;
      const isEmpty = content.rows.length === 0 && content.tail === undefined;
      const written = commit === undefined || isFailed || isEmpty ? undefined : writePack(dir, name, content);
      const live = isCut ? names.slice(0, packsReached) : names;
      const next = commit !== undefined && !isFailed && (isEmpty || written !== undefined) ? { commit, key: fullKey, segmentsNewestFirst: [...(written === undefined ? [] : [written]), ...live] } : undefined;
      keepSegments(dir, name, manifestPath, next);
    },
  };
}
