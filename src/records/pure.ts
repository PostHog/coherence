/**
 * Layer 1 (`substrate`) pure records surface: zero `node:*` imports, safe for
 * browser bundles (e.g. `src/readings/scope/page.ts`). Exports record kinds,
 * shapes, word-role tables, defect-state folding, work-order folding,
 * run-record parsing/views, and warm-server deferral helpers.
 */

export { POINTING_KINDS } from "./kinds.ts";
export * from "./record-types.ts";
export * from "./defect-states.ts";
export * from "./deferred.ts";
export * from "./work-types.ts";
export * from "./run-types.ts";
