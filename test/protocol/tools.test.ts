import test from 'node:test';
import assert from 'node:assert/strict';
import { RemoteError } from '../../src/contract.js';
import { FakeRuntime, makeCapabilities, makeJobInfo } from '../fakes/fake-runtime.js';
import { McpTestClient, isErrorResult, resultText } from '../fakes/mcp-client.js';
import type { RpcMessage } from '../fakes/mcp-client.js';

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function withClient(fn: (mcp: McpTestClient, runtime: FakeRuntime) => Promise<void>): Promise<void> {
  const runtime = new FakeRuntime();
  const mcp = new McpTestClient(runtime);
  try {
    await fn(mcp, runtime);
  } finally {
    await mcp.close();
  }
}

function parseJson(message: RpcMessage): Record<string, unknown> {
  return JSON.parse(resultText(message)) as Record<string, unknown>;
}

/* ------------------------------------------------------- structured tools */

test('remote_status returns indented JSON with connection and capability data', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.statusReport = {
      context: runtime.context,
      capabilities: makeCapabilities(),
      connected: true,
      mode: 'remote',
      readOnly: false,
    };
    const response = await mcp.callTool('remote_status');
    assert.equal(isErrorResult(response), false);
    const text = resultText(response);
    assert.ok(text.includes('\n  "connected": true'), text);
    const payload = parseJson(response);
    assert.equal(payload.connected, true);
    assert.equal(payload.host, 'prod');
    assert.equal(payload.root, '/srv/app');
    assert.equal(payload.readOnly, false);
    assert.deepEqual(payload.capabilities, makeCapabilities());
    assert.ok(runtime.sliceCalls.length > 0);
  });
});

test('remote_status surfaces an unreachable host without pretending success', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.statusReport = {
      context: runtime.context,
      capabilities: null,
      connected: false,
      mode: 'remote',
      readOnly: false,
      error: 'ssh: connect to host prod port 22: Connection refused',
    };
    const payload = parseJson(await mcp.callTool('remote_status'));
    assert.equal(payload.connected, false);
    assert.equal(payload.capabilities, null);
    assert.match(String(payload.error), /Connection refused/);
  });
});

test('remote_connect forwards only the provided arguments and returns the mapping', async () => {
  await withClient(async (mcp, runtime) => {
    const response = await mcp.callTool('remote_connect', { host: 'stage', root: '/srv/stage', readOnly: true });
    assert.deepEqual(runtime.connectCalls, [{ host: 'stage', root: '/srv/stage', readOnly: true }]);
    const payload = parseJson(response);
    assert.equal(payload.host, 'prod');
    assert.equal(payload.root, '/srv/app');
  });
});

test('remote_connect rejects a bad jobRunner with INVALID_ARGUMENT', async () => {
  await withClient(async (mcp) => {
    const response = await mcp.callTool('remote_connect', { jobRunner: 'screen' });
    assert.equal(isErrorResult(response), true);
    assert.match(resultText(response), /^\[INVALID_ARGUMENT\]/);
  });
});

test('remote_shell_state returns JSON and does not close the shell', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.transportStub.shellStub.stateResult = { alive: true, cwd: '/srv/app/src', respawnCount: 2 };
    const payload = parseJson(await mcp.callTool('remote_shell_state'));
    assert.deepEqual(payload, { host: 'prod', alive: true, cwd: '/srv/app/src', respawnCount: 2 });
    assert.equal(runtime.transportStub.shellStub.closed, false);
  });
});

test('remote_job_status, remote_job_list and remote_session_list return JSON', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.jobsStub.statusResult = makeJobInfo({ jobId: 'job-9', status: 'failed', exitCode: 3 });
    const status = parseJson(await mcp.callTool('remote_job_status', { jobId: 'job-9' }));
    assert.equal(status.jobId, 'job-9');
    assert.equal(status.status, 'failed');
    assert.equal(status.exitCode, 3);
    assert.deepEqual(runtime.jobsStub.statusCalls, ['job-9']);

    const list = parseJson(await mcp.callTool('remote_job_list'));
    assert.equal(list.count, 1);
    assert.equal((list.jobs as unknown[]).length, 1);

    const sessions = parseJson(await mcp.callTool('remote_session_list'));
    assert.equal(sessions.count, 1);
    assert.equal((sessions.sessions as Array<{ name: string }>)[0]?.name, 'agy-remote-job-1');
  });
});

