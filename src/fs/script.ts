/**
 * agy-remote core — remote script helpers for the M2 file layer.
 *
 * Every model-supplied string (path, pattern, glob, mode, file content) is
 * embedded as base64 inside a fixed skeleton and decoded remotely into a shell
 * variable. The decoded value is only ever passed to commands inside double
 * quotes; it is never evaluated and never concatenated into script text.
 */
import { RemoteError } from '../contract.js';
import type { ExecResult, ResolvedContext, Transport } from '../contract.js';
import { toBase64 } from '../util/index.js';

export const LF = String.fromCharCode(10);
export const CR = String.fromCharCode(13);
export const NUL = String.fromCharCode(0);
const BS = String.fromCharCode(92);
/** Two characters: backslash + n, for printf format strings. */
export const NL = BS + 'n';

/** Hard per-file limit shared by read and write (5 MiB). */
export const HARD_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_STAGE_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_READ_BATCH_BYTES = 16 * 1024 * 1024;
export const SEARCH_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_SEARCH_MAX_RESULTS = 200;
export const HARD_SEARCH_MAX_RESULTS = 1000;
export const MAX_HIT_TEXT_CHARS = 500;
export const VERIFY_OUTPUT_TAIL_CHARS = 2000;

export const FS_OUTSIDE_SENTINEL = '__AGY_FS_OUTSIDE_ROOT__';
export const FS_ROOT_MISSING_SENTINEL = '__AGY_FS_ROOT_MISSING__';

/** Build a shell line that decodes a base64 value into a variable. */
export function decodeLine(name: string, value: string): string {
  return name + '="$(printf "%s" ' + "'" + toBase64(value) + "'" + ' | base64 -d)"';
}

/** Build a printf line with a trailing newline escape in the format string. */
export function p(fmt: string, ...args: string[]): string {
  const rest = args.length > 0 ? ' ' + args.join(' ') : '';
  return 'printf "' + fmt + NL + '"' + rest;
}

/**
 * Canonicalise the project root remotely and define resolve_inside().
 *
 * resolve_inside sets CAND to the realpath of $1 (resolving symlinks and
 * missing trailing components) and exits 127 with FS_OUTSIDE_SENTINEL when the
 * resolved path leaves the canonical project root.
 */
export function buildFsRootGuard(root: string): string[] {
  return [
    decodeLine('ROOT', root),
    'RP="$(cd -- "$ROOT" 2>/dev/null && pwd -P)" || { echo "' + FS_ROOT_MISSING_SENTINEL + '" >&2; exit 126; }',
    'if [ "$RP" = "/" ]; then RP=""; fi',
    'resolve_inside() {',
    '  CAND="$(realpath -m -- "$1" 2>/dev/null || realpath -- "$1" 2>/dev/null || true)"',
    '  if [ -z "$CAND" ]; then',
    '    P="$1"; case "$P" in /*) ;; *) P="$(pwd)/$P" ;; esac',
    '    N=0',
    '    while [ -L "$P" ]; do',
    '      N=$((N+1)); if [ "$N" -gt 40 ]; then CAND=""; break; fi',
    '      T="$(readlink -- "$P" 2>/dev/null)" || { CAND=""; break; }',
    '      case "$T" in /*) P="$T" ;; *) P="$(dirname -- "$P")/$T" ;; esac',
    '    done',
    '    D="$(dirname -- "$P")"; B="$(basename -- "$P")"',
    '    if [ -d "$D" ]; then CAND="$(cd -- "$D" 2>/dev/null && pwd -P)/$B"; else CAND=""; fi',
    '  fi',
    '  if [ -z "$CAND" ]; then echo "' + FS_OUTSIDE_SENTINEL + '" >&2; exit 127; fi',
    '  case "$CAND" in',
    '    "$RP"/*|"$RP") ;;',
    '    *) echo "' + FS_OUTSIDE_SENTINEL + '" >&2; exit 127 ;;',
    '  esac',
    '}',
  ];
}

/** Append raw bytes to a remote file variable via chunked base64 -d. */
export function contentAppendLines(targetVar: string, data: Buffer, onFail: string): string[] {
  const lines: string[] = [];
  lines.push('if ! : > "$' + targetVar + '"; then ' + onFail + '; fi');
  const chunkSize = 48 * 1024;
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    const chunk = data.subarray(offset, Math.min(data.length, offset + chunkSize));
    const b64 = chunk.toString('base64');
    lines.push('printf "%s" ' + "'" + b64 + "'" + ' | base64 -d >> "$' + targetVar + '" || ' + onFail);
  }
  return lines;
}

/** Extract the value of the first "TAG value" line (or TAG alone -> ""). */
export function parseTagged(stdout: string, tag: string): string | undefined {
  const prefix = tag + ' ';
  const lines = stdout.split(LF);
  for (const raw of lines) {
    const line = raw.endsWith(CR) ? raw.slice(0, -1) : raw;
    if (line === tag) return '';
    if (line.startsWith(prefix)) return line.slice(prefix.length);
  }
  return undefined;
}

/** Extract all "TAG value" lines for a tag, in order. */
export function extractTagged(stdout: string, tag: string): string[] {
  const prefix = tag + ' ';
  const values: string[] = [];
  for (const raw of stdout.split(LF)) {
    const line = raw.endsWith(CR) ? raw.slice(0, -1) : raw;
    if (line.startsWith(prefix)) values.push(line.slice(prefix.length));
  }
  return values;
}

export function tailText(text: string, max = 300): string {
  const trimmed = text.trim();
  return trimmed.length > max ? trimmed.slice(-max) : trimmed;
}

export type RunFsOptions = { timeoutSec?: number };

/** Run one file-layer script through transport.exec and map sentinels. */
export async function runFsExec(
  ctx: ResolvedContext,
  transport: Transport,
  script: string,
  what: string,
  opts?: RunFsOptions,
): Promise<ExecResult> {
  const execOpts: { cwd: string; timeoutSec?: number } = { cwd: ctx.project.root };
  if (opts?.timeoutSec !== undefined) execOpts.timeoutSec = opts.timeoutSec;
  const run = await transport.exec(script, execOpts);
  if (run.timedOut) {
    throw new RemoteError('TIMEOUT', what + ' timed out', 'the remote host did not answer in time');
  }
  if (run.truncated === true) {
    // Parsing a capped stream could silently return half a file or half a
    // listing, so refuse instead of guessing.
    throw new RemoteError(
      'INTERNAL',
      what + ' returned more output than the 8 MiB buffer cap; the file layer refuses to parse a partial result',
      'read the file in smaller chunks (ranges / maxBytesPerFile), or narrow the search',
    );
  }
  if (run.exitCode === 127 && hasExactLine(run.stderr, FS_OUTSIDE_SENTINEL)) {
    throw new RemoteError(
      'PATH_OUTSIDE_ROOT',
      'remote path resolved outside the project root "' + ctx.project.root + '"',
      'the remote check uses realpath, so symlinks cannot escape the root',
    );
  }
  if (run.exitCode === 126 && hasExactLine(run.stderr, FS_ROOT_MISSING_SENTINEL)) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      'remote root "' + ctx.project.root + '" does not exist or cannot be entered',
    );
  }
  return run;
}

/** True when stderr contains a line equal to sentinel (CR stripped). */
function hasExactLine(stderr: string, sentinel: string): boolean {
  for (const raw of stderr.split(LF)) {
    const line = raw.endsWith(CR) ? raw.slice(0, -1) : raw;
    if (line === sentinel) return true;
  }
  return false;
}
