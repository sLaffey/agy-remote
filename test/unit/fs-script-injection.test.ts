import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { assertInsideRoot, toBase64 } from '../../src/util/index.js';
import { buildExecScript } from '../../src/util/script.js';
import { createRemoteFs } from '../../src/fs/index.js';
import { createFakeTransport } from '../helpers/fake-transport.js';
import { makeContext } from '../helpers/context.js';
import { INJECTION_PAYLOADS } from '../helpers/payloads.js';
import { assertScriptIsPayloadFree, quotedSegments } from '../helpers/script-assert.js';

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

function handlerFor(canonical: string) {
  return (script: string) => {
    if (script.includes('__AGY_EDIT_CAND__')) {
      return {
        stdout:
          '__AGY_EDIT_CAND__ ' +
          b64(canonical) +
          '\n__AGY_EDIT_PARENT__ 1\n__AGY_EDIT_LINK__ 0\n__AGY_EDIT_STATUS__ missing\n',
      };
    }
    if (script.includes('__AGY_EDIT_STAGE__')) return { stdout: '__AGY_EDIT_STAGE__ ok\n' };
    if (script.includes('__AGY_EDIT_RESULT__')) return { stdout: '__AGY_EDIT_RESULT__ ok\n' };
    if (script.includes('__AGY_FS_PREFLIGHT__')) return { stdout: '__AGY_FS_PREFLIGHT__ ok\n' };
    if (script.includes('__AGY_READ_DATA__')) {
      return { stdout: '__AGY_READ_STATUS__ ok\n__AGY_READ_TRUNC__ 0\n__AGY_READ_DATA__ \n' };
    }
    if (script.includes('__AGY_WRITE_STATUS__')) {
      return {
        stdout:
          '__AGY_WRITE_STATUS__ ok\n__AGY_WRITE_CREATED__ 1\n__AGY_WRITE_EXISTED__ 0\n__AGY_WRITE_MODE__ 644\n',
      };
    }
    if (script.includes('__AGY_SEARCH_ENGINE__')) {
      return { stdout: '__AGY_SEARCH_ENGINE__ rg\n', stderr: '__AGY_SEARCH_SRC_RC__ 1\n' };
    }
    if (script.includes('__AGY_FS_OK__')) {
      return { stdout: '__AGY_FS_OK__ 1\n__AGY_FS_DETAIL__ ' + b64('created') + '\n' };
    }
    return { stdout: '' };
  };
}

function assertShellSyntax(script: string, what: string): void {
  const result = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
  assert.equal(result.status, 0, what + ': sh -n failed: ' + (result.stderr ?? ''));
  assert.equal(result.stderr, '', what + ': sh -n stderr: ' + (result.stderr ?? ''));
}

test('every fs script is payload-free (model text only travels base64) and valid POSIX shell', async () => {
  for (const payload of INJECTION_PAYLOADS) {
    const root = '/remote/' + payload + '/root';
    const path = assertInsideRoot(root, root + '/sub/' + payload + '.txt');
    const toPath = assertInsideRoot(root, root + '/to-' + payload + '.txt');
    const ctx = makeContext({ project: { host: 'test-host', root } });
    const transport = createFakeTransport(handlerFor(path));
    const remoteFs = createRemoteFs(ctx, transport);

    // read
    await remoteFs.read([path]);
    // write (content + mode + path all go through base64; backup path too)
    const writeScriptBefore = transport.scripts.length;
    await remoteFs.write(path, 'content ' + payload, { mode: '640', backup: true });
    const writeScript = transport.scripts[writeScriptBefore] as string;
    assert.ok(writeScript.includes(toBase64('640')), 'mode must be base64 embedded');
    assert.ok(writeScript.includes(toBase64(path)), 'path must be base64 embedded');
    assert.ok(writeScript.includes(toBase64('content ' + payload)), 'content must be base64 embedded');
    // edit create (content + path)
    await remoteFs.edit([{ path, create: 'created ' + payload }]);
    // search (pattern + glob + path)
    await remoteFs.search([
      { type: 'text', pattern: 'find ' + payload, glob: '*' + payload + '*', path },
    ]);
    // fs ops (path + to; mutating batch runs preflight first)
    await remoteFs.fs([
      { op: 'mkdir', path, recursive: true },
      { op: 'mv', path, to: toPath },
    ]);

    assert.ok(transport.scripts.length > 0);
    let index = 0;
    for (const script of transport.scripts) {
      const what = 'payload ' + JSON.stringify(payload) + ' script ' + String(index);
      assertScriptIsPayloadFree(script, payload, what);
      assert.ok(!script.includes('eval '), what + ': eval must never appear');
      assertShellSyntax(script, what);
      index += 1;
    }
  }
});

test('a bare * glob is base64 embedded and never becomes a shell word in search scripts', async () => {
  const transport = createFakeTransport(handlerFor('/remote/project/x.txt'));
  const remoteFs = createRemoteFs(makeContext(), transport);
  const result = await remoteFs.search([
    { type: 'text', pattern: '*', glob: '*', path: '.' },
    { type: 'glob', pattern: '*', path: './sub' },
  ]);
  assert.equal(result.length, 2);
  assert.equal(transport.scripts.length, 2);
  for (const script of transport.scripts) {
    assert.ok(script.includes(toBase64('*')), 'bare * must be base64 embedded');
    assert.ok(!script.includes("'*'"), 'bare * must not appear as a single-quoted literal');
    assert.ok(!script.includes('"*"'), 'bare * must not appear as a double-quoted literal');
    assert.ok(script.includes('"$PAT"'));
    assert.ok(
      script.includes('--regexp "$PAT"') || script.includes('--glob "$PAT"'),
      'pattern must reach the command only through a quoted variable',
    );
    for (const segment of quotedSegments(script)) {
      assert.match(
        segment,
        /^[A-Za-z0-9+/=]*$/,
        'unexpected single-quoted literal: ' + JSON.stringify(segment),
      );
    }
    assert.ok(!script.includes('eval '));
    assertShellSyntax(script, 'bare * glob');
  }
});

test('verify commands reach transport.exec raw and are base64 wrapped by buildExecScript', async () => {
  for (const payload of INJECTION_PAYLOADS) {
    const root = '/remote/project';
    const path = assertInsideRoot(root, '/remote/project/v.txt');
    const ctx = makeContext();
    const transport = createFakeTransport(handlerFor(path));
    const remoteFs = createRemoteFs(ctx, transport);
    const verify = 'echo ' + payload;
    const result = await remoteFs.edit([{ path, create: 'x' }], { verify });
    assert.equal(result.committed, true);
    assert.equal(result.verify?.command, verify);
    const last = transport.scripts.at(-1) as string;
    assert.equal(last, verify, 'core hands verify to transport.exec, which embeds it');
    const wrapped = buildExecScript({ root, cwd: root, command: verify });
    assertScriptIsPayloadFree(wrapped, payload, 'verify wrapped');
  }
});
