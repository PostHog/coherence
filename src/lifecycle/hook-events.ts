/**
 * Re-exports the hook events declared once in Layer 0 (`src/core/hook-events.ts`)
 * so existing `src/lifecycle` and benchmark callers keep their import path.
 */
export {
  ANTIGRAVITY_EVENTS,
  HOOK_EVENTS,
  START_EVENTS,
  TOOL_HOOKS,
  isAntigravityEvent,
  isHookEvent,
  type AntigravityEvent,
  type HookEvent,
} from "../core/pure.ts";
