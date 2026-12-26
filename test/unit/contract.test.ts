import test from 'node:test';
import assert from 'node:assert/strict';
import { MARKER_PREFIX, MARKER_RE_SOURCE, RemoteError } from '../../src/contract.js';

test('contract marker prefix and regex source are consistent', () => {
  assert.equal(MARKER_PREFIX, '__AGY_REMOTE_END_');
  const re = new RegExp(MARKER_RE_SOURCE, 'm');
  const nonce = 'a'.repeat(32);
  assert.ok(re.test(MARKER_PREFIX + nonce + '__ 0'));
  assert.ok(re.test(MARKER_PREFIX + nonce + '__ 127'));
  assert.ok(!re.test(MARKER_PREFIX + 'a'.repeat(31) + '__ 0'));
  assert.ok(!re.test(MARKER_PREFIX + nonce + '__ x'));
});

test('RemoteError carries code and hint', () => {
  const e = new RemoteError('HOST_NOT_ALLOWED', 'host not allowed', 'add it to config');
  assert.equal(e.name, 'RemoteError');
  assert.equal(e.code, 'HOST_NOT_ALLOWED');
  assert.equal(e.hint, 'add it to config');
});
