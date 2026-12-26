import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { RemoteError } from '../../src/contract.js';
import { createRemoteFs } from '../../src/fs/index.js';
import { createFakeTransport } from '../helpers/fake-transport.js';
import type { FakeExecResult } from '../helpers/fake-transport.js';
import { makeContext } from '../helpers/context.js';

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

function scripted(results: FakeExecResult[]) {
  const queue = [...results];
  const transport = createFakeTransport(() => queue.shift() ?? { stdout: '' });
  return { transport };
}

function probeOk(canonical: string, content: string): FakeExecResult {
  return {
    stdout:
      '__AGY_EDIT_CAND__ ' +
      b64(canonical) +
      '\n__AGY_EDIT_PARENT__ 1\n__AGY_EDIT_LINK__ 0\n__AGY_EDIT_STATUS__ ok\n__AGY_EDIT_DATA__ ' +
      b64(content) +
      '\n',
  };
}

function probeMissing(canonical: string, link = false): FakeExecResult {
  return {
    stdout:
      '__AGY_EDIT_CAND__ ' +
      b64(canonical) +
      '\n__AGY_EDIT_PARENT__ 1\n__AGY_EDIT_LINK__ ' +
      (link ? '1' : '0') +
      '\n__AGY_EDIT_STATUS__ missing\n',
  };
}

function probeStatus(canonical: string, status: string, extra = ''): FakeExecResult {
  return {
    stdout:
      '__AGY_EDIT_CAND__ ' +
      b64(canonical) +
      '\n__AGY_EDIT_PARENT__ 1\n__AGY_EDIT_LINK__ 0\n__AGY_EDIT_STATUS__ ' +
      status +
      '\n' +
      extra,
  };
}

const STAGE_OK: FakeExecResult = { stdout: '__AGY_EDIT_STAGE__ ok\n' };
const COMMIT_OK: FakeExecResult = { stdout: '__AGY_EDIT_RESULT__ ok\n' };

function assertShell(script: string): void {
  const result = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
  assert.equal(result.status, 0, 'sh -n failed: ' + (result.stderr ?? ''));
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    assert.fail('expected ' + code);
  } catch (err) {
    assert.ok(err instanceof RemoteError, 'expected RemoteError, got ' + String(err));
    assert.equal(err.code, code);
  }
}

test('edit dryRun returns diffs and writes nothing', async () => {
  const { transport } = scripted([probeOk('/remote/project/a.txt', 'hello world\n')]);
  const fs = createRemoteFs(makeContext(), transport);
  const result = await fs.edit(
    [{ path: 'a.txt', hunks: [{ target: 'world', replacement: 'there' }] }],
    { dryRun: true, verify: 'echo should-not-run' },
  );
  assert.equal(result.committed, false);
  assert.equal(result.rolledBack, false);
  assert.equal(result.verify, undefined);
  assert.equal(transport.scripts.length, 1, 'dryRun must not stage or commit');
  const file = result.files[0];
  assert.ok(file !== undefined);
  assert.equal(file.path, '/remote/project/a.txt');
  assert.equal(file.applied, 1);
  assert.equal(file.created, false);
  assert.equal(file.bytesBefore, 12);
  assert.equal(file.bytesAfter, 12);
  assert.ok(file.diff.startsWith('--- /remote/project/a.txt\n+++ /remote/project/a.txt\n'));
  assert.match(file.diff, /-hello world\n/);
  assert.match(file.diff, /\+hello there\n/);
  assert.equal(file.error, undefined);
});

