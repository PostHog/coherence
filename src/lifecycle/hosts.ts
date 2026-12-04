/**
 * Re-exported from Layer 0 (`src/core/hosts.ts` via `src/core/pure.ts`) so
 * lifecycle callers keep one import path while lower layers never import
 * upward into `src/lifecycle/`.
 */

export { HOSTS, HOST_TITLE, HOST_FOLDER, SETTINGS_FILE, LOCAL_SETTINGS_FILE, isHost, type Host } from "../core/pure.ts";
