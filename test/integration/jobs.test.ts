import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RemoteError } from '../../src/contract.js';
import type { JobInfo, JobManager } from '../../src/contract.js';
import { createJobManager } from '../../src/jobs/index.js';
import { createSessionManager } from '../../src/sessions/index.js';
import { createSshTransport } from '../../src/transport/index.js';
import { initIntegration, integrationTest, makeFixture, shutdownIntegration, waitFor } from '../helpers/integration.js';

before(async () => {
  await initIntegration();
});

after(async () => {
  await shutdownIntegration();
});

async function waitForFinish(manager: JobManager, jobId: string): Promise<JobInfo> {
  let info = await manager.status(jobId);
  const finished = await waitFor(
    async () => {
      info = await manager.status(jobId);
      return info.status !== 'running';
    },
    25000,
  );
  assert.ok(finished, `job ${jobId} did not finish (status ${info.status})`);
  return info;
}

integrationTest('a tmux job runs to completion and its log is retrievable', async () => {
  const f = await makeFixture();
  try {
    const manager = createJobManager(f.ctx, f.transport);
    const started = await manager.start({ command: 'echo hello-from-job; sleep 1; exit 0', name: 'nightly' });
    assert.equal(started.runner, 'tmux');
    assert.equal(started.session, `agy-remote-${started.jobId}`);
    assert.equal(started.status, 'running');
    assert.equal(started.exitCode, null);

    const done = await waitForFinish(manager, started.jobId);
    assert.equal(done.status, 'done');
    assert.equal(done.exitCode, 0);
    assert.equal(done.name, 'nightly');
    assert.equal(done.runner, 'tmux');
    assert.equal(done.command, 'echo hello-from-job; sleep 1; exit 0');

    const output = await manager.output(started.jobId);
    assert.ok(output.text.includes('hello-from-job'), output.text);
    assert.equal(output.status, 'done');
    assert.equal(output.exitCode, 0);
    assert.equal(output.truncated, false);
    assert.equal(output.windowBytes, output.totalBytes);
  } finally {
    await f.close();
  }
});

integrationTest('the nohup fallback works with the same interface', async () => {
  const f = await makeFixture();
  try {
    const manager = createJobManager(f.ctx, f.transport);
    const started = await manager.start({ command: 'echo nohup-hello; exit 0', runner: 'nohup' });
    assert.equal(started.runner, 'nohup');
    assert.equal(started.session, undefined);

    const done = await waitForFinish(manager, started.jobId);
    assert.equal(done.status, 'done');
    assert.equal(done.exitCode, 0);
    assert.equal(done.runner, 'nohup');

    const output = await manager.output(started.jobId);
    assert.ok(output.text.includes('nohup-hello'), output.text);
  } finally {
    await f.close();
  }
});

integrationTest('a non-zero exit is reported as failed with its exit code', async () => {
  const f = await makeFixture();
  try {
    const manager = createJobManager(f.ctx, f.transport);
    const started = await manager.start({ command: 'echo boom; exit 5', runner: 'nohup' });
    const done = await waitForFinish(manager, started.jobId);
    assert.equal(done.status, 'failed');
    assert.equal(done.exitCode, 5);
  } finally {
    await f.close();
  }
});

integrationTest('cancelling a tmux job kills the session and marks the job finished', async () => {
  const f = await makeFixture();
  try {
    const manager = createJobManager(f.ctx, f.transport);
    const sessions = createSessionManager(f.ctx, f.transport);
    const started = await manager.start({ command: 'sleep 60' });
    assert.equal(started.runner, 'tmux');

    const listed = await sessions.list();
    assert.ok(listed.some((session) => session.name === started.session), 'the job session must be listed');

    const cancelled = await manager.cancel(started.jobId);
    assert.equal(cancelled.cancelled, true, cancelled.detail);
    assert.equal(cancelled.detail, 'tmux-session-killed');

    const after = await manager.status(started.jobId);
    assert.equal(after.status, 'failed');
    assert.equal(after.exitCode, 143);
    const remaining = await sessions.list();
    assert.ok(!remaining.some((session) => session.name === started.session));
  } finally {
    await f.close();
  }
});

