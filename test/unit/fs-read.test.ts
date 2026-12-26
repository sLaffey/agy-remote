import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { RemoteError } from '../../src/contract.js';
import { createRemoteFs } from '../../src/fs/index.js';
import { createFakeTransport } from '../helpers/fake-transport.js';
import type { FakeExecResult } from '../helpers/fake-transport.js';
import { makeContext } from '../helpers/context.js';

const b64 = (data: Buffer | string): string =>
  (typeof data === 'string' ? Buffer.from(data, 'utf8') : data).toString('base64');

function scripted(results: FakeExecResult[]) {
  const queue = [...results];
  const transport = createFakeTransport(() => queue.shift() ?? { stdout: '' });
  return { transport, queue };
}

function readOk(data: Buffer | string, truncated = false): FakeExecResult {
  return {
    stdout:
      '__AGY_READ_STATUS__ ok\n__AGY_READ_TRUNC__ ' +
      (truncated ? '1' : '0') +
      '\n__AGY_READ_DATA__ ' +
      b64(data) +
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

test('read returns normalized path, exact bytes, line count and preserves CRLF/BOM', async () => {
  const original = '\uFEFFline1\r\nline2\r\n';
  const { transport } = scripted([readOk(original)]);
  const fs = createRemoteFs(makeContext(), transport);
  const [result] = await fs.read(['src/../docs/a.txt']);
  assert.ok(result !== undefined);
  assert.equal(result.path, '/remote/project/docs/a.txt');
  assert.equal(result.content, original);
  assert.equal(result.bytes, Buffer.byteLength(original, 'utf8'));
  assert.equal(result.lines, 2);
  assert.equal(result.truncated, false);
  assert.equal(result.binary, false);
  assert.equal(result.encoding, 'utf8');
  assert.equal(result.error, undefined);
});

test('read handles an empty file without an error', async () => {
  const { transport } = scripted([readOk('')]);
  const fs = createRemoteFs(makeContext(), transport);
  const [result] = await fs.read(['empty.txt']);
  assert.equal(result?.content, '');
  assert.equal(result?.bytes, 0);
  assert.equal(result?.lines, 0);
  assert.equal(result?.truncated, false);
  assert.equal(result?.error, undefined);
});

test('read truncates to a smaller maxBytesPerFile and flags truncated', async () => {
  const { transport } = scripted([readOk('abcdefghij', true)]);
  const fs = createRemoteFs(makeContext(), transport);
  const [result] = await fs.read(['a.txt'], { maxBytesPerFile: 5 });
  assert.equal(result?.content, 'abcde');
  assert.equal(result?.bytes, 5);
  assert.equal(result?.truncated, true);
  assert.equal(result?.error, undefined);
  assert.ok((transport.scripts[0] ?? '').includes('LIMIT=5'));
});

test('read rejects a maxBytesPerFile above 5 MB before touching the host', async () => {
  const { transport } = scripted([]);
  const fs = createRemoteFs(makeContext(), transport);
  await expectCode(fs.read(['a.txt'], { maxBytesPerFile: 5 * 1024 * 1024 + 1 }), 'INVALID_ARGUMENT');
  assert.equal(transport.scripts.length, 0);
});

test('read reports the 5 MB per-file limit per item and continues the batch', async () => {
  const { transport } = scripted([
    { stdout: '__AGY_READ_STATUS__ toolarge\n__AGY_READ_SIZE__ 6000000\n' },
    readOk('ok\n'),
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.read(['big.bin', 'small.txt']);
  assert.equal(results.length, 2);
  const big = results[0];
  assert.ok(big !== undefined);
  assert.match(big.error ?? '', /^\[INVALID_ARGUMENT\].*exceeds the 5 MB per-file limit/);
  assert.equal(big.content, '');
  assert.equal(big.bytes, 0);
  assert.equal(big.truncated, false);
  assert.equal(results[1]?.content, 'ok\n');
  assert.equal(results[1]?.error, undefined);
});

test('read refuses binary files for utf8 but returns base64 when requested', async () => {
  const binary = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x41]);
  const utf8Run = scripted([readOk(binary)]);
  const utf8Fs = createRemoteFs(makeContext(), utf8Run.transport);
  const [utf8Result] = await utf8Fs.read(['img.png']);
  assert.equal(utf8Result?.binary, true);
  assert.equal(utf8Result?.content, '');
  assert.equal(utf8Result?.bytes, 0);
  assert.equal(utf8Result?.lines, 0);
  assert.match(utf8Result?.error ?? '', /binary file refused/);

  const b64Run = scripted([readOk(binary)]);
  const b64Fs = createRemoteFs(makeContext(), b64Run.transport);
  const [b64Result] = await b64Fs.read(['img.png'], { encoding: 'base64' });
  assert.equal(b64Result?.binary, true);
  assert.equal(b64Result?.content, binary.toString('base64'));
  assert.equal(b64Result?.bytes, binary.length);
  assert.equal(b64Result?.encoding, 'base64');
  assert.equal(b64Result?.lines, undefined);
  assert.equal(b64Result?.error, undefined);
});

test('read reports directory, missing and non-regular files per item without failing the batch', async () => {
  const { transport } = scripted([
    { stdout: '__AGY_READ_STATUS__ dir\n' },
    { stdout: '__AGY_READ_STATUS__ missing\n' },
    { stdout: '__AGY_READ_STATUS__ notfile\n' },
    readOk('still ok'),
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.read(['dir', 'missing', 'pipe', 'file']);
  assert.match(results[0]?.error ?? '', /is a directory; use remote_fs/);
  assert.match(results[1]?.error ?? '', /does not exist/);
  assert.match(results[2]?.error ?? '', /not a regular file/);
  assert.equal(results[3]?.content, 'still ok');
});

test('read uses sed -n for line ranges and validates range arguments', async () => {
  const { transport } = scripted([readOk('b\nc\n')]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.read(['a.txt'], { ranges: [{ startLine: 2, endLine: 3 }] });
  assert.equal(results[0]?.content, 'b\nc\n');
  const script = transport.scripts[0] ?? '';
  assert.ok(script.includes('sed -n "$RANGE" -- "$CAND"'));
  assert.ok(script.includes(b64('2,3p')));

  const plain = scripted([readOk('x')]);
  const plainFs = createRemoteFs(makeContext(), plain.transport);
  await plainFs.read(['a.txt']);
  const plainScript = plain.transport.scripts[0] ?? '';
  assert.ok(plainScript.includes('cat -- "$CAND"'));
  assert.ok(!plainScript.includes('sed -n'));

  const bad = scripted([]);
  const badFs = createRemoteFs(makeContext(), bad.transport);
  await expectCode(badFs.read(['a', 'b'], { ranges: [{ startLine: 1 }] }), 'INVALID_ARGUMENT');
  await expectCode(badFs.read(['a'], { ranges: [{ startLine: 3, endLine: 1 }] }), 'INVALID_ARGUMENT');
  assert.equal(bad.transport.scripts.length, 0);
});

test('read rejects lexical and remote-symlink escapes with PATH_OUTSIDE_ROOT', async () => {
  const lexical = scripted([]);
  const lexicalFs = createRemoteFs(makeContext(), lexical.transport);
  await expectCode(lexicalFs.read(['../etc/passwd']), 'PATH_OUTSIDE_ROOT');
  assert.equal(lexical.transport.scripts.length, 0);

  const remote = scripted([
    { stderr: '__AGY_FS_OUTSIDE_ROOT__\n', exitCode: 127 },
  ]);
  const remoteFs = createRemoteFs(makeContext(), remote.transport);
  await expectCode(remoteFs.read(['link-to-etc']), 'PATH_OUTSIDE_ROOT');
});

test('read maps a timed-out script to TIMEOUT', async () => {
  const { transport } = scripted([{ timedOut: true }]);
  const fs = createRemoteFs(makeContext(), transport);
  await expectCode(fs.read(['a.txt']), 'TIMEOUT');
});

test('read maps unreadable and readerr statuses to per-item errors without faking empty success', async () => {
  const { transport } = scripted([
    { stdout: '__AGY_READ_STATUS__ unreadable\n' },
    { stdout: '__AGY_READ_STATUS__ readerr\n', stderr: 'cat: permission denied\n' },
    readOk('ok\n'),
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.read(['locked.txt', 'broken.txt', 'ok.txt']);
  assert.equal(
    results[0]?.error,
    '[INVALID_ARGUMENT] /remote/project/locked.txt is not readable (permission denied)',
  );
  assert.equal(results[0]?.content, '');
  assert.equal(results[0]?.bytes, 0);
  assert.equal(results[0]?.truncated, false);
  assert.equal(
    results[1]?.error,
    '[INTERNAL] read failed for /remote/project/broken.txt: cat: permission denied',
  );
  assert.equal(results[1]?.content, '');
  assert.equal(results[1]?.bytes, 0);
  assert.equal(results[2]?.content, 'ok\n');
  assert.equal(results[2]?.error, undefined);
});

test('read script checks readability, verifies emit_content and cross-checks full-file size', async () => {
  const { transport } = scripted([readOk('x')]);
  const fs = createRemoteFs(makeContext(), transport);
  await fs.read(['a.txt']);
  const script = transport.scripts[0] ?? '';
  assert.ok(script.includes('[ ! -r "$CAND" ]'));
  assert.ok(script.includes('__AGY_READ_STATUS__ unreadable'));
  assert.ok(script.includes('if ! emit_content >/dev/null; then'));
  assert.ok(script.includes('__AGY_READ_STATUS__ readerr'));
  assert.ok(script.includes('REAL="$(wc -c < "$CAND"'));
  const syntax = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr ?? '');

  const ranged = scripted([readOk('x')]);
  const rangedFs = createRemoteFs(makeContext(), ranged.transport);
  await rangedFs.read(['a.txt'], { ranges: [{ startLine: 1, endLine: 1 }] });
  assert.ok(!(ranged.transport.scripts[0] ?? '').includes('REAL="$(wc -c'));
});

test('read enforces a 16 MiB batch budget and does not read remaining paths', async () => {
  const big = 'a'.repeat(4 * 1024 * 1024);
  const bigB64 = b64(big);
  let calls = 0;
  const transport = createFakeTransport(() => {
    calls += 1;
    return {
      stdout:
        '__AGY_READ_STATUS__ ok\n__AGY_READ_TRUNC__ 0\n__AGY_READ_DATA__ ' + bigB64 + '\n',
    };
  });
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.read(['a', 'b', 'c', 'd', 'e']);
  assert.equal(results.length, 5);
  for (let i = 0; i < 4; i += 1) {
    assert.equal(results[i]?.bytes, 4 * 1024 * 1024);
    assert.equal(results[i]?.error, undefined);
  }
  assert.equal(
    results[4]?.error,
    '[INVALID_ARGUMENT] batch budget exceeded (16 MiB of content); re-run with fewer paths',
  );
  assert.equal(results[4]?.content, '');
  assert.equal(results[4]?.bytes, 0);
  assert.equal(calls, 4, 'the budget-exceeded path must not be read');
});

test('runFsExec only maps sentinels on an exact line with the matching exit code', async () => {
  const noise = scripted([
    { stderr: 'error mentioning __AGY_FS_OUTSIDE_ROOT__ in text\n', exitCode: 2 },
  ]);
  const res = await createRemoteFs(makeContext(), noise.transport).read(['a.txt']);
  assert.equal(res[0]?.error?.startsWith('[INTERNAL] read failed'), true);
  assert.equal(res[0]?.content, '');

  const wrongCode = scripted([{ stderr: '__AGY_FS_OUTSIDE_ROOT__\n', exitCode: 1 }]);
  const res2 = await createRemoteFs(makeContext(), wrongCode.transport).read(['a.txt']);
  assert.equal(res2[0]?.error?.startsWith('[INTERNAL] read failed'), true);

  const outside = scripted([{ stderr: 'noise\n__AGY_FS_OUTSIDE_ROOT__\n', exitCode: 127 }]);
  await expectCode(
    createRemoteFs(makeContext(), outside.transport).read(['link-to-etc']),
    'PATH_OUTSIDE_ROOT',
  );

  const rootMissing = scripted([{ stderr: '__AGY_FS_ROOT_MISSING__\n', exitCode: 126 }]);
  await expectCode(
    createRemoteFs(makeContext(), rootMissing.transport).read(['a.txt']),
    'INVALID_ARGUMENT',
  );

  const rootMissingWrongCode = scripted([{ stderr: '__AGY_FS_ROOT_MISSING__\n', exitCode: 1 }]);
  const res3 = await createRemoteFs(makeContext(), rootMissingWrongCode.transport).read(['a.txt']);
  assert.equal(res3[0]?.error?.startsWith('[INTERNAL] read failed'), true);
});
