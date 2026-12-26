/** Pure hunk matching/application for remote_edit (byte-exact). */
import type { EditHunk } from '../contract.js';

export type ApplyHunksResult =
  | { ok: true; output: Buffer; applied: number }
  | { ok: false; error: string };

export type LineSpan = { start: number; end: number };

/** Byte spans of each 1-based line, including its terminating newline if any. */
export function computeLineSpans(buf: Buffer): LineSpan[] {
  const spans: LineSpan[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 10) {
      spans.push({ start, end: i + 1 });
      start = i + 1;
    }
  }
  if (start < buf.length) spans.push({ start, end: buf.length });
  return spans;
}

function regionFor(buf: Buffer, startLine: number | undefined, endLine: number | undefined): LineSpan {
  const spans = computeLineSpans(buf);
  if (spans.length === 0) return { start: buf.length, end: buf.length };
  const first = startLine ?? 1;
  const last = endLine ?? spans.length;
  if (first > spans.length) return { start: buf.length, end: buf.length };
  const clampedLast = last > spans.length ? spans.length : last;
  if (clampedLast < first) return { start: buf.length, end: buf.length };
  const s = spans[first - 1] as LineSpan;
  const e = spans[clampedLast - 1] as LineSpan;
  return { start: s.start, end: e.end };
}

function findPositions(buf: Buffer, needle: Buffer, start: number, end: number): number[] {
  const positions: number[] = [];
  if (needle.length === 0 || end <= start) return positions;
  const region = buf.subarray(start, end);
  let from = 0;
  for (;;) {
    const idx = region.indexOf(needle, from);
    if (idx < 0) break;
    positions.push(start + idx);
    from = idx + needle.length;
  }
  return positions;
}

function replacePositions(buf: Buffer, positions: number[], needleLen: number, replacement: Buffer): Buffer {
  const parts: Buffer[] = [];
  let cursor = 0;
  for (const pos of positions) {
    parts.push(buf.subarray(cursor, pos));
    parts.push(replacement);
    cursor = pos + needleLen;
  }
  parts.push(buf.subarray(cursor));
  return Buffer.concat(parts);
}

function validLine(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return undefined;
  return value;
}

/**
 * Apply hunks in order. Each hunk sees the result of the previous one. The
 * search is byte-exact; when startLine/endLine are given the match must lie
 * completely inside that 1-based closed line interval.
 */
export function applyHunks(original: Buffer, hunks: EditHunk[]): ApplyHunksResult {
  if (!Array.isArray(hunks) || hunks.length === 0) {
    return { ok: false, error: 'hunks must be a non-empty array' };
  }
  let current = original;
  for (let i = 0; i < hunks.length; i += 1) {
    const hunk = hunks[i] as EditHunk;
    const prefix = 'hunk ' + (i + 1) + ': ';
    if (hunk === null || typeof hunk !== 'object') {
      return { ok: false, error: prefix + 'hunk must be an object' };
    }
    if (typeof hunk.target !== 'string' || hunk.target.length === 0) {
      return { ok: false, error: prefix + 'target must be a non-empty string' };
    }
    if (typeof hunk.replacement !== 'string') {
      return { ok: false, error: prefix + 'replacement must be a string' };
    }
    const startLine = validLine(hunk.startLine);
    const endLine = validLine(hunk.endLine);
    if ((hunk.startLine !== undefined && startLine === undefined) || (hunk.endLine !== undefined && endLine === undefined)) {
      return { ok: false, error: prefix + 'startLine/endLine must be integers >= 1' };
    }
    if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
      return { ok: false, error: prefix + 'startLine ' + startLine + ' is greater than endLine ' + endLine };
    }
    const target = Buffer.from(hunk.target, 'utf8');
    const replacement = Buffer.from(hunk.replacement, 'utf8');
    const constrained = startLine !== undefined || endLine !== undefined;
    const region = constrained ? regionFor(current, startLine, endLine) : { start: 0, end: current.length };
    const positions = findPositions(current, target, region.start, region.end);
    if (positions.length === 0) {
      const where = constrained
        ? ' in lines ' + (startLine ?? 1) + '-' + (endLine ?? 'EOF')
        : '';
      return { ok: false, error: prefix + 'target not found' + where };
    }
    if (positions.length > 1 && hunk.replaceAll !== true) {
      return {
        ok: false,
        error:
          prefix +
          'target is ambiguous (' +
          positions.length +
          ' matches); pass startLine/endLine to narrow the range or replaceAll:true',
      };
    }
    const chosen = hunk.replaceAll === true ? positions : [positions[0] as number];
    current = replacePositions(current, chosen, target.length, replacement);
  }
  return { ok: true, output: current, applied: hunks.length };
}