test('edit create stages in remoteStateDir/tmp and commits atomically', async () => {
  const { transport } = scripted([probeMissing('/remote/project/new.txt'), STAGE_OK, COMMIT_OK]);
  const fs = createRemoteFs(makeContext(), transport);
  const result = await fs.edit([{ path: 'new.txt', create: 'hi\n' }]);
  assert.equal(result.committed, true);
  assert.equal(result.rolledBack, false);
  assert.equal(result.files[0]?.created, true);
  assert.equal(result.files[0]?.applied, 1);
  assert.equal(result.files[0]?.bytesBefore, 0);
  assert.equal(result.files[0]?.bytesAfter, 3);
  assert.ok((result.files[0]?.diff ?? '').startsWith('--- /dev/null\n+++ /remote/project/new.txt\n'));
  assert.equal(transport.scripts.length, 3);

  const probeScript = transport.scripts[0] ?? '';
  assert.ok(probeScript.includes(b64('/remote/project/new.txt')));

  const stageScript = transport.scripts[1] ?? '';
  assert.ok(stageScript.includes(b64('/remote/state/tmp/')));
  assert.ok(stageScript.includes(b64('hi\n')));
  assert.ok(stageScript.includes('mkdir -p -m 700 -- "$TMPDIR"'));
  assert.ok(stageScript.includes('if [ -L "$TMPDIR" ]'));
  assertShell(stageScript);

  const commitScript = transport.scripts[2] ?? '';
  assert.ok(commitScript.includes('mv -f -- "$S_1" "$T_1"'));
  assert.ok(commitScript.includes('__AGY_EDIT_RESULT__'));
  assertShell(commitScript);
});

test('edit rejects create together with hunks and duplicate paths before touching the host', async () => {
  const { transport } = scripted([]);
  const fs = createRemoteFs(makeContext(), transport);
  await expectCode(
    fs.edit([
      {
        path: 'a.txt',
        create: 'x',
        hunks: [{ target: 'a', replacement: 'b' }],
      } as never,
    ]),
    'INVALID_ARGUMENT',
  );
  await expectCode(
    fs.edit([
      { path: 'a.txt', create: 'x' },
      { path: 'b.txt', create: 'y' },
      { path: 'a.txt', create: 'z' },
    ]),
    'INVALID_ARGUMENT',
  );
  assert.equal(transport.scripts.length, 0);
});

test('edit reports hunk errors per file and marks rolledBack:false before staging', async () => {
  const { transport } = scripted([probeOk('/remote/project/a.txt', 'hello\n')]);
  const fs = createRemoteFs(makeContext(), transport);
  const result = await fs.edit([{ path: 'a.txt', hunks: [{ target: 'missing', replacement: 'x' }] }]);
  assert.equal(result.committed, false);
  assert.equal(result.rolledBack, false, 'nothing was staged, so there is nothing to roll back');
  assert.equal(transport.scripts.length, 1, 'no staging happens when preparation fails');
  assert.match(result.files[0]?.error ?? '', /target not found/);
  assert.equal(result.files[0]?.applied, 0);
});

test('edit create fails when the target exists (including a dangling symlink)', async () => {
  const existing = scripted([probeOk('/remote/project/a.txt', 'there\n')]);
  const fs1 = createRemoteFs(makeContext(), existing.transport);
  const r1 = await fs1.edit([{ path: 'a.txt', create: 'x' }]);
  assert.equal(r1.committed, false);
  assert.equal(r1.rolledBack, false);
  assert.match(r1.files[0]?.error ?? '', /already exists/);

  const dangling = scripted([probeMissing('/remote/project/link.txt', true)]);
  const fs2 = createRemoteFs(makeContext(), dangling.transport);
  const r2 = await fs2.edit([{ path: 'link.txt', create: 'x' }]);
  assert.match(r2.files[0]?.error ?? '', /already exists/);
  assert.equal(dangling.transport.scripts.length, 1);
});

