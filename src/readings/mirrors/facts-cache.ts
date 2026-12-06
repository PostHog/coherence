import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { mirrorsRuleFiles } from "../../plugins/languages.ts";
import { storeVersion } from "../../records/index.ts";
import { sharedDir, sweep, touch } from "./kept-log.ts";
import type { FileMirrorFacts } from "./plugin-types.ts";
import { MIRRORS_DIR } from "./recorded.ts";

const FACTS_SHAPE = "mirror-facts-3";
const FACTS = "facts";
const MAX_FACTS_SEGMENTS = 8;

interface KeptFacts {
  segment: string;
  facts: FileMirrorFacts;
}

export interface FactsKey {
  file: string;
  blob: string;
  isTest: boolean;
}

export interface FactsCache {
  factsOf(file: string, blob: string, isTest: boolean): FileMirrorFacts | undefined;
  keep(file: string, blob: string, isTest: boolean, facts: FileMirrorFacts): void;
  save(): void;
}

function compilerVersion(): string {
  try {
    return String((JSON.parse(readFileSync(createRequire(import.meta.url).resolve("typescript/package.json"), "utf8")) as { version?: unknown }).version);
  } catch {
    return "absent";
  }
}

const keyOf = (file: string, blob: string, isTest: boolean): string => JSON.stringify([file, blob, isTest]);
const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

function modifiedAt(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function segmentsNewestFirst(dir: string, prefix: string): string[] {
  try {
    return readdirSync(dir)
      .filter((file) => file.startsWith(prefix) && file.endsWith(".jsonl"))
      .map((file) => ({ file, at: modifiedAt(join(dir, file)) }))
      .sort((left, right) => right.at - left.at)
      .map(({ file }) => file);
  } catch {
    return [];
  }
}

const READ_CHUNK_BYTES = 1 << 20;

function* fileLines(path: string): Generator<string> {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, "r");
    const decoder = new StringDecoder("utf8");
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let pending = "";
    for (let bytesRead = readSync(descriptor, chunk); bytesRead > 0; bytesRead = readSync(descriptor, chunk)) {
      const lines = (pending + decoder.write(chunk.subarray(0, bytesRead))).split("\n");
      pending = lines.pop() ?? "";
      yield* lines;
    }
    yield pending + decoder.end();
  } catch {
    return;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function* linesOf(path: string, header: string): Generator<string> {
  const lines = fileLines(path);
  if (lines.next().value === header) yield* lines;
  lines.return(undefined);
}

function factsWanted(dir: string, segments: readonly string[], header: string, wanted: ReadonlySet<string>): Map<string, KeptFacts> {
  const found = new Map<string, KeptFacts>();
  for (const segment of segments) {
    if (found.size === wanted.size) break;
    for (const line of linesOf(join(dir, segment), header)) {
      const key = line.slice(0, Math.max(0, line.indexOf("\t")));
      const facts = wanted.has(key) && !found.has(key) ? parsedFacts(line) : undefined;
      if (facts !== undefined) found.set(key, { segment, facts });
      if (found.size === wanted.size) break;
    }
  }
  return found;
}

function linesOutside(dir: string, segments: readonly string[], header: string, keys: ReadonlySet<string>): string[] {
  const lineByKey = new Map<string, string>();
  for (const segment of segments) {
    for (const line of linesOf(join(dir, segment), header)) {
      const key = line.slice(0, Math.max(0, line.indexOf("\t")));
      if (key !== "" && !keys.has(key) && !lineByKey.has(key)) lineByKey.set(key, line);
    }
  }
  return [...lineByKey.values()];
}

function writeSegment(dir: string, prefix: string, header: string, lines: readonly string[]): string | undefined {
  const content = `${header}\n${lines.join("\n")}\n`;
  const file = `${prefix}${hashOf(content)}.jsonl`;
  try {
    mkdirSync(dir, { recursive: true });
    const unfinished = join(dir, `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    writeFileSync(unfinished, content);
    renameSync(unfinished, join(dir, file));
    return file;
  } catch {
    return undefined;
  }
}

function parsedFacts(line: string): FileMirrorFacts | undefined {
  try {
    const facts = JSON.parse(line.slice(line.indexOf("\t") + 1)) as unknown;
    return typeof facts === "object" && facts !== null ? (facts as FileMirrorFacts) : undefined;
  } catch {
    return undefined;
  }
}

export function factsCache(root: string, wanted: readonly FactsKey[]): FactsCache {
  const dir = sharedDir(root);
  const version = `${storeVersion(root, FACTS_SHAPE, mirrorsRuleFiles(root))}+typescript@${compilerVersion()}`;
  const header = JSON.stringify({ shape: FACTS_SHAPE, version });
  const prefix = `${FACTS}.${hashOf(version)}.`;
  const segments = dir === undefined ? [] : segmentsNewestFirst(dir, prefix);
  const kept = dir === undefined ? new Map<string, KeptFacts>() : factsWanted(dir, segments, header, new Set(wanted.map(({ file, blob, isTest }) => keyOf(file, blob, isTest))));
  const used = new Map<string, KeptFacts>();
  const fresh = new Map<string, string>();
  return {
    factsOf(file, blob, isTest) {
      const key = keyOf(file, blob, isTest);
      const entry = kept.get(key);
      if (entry !== undefined) used.set(key, entry);
      return entry?.facts;
    },
    keep(file, blob, isTest, facts) {
      const key = keyOf(file, blob, isTest);
      used.delete(key);
      fresh.set(key, `${key}\t${JSON.stringify(facts)}`);
    },
    save() {
      rmSync(join(root, MIRRORS_DIR, "facts.json"), { force: true });
      if (dir === undefined) return;
      const supplying = new Set([...used.values()].map((entry) => entry.segment));
      const now = new Date();
      for (const segment of supplying) touch(join(dir, segment), now);
      sweep(dir, FACTS, now.getTime());
      if (supplying.size + (fresh.size > 0 ? 1 : 0) <= MAX_FACTS_SEGMENTS) {
        if (fresh.size > 0) writeSegment(dir, prefix, header, [...fresh.values()]);
        return;
      }
      const merged = writeSegment(dir, prefix, header, [...fresh.values(), ...[...used].map(([key, entry]) => `${key}\t${JSON.stringify(entry.facts)}`)]);
      if (merged === undefined) return;
      const mergedKeys = new Set([...fresh.keys(), ...used.keys()]);
      const replaced = [...supplying].filter((segment) => segment !== merged);
      const leftover = linesOutside(dir, replaced, header, mergedKeys);
      if (leftover.length > 0 && writeSegment(dir, prefix, header, leftover) === undefined) return;
      for (const segment of replaced) rmSync(join(dir, segment), { force: true });
    },
  };
}
