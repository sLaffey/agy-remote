/** Pure unified diff generation (diff -u style) for remote_edit. */
import { LF } from './script.js';

const BS = String.fromCharCode(92);
const CONTEXT = 3;

type OpType = 'equal' | 'delete' | 'insert';
type DiffOp = { type: OpType; line: string };

/** Split text into lines that keep their trailing newline (if present). */
export function splitLinesKeepEnd(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function myersDiff(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((line) => ({ type: 'insert', line }));
  if (m === 0) return a.map((line) => ({ type: 'delete', line }));
  const max = n + m;
  const offset = max;
  let v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let foundD = -1;
  const dLimit = Math.min(max, 4096);
  for (let d = 0; d <= dLimit; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && (v[offset + k - 1] as number) < (v[offset + k + 1] as number))) {
        x = v[offset + k + 1] as number;
      } else {
        x = (v[offset + k - 1] as number) + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }
  if (foundD < 0) {
    const fallback: DiffOp[] = [];
    for (const line of a) fallback.push({ type: 'delete', line });
    for (const line of b) fallback.push({ type: 'insert', line });
    return fallback;
  }
  const reversed: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d -= 1) {
    const prev = trace[d] as Int32Array;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && (prev[offset + k - 1] as number) < (prev[offset + k + 1] as number))) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[offset + prevK] as number;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      reversed.push({ type: 'equal', line: a[x - 1] as string });
      x -= 1;
      y -= 1;
    }
    if (x === prevX) {
      reversed.push({ type: 'insert', line: b[y - 1] as string });
    } else {
      reversed.push({ type: 'delete', line: a[x - 1] as string });
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    reversed.push({ type: 'equal', line: a[x - 1] as string });
    x -= 1;
    y -= 1;
  }
  while (x > 0) {
    reversed.push({ type: 'delete', line: a[x - 1] as string });
    x -= 1;
  }
  while (y > 0) {
    reversed.push({ type: 'insert', line: b[y - 1] as string });
    y -= 1;
  }
  reversed.reverse();
  return reversed;
}

function diffLines(a: string[], b: string[]): DiffOp[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ type: 'equal', line: a[i] as string });
  for (const op of myersDiff(aMid, bMid)) ops.push(op);
  for (let i = a.length - suffix; i < a.length; i += 1) ops.push({ type: 'equal', line: a[i] as string });
  return ops;
}

function rangeHeader(start: number, count: number): string {
  return count === 1 ? String(start) : String(start) + ',' + String(count);
}

function renderLine(prefix: string, line: string): string {
  if (line.endsWith(LF)) return prefix + line;
  return prefix + line + LF + BS + ' No newline at end of file' + LF;
}

/**
 * Unified diff between before (null for a new file) and after. Both headers
 * use the remote absolute path (before uses /dev/null when creating a file).
 * Returns "" when there is no textual difference.
 */
export function unifiedDiff(before: Buffer | null, after: Buffer, headerPath: string): string {
  const a = before === null ? [] : splitLinesKeepEnd(before.toString('utf8'));
  const b = splitLinesKeepEnd(after.toString('utf8'));
  const ops = diffLines(a, b);
  const hasChange = ops.some((op) => op.type !== 'equal');
  let out = '--- ' + (before === null ? '/dev/null' : headerPath) + LF + '+++ ' + headerPath + LF;
  if (!hasChange) return '';
  const groups: { first: number; last: number }[] = [];
  let idx = 0;
  while (idx < ops.length) {
    if ((ops[idx] as DiffOp).type === 'equal') {
      idx += 1;
      continue;
    }
    const first = idx;
    let last = idx;
    idx += 1;
    while (idx < ops.length) {
      if ((ops[idx] as DiffOp).type !== 'equal') {
        last = idx;
        idx += 1;
        continue;
      }
      const eqStart = idx;
      while (idx < ops.length && (ops[idx] as DiffOp).type === 'equal') idx += 1;
      if (idx < ops.length && idx - eqStart <= CONTEXT * 2) continue;
      break;
    }
    groups.push({ first, last });
  }
  const oldAt: number[] = [];
  const newAt: number[] = [];
  let oldLine = 1;
  let newLine = 1;
  for (const op of ops) {
    oldAt.push(oldLine);
    newAt.push(newLine);
    if (op.type === 'equal') {
      oldLine += 1;
      newLine += 1;
    } else if (op.type === 'delete') {
      oldLine += 1;
    } else {
      newLine += 1;
    }
  }
  for (const group of groups) {
    const cs = Math.max(0, group.first - CONTEXT);
    const ce = Math.min(ops.length - 1, group.last + CONTEXT);
    let oldCount = 0;
    let newCount = 0;
    for (let j = cs; j <= ce; j += 1) {
      const t = (ops[j] as DiffOp).type;
      if (t !== 'insert') oldCount += 1;
      if (t !== 'delete') newCount += 1;
    }
    let oldStart = oldAt[cs] as number;
    let newStart = newAt[cs] as number;
    if (oldCount === 0) oldStart = Math.max(0, oldStart - 1);
    if (newCount === 0) newStart = Math.max(0, newStart - 1);
    out += '@@ -' + rangeHeader(oldStart, oldCount) + ' +' + rangeHeader(newStart, newCount) + ' @@' + LF;
    for (let j = cs; j <= ce; j += 1) {
      const op = ops[j] as DiffOp;
      const prefix = op.type === 'equal' ? ' ' : op.type === 'delete' ? '-' : '+';
      out += renderLine(prefix, op.line);
    }
  }
  return out;
}
