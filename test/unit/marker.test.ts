import test from 'node:test';
import assert from 'node:assert/strict';
import { findMarker, newMarker } from '../../src/session/index.js';
import { MARKER_PREFIX } from '../../src/contract.js';

const nonce = 'b'.repeat(32);
const marker = `${MARKER_PREFIX}${nonce}__`;

test('newMarker is prefix + 32 hex + __ and unique per call', () => {
  const a = newMarker();
  const b = newMarker();
  assert.match(a.nonce, /^[0-9a-f]{32}$/);
  assert.equal(a.text, `${MARKER_PREFIX}${a.nonce}__`);
  assert.notEqual(a.nonce, b.nonce);
});

test('findMarker locates our marker line and captures the exit code', () => {
  const buffer = `hello\nworld\n${marker} 0\nleftover`;
  const hit = findMarker(buffer, nonce);
  assert.ok(hit);
  assert.equal(hit.index, buffer.indexOf(marker));
  assert.equal(hit.exitCode, 0);
  assert.equal(hit.length, `${marker} 0`.length);

  assert.equal(findMarker(`out\n${marker} 127\n`, nonce)?.exitCode, 127);
});

test('findMarker ignores marker-looking lines from the command itself', () => {
  const fake = `${MARKER_PREFIX}${'c'.repeat(32)}__ 0`;
  const buffer = `before\n${fake}\nreal-tail\n${marker} 3\n`;
  const hit = findMarker(buffer, nonce);
  assert.ok(hit);
  assert.equal(hit.exitCode, 3);
  assert.equal(buffer.slice(0, hit.index), `before\n${fake}\nreal-tail\n`);
});

test('findMarker waits until the marker line is newline-terminated', () => {
  assert.equal(findMarker(`out\n${marker} 0`, nonce), null);
  assert.ok(findMarker(`out\n${marker} 0\n`, nonce));
});

test('findMarker requires the marker to start a line', () => {
  assert.equal(findMarker(`glued${marker} 0\n`, nonce), null);
});

test('findMarker honours the search offset and returns null when absent', () => {
  const buffer = `${marker} 1\nsecond\n${marker} 2\n`;
  const hit = findMarker(buffer, nonce, buffer.indexOf('second'));
  assert.ok(hit);
  assert.equal(hit.exitCode, 2);
  assert.equal(findMarker('nothing here\n', nonce), null);
  assert.equal(findMarker(`${marker} 0\n`, 'd'.repeat(32)), null);
});
