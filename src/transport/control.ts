/**
 * agy-remote core — ControlMaster directory selection.
 *
 * ssh builds the master socket path as `<dir>/<%C: 40 hex><.<16 random>: 17>`,
 * i.e. `dir.length + 58` bytes, and the Unix socket limit is 107. A workspace
 * state dir is easily longer than that, so we only keep `<stateDir>/cm` when
 * it fits, otherwise fall back to a short per-state-dir directory in the OS
 * temp dir. If neither is usable we degrade to no connection multiplexing:
 * functionally complete, just slower — never a hard ssh failure.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Bytes ssh appends to the control directory (separator + %C + random suffix). */
export const CONTROL_PATH_SUFFIX = 58;
/** Keep a safety margin below the 107-byte Unix domain socket limit. */
export const CONTROL_DIR_MAX_LENGTH = 100;

export type ControlDirResult = {
  /** Directory to use, or null when multiplexing must be disabled. */
  dir: string | null;
  degraded: boolean;
  reason?: string;
};

export type ControlDirOptions = {
  /** Test seam: parent directory for the short fallback path. */
  tmpDir?: string;
  /** Test seam: owner uid that the directory must belong to. */
  uid?: number;
};

function prepareDir(dir: string, uid: number | undefined): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const lstat = fs.lstatSync(dir);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return false;
    if (uid !== undefined && fs.statSync(dir).uid !== uid) return false;
    return true;
  } catch {
    return false;
  }
}

export function resolveControlDir(stateDir: string, opts: ControlDirOptions = {}): ControlDirResult {
  const uid = opts.uid ?? process.getuid?.();

  const preferred = path.join(stateDir, 'cm');
  if (preferred.length + CONTROL_PATH_SUFFIX <= CONTROL_DIR_MAX_LENGTH) {
    if (prepareDir(preferred, uid)) return { dir: preferred, degraded: false };
  }

  const hash = crypto.createHash('sha256').update(stateDir).digest('hex').slice(0, 12);
  const fallback = path.join(opts.tmpDir ?? os.tmpdir(), `agy-remote-${uid ?? 0}-${hash}`);
  if (fallback.length + CONTROL_PATH_SUFFIX <= CONTROL_DIR_MAX_LENGTH && prepareDir(fallback, uid)) {
    return { dir: fallback, degraded: false };
  }

  return {
    dir: null,
    degraded: true,
    reason: `no usable ControlMaster directory (tried "${preferred}" and "${fallback}")`,
  };
}