test('edit staging failure reports per-file errors and cleans the temp directory', async () => {
  const { transport } = scripted([
    probeOk('/remote/project/a.txt', 'hello\n'),
    { stdout: '', stderr: 'no space left\n', exitCode: 1 },
    { stdout: '' },
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const result = await fs.edit([{ path: 'a.txt', hunks: [{ target: 'hello', replacement: 'hi' }] }]);
  assert.equal(result.committed, false);
  assert.equal(result.rolledBack, true);
  assert.match(result.files[0]?.error ?? '', /staging failed.*no space left/s);
  assert.equal(transport.scripts.length, 3, 'probe, stage and cleanup');
  const cleanup = transport.scripts[2] ?? '';
  assert.ok(cleanup.includes('rm -rf -- "$TMPDIR"'));
});

test('edit bestEffort keeps successful files and reports the failed ones', async () => {
  const commitScriptOut: FakeExecResult = { stdout: '__AGY_EDIT_ITEM__ 1 ok\n' };
  const { transport } = scripted([
    probeOk('/remote/project/a.txt', 'old\n'),
    probeOk('/remote/project/b.txt', 'exists\n'),
    STAGE_OK,
    commitScriptOut,
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const result = await fs.edit(
    [
      { path: 'a.txt', hunks: [{ target: 'old', replacement: 'new' }] },
      { path: 'b.txt', create: 'cannot' },
    ],
    { bestEffort: true },
  );
  assert.equal(result.committed, true);
  assert.equal(result.rolledBack, false);
  assert.equal(result.files[0]?.error, undefined);
  assert.equal(result.files[0]?.applied, 1);
  assert.match(result.files[1]?.error ?? '', /already exists/);
  assert.ok((transport.scripts[3] ?? '').includes('__AGY_EDIT_ITEM__ 1 ok'));
  assertShell(transport.scripts[3] ?? '');
});

test('edit atomic commit failure rolls back earlier files and marks the failing one', async () => {
  const { transport } = scripted([
    probeOk('/remote/project/a.txt', 'a-old\n'),
    probeOk('/remote/project/b.txt', 'b-old\n'),
    STAGE_OK,
    {
      stdout: '__AGY_EDIT_RESULT__ failed 2\n__AGY_EDIT_ROLLBACK__ 0\n',
    },
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const result = await fs.edit([
    { path: 'a.txt', hunks: [{ target: 'a-old', replacement: 'a-new' }] },
    { path: 'b.txt', hunks: [{ target: 'b-old', replacement: 'b-new' }] },
  ]);
  assert.equal(result.committed, false);
  assert.equal(result.rolledBack, true);
  assert.equal(result.files[0]?.error, undefined);
  assert.match(result.files[1]?.error ?? '', /commit failed for .*b\.txt/);
  const commit = transport.scripts[3] ?? '';
  assert.ok(commit.includes('mv -f -- "$B_1" "$T_1"'));
  assert.ok(commit.includes('rm -f -- "$T_2"'));
  assertShell(commit);
});

test('edit verify runs after commit and reports stderr, exit code and output tail without rollback', async () => {
  const longOut = 'x'.repeat(2500);
  const { transport } = scripted([
    probeMissing('/remote/project/a.txt'),
    STAGE_OK,
    COMMIT_OK,
    { stdout: longOut, stderr: 'boom\n', exitCode: 3 },
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const result = await fs.edit([{ path: 'a.txt', create: 'x' }], {
    verify: 'npm test',
    verifyTimeoutSec: 30,
  });
  assert.equal(result.committed, true);
  assert.equal(result.rolledBack, false);
  assert.equal(result.verify?.command, 'npm test');
  assert.equal(result.verify?.exitCode, 3);
  assert.equal(result.verify?.timedOut, false);
  const output = result.verify?.output ?? '';
  assert.equal(output.length, 2000);
  assert.ok(output.endsWith('--- stderr ---\nboom\n'), JSON.stringify(output.slice(-40)));
});

test('edit verify timeout is reported without rolling back the committed edit', async () => {
  const { transport } = scripted([
    probeMissing('/remote/project/a.txt'),
    STAGE_OK,
    COMMIT_OK,
    { stdout: '', stderr: '', exitCode: null, timedOut: true },
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const result = await fs.edit([{ path: 'a.txt', create: 'x' }], {
    verify: 'sleep 5',
    verifyTimeoutSec: 1,
  });
  assert.equal(result.committed, true);
  assert.equal(result.rolledBack, false);
  assert.equal(result.verify?.timedOut, true);
  assert.equal(result.verify?.command, 'sleep 5');
});

test('edit refuses write and verify in readOnly/denyExec before staging', async () => {
  const { transport } = scripted([]);
  const ctx = makeContext({
    readOnly: true,
    project: { host: 'test-host', root: '/remote/project', denyExec: true },
  });
  const fs = createRemoteFs(ctx, transport);
  await expectCode(fs.edit([{ path: 'a.txt', create: 'x' }], { verify: 'id' }), 'READ_ONLY');
  await expectCode(fs.edit([{ path: 'a.txt', create: 'x' }]), 'READ_ONLY');
  assert.equal(transport.scripts.length, 0);
});

test('edit applies sequential hunks and reports applied count and bytes', async () => {
  const { transport } = scripted([
    probeOk('/remote/project/a.txt', 'alpha\nbeta\ngamma\n'),
    STAGE_OK,
    COMMIT_OK,
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const result = await fs.edit([
    {
      path: 'a.txt',
      hunks: [
        { target: 'alpha', replacement: 'ALPHA' },
        { target: 'beta', replacement: 'BETA', startLine: 2, endLine: 2 },
      ],
    },
  ]);
  assert.equal(result.committed, true);
  assert.equal(result.files[0]?.applied, 2);
  assert.equal(result.files[0]?.bytesBefore, 17);
  assert.equal(result.files[0]?.bytesAfter, 17);
  assert.ok((result.files[0]?.diff ?? '').includes('-alpha\n'));
  assert.ok((result.files[0]?.diff ?? '').includes('-beta\n'));
  assert.ok((result.files[0]?.diff ?? '').includes('+ALPHA\n'));
  assert.ok((result.files[0]?.diff ?? '').includes('+BETA\n'));
});

test('edit probe maps unreadable, readerr and toolarge to per-file errors', async () => {
  const unreadable = scripted([probeStatus('/remote/project/locked.txt', 'unreadable')]);
  const r1 = await createRemoteFs(makeContext(), unreadable.transport).edit([
    { path: 'locked.txt', hunks: [{ target: 'a', replacement: 'b' }] },
  ]);
  assert.equal(r1.committed, false);
  assert.equal(r1.rolledBack, false);
  assert.equal(
    r1.files[0]?.error,
    '[INVALID_ARGUMENT] /remote/project/locked.txt is not readable (permission denied)',
  );
  assert.equal(r1.files[0]?.applied, 0);
  assert.equal(r1.files[0]?.diff, '');

  const readerr = scripted([
    { ...probeStatus('/remote/project/broken.txt', 'readerr'), stderr: 'base64: I/O error\n' },
  ]);
  const r2 = await createRemoteFs(makeContext(), readerr.transport).edit([
    { path: 'broken.txt', hunks: [{ target: 'a', replacement: 'b' }] },
  ]);
  assert.equal(r2.committed, false);
  assert.equal(r2.rolledBack, false);
  assert.match(
    r2.files[0]?.error ?? '',
    /^\[INTERNAL\] read failed for \/remote\/project\/broken\.txt/,
  );
  assert.match(r2.files[0]?.error ?? '', /base64: I\/O error/);
  assert.equal(r2.files[0]?.applied, 0);

  const toolarge = scripted([
    probeStatus('/remote/project/big.txt', 'toolarge', '__AGY_EDIT_SIZE__ 6000000\n'),
  ]);
  const r3 = await createRemoteFs(makeContext(), toolarge.transport).edit([
    { path: 'big.txt', hunks: [{ target: 'a', replacement: 'b' }] },
  ]);
  assert.equal(r3.committed, false);
  assert.equal(r3.rolledBack, false);
  assert.equal(
    r3.files[0]?.error,
    '[INVALID_ARGUMENT] /remote/project/big.txt (6000000 bytes) exceeds the 5 MB per-file limit (5242880 bytes)',
  );
  assert.equal(r3.files[0]?.applied, 0);
  assert.equal(r3.files[0]?.diff, '');
});

test('edit probe checks size before reading and keeps the toolarge path metadata-only', async () => {
  const toolarge = probeStatus('/remote/project/big.txt', 'toolarge', '__AGY_EDIT_SIZE__ 6000000\n');
  const { transport } = scripted([toolarge]);
  const fs = createRemoteFs(makeContext(), transport);
  const result = await fs.edit([{ path: 'big.txt', hunks: [{ target: 'a', replacement: 'b' }] }]);
  assert.equal(result.committed, false);
  assert.equal(transport.scripts.length, 1, 'toolarge must stop before staging');
  const script = transport.scripts[0] ?? '';
  assertShell(script);
  const sizeIdx = script.indexOf('if [ "$SIZE" -gt 5242880 ]');
  const dataIdx = script.indexOf('base64 < "$CAND_PATH"');
  assert.ok(sizeIdx >= 0, 'probe must contain the size guard');
  assert.ok(dataIdx > sizeIdx, 'base64 read must appear after the size guard');
  assert.ok(script.includes('__AGY_EDIT_STATUS__ toolarge'));
  assert.ok(script.includes('__AGY_EDIT_STATUS__ unreadable'));
  assert.ok(script.includes('__AGY_EDIT_STATUS__ readerr'));
  assert.ok(script.includes('RC=$?'), 'probe must capture the base64 producer exit code');
  assert.ok(!script.includes('__AGY_EDIT_DATA__ ' + b64('not-in-script')));
  assert.ok(!(toolarge.stdout ?? '').includes('__AGY_EDIT_DATA__'));
});

test('edit rejects staging more than 16 MiB across all files before building the stage script', async () => {
  let probes = 0;
  const transport = createFakeTransport(() => {
    probes += 1;
    return probeMissing('/remote/project/f' + String(probes) + '.txt');
  });
  const fs = createRemoteFs(makeContext(), transport);
  const five = 'a'.repeat(5 * 1024 * 1024);
  const extra = 'b'.repeat(1024 * 1024 + 1);
  let caught: unknown;
  try {
    await fs.edit([
      { path: 'f1.txt', create: five },
      { path: 'f2.txt', create: five },
      { path: 'f3.txt', create: five },
      { path: 'f4.txt', create: extra },
    ]);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof RemoteError, 'expected RemoteError, got ' + String(caught));
  assert.equal(caught.code, 'INVALID_ARGUMENT');
  assert.equal(
    caught.message,
    'this edit stages 16777217 bytes across 4 files; the per-call limit is 16777216 bytes',
  );
  assert.equal(caught.hint, 'split the edit into smaller calls (fewer files, or smaller files)');
  assert.equal(transport.scripts.length, 4, 'throw must happen after probes, before staging');
  assert.ok(transport.scripts.every((item) => !item.includes('__AGY_EDIT_STAGE__')));
});

test('edit cleans the temp dir when staging throws but leaves the remote untouched when commit throws', async () => {
  const stageThrow = createFakeTransport((script) => {
    if (script.includes('__AGY_EDIT_CAND__')) return probeOk('/remote/project/a.txt', 'hello\n');
    if (script.includes('__AGY_EDIT_STAGE__')) throw new Error('ssh dropped during stage');
    return { stdout: '' };
  });
  const fs1 = createRemoteFs(makeContext(), stageThrow);
  await assert.rejects(
    fs1.edit([{ path: 'a.txt', hunks: [{ target: 'hello', replacement: 'hi' }] }]),
    /ssh dropped during stage/,
  );
  assert.equal(stageThrow.scripts.length, 3, 'probe, stage, cleanup');
  assert.ok((stageThrow.scripts[2] ?? '').includes('rm -rf -- "$TMPDIR"'));

  const commitThrow = createFakeTransport((script) => {
    if (script.includes('__AGY_EDIT_CAND__')) return probeOk('/remote/project/a.txt', 'hello\n');
    if (script.includes('__AGY_EDIT_STAGE__')) return STAGE_OK;
    if (script.includes('__AGY_EDIT_RESULT__')) throw new Error('connection lost during commit');
    return { stdout: '' };
  });
  const fs2 = createRemoteFs(makeContext(), commitThrow);
  let commitErr: unknown;
  try {
    await fs2.edit([{ path: 'a.txt', hunks: [{ target: 'hello', replacement: 'hi' }] }]);
  } catch (err) {
    commitErr = err;
  }
  assert.ok(commitErr instanceof RemoteError);
  assert.equal(commitErr.code, 'INTERNAL');
  assert.match(commitErr.message, /connection lost during commit/);
  assert.match(commitErr.hint ?? '', /may have partially applied/);
  assert.match(commitErr.hint ?? '', /\.agy-remote-edit-bak-[0-9a-f]+/);
  assert.equal(commitThrow.scripts.length, 3, 'no cleanup script after a failed commit');
  assert.ok((commitThrow.scripts[2] ?? '').includes('__AGY_EDIT_RESULT__'));
});