/* ------------------------------------------------------------ text tools */

test('remote_exec returns a readable block with exit code, duration and both streams', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.transportStub.execResult = {
      stdout: 'hello\n',
      stderr: 'warn: slow\n',
      exitCode: 0,
      durationMs: 123,
      timedOut: false,
      remoteMayStillRun: false,
    };
    const text = resultText(await mcp.callTool('remote_exec', { command: 'echo hello', cwd: '/srv/app/src' }));
    assert.match(text, /^remote_exec — host=prod cwd=\/srv\/app\/src/);
    assert.match(text, /exit code: 0/);
    assert.match(text, /duration: 123 ms/);
    assert.match(text, /--- stdout ---\nhello\n/);
    assert.match(text, /--- stderr ---\nwarn: slow\n/);
    assert.deepEqual(runtime.transportStub.execCalls, [
      { command: 'echo hello', opts: { cwd: '/srv/app/src' } },
    ]);
  });
});

test('remote_exec reports a timeout instead of a fake success', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.transportStub.execResult = {
      stdout: 'partial',
      stderr: '',
      exitCode: null,
      durationMs: 30000,
      timedOut: true,
      remoteMayStillRun: true,
    };
    const text = resultText(await mcp.callTool('remote_exec', { command: 'sleep 300', timeoutSec: 30 }));
    assert.match(text, /exit code: unknown/);
    assert.match(text, /timed out: yes/);
    assert.match(text, /may still be running/);
  });
});

test('remote_shell_exec returns merged output and respawn notes', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.transportStub.shellStub.runResult = {
      output: 'line1\nline2\n',
      exitCode: 2,
      durationMs: 12,
      timedOut: false,
      shellRespawned: true,
      note: 'shell was abandoned after timeout; cwd/env lost',
    };
    const text = resultText(await mcp.callTool('remote_shell_exec', { command: 'make', timeoutSec: 5 }));
    assert.match(text, /persistent shell/);
    assert.match(text, /exit code: 2/);
    assert.match(text, /shell respawned: yes/);
    assert.match(text, /note: shell was abandoned after timeout/);
    assert.match(text, /--- output \(stdout\+stderr merged\) ---\nline1\nline2\n/);
    assert.deepEqual(runtime.transportStub.shellStub.runCalls, [{ command: 'make', opts: { timeoutSec: 5 } }]);
  });
});

test('remote_job_start returns the job info as JSON and passes options through', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.jobsStub.startResult = makeJobInfo({ jobId: 'job-42', name: 'build' });
    const payload = parseJson(
      await mcp.callTool('remote_job_start', { command: 'npm run build', cwd: '/srv/app', name: 'build', runner: 'tmux' }),
    );
    assert.equal(payload.jobId, 'job-42');
    assert.deepEqual(runtime.jobsStub.startCalls, [
      { command: 'npm run build', cwd: '/srv/app', name: 'build', runner: 'tmux' },
    ]);
  });
});

test('remote_job_cancel and remote_session_kill return readable blocks', async () => {
  await withClient(async (mcp, runtime) => {
    const cancelText = resultText(await mcp.callTool('remote_job_cancel', { jobId: 'job-1' }));
    assert.match(cancelText, /remote_job_cancel — job job-1 on prod/);
    assert.match(cancelText, /cancelled: true/);
    assert.match(cancelText, /detail: tmux session killed/);

    const killText = resultText(await mcp.callTool('remote_session_kill', { name: 'agy-remote-job-1' }));
    assert.match(killText, /remote_session_kill — session agy-remote-job-1 on prod/);
    assert.match(killText, /killed: true/);
    assert.deepEqual(runtime.sessionsStub.killCalls, ['agy-remote-job-1']);
  });
});

/* ------------------------------------------------------------ job output */

