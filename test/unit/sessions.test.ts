import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionManager } from '../../src/sessions/index.js';
import { RemoteError } from '../../src/contract.js';
import { toBase64 } from '../../src/util/index.js';
import { createFakeTransport } from '../helpers/fake-transport.js';
import { makeContext } from '../helpers/context.js';

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    assert.fail(`expected ${code}`);
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected RemoteError, got ${String(err)}`);
    assert.equal(err.code, code);
  }
}

test('session list only returns namespaced tmux sessions', async () => {
  const transport = createFakeTransport(() => ({
    stdout: [
      'agy-remote-j1 2 1766700000 0',
      'someone-elses-session 1 1766700000 1',
      'agy-remote-j2 1 1766700001 1',
      '',
    ].join('\n'),
  }));
  const sessions = await createSessionManager(makeContext(), transport).list();
  assert.deepEqual(sessions, [
    { name: 'agy-remote-j1', windows: 2, createdAt: new Date(1766700000 * 1000).toISOString(), attached: false },
    { name: 'agy-remote-j2', windows: 1, createdAt: new Date(1766700001 * 1000).toISOString(), attached: true },
  ]);
});

test('session list tolerates an empty tmux server', async () => {
  const transport = createFakeTransport(() => ({ stdout: '', exitCode: 0 }));
  assert.deepEqual(await createSessionManager(makeContext(), transport).list(), []);
});

test('session list reports a missing tmux as REMOTE_MISSING_TOOL', async () => {
  const transport = createFakeTransport(() => ({ stderr: '__AGY_NO_TMUX__\n', exitCode: 127 }));
  await expectCode(createSessionManager(makeContext(), transport).list(), 'REMOTE_MISSING_TOOL');
});

test('session kill embeds the name as base64 and reports success', async () => {
  const transport = createFakeTransport(() => ({ stdout: '__AGY_KILLED__\n' }));
  const result = await createSessionManager(makeContext(), transport).kill('agy-remote-j1');
  assert.deepEqual(result, { name: 'agy-remote-j1', killed: true, detail: 'tmux session killed' });
  const script = transport.scripts[0] ?? '';
  assert.ok(script.includes(toBase64('agy-remote-j1')));
  assert.ok(!script.includes('agy-remote-j1'), 'the model-supplied name must stay base64-encoded');
  assert.ok(script.includes('tmux kill-session -t "$S"'));
});

test('session kill refuses names outside the namespace and reports SESSION_NOT_FOUND', async () => {
  const guard = createFakeTransport(() => ({ stdout: '__AGY_KILLED__\n' }));
  const manager = createSessionManager(makeContext(), guard);
  await expectCode(manager.kill('someone-elses-session'), 'INVALID_ARGUMENT');
  await expectCode(manager.kill('agy-remote-'), 'INVALID_ARGUMENT');
  await expectCode(manager.kill('agy-remote-a; rm -rf /'), 'INVALID_ARGUMENT');
  assert.equal(guard.scripts.length, 0, 'a refused name must never reach the host');

  const missing = createFakeTransport(() => ({ stdout: '__AGY_SESSION_NOT_FOUND__\n' }));
  await expectCode(createSessionManager(makeContext(), missing).kill('agy-remote-j1'), 'SESSION_NOT_FOUND');
});
