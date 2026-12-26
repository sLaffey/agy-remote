import test from 'node:test';
import assert from 'node:assert/strict';
import { CappedStream, STREAM_CAP_BYTES } from '../../src/transport/capped.js';

test('a small stream is returned unchanged', () => {
  const stream = new CappedStream(100);
  stream.push(Buffer.from('hello '));
  stream.push(Buffer.from('world'));
  assert.equal(stream.omitted, 0);
  assert.equal(stream.total, 11);
  assert.equal(stream.text(), 'hello world');
});

test('a large stream keeps head and tail and reports the omission', () => {
  const stream = new CappedStream(10); // head 5 + tail 5
  stream.push(Buffer.from('0123456789ABCDEFGHIJ')); // 20 bytes
  const text = stream.text((omitted, total) => `[omitted ${omitted} of ${total}]`);
  assert.equal(stream.total, 20);
  assert.equal(stream.omitted, 10);
  assert.ok(text.startsWith('01234'), text);
  assert.ok(text.endsWith('FGHIJ'), text);
  assert.ok(text.includes('[omitted 10 of 20]'), text);
});

test('omissions accumulate across many pushes', () => {
  const stream = new CappedStream(8); // head 4 + tail 4
  for (let i = 0; i < 10; i += 1) stream.push(Buffer.from('abcd'));
  assert.equal(stream.total, 40);
  assert.equal(stream.omitted, 32);
  assert.equal(stream.text(), 'abcd' + 'abcd');
});

test('an empty chunk is ignored and the default cap is 8 MiB', () => {
  const stream = new CappedStream();
  stream.push(Buffer.alloc(0));
  assert.equal(stream.total, 0);
  assert.equal(stream.omitted, 0);
  assert.equal(stream.text(), '');
  assert.equal(STREAM_CAP_BYTES, 8 * 1024 * 1024);
});
