import test from 'node:test';
import assert from 'node:assert/strict';
import { redactCommand, sliceOutput } from '../../src/util/index.js';

test('sliceOutput returns short text untouched', () => {
  const slice = sliceOutput('hello', 100);
  assert.deepEqual(slice, { text: 'hello', truncated: false, originalChars: 5, omittedChars: 0 });
});

test('sliceOutput keeps head and tail and reports the omitted characters', () => {
  const text = `HEAD${'x'.repeat(5000)}TAIL`;
  const slice = sliceOutput(text, 8000);
  assert.equal(slice.truncated, false);
  assert.equal(slice.text, text);

  const cut = sliceOutput(text, 400);
  assert.equal(cut.truncated, true);
  assert.equal(cut.originalChars, text.length);
  assert.ok(cut.text.length <= 400, `payload ${cut.text.length} must stay under the cap`);
  assert.ok(cut.text.startsWith('HEAD'));
  assert.ok(cut.text.endsWith('TAIL'));
  assert.match(cut.text, /omitted \d+ of \d+ chars/);
  // head + tail + note account for every character of the original text.
  const note = /\n… \[agy-remote:[^\]]*\]\n/.exec(cut.text)?.[0] ?? '';
  assert.ok(note.length > 0, 'the slice must state how much was omitted');
  const body = cut.text.replace(note, '');
  assert.equal(cut.omittedChars, text.length - body.length);
});

test('sliceOutput stays within the cap for tiny caps and non-positive caps', () => {
  const text = 'y'.repeat(1000);
  const tiny = sliceOutput(text, 10);
  assert.equal(tiny.truncated, true);
  assert.ok(tiny.text.length <= 10);
  assert.equal(tiny.omittedChars, 1000 - tiny.text.length);

  const zero = sliceOutput(text, 0);
  assert.deepEqual(zero, { text: '', truncated: true, originalChars: 1000, omittedChars: 1000 });
});

test('sliceOutput keeps the payload at or below every cap between 20 and 9000', () => {
  const text = `start-${'z'.repeat(20000)}-end`;
  for (const cap of [20, 40, 72, 100, 150, 200, 500, 1000, 8000, 9000]) {
    const slice = sliceOutput(text, cap);
    assert.ok(slice.text.length <= cap, `cap ${cap} exceeded: ${slice.text.length}`);
    assert.equal(slice.truncated, true);
    assert.equal(slice.originalChars, text.length);
    assert.ok(slice.text.startsWith('start'), `cap ${cap} must keep the head`);
    if (cap >= 200) assert.ok(slice.text.endsWith('end'), `cap ${cap} must keep the tail`);
  }
});

test('redactCommand masks secret flag values', () => {
  assert.equal(redactCommand('mysql --password=hunter2 -h db'), 'mysql --password=*** -h db');
  assert.equal(redactCommand('curl --token abc123 https://x'), 'curl --token *** https://x');
  assert.equal(redactCommand('tool --secret "s3cr3t value"'), 'tool --secret ***');
  assert.equal(redactCommand('ssh -p 2222 host'), 'ssh -p *** host');
  assert.equal(redactCommand('deploy --api-key=AKIA1234'), 'deploy --api-key=***');
  assert.equal(redactCommand('run PASSWORD=hunter2 ./x'), 'run PASSWORD=*** ./x');
  assert.equal(redactCommand('echo hello'), 'echo hello');
});

test('redactCommand caps the length', () => {
  const long = `cmd ${'a'.repeat(5000)}`;
  const redacted = redactCommand(long, 200);
  assert.ok(redacted.length <= 200);
  assert.match(redacted, /\[\+\d+ chars\]$/);
  assert.equal(redactCommand('short').length, 5);
});
