import test from 'node:test';
import assert from 'node:assert/strict';
import { RemoteError } from '../../src/contract.js';
import { createRemoteFs } from '../../src/fs/index.js';
import { toBase64 } from '../../src/util/index.js';
import { createFakeTransport } from '../helpers/fake-transport.js';
import type { FakeExecResult } from '../helpers/fake-transport.js';
import { makeContext } from '../helpers/context.js';

function scripted(results: FakeExecResult[]) {
  const queue = [...results];
  const transport = createFakeTransport(() => queue.shift() ?? { stdout: '' });
  return { transport };
}

function writeOk(created: boolean, existed: boolean, mode = '644'): FakeExecResult {
  return {
    stdout:
      '__AGY_WRITE_STATUS__ ok\n__AGY_WRITE_CREATED__ ' +
      (created ? '1' : '0') +
      '\n__AGY_WRITE_EXISTED__ ' +
      (existed ? '1' : '0') +
      '\n__AGY_WRITE_MODE__ ' +
      mode +
      '\n',
  };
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

test('write succeeds atomically with normalized path, byte count and created flag', async () => {
  const { transport } = scripted([writeOk(true, false, '644')]);
  const fs = createRemoteFs(makeContext(), transport);
  const result = await fs.write('src/../a.txt', 'hello\n', { mode: '640' });
  assert.equal(result.path, '/remote/project/a.txt');
  assert.equal(result.bytes, 6);
  assert.equal(result.created, true);
  assert.equal(result.mode, '644');
  assert.equal(result.backupPath, undefined);
  const script = transport.scripts[0] ?? '';
  assert.ok(script.includes('resolve_inside "$P"'));
  assert.ok(script.includes('TMP="$DIR/.agy-remote-tmp-'));
  assert.ok(script.includes('mv -f -- "$TMP" "$CAND_PATH"'));
  assert.ok(script.includes('HAS_MODE=1'));
  assert.ok(script.includes(toBase64('640')));
  assert.ok(script.includes(toBase64('hello\n')));
  assert.ok(script.includes('rm -f -- "$BAK"'), 'failure cleanup must also remove a half-made backup');
});

test('write overwrite preserves the original mode unless mode is given', async () => {
  const noMode = scripted([writeOk(false, true, '600')]);
  const fs1 = createRemoteFs(makeContext(), noMode.transport);
  const r1 = await fs1.write('/remote/project/a.txt', 'x');
  assert.equal(r1.created, false);
  assert.equal(r1.mode, '600');
  const script1 = noMode.transport.scripts[0] ?? '';
  assert.ok(script1.includes('HAS_MODE=0'));
  assert.ok(script1.includes('chmod --reference="$CAND_PATH" "$TMP"'));

  const withMode = scripted([writeOk(false, true, '640')]);
  const fs2 = createRemoteFs(makeContext(), withMode.transport);
  const r2 = await fs2.write('/remote/project/a.txt', 'x', { mode: '0640' });
  assert.equal(r2.mode, '640');
  const script2 = withMode.transport.scripts[0] ?? '';
  assert.ok(script2.includes('HAS_MODE=1'));
  assert.ok(script2.includes(toBase64('0640')));
});

test('write backup creates <path>.agy-remote-bak-<UTC> only when overwriting an existing file', async () => {
  const overwrite = scripted([writeOk(false, true, '644')]);
  const fs1 = createRemoteFs(makeContext(), overwrite.transport);
  const result = await fs1.write('/remote/project/a.txt', 'new', { backup: true });
  assert.match(result.backupPath ?? '', /^\/remote\/project\/a\.txt\.agy-remote-bak-[0-9]{8}T[0-9]{6}Z$/);
  const script = overwrite.transport.scripts[0] ?? '';
  assert.ok(script.includes('BACKUP=1'));
  assert.ok(script.includes(toBase64(result.backupPath as string)));
  assert.ok(script.includes('cp -p -- "$CAND_PATH" "$BAK"'));

  const created = scripted([writeOk(true, false, '644')]);
  const fs2 = createRemoteFs(makeContext(), created.transport);
  const fresh = await fs2.write('/remote/project/new.txt', 'x', { backup: true });
  assert.equal(fresh.backupPath, undefined);
});

test('write rejects overwrite:false when the target exists', async () => {
  const { transport } = scripted([{ stdout: '__AGY_WRITE_STATUS__ exists\n' }]);
  const fs = createRemoteFs(makeContext(), transport);
  await expectCode(fs.write('/remote/project/a.txt', 'x', { overwrite: false }), 'INVALID_ARGUMENT');
  assert.ok((transport.scripts[0] ?? '').includes('OVERWRITE=0'));
});

test('write maps directory/parent/failure statuses to structured errors', async () => {
  const dir = scripted([{ stdout: '__AGY_WRITE_STATUS__ isdir\n' }]);
  await expectCode(
    createRemoteFs(makeContext(), dir.transport).write('/remote/project/d', 'x'),
    'INVALID_ARGUMENT',
  );
  const parent = scripted([{ stdout: '__AGY_WRITE_STATUS__ noparent\n' }]);
  await expectCode(
    createRemoteFs(makeContext(), parent.transport).write('/remote/project/missing/a.txt', 'x'),
    'INVALID_ARGUMENT',
  );
  const failed = scripted([{ stdout: '__AGY_WRITE_STATUS__ fail\n', stderr: 'disk full' }]);
  await expectCode(
    createRemoteFs(makeContext(), failed.transport).write('/remote/project/a.txt', 'x'),
    'INTERNAL',
  );
});

test('write enforces the 5 MB boundary and mode validation before any remote call', async () => {
  const tooBig = scripted([]);
  const fs1 = createRemoteFs(makeContext(), tooBig.transport);
  await expectCode(fs1.write('/remote/project/big.txt', 'a'.repeat(5 * 1024 * 1024 + 1)), 'INVALID_ARGUMENT');
  assert.equal(tooBig.transport.scripts.length, 0);

  const exact = scripted([writeOk(true, false, '644')]);
  const fs2 = createRemoteFs(makeContext(), exact.transport);
  const result = await fs2.write('/remote/project/big.txt', 'a'.repeat(5 * 1024 * 1024));
  assert.equal(result.bytes, 5 * 1024 * 1024);
  assert.equal(exact.transport.scripts.length, 1);

  const badMode = scripted([]);
  const fs3 = createRemoteFs(makeContext(), badMode.transport);
  await expectCode(fs3.write('/remote/project/a.txt', 'x', { mode: '9999' }), 'INVALID_ARGUMENT');
  assert.equal(badMode.transport.scripts.length, 0);
});

test('write enforces readOnly and path sandbox in core', async () => {
  const readonly = scripted([]);
  const roFs = createRemoteFs(makeContext({ readOnly: true }), readonly.transport);
  await expectCode(roFs.write('/remote/project/a.txt', 'x'), 'READ_ONLY');
  assert.equal(readonly.transport.scripts.length, 0);

  const lexical = scripted([]);
  const lexFs = createRemoteFs(makeContext(), lexical.transport);
  await expectCode(lexFs.write('../outside.txt', 'x'), 'PATH_OUTSIDE_ROOT');
  assert.equal(lexical.transport.scripts.length, 0);

  const remote = scripted([{ stderr: '__AGY_FS_OUTSIDE_ROOT__\n', exitCode: 127 }]);
  const remFs = createRemoteFs(makeContext(), remote.transport);
  await expectCode(remFs.write('/remote/project/link', 'x'), 'PATH_OUTSIDE_ROOT');
});
