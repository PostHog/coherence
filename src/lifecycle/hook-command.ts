/**
 * The shell text of the hook command, read back: what an installed hook's
 * command spells, so a hook an earlier Coherence wrote can be told from the
 * one install writes now. Like install.ts, which writes that shell, this
 * spells paths into node_modules, because the command is shell an agent host
 * runs before any Node resolver exists; it builds no path to open.
 */

import { PACKAGE_NAME } from "../core/index.ts";
import { SIBLING } from "./project.ts";

/** Whether a command is Coherence's hook for `event`: this tool's binary, its own src/cli.ts, or its own src/lifecycle/self-hook.ts (including its cli.ts fallback form), followed by hook <event> (hook-antigravity <event> for Antigravity), or the 0.x launcher coherence-hook <event>, as install's ownership test reads it. */
export function isOwnHook(command: unknown, event: string): boolean {
  if (typeof command !== "string") return false;
  const suffix = `hook(?:-antigravity)?\\s+${event}\\s*$`;
  return (
    isLauncherHook(command, event) ||
    new RegExp(`(?:^|[\\s"'/$])(?:coherence|src/cli\\.ts|src/lifecycle/self-hook\\.ts)"?\\s+${suffix}`).test(command) ||
    new RegExp(`src/lifecycle/self-hook\\.ts".*src/cli\\.ts"[^)]*\\)"\\s+${suffix}`).test(command)
  );
}

/** Whether a command runs the 0.x launcher in a host's settings directory. */
export function isLauncherHook(command: string, event?: string): boolean {
  const match = /(?:^|;)\s*(?:"[^"]*\/\.(?:claude|codex)\/coherence-hook"|'[^']*\/\.(?:claude|codex)\/coherence-hook'|[^\s"';]*\/\.(?:claude|codex)\/coherence-hook)\s+([A-Za-z]+)\s*$/.exec(command);
  return match !== null && (event === undefined || match[1] === event);
}

/**
 * Whether a command of ours is the located command an earlier Coherence
 * wrote, which looked at a checkout beside the project before the installed
 * package, so a stale clone there answered instead of the installed release.
 */
export function searchesCheckoutFirst(command: string): boolean {
  const sibling = command.indexOf(`/../${SIBLING}/src/cli.ts`);
  const installed = command.indexOf(`node_modules/${PACKAGE_NAME}/dist/cli.js`);
  return sibling !== -1 && installed !== -1 && sibling < installed;
}
