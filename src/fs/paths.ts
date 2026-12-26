/** Path, mode and naming helpers for the M2 remote file layer. */
import path from 'node:path';
import { RemoteError } from '../contract.js';
import { assertInsideRoot } from '../util/index.js';

/** Lexical sandbox check; returns the normalised absolute remote path. */
export function normalizeRemotePath(root: string, candidate: string, label = 'path'): string {
  if (typeof candidate !== 'string') {
    throw new RemoteError('INVALID_ARGUMENT', label + ' must be a string');
  }
  return assertInsideRoot(root, candidate);
}

/** Validate a 3-4 digit octal mode string. */
export function validateMode(mode: string): string {
  if (typeof mode !== 'string' || !/^[0-7]{3,4}$/.test(mode)) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      '"mode" must be a 3-4 digit octal string, got ' + JSON.stringify(mode),
      'Pass an octal mode such as "644" or "0755".',
    );
  }
  return mode;
}

/** Strip leading zeros from a stat mode like "0644" -> "644". */
export function normalizeMode(mode: string): string {
  if (!/^[0-7]+$/.test(mode)) return mode;
  let out = mode;
  while (out.length > 1 && out.startsWith('0')) out = out.slice(1);
  return out;
}

/** Compact UTC timestamp for backup names: 20261227T010203Z. */
export function utcCompactTimestamp(date = new Date()): string {
  const iso = date.toISOString();
  const base = iso.slice(0, 19);
  return base.replace(/-/g, '').replace(/:/g, '') + 'Z';
}

export function backupPathFor(remotePath: string, timestamp: string): string {
  return remotePath + '.agy-remote-bak-' + timestamp;
}

/** Path under <remoteStateDir>/tmp/<nonce>/ used for edit staging. */
export function tmpDirFor(remoteStateDir: string, nonce: string): string {
  const base = remoteStateDir.replace(/\/+$/, '');
  return path.posix.join(base === '' ? '/' : base, 'tmp', nonce);
}
