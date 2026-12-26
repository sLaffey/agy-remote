import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { RemoteError } from '../../src/contract.js';
import { createJobManager } from '../../src/jobs/index.js';
import { createSessionManager } from '../../src/sessions/index.js';
import { initIntegration, integrationTest, makeFixture, shutdownIntegration, waitFor } from '../helpers/integration.js';

before(async () => {
  await initIntegration();
});

after(async () => {
  await shutdownIntegration();
});

integrationTest('only agy-remote- sessions are listed and killable', async () => {
  const f = await makeFixture();
  const foreign = `m1-foreign-${crypto.randomBytes(4).toString('hex')}`;
  try {
    const jobs = createJobManager(f.ctx, f.transport);
    const sessions = createSessionManager(f.ctx, f.transport);

    const started = await jobs.start({ command: 'sleep 30' });
    assert.equal(started.runner, 'tmux');
    await f.transport.exec(`tmux new-session -d -s ${foreign} 'sleep 30'`);

    const listed = await waitFor(
      async () => (await sessions.list()).some((session) => session.name === started.session),
      10000,
    );
    assert.ok(listed, 'the job session must appear');

    const names = (await sessions.list()).map((session) => session.name);
    assert.ok(!names.includes(foreign), 'foreign sessions must stay invisible');

    const killed = await sessions.kill(started.session ?? '');
    assert.equal(killed.killed, true);
    assert.equal(killed.name, started.session);

    const afterKill = await sessions.list();
    assert.ok(!afterKill.some((session) => session.name === started.session));

    await assert.rejects(sessions.kill(foreign), (err: unknown) => {
      assert.ok(err instanceof RemoteError);
      assert.equal(err.code, 'INVALID_ARGUMENT');
      return true;
    });
    await assert.rejects(sessions.kill('agy-remote-nosuchsession'), (err: unknown) => {
      assert.ok(err instanceof RemoteError);
      assert.equal(err.code, 'SESSION_NOT_FOUND');
      return true;
    });
  } finally {
    await f.transport.exec(`tmux kill-session -t ${foreign} 2>/dev/null || true`);
    await f.close();
  }
});

integrationTest('session list never returns a session outside the namespace', async () => {
  const f = await makeFixture();
  try {
    const sessions = createSessionManager(f.ctx, f.transport);
    // The tmux server is per user and shared with the other test files running
    // in parallel, so "empty" is not guaranteed — but the namespace filter is.
    const listed = await sessions.list();
    for (const session of listed) {
      assert.ok(session.name.startsWith('agy-remote-'), `foreign session leaked: ${session.name}`);
      assert.equal(typeof session.windows, 'number');
      assert.equal(typeof session.attached, 'boolean');
    }
  } finally {
    await f.close();
  }
});
