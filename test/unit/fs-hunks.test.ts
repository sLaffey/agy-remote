import test from 'node:test';
import assert from 'node:assert/strict';
import { applyHunks, computeLineSpans } from '../../src/fs/hunks.js';
import type { EditHunk } from '../../src/contract.js';

function buf(text: string): Buffer {
  return Buffer.from(text, 'utf8');
}

function ok(result: ReturnType<typeof applyHunks>): { output: Buffer; applied: number } {
  assert.equal(result.ok, true, result.ok ? '' : result.error);
  if (!result.ok) throw new Error('unreachable');
  return { output: result.output, applied: result.applied };
}

test('applyHunks replaces a unique byte-exact target and preserves CRLF/BOM', () => {
  const original = Buffer.from('\uFEFFa\r\nold\r\nb\r\n', 'utf8');
  const hunks: EditHunk[] = [{ target: 'old\r\n', replacement: 'new\r\n' }];
  const out = ok(applyHunks(original, hunks));
  assert.equal(out.applied, 1);
  assert.equal(out.output.toString('utf8'), '\uFEFFa\r\nnew\r\nb\r\n');
  assert.equal(out.output[0], 0xef);
  assert.equal(out.output[1], 0xbb);
  assert.equal(out.output[2], 0xbf);
});

test('applyHunks uses startLine/endLine to disambiguate repeated targets', () => {
  const original = buf('one\nfoo\ntwo\nfoo\nthree\n');
  const all = ok(applyHunks(original, [{ target: 'foo', replacement: 'bar', startLine: 4, endLine: 4 }]));
  assert.equal(all.output.toString('utf8'), 'one\nfoo\ntwo\nbar\nthree\n');

  const alsoOk = ok(applyHunks(original, [{ target: 'foo', replacement: 'bar', startLine: 2, endLine: 2 }]));
  assert.equal(alsoOk.output.toString('utf8'), 'one\nbar\ntwo\nfoo\nthree\n');
});

test('applyHunks rejects a target that does not fit entirely inside the line range', () => {
  const original = buf('alpha\nbeta\ngamma\n');
  const cross = applyHunks(original, [{ target: 'beta\ngamma', replacement: 'x', startLine: 2, endLine: 2 }]);
  assert.equal(cross.ok, false);
  if (!cross.ok) assert.match(cross.error, /target not found/);

  const outside = applyHunks(original, [{ target: 'alpha', replacement: 'x', startLine: 2, endLine: 3 }]);
  assert.equal(outside.ok, false);
});

test('applyHunks replaceAll replaces every occurrence in the range', () => {
  const original = buf('x x x\nfoo foo\nbar foo\n');
  const repeated = applyHunks(original, [{ target: 'foo', replacement: 'baz', replaceAll: true }]);
  const out = ok(repeated);
  assert.equal(out.output.toString('utf8'), 'x x x\nbaz baz\nbar baz\n');

  const ranged = ok(
    applyHunks(original, [
      { target: 'foo', replacement: 'qux', replaceAll: true, startLine: 2, endLine: 2 },
    ]),
  );
  assert.equal(ranged.output.toString('utf8'), 'x x x\nqux qux\nbar foo\n');
});

test('applyHunks reports duplicate targets as ambiguous without a line range or replaceAll', () => {
  const original = buf('foo\nfoo\n');
  const dup = applyHunks(original, [{ target: 'foo', replacement: 'bar' }]);
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.match(dup.error, /ambiguous \(2 matches\)/);

  const dupInRange = applyHunks(original, [{ target: 'foo', replacement: 'bar', startLine: 1, endLine: 2 }]);
  assert.equal(dupInRange.ok, false);
});

test('applyHunks reports a missing target and an empty target', () => {
  const original = buf('hello world\n');
  const missing = applyHunks(original, [{ target: 'not-here', replacement: 'x' }]);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.error, /hunk 1: target not found/);

  const empty = applyHunks(original, [{ target: '', replacement: 'x' }]);
  assert.equal(empty.ok, false);
});

test('applyHunks applies hunks in order so later hunks see earlier results', () => {
  const original = buf('alpha\nbeta\ngamma\n');
  const out = ok(
    applyHunks(original, [
      { target: 'beta', replacement: 'BETA\ninserted' },
      { target: 'BETA\ninserted', replacement: 'final' },
      { target: 'gamma', replacement: 'G', startLine: 3, endLine: 3 },
    ]),
  );
  assert.equal(out.applied, 3);
  assert.equal(out.output.toString('utf8'), 'alpha\nfinal\nG\n');
});

test('computeLineSpans covers lines including their newline terminators', () => {
  const spans = computeLineSpans(buf('a\nbb\n'));
  assert.deepEqual(spans, [
    { start: 0, end: 2 },
    { start: 2, end: 5 },
  ]);
  assert.deepEqual(computeLineSpans(buf('')), []);
  assert.deepEqual(computeLineSpans(buf('no-newline')), [{ start: 0, end: 10 }]);
});