test('remote_job_output states totalBytes, returned bytes and how to continue', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.jobsStub.outputResult = {
      text: 'log-line\n',
      totalBytes: 12345,
      returnedBytes: 10,
      truncated: true,
      status: 'running',
      exitCode: null,
    };
    const text = resultText(await mcp.callTool('remote_job_output', { jobId: 'job-1', offset: 435 }));
    assert.match(text, /status: running/);
    assert.match(text, /totalBytes=12345 returnedBytes=10 window=bytes\[435,445\)/);
    assert.match(text, /--- log ---\nlog-line\n/);
    assert.match(text, /--- next ---/);
    assert.match(text, /remote_job_output jobId="job-1" offset=445/);
    assert.match(text, /tailBytes=2000/);
    assert.equal(runtime.jobsStub.outputCalls[0]?.opts?.offset, 435);
  });
});

test('remote_job_output without truncation omits the next block', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.jobsStub.outputResult = {
      text: 'all done\n',
      totalBytes: 9,
      returnedBytes: 9,
      truncated: false,
      status: 'done',
      exitCode: 0,
    };
    const text = resultText(await mcp.callTool('remote_job_output', { jobId: 'job-1' }));
    assert.match(text, /status: done/);
    assert.match(text, /exit code: 0/);
    assert.ok(!text.includes('--- next ---'), text);
  });
});

test('remote_job_output rejects offset together with tailBytes', async () => {
  await withClient(async (mcp) => {
    const response = await mcp.callTool('remote_job_output', { jobId: 'job-1', offset: 0, tailBytes: 10 });
    assert.equal(isErrorResult(response), true);
    assert.match(resultText(response), /^\[INVALID_ARGUMENT\] "offset" and "tailBytes" are mutually exclusive/);
  });
});

test('remote_job_output maxChars overrides the config cap and leaves room for the header', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.jobsStub.outputResult = {
      text: 'x'.repeat(5000),
      totalBytes: 5000,
      returnedBytes: 5000,
      truncated: false,
      status: 'done',
      exitCode: 0,
    };
    const text = resultText(await mcp.callTool('remote_job_output', { jobId: 'job-1', maxChars: 1000 }));
    assert.ok(text.length <= 1000, `payload is ${text.length} chars`);
    assert.equal(runtime.jobsStub.outputCalls[0]?.opts?.maxChars, 400);
  });
});

/* ------------------------------------------------------ output budgeting */

test('large output is sliced and carries a footer with omitted chars and retrieval help', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.transportStub.execResult = {
      stdout: 'A'.repeat(20000),
      stderr: '',
      exitCode: 0,
      durationMs: 5,
      timedOut: false,
      remoteMayStillRun: false,
    };
    const text = resultText(await mcp.callTool('remote_exec', { command: 'cat big.log' }));
    assert.ok(text.length <= 8000, `payload is ${text.length} chars`);
    assert.match(text, /\[truncated\] \d+ of \d+ chars omitted \(payload cap 8000\)/);
    assert.match(text, /remote_job_output offset\/tailBytes/);
    const lastSlice = runtime.sliceCalls.at(-1);
    assert.ok((lastSlice?.maxChars ?? 0) <= 8000);
  });
});

test('the payload cap is clamped to 9000 even when the config asks for more', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.context.config.maxOutputChars = 20000;
    runtime.transportStub.execResult = {
      stdout: 'B'.repeat(30000),
      stderr: '',
      exitCode: 0,
      durationMs: 5,
      timedOut: false,
      remoteMayStillRun: false,
    };
    const text = resultText(await mcp.callTool('remote_exec', { command: 'cat huge.log' }));
    assert.ok(text.length <= 9000, `payload is ${text.length} chars`);
    assert.ok((runtime.sliceCalls.at(-1)?.maxChars ?? 0) <= 9000);
  });
});

test('a small config cap is honoured', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.context.config.maxOutputChars = 500;
    runtime.transportStub.execResult = {
      stdout: 'C'.repeat(5000),
      stderr: '',
      exitCode: 0,
      durationMs: 5,
      timedOut: false,
      remoteMayStillRun: false,
    };
    const text = resultText(await mcp.callTool('remote_exec', { command: 'cat medium.log' }));
    assert.ok(text.length <= 500, `payload is ${text.length} chars`);
  });
});

