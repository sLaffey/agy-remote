/**
 * agy-remote core — small pure helpers shared by transport / jobs / sessions.
 *
 * Public surface is frozen by M1-CONTRACT.md §2.1:
 *   sliceOutput, redactCommand, toBase64, assertInsideRoot
 */
import path from 'node:path';
import { RemoteError } from '../contract.js';
import type { OutputSlice } from '../contract.js';

/** base64 of the UTF-8 bytes; the only way model/user text reaches a remote script. */
export function toBase64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

/* --------------------------------------------------------------- slicing */

function sliceNote(omitted: number, total: number): string {
  return `\n… [agy-remote: omitted ${omitted} of ${total} chars; re-run narrower, or page with offset/tailBytes]\n`;
}

/** Exact upper bound for the note length (omitted never has more digits than total). */
function noteReserve(total: number): number {
  const digits = String(total).length;
  return sliceNote(Number('9'.repeat(digits)), total).length;
}

/**
 * Head+tail truncation that keeps the payload at or below `maxChars`.
 * The returned text states how many characters were omitted and how to get
 * them back, so a caller never has to guess that something was dropped.
 */
export function sliceOutput(text: string, maxChars: number): OutputSlice {
  const originalChars = text.length;
  const cap = Number.isFinite(maxChars) ? Math.floor(maxChars) : 0;
  if (cap <= 0) {
    return { text: '', truncated: originalChars > 0, originalChars, omittedChars: originalChars };
  }
  if (originalChars <= cap) {
    return { text, truncated: false, originalChars, omittedChars: 0 };
  }

  const build = (head: number, tail: number): { text: string; omitted: number } => {
    const omitted = originalChars - head - tail;
    const body = text.slice(0, head) + sliceNote(omitted, originalChars) + (tail > 0 ? text.slice(originalChars - tail) : '');
    return { text: body, omitted };
  };

  const avail = cap - noteReserve(originalChars);
  if (avail < 16) {
    // Too small for a note: plain head slice, still honest about the omission.
    const head = text.slice(0, cap);
    return { text: head, truncated: true, originalChars, omittedChars: originalChars - head.length };
  }

  let head = Math.ceil(avail * 0.6);
  let tail = avail - head;
  for (let i = 0; i < 8; i++) {
    const built = build(head, tail);
    if (built.text.length <= cap) {
      return { text: built.text, truncated: true, originalChars, omittedChars: built.omitted };
    }
    const over = built.text.length - cap;
    if (tail >= over) {
      tail -= over;
    } else {
      head -= over - tail;
      tail = 0;
    }
    if (head < 0) head = 0;
    if (head === 0 && tail === 0) break;
  }

  const fallback = text.slice(0, cap);
  return { text: fallback, truncated: true, originalChars, omittedChars: originalChars - fallback.length };
}

/* -------------------------------------------------------------- redacting */

const SECRET_FLAG_RE =
  /(--?(?:password|passwd|token|secret|api[-_]?key|access[-_]?key|private[-_]?key|auth[-_]?token))(\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi;
const SHORT_SECRET_FLAG_RE = /(^|\s)(-p)(\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|\S+)/g;
const SECRET_ENV_RE = /\b([A-Za-z_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_?KEY|ACCESS_?KEY)[A-Za-z_]*)=(\S+)/g;

/**
 * Replace secret-looking flag/env values with `***` and cap the length.
 * Used for audit records; never for anything that is executed.
 */
export function redactCommand(command: string, maxChars = 500): string {
  let out = typeof command === 'string' ? command : String(command ?? '');
  out = out.replace(SECRET_FLAG_RE, (_m, flag: string, sep: string) => `${flag}${sep}***`);
  out = out.replace(SHORT_SECRET_FLAG_RE, (_m, pre: string, flag: string, sep: string) => `${pre}${flag}${sep}***`);
  out = out.replace(SECRET_ENV_RE, (_m, name: string) => `${name}=***`);

  const cap = Number.isFinite(maxChars) ? Math.floor(maxChars) : 500;
  if (cap > 0 && out.length > cap) {
    const keep = Math.max(0, cap - 24);
    const head = out.slice(0, keep);
    out = `${head}…[+${out.length - head.length} chars]`;
  }
  return out;
}

/* ------------------------------------------------------------ path sandbox */

function trimTrailingSlash(p: string): string {
  if (p.length > 1 && p.endsWith('/')) return p.replace(/\/+$/, '') || '/';
  return p;
}

function normalizePosix(p: string): string {
  let norm = path.posix.normalize(p);
  if (norm.startsWith('//')) norm = '/' + norm.replace(/^\/+/, '');
  return trimTrailingSlash(norm);
}

/**
 * Lexical sandbox check (the remote side re-checks with `pwd -P`, which also
 * catches symlink escapes). Returns the normalised absolute path.
 */
export function assertInsideRoot(root: string, candidate: string): string {
  const reject = (why: string): never => {
    throw new RemoteError(
      'PATH_OUTSIDE_ROOT',
      `remote path rejected: ${why}`,
      'every remote path must resolve inside the project root',
    );
  };
  if (typeof root !== 'string' || root.length === 0) reject('project root is empty');
  if (root.includes('\0')) reject('NUL byte in project root');
  if (typeof candidate !== 'string' || candidate.length === 0) reject('empty path');
  if (candidate.includes('\0')) reject('NUL byte in path');
  if (!path.posix.isAbsolute(root)) reject(`project root is not absolute: ${root}`);

  const normRoot = normalizePosix(root);
  const raw = path.posix.isAbsolute(candidate) ? candidate : path.posix.join(normRoot, candidate);
  const norm = normalizePosix(raw);

  const prefix = normRoot === '/' ? '/' : normRoot + '/';
  if (norm !== normRoot && !norm.startsWith(prefix)) {
    reject(`"${candidate}" resolves to "${norm}", outside root "${normRoot}"`);
  }
  return norm;
}
