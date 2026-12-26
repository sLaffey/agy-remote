import test from 'node:test';
import assert from 'node:assert/strict';
import { createJobManager } from '../../src/jobs/index.js';
import { RemoteError } from '../../src/contract.js';
import { toBase64 } from '../../src/util/index.js';
import { CWD_MISSING_SENTINEL, OUTSIDE_ROOT_SENTINEL } from '../../src/util/script.js';
import { createFakeTransport } from '../helpers/fake-transport.js';
import { makeContext } from '../helpers/context.js';
import { INJECTION_PAYLOADS } from '../helpers/payloads.js';
import { assertScriptIsPayloadFree } from '../helpers/script-assert.js';

function metaB64(fields: Record<string, string>): string {
  const text = Object.entries(fields)
    .map(([key, value]) => `${key}=${toBase64(value)}`)
    .join('\n');
  return Buffer.from(text, 'utf8').toString('base64');
}

const BASE_META = {
  jobId: 'j1',
  name: 'nightly',
  cwd: '/remote/project',
  command: 'echo hi',
  host: 'test-host',
  startedAt: '2026-12-26T00:00:00.000Z',
  runner: 'tmux',
  session: 'agy-remote-j1',
};

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    assert.fail(`expected ${code}`);
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected RemoteError, got ${String(err)}`);
    assert.equal(err.code, code);
  }
}

test('job start builds a payload-free script and reports the chosen runner', async () => {
  const transport = createFakeTransport(() => ({ stdout: 'runner=tmux\n' }));
  const manager = createJobManager(makeContext(), transport);
  const info = await manager.start({ command: 'echo hi', cwd: '/remote/project/sub', name: 'nightly' });

  assert.match(info.jobId, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
  assert.equal(info.runner, 'tmux');
  assert.equal(info.session, `agy-remote-${info.jobId}`);
  assert.equal(info.status, 'running');
  assert.equal(info.exitCode, null);
  assert.equal(info.cwd, '/remote/project/sub');
  assert.equal(info.name, 'nightly');
  assert.equal(info.host, 'test-host');

  const script = transport.scripts[0] ?? '';
  assert.ok(script.includes(`tmux new-session -d -s 'agy-remote-${info.jobId}'`));
  assert.ok(script.includes('RUNNER="sh \\"$JOB_DIR/cmd.sh\\"'));
  assert.ok(script.includes('echo \\$? > \\"$JOB_DIR/status\\""'));
  assert.ok(script.includes(toBase64('echo hi')));
  assert.ok(script.includes(toBase64('/remote/project/sub')));
  assert.ok(script.includes('setsid nohup sh -c "$RUNNER"'));
  // Same canonicalising root guard as one-shot exec.
  assert.ok(script.includes('RP="$(cd -- "$R" 2>/dev/null && pwd -P)"'));
  assert.ok(script.includes(CWD_MISSING_SENTINEL));
  assert.ok(script.includes(OUTSIDE_ROOT_SENTINEL));
});

test('job scripts map the remote cwd/root sentinels to structured errors', async () => {
  const missing = createFakeTransport(() => ({ stderr: `${CWD_MISSING_SENTINEL}\n`, exitCode: 126 }));
  await expectCode(createJobManager(makeContext(), missing).start({ command: 'true' }), 'INVALID_ARGUMENT');

  const outside = createFakeTransport(() => ({ stderr: `${OUTSIDE_ROOT_SENTINEL}\n`, exitCode: 127 }));
  await expectCode(createJobManager(makeContext(), outside).start({ command: 'true' }), 'PATH_OUTSIDE_ROOT');
});

test('job start never leaks model text into the remote script', async () => {
  for (const payload of INJECTION_PAYLOADS) {
    const transport = createFakeTransport(() => ({ stdout: 'runner=nohup\n' }));
    const manager = createJobManager(makeContext(), transport);
    const info = await manager.start({
      command: `echo ${payload}`,
      cwd: `/remote/project/${payload}`,
      name: payload,
    });
    assert.equal(info.runner, 'nohup');
    assertScriptIsPayloadFree(transport.scripts[0] ?? '', payload, 'job start script');
  }
});

test('job start rejects empty commands, bad runners and paths outside the root', async () => {
  const transport = createFakeTransport(() => ({ stdout: 'runner=tmux\n' }));
  const manager = createJobManager(makeContext(), transport);
  await expectCode(manager.start({ command: '   ' }), 'INVALID_ARGUMENT');
  await expectCode(manager.start({ command: 'x', runner: 'screen' as never }), 'INVALID_ARGUMENT');
  await expectCode(manager.start({ command: 'x', cwd: '/etc' }), 'PATH_OUTSIDE_ROOT');
  assert.equal(transport.scripts.length, 0, 'nothing may be sent for a rejected request');
});

test('job status maps the remote status file to done / failed / running', async () => {
  const failed = createFakeTransport(() => ({
    stdout: [
      `__AGY_META__ ${metaB64(BASE_META)}`,
      '__AGY_STATUS__ 3',
      '__AGY_LOGBYTES__ 42',
      '',
    ].join('\n'),
  }));
  const failedInfo = await createJobManager(makeContext(), failed).status('j1');
  assert.equal(failedInfo.status, 'failed');
  assert.equal(failedInfo.exitCode, 3);
  assert.equal(failedInfo.logBytes, 42);
  assert.equal(failedInfo.name, 'nightly');
  assert.equal(failedInfo.session, 'agy-remote-j1');
  assert.equal(failedInfo.command, 'echo hi');
  assert.equal(failedInfo.startedAt, '2026-12-26T00:00:00.000Z');

  const done = createFakeTransport(() => ({
    stdout: [`__AGY_META__ ${metaB64(BASE_META)}`, '__AGY_STATUS__ 0', '__AGY_LOGBYTES__ 1', ''].join('\n'),
  }));
  assert.equal((await createJobManager(makeContext(), done).status('j1')).status, 'done');

  const running = createFakeTransport(() => ({
    stdout: [`__AGY_META__ ${metaB64(BASE_META)}`, '__AGY_STATUS__ ', '__AGY_LOGBYTES__ 0', ''].join('\n'),
  }));
  const runningInfo = await createJobManager(makeContext(), running).status('j1');
  assert.equal(runningInfo.status, 'running');
  assert.equal(runningInfo.exitCode, null);

  const unknown = createFakeTransport(() => ({
    stdout: ['__AGY_META__ ', '__AGY_STATUS__ ', '__AGY_LOGBYTES__ 0', ''].join('\n'),
  }));
  assert.equal((await createJobManager(makeContext(), unknown).status('j1')).status, 'unknown');
});

test('job status reports JOB_NOT_FOUND and rejects malformed ids without touching the host', async () => {
  const missing = createFakeTransport(() => ({ stdout: '__AGY_JOB_NOT_FOUND__\n' }));
  await expectCode(createJobManager(makeContext(), missing).status('j1'), 'JOB_NOT_FOUND');

  const guard = createFakeTransport(() => ({ stdout: '' }));
  const manager = createJobManager(makeContext(), guard);
  await expectCode(manager.status('../evil'), 'INVALID_ARGUMENT');
  await expectCode(manager.status('a b'), 'INVALID_ARGUMENT');
  assert.equal(guard.scripts.length, 0);
});

test('job output decodes the log window and honours offset / tailBytes / maxChars', async () => {
  const data = Buffer.from('hello world', 'utf8').toString('base64');
  const transport = createFakeTransport(() => ({
    stdout: [
      '__AGY_TOTAL__ 11',
      '__AGY_START__ 0',
      '__AGY_LEN__ 11',
      '__AGY_STATUS__ ',
      `__AGY_DATA__ ${data}`,
      '',
    ].join('\n'),
  }));
  const manager = createJobManager(makeContext(), transport);
  const out = await manager.output('j1');
  assert.equal(out.text, 'hello world');
  assert.equal(out.totalBytes, 11);
  assert.equal(out.returnedBytes, 11);
  assert.equal(out.windowBytes, 11, 'bytes read from the log window, before character slicing');
  assert.equal(out.truncated, false);
  assert.equal(out.status, 'running');
  assert.equal(out.exitCode, null);

  await manager.output('j1', { offset: 6 });
  assert.ok((transport.scripts[1] ?? '').includes('START=6'));

  await manager.output('j1', { tailBytes: 4 });
  const tailScript = transport.scripts[2] ?? '';
  assert.ok(tailScript.includes("if [ 'tail' = 'tail' ]; then"));
  assert.ok(tailScript.includes('START=$(( TOTAL - 4 ))'));

  const big = Buffer.from('x'.repeat(500), 'utf8').toString('base64');
  const capped = createFakeTransport(() => ({
    stdout: [
      '__AGY_TOTAL__ 500',
      '__AGY_START__ 0',
      '__AGY_LEN__ 500',
      '__AGY_STATUS__ 0',
      `__AGY_DATA__ ${big}`,
      '',
    ].join('\n'),
  }));
  const cappedOut = await createJobManager(makeContext(), capped).output('j1', { maxChars: 60 });
  assert.equal(cappedOut.truncated, true);
  assert.equal(cappedOut.windowBytes, 500, 'the window is reported before character slicing');
  assert.ok(cappedOut.returnedBytes < 500);
  assert.ok(cappedOut.text.length <= 60);
  assert.equal(cappedOut.status, 'done');
  assert.equal(cappedOut.exitCode, 0);

  await expectCode(manager.output('j1', { offset: 1, tailBytes: 2 }), 'INVALID_ARGUMENT');
  await expectCode(manager.output('j1', { offset: -1 }), 'INVALID_ARGUMENT');
});

test('job cancel reports what happened and marks the job as finished', async () => {
  const killed = createFakeTransport(() => ({ stdout: '__AGY_CANCEL__ tmux-session-killed\n' }));
  const result = await createJobManager(makeContext(), killed).cancel('j1');
  assert.deepEqual(result, { jobId: 'j1', cancelled: true, detail: 'tmux-session-killed' });
  const script = killed.scripts[0] ?? '';
  assert.ok(script.includes('tmux kill-session -t "$SESSION"'));
  assert.ok(script.includes('kill -TERM -- "-$PID"'));
  assert.ok(script.includes("printf '143' > \"$JOB_DIR/status\""));

  const finished = createFakeTransport(() => ({ stdout: '__AGY_CANCEL__ already-finished\n' }));
  const done = await createJobManager(makeContext(), finished).cancel('j1');
  assert.equal(done.cancelled, false);
  assert.equal(done.detail, 'already-finished');

  const missing = createFakeTransport(() => ({ stdout: '__AGY_JOB_NOT_FOUND__\n' }));
  await expectCode(createJobManager(makeContext(), missing).cancel('j1'), 'JOB_NOT_FOUND');
});

test('job list parses every job and skips ids outside the safe charset', async () => {
  const stdout = [
    '__AGY_JOB__ j1',
    `__AGY_META__ ${metaB64(BASE_META)}`,
    '__AGY_STATUS__ 0',
    '__AGY_LOGBYTES__ 5',
    '__AGY_END__',
    '__AGY_JOB__ ../evil',
    '__AGY_META__ ',
    '__AGY_STATUS__ ',
    '__AGY_LOGBYTES__ 0',
    '__AGY_END__',
    '__AGY_JOB__ j2',
    `__AGY_META__ ${metaB64({ ...BASE_META, jobId: 'j2', startedAt: '2026-12-27T00:00:00.000Z', runner: 'nohup' })}`,
    '__AGY_STATUS__ ',
    '__AGY_LOGBYTES__ 0',
    '__AGY_END__',
    '',
  ].join('\n');
  const transport = createFakeTransport(() => ({ stdout }));
  const jobs = await createJobManager(makeContext(), transport).list();
  assert.deepEqual(jobs.map((job) => job.jobId), ['j2', 'j1'], 'newest first');
  assert.equal(jobs[0]?.runner, 'nohup');
  assert.equal(jobs[1]?.status, 'done');
});