test('every tool result goes through runtime.sliceOutput', async () => {
  await withClient(async (mcp, runtime) => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ['remote_status', {}],
      ['remote_connect', {}],
      ['remote_exec', { command: 'true' }],
      ['remote_shell_exec', { command: 'true' }],
      ['remote_shell_state', {}],
      ['remote_job_start', { command: 'true' }],
      ['remote_job_status', { jobId: 'job-1' }],
      ['remote_job_output', { jobId: 'job-1' }],
      ['remote_job_cancel', { jobId: 'job-1' }],
      ['remote_job_list', {}],
      ['remote_session_list', {}],
      ['remote_session_kill', { name: 'agy-remote-job-1' }],
    ];
    for (const [name, args] of calls) {
      const before = runtime.sliceCalls.length;
      const response = await mcp.callTool(name, args);
      assert.equal(isErrorResult(response), false, `${name} failed: ${resultText(response)}`);
      assert.ok(runtime.sliceCalls.length > before, `${name} did not slice its payload`);
      assert.ok(resultText(response).length <= 9000, `${name} payload too large`);
    }
  });
});

/* ------------------------------------------------------- error mapping */

test('a RemoteError becomes isError with [CODE] message and Hint', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.transportStub.execFailure = new RemoteError(
      'SSH_AUTH_FAILED',
      'publickey authentication failed',
      'load the key into ssh-agent and retry',
    );
    const response = await mcp.callTool('remote_exec', { command: 'whoami' });
    assert.equal(isErrorResult(response), true);
    assert.equal(
      resultText(response),
      '[SSH_AUTH_FAILED] publickey authentication failed\nHint: load the key into ssh-agent and retry',
    );
  });
});

test('a RemoteError without a hint omits the Hint line', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.jobsStub.failures.set('status', new RemoteError('JOB_NOT_FOUND', 'no such job: job-x'));
    const response = await mcp.callTool('remote_job_status', { jobId: 'job-x' });
    assert.equal(isErrorResult(response), true);
    assert.equal(resultText(response), '[JOB_NOT_FOUND] no such job: job-x');
  });
});

test('an unexpected exception becomes [INTERNAL] and never a silent success', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.sessionsStub.failures.set('list', new TypeError('boom'));
    const response = await mcp.callTool('remote_session_list');
    assert.equal(isErrorResult(response), true);
    assert.equal(resultText(response), '[INTERNAL] boom');
  });
});

test('argument validation failures are reported as INVALID_ARGUMENT', async () => {
  await withClient(async (mcp) => {
    const missing = await mcp.callTool('remote_exec', {});
    assert.equal(isErrorResult(missing), true);
    assert.match(resultText(missing), /^\[INVALID_ARGUMENT\] "command" must be a non-empty string/);
    assert.match(resultText(missing), /Hint: Pass a non-empty shell command/);

    const wrongType = await mcp.callTool('remote_exec', { command: 'ls', timeoutSec: 'soon' });
    assert.match(resultText(wrongType), /^\[INVALID_ARGUMENT\] "timeoutSec" must be a number/);

    const badId = await mcp.callTool('remote_job_status', { jobId: 'job-1; rm -rf /' });
    assert.match(resultText(badId), /^\[INVALID_ARGUMENT\] "jobId" contains characters that are not allowed/);

    const badName = await mcp.callTool('remote_session_kill', { name: 'a b' });
    assert.match(resultText(badName), /^\[INVALID_ARGUMENT\]/);

    // Sessions outside this plugin's namespace must be refused before tmux is touched.
    const foreign = await mcp.callTool('remote_session_kill', { name: 'my-own-session' });
    assert.equal(isErrorResult(foreign), true);
    assert.match(resultText(foreign), /^\[INVALID_ARGUMENT\]/);
    assert.match(resultText(foreign), /agy-remote-/);
  });
});

