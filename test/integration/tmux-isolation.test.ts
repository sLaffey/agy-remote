import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createJobManager } from '../../src/jobs/index.js';
import { createSessionManager } from '../../src/sessions/index.js';
import {
  initIntegration,
  integrationTest,
  makeFixture,
  shutdownIntegration,
  waitFor,
} from '../helpers/integration.js';

before(async () => {
  await initIntegration();
});

after(async () => {
  await shutdownIntegration();
});

integrationTest('two fixtures get private tmux servers and cannot see each other', async () => {
  const a = await makeFixture();
  const b = await makeFixture();
  try {
    assert.notEqual(a.tmuxTmpDir, b.tmuxTmpDir, 'fixtures must not share a tmux socket directory');

    const jobsA = createJobManager(a.ctx, a.transport);
    const sessionsA = createSessionManager(a.ctx, a.transport);
    const sessionsB = createSessionManager(b.ctx, b.transport);

    const started = await jobsA.start({ command: 'sleep 30', name: 'isolation' });
    assert.equal(started.runner, 'tmux');
    const sessionName = started.session ?? '';
    assert.ok(sessionName.startsWith('agy-remote-'), 'job sessions live in the plugin namespace');

    const seenInA = await waitFor(
      async () => (await sessionsA.list()).some((session) => session.name === sessionName),
      10000,
    );
    assert.ok(seenInA, 'the owning fixture must see its own session');

    const namesInB = (await sessionsB.list()).map((session) => session.name);
    assert.ok(
      !namesInB.includes(sessionName),
      `fixture B must not see fixture A's session (saw: ${namesInB.join(', ') || 'none'})`,
    );

    // Cleanup is explicit here: close() kills the private server anyway.
    await sessionsA.kill(sessionName);
  } finally {
    await a.close();
    await b.close();
  }
});
