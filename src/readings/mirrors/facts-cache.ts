import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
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

function linesOf(path: string, header: string): string[] {
  try {
    const lines = readFileSync(path, "utf8").split("\n");
    return lines[0] === header ? lines.slice(1) : [];
  } catch {
    return [];
  }
}

function factsWanted(dir: string, segments: readonly string[], header: string, wanted: ReadonlySet<string>): Map<string, KeptFacts> {
  const found = new Map<string, KeptFacts>();
  for (const segment of segments) {
    if (found.size === wanted.size) break;
    for (const line of linesOf(join(dir, segment), header)) {
      const key = line.slice(0, Math.max(0, line.indexOf("\t")));
      const facts = wanted.has(key) && !found.has(key) ? parsedFacts(line) : undefined;
      if (facts !== undefined) found.set(key, { segment, facts });
    }
  }
  return found;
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
      for (const segment of supplying) if (segment !== merged) rmSync(join(dir, segment), { force: true });
    },
  };
}
