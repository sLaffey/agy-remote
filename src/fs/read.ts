/** remote_read core implementation. */
import { isUtf8 } from 'node:buffer';
import { RemoteError } from '../contract.js';
import type {
  ReadFileResult,
  ReadOptions,
  ReadRange,
  ResolvedContext,
  Transport,
} from '../contract.js';
import { normalizeRemotePath } from './paths.js';
import {
  buildFsRootGuard,
  decodeLine,
  HARD_MAX_BYTES,
  MAX_READ_BATCH_BYTES,
  p,
  parseTagged,
  runFsExec,
  tailText,
  LF,
  NL,
} from './script.js';

function countLines(content: string): number {
  if (content.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) lines += 1;
  }
  if (content.charCodeAt(content.length - 1) !== 10) lines += 1;
  return lines;
}

function trimIncompleteUtf8(buf: Buffer): Buffer {
  if (isUtf8(buf)) return buf;
  let cur = buf;
  for (let i = 0; i < 3 && cur.length > 0; i += 1) {
    cur = cur.subarray(0, cur.length - 1);
    if (isUtf8(cur)) return cur;
  }
  return cur;
}

function validateOptionalLine(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RemoteError('INVALID_ARGUMENT', label + ' must be an integer >= 1');
  }
  return value;
}

function validateRange(value: ReadRange | undefined, index: number): ReadRange {
  if (value === undefined || value === null || typeof value !== 'object') {
    throw new RemoteError('INVALID_ARGUMENT', 'ranges[' + index + '] must be an object');
  }
  const raw = value as { startLine?: unknown; endLine?: unknown };
  const startLine = validateOptionalLine(raw.startLine, 'ranges[' + index + '].startLine');
  const endLine = validateOptionalLine(raw.endLine, 'ranges[' + index + '].endLine');
  if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      'ranges[' + index + ']: startLine ' + startLine + ' is greater than endLine ' + endLine,
    );
  }
  const range: ReadRange = {};
  if (startLine !== undefined) range.startLine = startLine;
  if (endLine !== undefined) range.endLine = endLine;
  return range;
}

function sedRange(range: ReadRange | undefined): string | null {
  if (range === undefined) return null;
  const start = range.startLine;
  const end = range.endLine;
  if (start === undefined && end === undefined) return null;
  const startPart = start === undefined ? '1' : String(start);
  const endPart = end === undefined ? '$' : String(end);
  return startPart + ',' + endPart + 'p';
}

export function buildReadScript(path: string, range: ReadRange | undefined, limit: number, root: string): string {
  const lines: string[] = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine('P', path));
  lines.push('resolve_inside "$P"');
  lines.push('if [ -d "$CAND" ]; then ' + p('__AGY_READ_STATUS__ dir') + '; exit 0; fi');
  lines.push('if [ ! -e "$CAND" ]; then ' + p('__AGY_READ_STATUS__ missing') + '; exit 0; fi');
  lines.push('if [ ! -f "$CAND" ]; then ' + p('__AGY_READ_STATUS__ notfile') + '; exit 0; fi');
  lines.push('if [ ! -r "$CAND" ]; then ' + p('__AGY_READ_STATUS__ unreadable') + '; exit 0; fi');
  const rangeStr = sedRange(range);
  if (rangeStr !== null) {
    lines.push(decodeLine('RANGE', rangeStr));
    lines.push('emit_content() { sed -n "$RANGE" -- "$CAND"; }');
  } else {
    lines.push('emit_content() { cat -- "$CAND"; }');
  }
  lines.push(
    'if ! emit_content >/dev/null; then ' + p('__AGY_READ_STATUS__ readerr') + '; exit 0; fi',
  );
  lines.push('TOTAL="$(emit_content | wc -c | tr -d "[:space:]")"');
  if (rangeStr === null) {
    lines.push('REAL="$(wc -c < "$CAND" 2>/dev/null | tr -d "[:space:]")"');
    lines.push(
      'if [ "$REAL" != "$TOTAL" ]; then ' + p('__AGY_READ_STATUS__ readerr') + '; exit 0; fi',
    );
  }
  lines.push('LIMIT=' + String(limit));
  lines.push('HARD=' + String(HARD_MAX_BYTES));
  lines.push(
    'if [ "$TOTAL" -gt "$HARD" ] && [ "$LIMIT" -ge "$HARD" ]; then ' +
      p('__AGY_READ_STATUS__ toolarge') +
      '; ' +
      p('__AGY_READ_SIZE__ %s', '"$TOTAL"') +
      '; exit 0; fi',
  );
  lines.push('TRUNC=0');
  lines.push('if [ "$TOTAL" -gt "$LIMIT" ]; then TRUNC=1; fi');
  lines.push(p('__AGY_READ_STATUS__ ok'));
  lines.push(p('__AGY_READ_TRUNC__ %s', '"$TRUNC"'));
  lines.push(p('__AGY_READ_TOTAL__ %s', '"$TOTAL"'));
  lines.push('printf "__AGY_READ_DATA__ "');
  lines.push(
    'if [ "$TRUNC" = "1" ]; then emit_content | head -c "$LIMIT" | base64 | tr -d "' + NL + '"; ' +
      'else emit_content | base64 | tr -d "' + NL + '"; fi',
  );
  lines.push(p(''));
  return lines.join(LF) + LF;
}