integrationTest('cancelling a nohup job kills its process group', async () => {
  const f = await makeFixture();
  try {
    const manager = createJobManager(f.ctx, f.transport);
    const started = await manager.start({ command: 'sleep 60', runner: 'nohup' });
    const pidFile = path.join(f.remoteState, 'jobs', started.jobId, 'pid');
    const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    assert.ok(Number.isFinite(pid) && pid > 0, `unexpected pid file: ${pid}`);

    const cancelled = await manager.cancel(started.jobId);
    assert.equal(cancelled.cancelled, true, cancelled.detail);

    const gone = await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 10000);
    assert.ok(gone, `process ${pid} must be gone after cancel`);
    const after = await manager.status(started.jobId);
    assert.equal(after.status, 'failed');
    assert.equal(after.exitCode, 143);
  } finally {
    await f.close();
  }
});

integrationTest('jobs stay queryable after a plugin restart', async () => {
  const f = await makeFixture();
  try {
    const first = createJobManager(f.ctx, f.transport);
    const started = await first.start({ command: 'echo survives-restart; exit 0', runner: 'nohup' });
    await waitForFinish(first, started.jobId);

    // A brand new transport and manager: all state must come from the remote.
    const second = createSshTransport(f.ctx, { knownHostsFile: f.knownHostsFile });
    try {
      const restarted = createJobManager(f.ctx, second);
      const status = await restarted.status(started.jobId);
      assert.equal(status.jobId, started.jobId);
      assert.equal(status.status, 'done');
      assert.equal(status.exitCode, 0);
      assert.equal(status.command, 'echo survives-restart; exit 0');

      const output = await restarted.output(started.jobId);
      assert.ok(output.text.includes('survives-restart'), output.text);

      const listed = await restarted.list();
      assert.ok(listed.some((job) => job.jobId === started.jobId));
    } finally {
      await second.close();
    }
  } finally {
    await f.close();
  }
});

integrationTest('job output supports offset, tailBytes and maxChars with windowBytes', async () => {
  const f = await makeFixture();
  try {
    const manager = createJobManager(f.ctx, f.transport);
    const started = await manager.start({
      command: "for i in $(seq 1 50); do echo \"line-$i\"; done; exit 0",
      runner: 'nohup',
    });
    const done = await waitForFinish(manager, started.jobId);
    assert.equal(done.status, 'done');
    assert.ok(done.logBytes > 200, `unexpected log size ${done.logBytes}`);

    const all = await manager.output(started.jobId);
    assert.equal(all.totalBytes, done.logBytes);
    assert.equal(all.windowBytes, all.totalBytes);
    assert.ok(all.text.startsWith('line-1\n'));

    const offset = await manager.output(started.jobId, { offset: 7 });
    assert.equal(offset.windowBytes, all.totalBytes - 7);
    assert.ok(offset.text.startsWith('line-2'), offset.text.slice(0, 20));

    const tail = await manager.output(started.jobId, { tailBytes: 7 });
    assert.equal(tail.windowBytes, 7);
    assert.equal(tail.text, 'ine-50\n', 'the last 7 bytes of "line-50\\n"');
    assert.equal(tail.returnedBytes, 7);

    const capped = await manager.output(started.jobId, { maxChars: 80 });
    assert.equal(capped.truncated, true);
    assert.ok(capped.text.length <= 80);
    assert.equal(capped.windowBytes, all.totalBytes, 'windowBytes is measured before slicing');
    assert.ok(capped.returnedBytes < all.totalBytes);
  } finally {
    await f.close();
  }
});

integrationTest('unknown job ids are structured errors', async () => {
  const f = await makeFixture();
  try {
    const manager = createJobManager(f.ctx, f.transport);
    await assert.rejects(manager.status('jdoesnotexist'), (err: unknown) => {
      assert.ok(err instanceof RemoteError);
      assert.equal(err.code, 'JOB_NOT_FOUND');
      return true;
    });
    await assert.rejects(manager.output('jdoesnotexist'), (err: unknown) => {
      assert.ok(err instanceof RemoteError);
      assert.equal(err.code, 'JOB_NOT_FOUND');
      return true;
    });
    await assert.rejects(manager.status('../escape'), (err: unknown) => {
      assert.ok(err instanceof RemoteError);
      assert.equal(err.code, 'INVALID_ARGUMENT');
      return true;
    });
  } finally {
    await f.close();
  }
});
