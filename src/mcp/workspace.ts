/**
 * Workspace resolution for the MCP server process.
 *
 * Order (frozen by the M1 task):
 *   1. `AGY_REMOTE_WORKSPACE` environment variable
 *   2. walk up from `PLUGIN_ROOT` (or cwd) until a directory contains
 *      `.agents/` or `.git/`
 *   3. fall back to cwd
 */

import { existsSync } from 'node:fs';
import path from 'node:path';

const MARKERS = ['.agents', '.git'] as const;

function hasMarker(dir: string): boolean {
  for (const marker of MARKERS) {
    if (existsSync(path.join(dir, marker))) return true;
  }
  return false;
}

/** Walk up from `start` (inclusive) looking for a workspace marker directory. */
export function findWorkspaceRoot(start: string): string | null {
  let current = path.resolve(start);
  for (;;) {
    if (hasMarker(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function resolveWorkspace(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const fromEnv = env.AGY_REMOTE_WORKSPACE?.trim();
  if (fromEnv !== undefined && fromEnv !== '') return path.resolve(fromEnv);

  const cwdResolved = path.resolve(cwd);
  const pluginRoot = env.PLUGIN_ROOT?.trim();
  const start = pluginRoot !== undefined && pluginRoot !== '' ? path.resolve(pluginRoot) : cwdResolved;

  return findWorkspaceRoot(start) ?? cwdResolved;
}