test('a failing resolve does not hide the real tool error', async () => {
  await withClient(async (mcp, runtime) => {
    // Budget and audit probes swallow resolve() failures; the tool error must win.
    runtime.failures.set('resolve', new RemoteError('CONFIG_MISSING', 'no config', 'run remote_connect'));
    runtime.transportStub.execFailure = new RemoteError('SSH_CONNECT_FAILED', 'cannot reach prod');
    const response = await mcp.callTool('remote_exec', { command: 'ls' });
    assert.equal(isErrorResult(response), true);
    assert.equal(resultText(response), '[SSH_CONNECT_FAILED] cannot reach prod');
    assert.equal(runtime.audit.entries[0]?.host, 'unknown');
  });
});

/* -------------------------------------------------------------- audit */

test('audited tools append one entry with ISO-8601 UTC ts and a redacted command', async () => {
  await withClient(async (mcp, runtime) => {
    await mcp.callTool('remote_exec', {
      command: 'mysql --password=hunter2 -p s3cret --token abc123',
      cwd: '/srv/app',
    });
    const entries = runtime.audit.entries;
    assert.equal(entries.length, 1);
    const entry = entries[0]!;
    assert.equal(entry.tool, 'remote_exec');
    assert.equal(entry.host, 'prod');
    assert.equal(entry.cwd, '/srv/app');
    assert.equal(entry.exitCode, 0);
    assert.match(entry.ts, ISO_UTC);
    assert.ok(typeof entry.durationMs === 'number');
    assert.equal(entry.truncated, false);
    const command = entry.command ?? '';
    assert.ok(!command.includes('hunter2'), command);
    assert.ok(!command.includes('s3cret'), command);
    assert.ok(!command.includes('abc123'), command);
    assert.match(command, /--password=\*\*\*/);
  });
});

test('all five audited tools append an entry', async () => {
  await withClient(async (mcp, runtime) => {
    await mcp.callTool('remote_exec', { command: 'true' });
    await mcp.callTool('remote_shell_exec', { command: 'true' });
    await mcp.callTool('remote_job_start', { command: 'true' });
    await mcp.callTool('remote_job_cancel', { jobId: 'job-1' });
    await mcp.callTool('remote_session_kill', { name: 'agy-remote-job-1' });
    assert.deepEqual(
      runtime.audit.entries.map((entry) => entry.tool),
      [
        'remote_exec',
        'remote_shell_exec',
        'remote_job_start',
        'remote_job_cancel',
        'remote_session_kill',
      ],
    );
    for (const entry of runtime.audit.entries) assert.match(entry.ts, ISO_UTC);
    assert.equal(runtime.audit.entries[2]?.jobId, 'job-1');
    assert.equal(runtime.audit.entries[3]?.jobId, 'job-1');
    assert.equal(runtime.audit.entries[4]?.session, 'agy-remote-job-1');
  });
});

test('a failed audited call is still audited, with the error recorded', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.transportStub.execFailure = new RemoteError('HOST_NOT_ALLOWED', 'host not allowed');
    const response = await mcp.callTool('remote_exec', { command: 'ls' });
    assert.equal(isErrorResult(response), true);
    assert.equal(runtime.audit.entries.length, 1);
    assert.equal(runtime.audit.entries[0]?.tool, 'remote_exec');
    assert.match(String(runtime.audit.entries[0]?.error), /HOST_NOT_ALLOWED/);
  });
});

test('a long command is capped in the audit entry', async () => {
  await withClient(async (mcp, runtime) => {
    await mcp.callTool('remote_exec', { command: `echo ${'z'.repeat(5000)}` });
    const command = runtime.audit.entries[0]?.command ?? '';
    assert.ok(command.length <= 500, `audit command is ${command.length} chars`);
  });
});

test('an audit failure does not turn a successful call into an error', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.audit.failure = new Error('disk full');
    const response = await mcp.callTool('remote_exec', { command: 'true' });
    assert.equal(isErrorResult(response), false);
    assert.ok(mcp.logs.some((line) => line.includes('audit append failed')));
  });
});

/* ------------------------------------------------------------- misc */

test('the host-injected toolSummary argument is ignored', async () => {
  await withClient(async (mcp) => {
    const response = await mcp.callTool('remote_status', { toolSummary: 'check where we are' });
    assert.equal(isErrorResult(response), false);
    assert.match(resultText(response), /"connected": true/);
  });
});
