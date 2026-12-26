import test from 'node:test';
import assert from 'node:assert/strict';
import { unifiedDiff, splitLinesKeepEnd } from '../../src/fs/diff.js';

function buf(text: string): Buffer {
  return Buffer.from(text, 'utf8');
}

test('unifiedDiff uses the remote absolute path in both headers', () => {
  const diff = unifiedDiff(buf('old\n'), buf('new\n'), '/srv/app/a.ts');
  assert.ok(diff.startsWith('--- /srv/app/a.ts\n+++ /srv/app/a.ts\n'));
  assert.match(diff, /@@ -1 \+1 @@/);
  assert.match(diff, /-old\n/);
  assert.match(diff, /\+new\n/);
});

test('unifiedDiff marks a newly created file with /dev/null', () => {
  const diff = unifiedDiff(null, buf('hello\nworld\n'), '/srv/app/new.ts');
  assert.ok(diff.startsWith('--- /dev/null\n+++ /srv/app/new.ts\n'));
  assert.match(diff, /@@ -0,0 \+1,2 @@/);
  assert.match(diff, /\+hello\n/);
  assert.match(diff, /\+world\n/);
});

test('unifiedDiff returns an empty string when nothing changed', () => {
  assert.equal(unifiedDiff(buf('same\n'), buf('same\n'), '/srv/app/a.ts'), '');
});

test('unifiedDiff trims unchanged lines outside the 3-line context', () => {
  const beforeLines = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10'];
  const afterLines = ['l1', 'l2', 'l3', 'l4', 'CHANGED', 'l6', 'l7', 'l8', 'l9', 'l10'];
  const diff = unifiedDiff(buf(beforeLines.join('\n') + '\n'), buf(afterLines.join('\n') + '\n'), '/p/f');
  assert.match(diff, /@@ -2,7 \+2,7 @@/);
  assert.ok(diff.includes(' l2\n'));
  assert.ok(diff.includes(' l8\n'));
  assert.ok(!diff.includes(' l1\n'));
  assert.ok(!diff.includes(' l10\n'));
  assert.match(diff, /-l5\n/);
  assert.match(diff, /\+CHANGED\n/);
});

test('unifiedDiff keeps CRLF bytes in changed lines', () => {
  const diff = unifiedDiff(buf('a\r\nb\r\n'), buf('a\r\nc\r\n'), '/p/f');
  assert.ok(diff.includes('-b\r\n'));
  assert.ok(diff.includes('+c\r\n'));
});

test('unifiedDiff reports missing trailing newline markers', () => {
  const diff = unifiedDiff(buf('old'), buf('new'), '/p/f');
  assert.match(diff, /-old\n\\ No newline at end of file\n/);
  assert.match(diff, /\+new\n\\ No newline at end of file\n/);
});

test('splitLinesKeepEnd keeps each trailing newline', () => {
  assert.deepEqual(splitLinesKeepEnd('a\nb\n'), ['a\n', 'b\n']);
  assert.deepEqual(splitLinesKeepEnd('a\nb'), ['a\n', 'b']);
  assert.deepEqual(splitLinesKeepEnd(''), []);
});
