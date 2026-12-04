/**
 * Layer 0 (`core`) pure surface: zero-`node:*`, zero-side-effect utilities and
 * types safe for browser bundles and lightweight paths that must not trigger
 * `work-meter.ts` or Node built-ins on import.
 */

export type { Io } from "./io.ts";
export { perProcess, forgetPerProcess } from "./process-caches.ts";
export { CONFIG_FILE, CONFIG_NAME, CONFIG_NAME_FORM, PACKAGE_NAME } from "./config-name.ts";
export { LOCKFILES, type PackageManager } from "./lockfiles.ts";
