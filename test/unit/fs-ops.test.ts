import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { RemoteError } from '../../src/contract.js';
import { createRemoteFs } from '../../src/fs/index.js';
import { buildOpScript } from '../../src/fs/fsops.js';
import { createFakeTransport } from '../helpers/fake-transport.js';
import type { FakeExecResult } from '../helpers/fake-transport.js';
import { makeContext } from '../helpers/context.js';

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

function scripted(results: FakeExecResult[]) {
  const queue = [...results];
  const transport = createFakeTransport(() => queue.shift() ?? { stdout: '' });
  return { transport };
}

const PREFLIGHT_OK: FakeExecResult = { stdout: '__AGY_FS_PREFLIGHT__ ok\n' };

function ok(stdout: string): FakeExecResult {
  return { stdout };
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

function assertShell(script: string): void {
  const result = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
  assert.equal(result.status, 0, 'sh -n failed: ' + (result.stderr ?? ''));
}

test('fs stat returns metadata with normalized path and parsed mode/mtime', async () => {
  const { transport } = scripted([
    ok('__AGY_FS_OK__ 1\n__AGY_FS_STAT__ file 12 0644 2026-12-26T00:00:00Z\n'),
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const [result] = await fs.fs([{ op: 'stat', path: 'src/../a.txt' }]);
  assert.equal(result?.op, 'stat');
  assert.equal(result?.path, '/remote/project/a.txt');
  assert.equal(result?.ok, true);
  assert.deepEqual(result?.stat, {
    path: '/remote/project/a.txt',
    name: 'a.txt',
    type: 'file',
    bytes: 12,
    mode: '644',
    mtime: '2026-12-26T00:00:00Z',
  });
  assertShell(transport.scripts[0] ?? '');
});

test('fs stat on a missing path is ok:false with detail', async () => {
  const { transport } = scripted([
    ok('__AGY_FS_OK__ 0\n__AGY_FS_DETAIL__ ' + b64('not found') + '\n'),
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const [result] = await fs.fs([{ op: 'stat', path: 'missing.txt' }]);
  assert.equal(result?.ok, false);
  assert.equal(result?.detail, 'not found');
  assert.equal(result?.stat, undefined);
});

test('fs exists reports ok:true for both exists and missing (missing is not an error)', async () => {
  const { transport } = scripted([
    ok('__AGY_FS_OK__ 1\n__AGY_FS_DETAIL__ ' + b64('exists') + '\n__AGY_FS_STAT__ dir - 755 2026-12-26T01:02:03Z\n'),
    ok('__AGY_FS_OK__ 1\n__AGY_FS_DETAIL__ ' + b64('missing') + '\n'),
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.fs([
    { op: 'exists', path: 'sub' },
    { op: 'exists', path: 'nope' },
  ]);
  assert.equal(results[0]?.ok, true);
  assert.equal(results[0]?.detail, 'exists');
  assert.equal(results[0]?.stat?.type, 'dir');
  assert.equal(results[0]?.stat?.path, '/remote/project/sub');
  assert.equal(results[0]?.stat?.bytes, undefined);
  assert.equal(results[0]?.stat?.mode, '755');
  assert.equal(results[1]?.ok, true);
  assert.equal(results[1]?.detail, 'missing');
  assert.equal(results[1]?.stat, undefined);
});

test('fs list parses entries (file/dir/link), preserves names and returns [] for an empty directory', async () => {
  const entries = [
    '__AGY_FS_ENTRY__ ' + b64('a b.txt') + ' file 4 644 2026-12-26T00:00:00Z',
    '__AGY_FS_ENTRY__ ' + b64('sub') + ' dir - 755 2026-12-26T00:00:01Z',
    '__AGY_FS_ENTRY__ ' + b64('ln') + ' link - 777 2026-12-26T00:00:02Z',
  ].join('\n');
  const { transport } = scripted([
    ok('__AGY_FS_OK__ 1\n' + entries + '\n'),
    ok('__AGY_FS_OK__ 1\n'),
    ok('__AGY_FS_OK__ 0\n__AGY_FS_DETAIL__ ' + b64('not a directory') + '\n'),
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.fs([
    { op: 'list', path: 'src' },
    { op: 'list', path: 'empty' },
    { op: 'list', path: 'file.txt' },
  ]);
  assert.equal(results[0]?.ok, true);
  assert.deepEqual(results[0]?.entries, [
    { name: 'a b.txt', type: 'file', bytes: 4, mode: '644', mtime: '2026-12-26T00:00:00Z' },
    { name: 'sub', type: 'dir', mode: '755', mtime: '2026-12-26T00:00:01Z' },
    { name: 'ln', type: 'link', mode: '777', mtime: '2026-12-26T00:00:02Z' },
  ]);
  assert.deepEqual(results[1]?.entries, []);
  assert.equal(results[1]?.ok, true);
  assert.equal(results[2]?.ok, false);
  assert.equal(results[2]?.detail, 'not a directory');
});

test('fs mkdir/mv/rm run a sandbox preflight and use non-destructive defaults', async () => {
  const { transport } = scripted([
    PREFLIGHT_OK,
    ok('__AGY_FS_OK__ 1\n__AGY_FS_DETAIL__ ' + b64('created') + '\n'),
    ok('__AGY_FS_OK__ 1\n__AGY_FS_DETAIL__ ' + b64('moved') + '\n'),
    ok('__AGY_FS_OK__ 0\n__AGY_FS_DETAIL__ ' + b64('is a directory; pass recursive:true to remove it recursively') + '\n'),
    ok('__AGY_FS_OK__ 1\n__AGY_FS_DETAIL__ ' + b64('removed') + '\n'),
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.fs([
    { op: 'mkdir', path: 'a/b', recursive: true },
    { op: 'mv', path: 'x.txt', to: 'a/x.txt' },
    { op: 'rm', path: 'dir' },
    { op: 'rm', path: 'dir', recursive: true },
  ]);
  assert.equal(results[0]?.ok, true);
  assert.equal(results[0]?.detail, 'created');
  assert.equal(results[1]?.ok, true);
  assert.equal(results[1]?.detail, 'moved');
  assert.equal(results[1]?.path, '/remote/project/x.txt');
  assert.equal(results[2]?.ok, false);
  assert.match(results[2]?.detail ?? '', /pass recursive:true/);
  assert.equal(results[3]?.ok, true);
  assert.equal(results[3]?.detail, 'removed');
  assert.equal(transport.scripts.length, 5, 'one batch preflight + one script per op');

  const preflight = transport.scripts[0] ?? '';
  assert.ok(preflight.includes('__AGY_FS_PREFLIGHT__'));
  const mkdirScript = transport.scripts[1] ?? '';
  assert.ok(mkdirScript.includes('mkdir -p -- "$P"'));
  const mvScript = transport.scripts[2] ?? '';
  assert.ok(mvScript.includes('mv -- "$P" "$TO"'));
  assert.ok(mvScript.includes(b64('/remote/project/a/x.txt')));
  const rmNonRec = transport.scripts[3] ?? '';
  assert.ok(rmNonRec.includes('rm -- "$P"'));
  assert.ok(!rmNonRec.includes('rm -r --'));
  assert.ok(rmNonRec.includes('is a directory; pass recursive:true'));
  const rmRec = transport.scripts[4] ?? '';
  assert.ok(rmRec.includes('rm -r -- "$P"'));
  for (const script of transport.scripts) assertShell(script);
});

test('fs mv requires to and validates to inside the root', async () => {
  const { transport } = scripted([]);
  const fs = createRemoteFs(makeContext(), transport);
  await expectCode(fs.fs([{ op: 'mv', path: 'a.txt' }]), 'INVALID_ARGUMENT');
  await expectCode(fs.fs([{ op: 'mv', path: 'a.txt', to: '../outside' }]), 'PATH_OUTSIDE_ROOT');
  await expectCode(fs.fs([{ op: 'stat', path: 'a.txt', to: 'b' }]), 'INVALID_ARGUMENT');
  await expectCode(fs.fs([{ op: 'mkdir', path: 'a', recursive: 'yes' as never }]), 'INVALID_ARGUMENT');
  assert.equal(transport.scripts.length, 0);
});

test('fs enforces readOnly for mkdir/mv/rm in core but allows stat/list/exists', async () => {
  const mutating = scripted([]);
  const roFs = createRemoteFs(makeContext({ readOnly: true }), mutating.transport);
  await expectCode(roFs.fs([{ op: 'mkdir', path: 'newdir' }]), 'READ_ONLY');
  await expectCode(roFs.fs([{ op: 'rm', path: 'a.txt' }]), 'READ_ONLY');
  assert.equal(mutating.transport.scripts.length, 0);

  const readonlyOps = scripted([ok('__AGY_FS_OK__ 1\n')]);
  const roFs2 = createRemoteFs(makeContext({ readOnly: true }), readonlyOps.transport);
  const results = await roFs2.fs([{ op: 'exists', path: 'a.txt' }]);
  assert.equal(results[0]?.ok, true);
  assert.equal(readonlyOps.transport.scripts.length, 1);
});

test('fs maps sandbox, timeout and malformed output failures honestly', async () => {
  const lexical = scripted([]);
  await expectCode(
    createRemoteFs(makeContext(), lexical.transport).fs([{ op: 'stat', path: '../x' }]),
    'PATH_OUTSIDE_ROOT',
  );

  const remote = scripted([{ stderr: '__AGY_FS_OUTSIDE_ROOT__\n', exitCode: 127 }]);
  await expectCode(
    createRemoteFs(makeContext(), remote.transport).fs([{ op: 'stat', path: 'link' }]),
    'PATH_OUTSIDE_ROOT',
  );

  const preflightFail = scripted([{ stderr: '__AGY_FS_OUTSIDE_ROOT__\n', exitCode: 127 }]);
  await expectCode(
    createRemoteFs(makeContext(), preflightFail.transport).fs([{ op: 'mv', path: 'a', to: 'b' }]),
    'PATH_OUTSIDE_ROOT',
  );

  const timeout = scripted([{ timedOut: true }]);
  await expectCode(
    createRemoteFs(makeContext(), timeout.transport).fs([{ op: 'stat', path: 'a' }]),
    'TIMEOUT',
  );

  const garbage = scripted([{ stdout: '', stderr: 'weird failure\n', exitCode: 9 }]);
  const results = await createRemoteFs(makeContext(), garbage.transport).fs([
    { op: 'stat', path: 'a' },
  ]);
  assert.equal(results[0]?.ok, false);
  assert.match(results[0]?.detail ?? '', /^\[INTERNAL\] fs stat failed/);
});

test('fs refuses to modify the project root itself locally and sends no remote script', async () => {
  const { transport } = scripted([]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.fs([
    { op: 'rm', path: '.', recursive: true },
    { op: 'rm', path: '/remote/project', recursive: true },
    { op: 'mkdir', path: '.', recursive: true },
    { op: 'mv', path: '.', to: 'moved' },
    { op: 'mv', path: 'thing', to: '/remote/project' },
  ]);
  assert.equal(results.length, 5);
  assert.deepEqual(
    results.map((item) => ({ op: item.op, ok: item.ok, detail: item.detail })),
    [
      { op: 'rm', ok: false, detail: 'refusing to modify the project root itself' },
      { op: 'rm', ok: false, detail: 'refusing to modify the project root itself' },
      { op: 'mkdir', ok: false, detail: 'refusing to modify the project root itself' },
      { op: 'mv', ok: false, detail: 'refusing to modify the project root itself' },
      { op: 'mv', ok: false, detail: 'refusing to modify the project root itself' },
    ],
  );
  assert.equal(results[0]?.path, '/remote/project');
  assert.equal(results[4]?.path, '/remote/project/thing');
  assert.equal(transport.scripts.length, 0, 'refused ops must not send any remote script');
});

test('fs root refusal is per item so other ops in the batch still run', async () => {
  const { transport } = scripted([
    PREFLIGHT_OK,
    ok('__AGY_FS_OK__ 1\n__AGY_FS_DETAIL__ ' + b64('created') + '\n'),
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.fs([
    { op: 'rm', path: '.', recursive: true },
    { op: 'mkdir', path: 'sub' },
  ]);
  assert.equal(results[0]?.ok, false);
  assert.equal(results[0]?.detail, 'refusing to modify the project root itself');
  assert.equal(results[1]?.ok, true);
  assert.equal(results[1]?.detail, 'created');
  assert.equal(transport.scripts.length, 2, 'preflight for the allowed path + mkdir');
  const preflight = transport.scripts[0] ?? '';
  assert.ok(preflight.includes(b64('/remote/project/sub')), 'allowed path must be preflighted');
  assert.ok(!preflight.includes('P_1='), 'refused root path must not be preflighted');
});

test('fs remote scripts also refuse to modify the project root inside mkdir/mv/rm', () => {
  for (const op of ['mkdir', 'rm', 'mv'] as const) {
    const script = buildOpScript(
      '/remote/project',
      op,
      '/remote/project',
      op === 'mv' ? '/remote/project/to' : undefined,
      true,
    );
    const syntax = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
    assert.equal(syntax.status, 0, op + ': sh -n failed: ' + (syntax.stderr ?? ''));
    assert.ok(script.includes('if [ "$CAND" = "$RP" ]; then'), op + ': missing root guard');
    assert.ok(script.includes('refusing to modify the project root itself'), op + ': missing detail');
  }
});