function parseReadResult(
  path: string,
  stdout: string,
  stderr: string,
  exitCode: number | null,
  encoding: 'utf8' | 'base64',
  limit: number,
): ReadFileResult {
  const errorResult = (error: string, binary = false): ReadFileResult => {
    const result: ReadFileResult = {
      path,
      bytes: 0,
      truncated: false,
      binary,
      encoding,
      content: '',
      error,
    };
    if (encoding === 'utf8') result.lines = 0;
    return result;
  };
  const status = parseTagged(stdout, '__AGY_READ_STATUS__');
  if (status === 'dir') {
    return errorResult(
      '[INVALID_ARGUMENT] ' + path + ' is a directory; use remote_fs with op "list" to inspect directories',
    );
  }
  if (status === 'missing') {
    return errorResult('[INVALID_ARGUMENT] ' + path + ' does not exist');
  }
  if (status === 'notfile') {
    return errorResult('[INVALID_ARGUMENT] ' + path + ' is not a regular file');
  }
  if (status === 'toolarge') {
    const size = parseTagged(stdout, '__AGY_READ_SIZE__') ?? 'unknown size';
    return errorResult(
      '[INVALID_ARGUMENT] ' + path + ' (' + size + ' bytes) exceeds the 5 MB per-file limit (' + HARD_MAX_BYTES + ' bytes)',
    );
  }
  if (status === 'unreadable') {
    return errorResult('[INVALID_ARGUMENT] ' + path + ' is not readable (permission denied)');
  }
  if (status === 'readerr') {
    return errorResult(
      '[INTERNAL] read failed for ' + path + ': ' + tailText(stderr || 'no error output'),
    );
  }
  if (status !== 'ok') {
    return errorResult(
      '[INTERNAL] read failed (exit ' + String(exitCode ?? 'null') + '): ' + tailText(stderr || 'no status returned'),
    );
  }
  const dataB64 = parseTagged(stdout, '__AGY_READ_DATA__') ?? '';
  let buf: Buffer = Buffer.from(dataB64, 'base64');
  let truncated = parseTagged(stdout, '__AGY_READ_TRUNC__') === '1';
  if (buf.length > HARD_MAX_BYTES) {
    if (limit >= HARD_MAX_BYTES) {
      return errorResult(
        '[INVALID_ARGUMENT] ' +
          path +
          ' (' +
          String(buf.length) +
          ' bytes) exceeds the 5 MB per-file limit (' +
          String(HARD_MAX_BYTES) +
          ' bytes)',
      );
    }
    buf = buf.subarray(0, limit);
    truncated = true;
  }
  if (buf.length > limit) {
    buf = buf.subarray(0, limit);
    truncated = true;
  }
  if (encoding === 'utf8' && truncated) buf = trimIncompleteUtf8(buf);
  const binary = buf.includes(0) || !isUtf8(buf);
  if (encoding === 'utf8' && binary) {
    return errorResult('[INVALID_ARGUMENT] binary file refused (NUL byte or invalid UTF-8)', true);
  }
  if (encoding === 'utf8') {
    const text = buf.toString('utf8');
    const result: ReadFileResult = {
      path,
      bytes: buf.length,
      truncated,
      binary,
      encoding,
      content: text,
      lines: countLines(text),
    };
    return result;
  }
  const result: ReadFileResult = {
    path,
    bytes: buf.length,
    truncated,
    binary,
    encoding,
    content: buf.toString('base64'),
  };
  return result;
}

