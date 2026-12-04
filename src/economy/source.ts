/**
 * Re-exports the substrate source scanner from `src/adapters/source.ts` so
 * existing intra-economy callers and benchmarks keep working without creating
 * an upward or cross-engine cycle.
 */
export {
  componentOf,
  declarationsOf,
  importsOf,
  isSourceFile,
  isTest,
  resolveModule,
  sourceFiles,
  toRelative,
  type Declaration,
  type Import,
  type ImportTarget,
  type SourceSyntax,
} from "../adapters/source.ts";
