/**
 * agy-remote core — persistent shell marker protocol (see docs/protocols.md).
 *
 * A marker is `MARKER_PREFIX + <32 hex nonce> + "__"`, regenerated for every
 * command. Parsing uses the frozen MARKER_RE_SOURCE, so a marker-looking line
 * printed by the command itself (any other nonce) can never end a command.
 */
import crypto from 'node:crypto';
import { MARKER_PREFIX, MARKER_RE_SOURCE } from '../contract.js';

export type Marker = { nonce: string; text: string };

export function newMarker(): Marker {
  const nonce = crypto.randomBytes(16).toString('hex');
  return { nonce, text: MARKER_PREFIX + nonce + '__' };
}

export type MarkerHit = {
  /** Index of the marker line start inside the buffer. */
  index: number;
  /** Length of the matched marker line (without its newline). */
  length: number;
  exitCode: number;
};

/**
 * Find the marker line for `nonce` at or after `from`.
 *
 * Returns null when the line has not been fully received yet (the trailing
 * newline is still missing) or when no line for this nonce exists, so callers
 * simply keep waiting for more data.
 */
export function findMarker(buffer: string, nonce: string, from = 0): MarkerHit | null {
  const re = new RegExp(MARKER_RE_SOURCE, 'gm');
  re.lastIndex = Math.max(0, from);
  let match: RegExpExecArray | null;
  while ((match = re.exec(buffer)) !== null) {
    const foundNonce = match[1];
    const code = match[2];
    if (foundNonce !== nonce || code === undefined) continue;
    const end = match.index + match[0].length;
    // The marker line must be newline-terminated, otherwise more data may follow.
    if (end >= buffer.length || buffer[end] !== '\n') return null;
    const exitCode = Number.parseInt(code, 10);
    if (!Number.isFinite(exitCode)) continue;
    return { index: match.index, length: match[0].length, exitCode };
  }
  return null;
}