export async function runRead(
  ctx: ResolvedContext,
  transport: Transport,
  paths: string[],
  opts?: ReadOptions,
): Promise<ReadFileResult[]> {
  if (!Array.isArray(paths)) {
    throw new RemoteError('INVALID_ARGUMENT', '"paths" must be an array');
  }
  const encoding = opts?.encoding ?? 'utf8';
  if (encoding !== 'utf8' && encoding !== 'base64') {
    throw new RemoteError('INVALID_ARGUMENT', '"encoding" must be "utf8" or "base64"');
  }
  let limit = HARD_MAX_BYTES;
  if (opts?.maxBytesPerFile !== undefined) {
    const requested = opts.maxBytesPerFile;
    if (!Number.isInteger(requested) || requested < 1) {
      throw new RemoteError('INVALID_ARGUMENT', '"maxBytesPerFile" must be an integer >= 1');
    }
    if (requested > HARD_MAX_BYTES) {
      throw new RemoteError(
        'INVALID_ARGUMENT',
        '"maxBytesPerFile" ' + requested + ' exceeds the 5 MB per-file limit (' + HARD_MAX_BYTES + ' bytes)',
        'Read the file in chunks with "ranges" or lower maxBytesPerFile.',
      );
    }
    limit = requested;
  }
  let ranges: ReadRange[] | undefined;
  if (opts?.ranges !== undefined) {
    if (!Array.isArray(opts.ranges)) {
      throw new RemoteError('INVALID_ARGUMENT', '"ranges" must be an array');
    }
    if (opts.ranges.length !== paths.length) {
      throw new RemoteError(
        'INVALID_ARGUMENT',
        '"ranges" must have the same length as "paths" (paths=' + paths.length + ', ranges=' + opts.ranges.length + ')',
      );
    }
    ranges = opts.ranges.map((range, index) => validateRange(range, index));
  }
  const normalized = paths.map((item, index) => normalizeRemotePath(ctx.project.root, item, 'paths[' + index + ']'));
  const results: ReadFileResult[] = [];
  let budgetUsed = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const path = normalized[i] as string;
    if (budgetUsed >= MAX_READ_BATCH_BYTES) {
      const budgetResult: ReadFileResult = {
        path,
        bytes: 0,
        truncated: false,
        binary: false,
        encoding,
        content: '',
        error:
          '[INVALID_ARGUMENT] batch budget exceeded (16 MiB of content); re-run with fewer paths',
      };
      if (encoding === 'utf8') budgetResult.lines = 0;
      results.push(budgetResult);
      continue;
    }
    const range = ranges?.[i];
    const script = buildReadScript(path, range, limit, ctx.project.root);
    const run = await runFsExec(ctx, transport, script, 'read ' + path);
    const result = parseReadResult(path, run.stdout, run.stderr, run.exitCode, encoding, limit);
    results.push(result);
    budgetUsed += result.bytes;
  }
  return results;
}
