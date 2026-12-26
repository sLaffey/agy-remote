import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RemoteError } from '../../src/contract.js';
import type { ExecResult, Transport } from '../../src/contract.js';
import { createRemoteFs } from '../../src/fs/index.js';
import { createRuntime } from '../../src/runtime.js';
import {
  initIntegration,
  integrationTest,
  makeFixture,
  makeRuntimeFixture,
  shutdownIntegration,
} from '../helpers/integration.js';

before(async () => {
  await initIntegration();
});

after(async () => {
  await shutdownIntegration();
});

const HARD = 5 * 1024 * 1024;

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    assert.fail('expected ' + code);
  } catch (err) {
    assert.ok(err instanceof RemoteError, 'expected RemoteError, got ' + String(err));
    assert.equal(err.code, code);
  }
}

integrationTest('fs read/write roundtrip: CRLF, UTF-8, BOM, empty, mode, backup, overwrite:false', async () => {
  const f = await makeFixture();
  try {
    const remote = createRemoteFs(f.ctx, f.transport);

    const crlf = await remote.write('crlf.txt', 'a\r\nb\r\n');
    assert.equal(crlf.path, path.posix.join(f.remoteRoot, 'crlf.txt'));
    assert.equal(crlf.created, true);
    assert.equal(crlf.bytes, 6);
    const crlfRead = await remote.read(['crlf.txt']);
    assert.equal(crlfRead[0]?.content, 'a\r\nb\r\n');
    assert.equal(crlfRead[0]?.bytes, 6);
    assert.equal(crlfRead[0]?.lines, 2);
    assert.equal(crlfRead[0]?.truncated, false);
    assert.equal(crlfRead[0]?.error, undefined);

    const bomText = '\uFEFFbom line\n';
    await remote.write('bom.txt', bomText);
    const bomRaw = fs.readFileSync(path.join(f.remoteRoot, 'bom.txt'));
    assert.deepEqual([...bomRaw.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const bomRead = await remote.read(['bom.txt']);
    assert.equal(bomRead[0]?.content, bomText);

    const utf8Text = '你好 — ünïcødé ✓ 😀\nsecond\n';
    await remote.write('utf8.txt', utf8Text);
    const utf8Read = await remote.read(['utf8.txt']);
    assert.equal(utf8Read[0]?.content, utf8Text);
    assert.equal(utf8Read[0]?.bytes, Buffer.byteLength(utf8Text, 'utf8'));
    assert.equal(utf8Read[0]?.lines, 2);

    const emptyWrite = await remote.write('empty.txt', '');
    assert.equal(emptyWrite.bytes, 0);
    const emptyRead = await remote.read(['empty.txt']);
    assert.equal(emptyRead[0]?.content, '');
    assert.equal(emptyRead[0]?.bytes, 0);
    assert.equal(emptyRead[0]?.lines, 0);
    assert.equal(emptyRead[0]?.error, undefined);
    assert.equal(fs.statSync(path.join(f.remoteRoot, 'empty.txt')).size, 0);

    const modeWrite = await remote.write('mode.txt', 'first\n', { mode: '600' });
    assert.equal(modeWrite.mode, '600');
    assert.equal(fs.statSync(path.join(f.remoteRoot, 'mode.txt')).mode & 0o777, 0o600);
    const preserved = await remote.write('mode.txt', 'second\n');
    assert.equal(preserved.mode, '600');
    assert.equal(preserved.created, false);
    assert.equal(fs.statSync(path.join(f.remoteRoot, 'mode.txt')).mode & 0o777, 0o600);
    const changed = await remote.write('mode.txt', 'third\n', { mode: '640' });
    assert.equal(changed.mode, '640');
    assert.equal(fs.statSync(path.join(f.remoteRoot, 'mode.txt')).mode & 0o777, 0o640);

    const backup = await remote.write('mode.txt', 'fourth\n', { backup: true });
    assert.match(backup.backupPath ?? '', /\/mode\.txt\.agy-remote-bak-[0-9]{8}T[0-9]{6}Z$/);
    assert.equal(fs.readFileSync(backup.backupPath as string, 'utf8'), 'third\n');
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'mode.txt'), 'utf8'), 'fourth\n');

    await expectCode(remote.write('crlf.txt', 'nope', { overwrite: false }), 'INVALID_ARGUMENT');
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'crlf.txt'), 'utf8'), 'a\r\nb\r\n');
    const fresh = await remote.write('fresh.txt', 'ok', { overwrite: false });
    assert.equal(fresh.created, true);

    const batch = await remote.read(['missing.txt', '.', 'crlf.txt']);
    assert.match(batch[0]?.error ?? '', /does not exist/);
    assert.match(batch[1]?.error ?? '', /is a directory; use remote_fs/);
    assert.equal(batch[2]?.content, 'a\r\nb\r\n');
  } finally {
    await f.close();
  }
});

integrationTest('fs read handles ranges, truncation, the 5 MiB boundary and binary files', async () => {
  const f = await makeFixture();
  try {
    const remote = createRemoteFs(f.ctx, f.transport);
    await remote.write('lines.txt', 'l1\nl2\nl3\nl4\n');
    const ranged = await remote.read(['lines.txt', 'lines.txt'], {
      ranges: [{ startLine: 2, endLine: 3 }, { startLine: 4, endLine: 99 }],
    });
    assert.equal(ranged[0]?.content, 'l2\nl3\n');
    assert.equal(ranged[0]?.lines, 2);
    assert.equal(ranged[1]?.content, 'l4\n');
    assert.equal(ranged[1]?.error, undefined);

    await remote.write('crlf-lines.txt', 'a\r\nb\r\nc\r\n');
    const crlfRange = await remote.read(['crlf-lines.txt'], { ranges: [{ startLine: 1, endLine: 1 }] });
    assert.equal(crlfRange[0]?.content, 'a\r\n');

    await remote.write('trunc.txt', 'abcdefghij');
    const full = await remote.read(['trunc.txt']);
    assert.equal(full[0]?.content, 'abcdefghij');
    assert.equal(full[0]?.truncated, false);
    const cut = await remote.read(['trunc.txt'], { maxBytesPerFile: 5 });
    assert.equal(cut[0]?.content, 'abcde');
    assert.equal(cut[0]?.bytes, 5);
    assert.equal(cut[0]?.truncated, true);

    const exactText = 'a'.repeat(HARD);
    const exactWrite = await remote.write('big-exact.txt', exactText);
    assert.equal(exactWrite.bytes, HARD);
    const exactRead = await remote.read(['big-exact.txt']);
    assert.equal(exactRead[0]?.bytes, HARD);
    assert.equal(exactRead[0]?.truncated, false);
    assert.equal(exactRead[0]?.error, undefined);
    assert.equal(exactRead[0]?.content.length, HARD);

    await expectCode(remote.write('big-over.txt', 'a'.repeat(HARD + 1)), 'INVALID_ARGUMENT');
    fs.writeFileSync(path.join(f.remoteRoot, 'big-over.txt'), Buffer.alloc(HARD + 1, 0x61));
    const overRead = await remote.read(['big-over.txt']);
    assert.match(overRead[0]?.error ?? '', /^\[INVALID_ARGUMENT\].*exceeds the 5 MB per-file limit/);
    assert.equal(overRead[0]?.content, '');
    assert.equal(overRead[0]?.truncated, false);
    assert.equal(overRead[0]?.bytes, 0);

    const binary = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x41]);
    fs.writeFileSync(path.join(f.remoteRoot, 'binary.dat'), binary);
    const binUtf8 = await remote.read(['binary.dat']);
    assert.equal(binUtf8[0]?.binary, true);
    assert.equal(binUtf8[0]?.content, '');
    assert.match(binUtf8[0]?.error ?? '', /binary file refused/);
    const binRaw = await remote.read(['binary.dat'], { encoding: 'base64' });
    assert.equal(binRaw[0]?.binary, true);
    assert.equal(binRaw[0]?.content, binary.toString('base64'));
    assert.equal(binRaw[0]?.bytes, binary.length);
    assert.equal(binRaw[0]?.error, undefined);
  } finally {
    await f.close();
  }
});

integrationTest('fs symlink roundtrip, link metadata and escape sandbox', async () => {
  const f = await makeFixture();
  try {
    const remote = createRemoteFs(f.ctx, f.transport);
    await remote.write('target.txt', 'hello\n');
    fs.symlinkSync('target.txt', path.join(f.remoteRoot, 'link.txt'));

    const linkRead = await remote.read(['link.txt']);
    assert.equal(linkRead[0]?.content, 'hello\n');
    const linkWrite = await remote.write('link.txt', 'updated\n');
    assert.equal(linkWrite.path, path.posix.join(f.remoteRoot, 'link.txt'));
    assert.equal(fs.lstatSync(path.join(f.remoteRoot, 'link.txt')).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'target.txt'), 'utf8'), 'updated\n');

    const statLink = await remote.fs([{ op: 'stat', path: 'link.txt' }]);
    assert.equal(statLink[0]?.stat?.type, 'link');
    assert.equal(statLink[0]?.stat?.path, path.posix.join(f.remoteRoot, 'link.txt'));
    const listed = await remote.fs([{ op: 'list', path: '.' }]);
    const linkEntry = listed[0]?.entries?.find((entry) => entry.name === 'link.txt');
    assert.equal(linkEntry?.type, 'link');

    const removed = await remote.fs([{ op: 'rm', path: 'link.txt' }]);
    assert.equal(removed[0]?.ok, true);
    assert.equal(fs.existsSync(path.join(f.remoteRoot, 'link.txt')), false);
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'target.txt'), 'utf8'), 'updated\n');

    fs.writeFileSync(path.join(f.remoteBase, 'outside.txt'), 'secret\n');
    fs.symlinkSync('../outside.txt', path.join(f.remoteRoot, 'escape.txt'));
    await expectCode(remote.read(['escape.txt']), 'PATH_OUTSIDE_ROOT');
    await expectCode(remote.write('escape.txt', 'x'), 'PATH_OUTSIDE_ROOT');
    await expectCode(remote.fs([{ op: 'stat', path: 'escape.txt' }]), 'PATH_OUTSIDE_ROOT');
    await expectCode(remote.fs([{ op: 'rm', path: 'escape.txt' }]), 'PATH_OUTSIDE_ROOT');
    fs.symlinkSync('../', path.join(f.remoteRoot, 'escape-dir'));
    await expectCode(remote.read(['escape-dir/outside.txt']), 'PATH_OUTSIDE_ROOT');
    await expectCode(remote.fs([{ op: 'mv', path: 'target.txt', to: 'escape-dir/moved.txt' }]), 'PATH_OUTSIDE_ROOT');

    await expectCode(remote.read(['../outside.txt']), 'PATH_OUTSIDE_ROOT');
    await expectCode(remote.fs([{ op: 'mv', path: 'target.txt', to: '../moved.txt' }]), 'PATH_OUTSIDE_ROOT');
  } finally {
    await f.close();
  }
});

integrationTest('edit stages, commits, dry-runs, rolls back, supports bestEffort and verify', async () => {
  const f = await makeFixture();
  try {
    const remote = createRemoteFs(f.ctx, f.transport);
    await remote.write('a.txt', 'alpha\nbeta\ngamma\n', { mode: '600' });
    await remote.write('b.txt', 'one\ntwo\n');

    const dry = await remote.edit(
      [{ path: 'a.txt', hunks: [{ target: 'beta', replacement: 'BETA' }] }],
      { dryRun: true },
    );
    assert.equal(dry.committed, false);
    assert.equal(dry.rolledBack, false);
    assert.equal(dry.files[0]?.applied, 1);
    assert.ok((dry.files[0]?.diff ?? '').startsWith('--- ' + path.posix.join(f.remoteRoot, 'a.txt') + '\n'));
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'a.txt'), 'utf8'), 'alpha\nbeta\ngamma\n');

    const committed = await remote.edit([
      { path: 'a.txt', hunks: [{ target: 'beta', replacement: 'BETA' }] },
      { path: 'b.txt', hunks: [{ target: 'two', replacement: 'TWO' }] },
      { path: 'new.txt', create: 'fresh\n' },
    ]);
    assert.equal(committed.committed, true);
    assert.equal(committed.rolledBack, false);
    assert.equal(committed.files.length, 3);
    assert.equal(committed.files[0]?.applied, 1);
    assert.equal(committed.files[0]?.bytesBefore, 17);
    assert.equal(committed.files[0]?.bytesAfter, 17);
    assert.equal(committed.files[2]?.created, true);
    assert.equal(committed.files[2]?.applied, 1);
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'a.txt'), 'utf8'), 'alpha\nBETA\ngamma\n');
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'b.txt'), 'utf8'), 'one\nTWO\n');
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'new.txt'), 'utf8'), 'fresh\n');
    assert.equal(fs.statSync(path.join(f.remoteRoot, 'a.txt')).mode & 0o777, 0o600);
    const leftovers = fs.readdirSync(f.remoteRoot).filter((name) => name.includes('agy-remote'));
    assert.deepEqual(leftovers, [], 'no backup/temp files may remain in the root');
    const tmpRoot = path.join(f.remoteState, 'tmp');
    if (fs.existsSync(tmpRoot)) {
      assert.deepEqual(fs.readdirSync(tmpRoot), [], 'staging directories must be removed');
    }

    const existsErr = await remote.edit([{ path: 'a.txt', create: 'x' }]);
    assert.equal(existsErr.committed, false);
    assert.equal(existsErr.rolledBack, false);
    assert.match(existsErr.files[0]?.error ?? '', /already exists/);

    const prepareFail = await remote.edit([
      { path: 'a.txt', hunks: [{ target: 'alpha', replacement: 'ALPHA' }] },
      { path: 'b.txt', hunks: [{ target: 'no-such-text', replacement: 'x' }] },
    ]);
    assert.equal(prepareFail.committed, false);
    assert.equal(prepareFail.rolledBack, false);
    assert.equal(prepareFail.files[0]?.error, undefined);
    assert.match(prepareFail.files[1]?.error ?? '', /target not found/);
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'a.txt'), 'utf8'), 'alpha\nBETA\ngamma\n');

    const best = await remote.edit(
      [
        { path: 'a.txt', hunks: [{ target: 'alpha', replacement: 'ALPHA' }] },
        { path: 'b.txt', hunks: [{ target: 'no-such-text', replacement: 'x' }] },
      ],
      { bestEffort: true },
    );
    assert.equal(best.committed, true);
    assert.equal(best.rolledBack, false);
    assert.equal(best.files[0]?.error, undefined);
    assert.match(best.files[1]?.error ?? '', /target not found/);
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'a.txt'), 'utf8'), 'ALPHA\nBETA\ngamma\n');

    const disambiguate = await remote.edit([
      { path: 'dup.txt', create: 'foo\nfoo\n' },
    ]);
    assert.equal(disambiguate.committed, true);
    const ranged = await remote.edit([
      { path: 'dup.txt', hunks: [{ target: 'foo', replacement: 'bar', startLine: 2, endLine: 2 }] },
    ]);
    assert.equal(ranged.committed, true);
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'dup.txt'), 'utf8'), 'foo\nbar\n');

    if ((process.getuid?.() ?? 0) !== 0) {
      const dirA = path.join(f.remoteRoot, 'dirA');
      const dirB = path.join(f.remoteRoot, 'dirB');
      fs.mkdirSync(dirA);
      fs.mkdirSync(dirB);
      fs.writeFileSync(path.join(dirA, 'fA.txt'), 'A0\n');
      fs.writeFileSync(path.join(dirB, 'fB.txt'), 'B0\n');
      fs.chmodSync(dirB, 0o500);
      try {
        const failed = await remote.edit([
          { path: 'dirA/fA.txt', hunks: [{ target: 'A0', replacement: 'A1' }] },
          { path: 'dirB/fB.txt', hunks: [{ target: 'B0', replacement: 'B1' }] },
        ]);
        assert.equal(failed.committed, false);
        assert.equal(failed.rolledBack, true);
        assert.equal(failed.files[0]?.error, undefined);
        assert.match(failed.files[1]?.error ?? '', /commit failed for .*fB\.txt/);
        assert.equal(fs.readFileSync(path.join(dirA, 'fA.txt'), 'utf8'), 'A0\n');
        assert.equal(fs.readFileSync(path.join(dirB, 'fB.txt'), 'utf8'), 'B0\n');
        assert.deepEqual(
          fs.readdirSync(dirA).filter((name) => name.includes('agy-remote')),
          [],
        );
      } finally {
        fs.chmodSync(dirB, 0o700);
      }
    }

    const verifyFail = await remote.edit(
      [{ path: 'a.txt', hunks: [{ target: 'BETA', replacement: 'beta2' }] }],
      { verify: 'printf "ok-out\\n"; printf "warn-err\\n" >&2; exit 2', verifyTimeoutSec: 10 },
    );
    assert.equal(verifyFail.committed, true);
    assert.equal(verifyFail.rolledBack, false);
    assert.equal(verifyFail.verify?.exitCode, 2);
    assert.equal(verifyFail.verify?.timedOut, false);
    assert.ok((verifyFail.verify?.output ?? '').includes('ok-out'));
    assert.ok((verifyFail.verify?.output ?? '').includes('--- stderr ---'));
    assert.ok((verifyFail.verify?.output ?? '').includes('warn-err'));
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'a.txt'), 'utf8'), 'ALPHA\nbeta2\ngamma\n');

    const verifyTimeout = await remote.edit(
      [{ path: 'a.txt', hunks: [{ target: 'beta2', replacement: 'beta3' }] }],
      { verify: 'sleep 5', verifyTimeoutSec: 1 },
    );
    assert.equal(verifyTimeout.committed, true);
    assert.equal(verifyTimeout.rolledBack, false);
    assert.equal(verifyTimeout.verify?.timedOut, true);
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'a.txt'), 'utf8'), 'ALPHA\nbeta3\ngamma\n');
  } finally {
    await f.close();
  }
});

integrationTest('search returns hits, supports modes/glob/case/context, maxResults/maxChars and per-query errors', async () => {
  const f = await makeFixture();
  try {
    const remote = createRemoteFs(f.ctx, f.transport);
    await remote.fs([{ op: 'mkdir', path: 'src', recursive: true }, { op: 'mkdir', path: 'docs' }]);
    await remote.write('src/a.ts', 'alpha\nNeedle one\nneedle two\n');
    await remote.write('src/b.js', 'function needle() {}\n');
    await remote.write('docs/c.md', 'needle\nneedle\nneedle\n');
    await remote.write('inject.txt', "safe\n'; echo pwned; '\n");
    const root = f.remoteRoot;

    const limited = await remote.search([{ type: 'text', pattern: 'needle', maxResults: 2 }]);
    const first = limited[0];
    assert.ok(first !== undefined);
    assert.equal(first.engine === 'rg' || first.engine === 'grep', true);
    assert.equal(first.truncated, true);
    assert.equal(first.hits.length, 2);
    for (const hit of first.hits) {
      assert.ok(hit.path.startsWith(root + '/'), hit.path);
      assert.equal(hit.path.includes('..'), false);
      assert.equal(hit.text?.endsWith('\n'), false);
    }

    const regex = await remote.search([
      { type: 'regex', pattern: 'needle [a-z]+', caseSensitive: false },
    ]);
    const regexHits = regex[0]?.hits ?? [];
    const regexTexts = regexHits.map((hit) => hit.text).sort();
    assert.deepEqual(regexTexts, ['Needle one', 'needle two']);

    const glob = await remote.search([{ type: 'glob', pattern: '*.ts' }]);
    assert.ok((glob[0]?.hits ?? []).some((hit) => hit.path === root + '/src/a.ts'));
    for (const hit of glob[0]?.hits ?? []) {
      assert.equal(hit.line, undefined);
      assert.equal(hit.text, undefined);
      assert.equal(hit.count, undefined);
    }

    const files = await remote.search([{ type: 'files_with_matches', pattern: 'needle' }]);
    const filePaths = (files[0]?.hits ?? []).map((hit) => hit.path).sort();
    assert.deepEqual(filePaths, [root + '/docs/c.md', root + '/src/a.ts', root + '/src/b.js']);
    for (const hit of files[0]?.hits ?? []) {
      assert.equal(hit.line, undefined);
      assert.equal(hit.text, undefined);
      assert.equal(hit.count, undefined);
    }

    const counts = await remote.search([{ type: 'count', pattern: 'needle' }]);
    const countMap = new Map((counts[0]?.hits ?? []).map((hit) => [hit.path, hit.count]));
    assert.equal(countMap.get(root + '/docs/c.md'), 3);
    assert.equal(countMap.get(root + '/src/a.ts'), 1);
    assert.equal(countMap.get(root + '/src/b.js'), 1);
    for (const hit of counts[0]?.hits ?? []) {
      assert.equal(hit.line, undefined);
      assert.equal(hit.text, undefined);
      assert.equal(typeof hit.count, 'number');
    }

    const filtered = await remote.search([
      { type: 'text', pattern: 'needle', path: 'src', glob: '*.js', contextLines: 1 },
    ]);
    assert.deepEqual(filtered[0]?.hits, [
      { path: root + '/src/b.js', line: 1, text: 'function needle() {}' },
    ]);
    // contextLines only widens the remote window; SearchHit carries matching lines only.
    const contextHits = await remote.search([
      { type: 'text', pattern: 'Needle one', path: 'src/a.ts', contextLines: 1 },
    ]);
    assert.deepEqual(contextHits[0]?.hits, [
      { path: root + '/src/a.ts', line: 2, text: 'Needle one' },
    ]);

    const injected = await remote.search([{ type: 'text', pattern: "'; echo pwned; '" }]);
    assert.ok((injected[0]?.hits ?? []).some((hit) => hit.text === "'; echo pwned; '"));

    const mixed = await remote.search([
      { type: 'regex', pattern: '[' },
      { type: 'text', pattern: 'needle', path: 'src/a.ts', maxResults: 1 },
    ]);
    assert.ok((mixed[0]?.error ?? '').length > 0);
    assert.deepEqual(mixed[0]?.hits, []);
    assert.equal(mixed[1]?.error, undefined);
    assert.equal(mixed[1]?.hits.length, 1);

    const budget = await remote.search([{ type: 'text', pattern: 'needle' }], { maxChars: 150 });
    assert.equal(budget[0]?.truncated, true);
    assert.ok((budget[0]?.hits.length ?? 0) < 5);
  } finally {
    await f.close();
  }
});

integrationTest('fs operations cover stat/list/mkdir/mv/rm/exists and readOnly enforcement', async () => {
  const f = await makeFixture();
  try {
    const remote = createRemoteFs(f.ctx, f.transport);
    const mk = await remote.fs([{ op: 'mkdir', path: 'sub/nested', recursive: true }]);
    assert.equal(mk[0]?.ok, true);
    assert.equal(fs.statSync(path.join(f.remoteRoot, 'sub', 'nested')).isDirectory(), true);

    const mkAgain = await remote.fs([{ op: 'mkdir', path: 'sub/nested' }]);
    assert.equal(mkAgain[0]?.ok, false);
    assert.ok((mkAgain[0]?.detail ?? '').length > 0);

    const statDir = await remote.fs([{ op: 'stat', path: 'sub/nested' }]);
    assert.equal(statDir[0]?.ok, true);
    assert.equal(statDir[0]?.stat?.type, 'dir');
    assert.equal(statDir[0]?.stat?.path, path.posix.join(f.remoteRoot, 'sub/nested'));
    assert.equal(statDir[0]?.stat?.mode, '755');
    assert.match(statDir[0]?.stat?.mtime ?? '', /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/);

    const missingStat = await remote.fs([{ op: 'stat', path: 'nope' }]);
    assert.equal(missingStat[0]?.ok, false);
    assert.ok((missingStat[0]?.detail ?? '').length > 0);
    const missingExists = await remote.fs([{ op: 'exists', path: 'nope' }]);
    assert.equal(missingExists[0]?.ok, true);
    assert.equal(missingExists[0]?.detail, 'missing');
    assert.equal(missingExists[0]?.stat, undefined);
    const presentExists = await remote.fs([{ op: 'exists', path: 'sub/nested' }]);
    assert.equal(presentExists[0]?.ok, true);
    assert.equal(presentExists[0]?.detail, 'exists');
    assert.equal(presentExists[0]?.stat?.type, 'dir');

    await remote.write('sub/nested/f.txt', 'data');
    const listed = await remote.fs([{ op: 'list', path: 'sub/nested' }]);
    assert.equal(listed[0]?.ok, true);
    const entry = listed[0]?.entries?.[0];
    assert.equal(entry?.name, 'f.txt');
    assert.equal(entry?.type, 'file');
    assert.equal(entry?.bytes, 4);
    assert.equal(typeof entry?.mode, 'string');
    assert.equal(typeof entry?.mtime, 'string');
    await remote.fs([{ op: 'mkdir', path: 'empty' }]);
    const emptyList = await remote.fs([{ op: 'list', path: 'empty' }]);
    assert.equal(emptyList[0]?.ok, true);
    assert.deepEqual(emptyList[0]?.entries, []);
    const listFile = await remote.fs([{ op: 'list', path: 'sub/nested/f.txt' }]);
    assert.equal(listFile[0]?.ok, false);
    assert.match(listFile[0]?.detail ?? '', /not a directory/);

    const moved = await remote.fs([{ op: 'mv', path: 'sub/nested/f.txt', to: 'sub/f-moved.txt' }]);
    assert.equal(moved[0]?.ok, true);
    assert.equal(fs.existsSync(path.join(f.remoteRoot, 'sub', 'nested', 'f.txt')), false);
    assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'sub', 'f-moved.txt'), 'utf8'), 'data');
    const rmFile = await remote.fs([{ op: 'rm', path: 'sub/f-moved.txt' }]);
    assert.equal(rmFile[0]?.ok, true);
    const rmMissing = await remote.fs([{ op: 'rm', path: 'sub/f-moved.txt' }]);
    assert.equal(rmMissing[0]?.ok, false);
    const rmDirNonRec = await remote.fs([{ op: 'rm', path: 'sub' }]);
    assert.equal(rmDirNonRec[0]?.ok, false);
    assert.match(rmDirNonRec[0]?.detail ?? '', /recursive:true/);
    assert.equal(fs.existsSync(path.join(f.remoteRoot, 'sub')), true);
    const rmDirRec = await remote.fs([{ op: 'rm', path: 'sub', recursive: true }]);
    assert.equal(rmDirRec[0]?.ok, true);
    assert.equal(fs.existsSync(path.join(f.remoteRoot, 'sub')), false);

    const readonlyCtx = { ...f.ctx, readOnly: true };
    const ro = createRemoteFs(readonlyCtx, f.transport);
    await expectCode(ro.fs([{ op: 'mkdir', path: 'ro-dir' }]), 'READ_ONLY');
    await expectCode(ro.write('ro.txt', 'x'), 'READ_ONLY');
    await expectCode(ro.edit([{ path: 'ro-new.txt', create: 'x' }]), 'READ_ONLY');
    await expectCode(ro.edit([{ path: 'ro-new.txt', create: 'x' }], { verify: 'id' }), 'READ_ONLY');
    const roStat = await ro.fs([{ op: 'stat', path: 'empty' }]);
    assert.equal(roStat[0]?.ok, true);
    assert.equal(fs.existsSync(path.join(f.remoteRoot, 'ro-dir')), false);
  } finally {
    await f.close();
  }
});

integrationTest('Runtime.fs() is wired, cached per transport and works through the runtime', async () => {
  const f = await makeRuntimeFixture();
  try {
    const runtime = createRuntime({
      workspacePath: f.workspace,
      env: { AGY_REMOTE_STATE_DIR: f.stateDir },
    });
    await runtime.connect({ host: f.hostAlias, root: f.remoteRoot });
    assert.ok(runtime.fs !== undefined);
    const first = await runtime.fs();
    const second = await runtime.fs();
    assert.equal(first, second);
    const written = await first.write('runtime.txt', 'via runtime\n');
    assert.equal(written.path, path.posix.join(f.remoteRoot, 'runtime.txt'));
    const read = await first.read(['runtime.txt']);
    assert.equal(read[0]?.content, 'via runtime\n');
    await (await runtime.transport()).close();
  } finally {
    await f.close();
  }
});
integrationTest('fs read/edit report unreadable files and oversized edit probes without faking success', async () => {
  const f = await makeFixture();
  try {
    const remote = createRemoteFs(f.ctx, f.transport);
    const bigPath = path.posix.join(f.remoteRoot, 'big.txt');
    fs.writeFileSync(path.join(f.remoteRoot, 'big.txt'), Buffer.alloc(HARD + 1, 0x61));
    let lastResult: ExecResult | undefined;
    let lastScript = '';
    const spy: Transport = {
      kind: 'ssh',
      exec(command, opts) {
        lastScript = command;
        return f.transport.exec(command, opts).then((res) => {
          lastResult = res;
          return res;
        });
      },
      shell() {
        return f.transport.shell();
      },
      capabilities() {
        return f.transport.capabilities();
      },
      close() {
        return Promise.resolve();
      },
    };
    const spyRemote = createRemoteFs(f.ctx, spy);
    const huge = await spyRemote.edit([
      { path: 'big.txt', hunks: [{ target: 'a', replacement: 'b' }] },
    ]);
    assert.equal(huge.committed, false);
    assert.equal(huge.rolledBack, false);
    assert.equal(
      huge.files[0]?.error,
      '[INVALID_ARGUMENT] ' +
        bigPath +
        ' (' +
        String(HARD + 1) +
        ' bytes) exceeds the 5 MB per-file limit (' +
        String(HARD) +
        ' bytes)',
    );
    assert.equal(huge.files[0]?.applied, 0);
    const probeOut = lastResult?.stdout ?? '';
    assert.ok(!probeOut.includes('__AGY_EDIT_DATA__'), 'oversized probe must not emit data');
    assert.ok(probeOut.length < 4096, 'oversized probe output must stay small: ' + String(probeOut.length));
    assert.ok(lastScript.includes('__AGY_EDIT_STATUS__ toolarge'));
    assert.ok(!lastScript.includes('a'.repeat(100)), 'script must not inline file content');

    if ((process.getuid?.() ?? 0) !== 0) {
      const lockedPath = path.posix.join(f.remoteRoot, 'locked.txt');
      await remote.write('ok.txt', 'ok\n');
      await remote.write('locked.txt', 'secret\n');
      fs.chmodSync(path.join(f.remoteRoot, 'locked.txt'), 0o000);
      try {
        const batch = await remote.read(['locked.txt', 'ok.txt']);
        assert.equal(
          batch[0]?.error,
          '[INVALID_ARGUMENT] ' + lockedPath + ' is not readable (permission denied)',
        );
        assert.equal(batch[0]?.content, '');
        assert.equal(batch[0]?.bytes, 0);
        assert.equal(batch[1]?.content, 'ok\n');
        assert.equal(batch[1]?.error, undefined);

        const editLocked = await remote.edit([
          { path: 'locked.txt', hunks: [{ target: 'secret', replacement: 'x' }] },
        ]);
        assert.equal(editLocked.committed, false);
        assert.equal(editLocked.rolledBack, false);
        assert.equal(
          editLocked.files[0]?.error,
          '[INVALID_ARGUMENT] ' + lockedPath + ' is not readable (permission denied)',
        );
        assert.equal(editLocked.files[0]?.applied, 0);
      } finally {
        fs.chmodSync(path.join(f.remoteRoot, 'locked.txt'), 0o600);
      }
      assert.equal(fs.readFileSync(path.join(f.remoteRoot, 'locked.txt'), 'utf8'), 'secret\n');
    }
  } finally {
    await f.close();
  }
});

integrationTest('fs refuses to modify the project root itself while keeping root reads usable', async () => {
  const f = await makeFixture();
  try {
    const remote = createRemoteFs(f.ctx, f.transport);
    const root = f.remoteRoot;
    await remote.write('thing.txt', 'x\n');
    const results = await remote.fs([
      { op: 'rm', path: '.', recursive: true },
      { op: 'rm', path: root, recursive: true },
      { op: 'mkdir', path: '.', recursive: true },
      { op: 'mkdir', path: root, recursive: true },
      { op: 'mv', path: '.', to: 'moved' },
      { op: 'mv', path: 'thing.txt', to: root },
    ]);
    for (const result of results) {
      assert.equal(result.ok, false);
      assert.equal(result.detail, 'refusing to modify the project root itself');
    }
    assert.equal(fs.existsSync(root), true, 'project root must still exist');
    assert.equal(fs.existsSync(path.join(root, 'thing.txt')), true);

    const readOps = await remote.fs([
      { op: 'exists', path: '.' },
      { op: 'stat', path: '.' },
      { op: 'list', path: '.' },
    ]);
    assert.equal(readOps[0]?.ok, true);
    assert.equal(readOps[0]?.detail, 'exists');
    assert.equal(readOps[1]?.ok, true);
    assert.equal(readOps[1]?.stat?.type, 'dir');
    assert.equal(readOps[2]?.ok, true);
  } finally {
    await f.close();
  }
});

integrationTest('search caps remote output, treats rc=1 as no match and reports producer errors', async () => {
  const f = await makeFixture();
  try {
    const remote = createRemoteFs(f.ctx, f.transport);
    const longLine = 'needle' + 'a'.repeat(29900);
    const lines: string[] = [];
    for (let i = 0; i < 160; i += 1) lines.push(longLine);
    fs.writeFileSync(path.join(f.remoteRoot, 'many.txt'), lines.join('\n') + '\n');

    const cut = await remote.search([{ type: 'text', pattern: 'needle', maxResults: 1000 }]);
    const first = cut[0];
    assert.ok(first !== undefined);
    assert.equal(first.error, undefined);
    assert.equal(first.truncated, true);
    assert.ok(first.hits.length > 0);
    assert.ok(first.hits.length < 160, 'remote cap must cut the result set: ' + String(first.hits.length));
    assert.ok(first.hits.length <= 1000);

    const none = await remote.search([{ type: 'text', pattern: 'this-pattern-matches-nothing' }]);
    assert.equal(none[0]?.error, undefined);
    assert.deepEqual(none[0]?.hits, []);
    assert.equal(none[0]?.truncated, false);

    const bad = await remote.search([{ type: 'regex', pattern: '[' }]);
    assert.match(bad[0]?.error ?? '', /^\[INVALID_ARGUMENT\]/);
    assert.deepEqual(bad[0]?.hits, []);
  } finally {
    await f.close();
  }
});

integrationTest('read enforces the 16 MiB batch budget across many paths', async () => {
  const f = await makeFixture();
  try {
    const remote = createRemoteFs(f.ctx, f.transport);
    const chunk = Buffer.alloc(4 * 1024 * 1024, 0x61);
    for (let i = 1; i <= 5; i += 1) {
      fs.writeFileSync(path.join(f.remoteRoot, 'chunk' + String(i) + '.txt'), chunk);
    }
    const results = await remote.read([
      'chunk1.txt',
      'chunk2.txt',
      'chunk3.txt',
      'chunk4.txt',
      'chunk5.txt',
    ]);
    assert.equal(results.length, 5);
    for (let i = 0; i < 4; i += 1) {
      assert.equal(results[i]?.bytes, 4 * 1024 * 1024);
      assert.equal(results[i]?.error, undefined);
      assert.equal(results[i]?.truncated, false);
    }
    assert.equal(
      results[4]?.error,
      '[INVALID_ARGUMENT] batch budget exceeded (16 MiB of content); re-run with fewer paths',
    );
    assert.equal(results[4]?.content, '');
    assert.equal(results[4]?.bytes, 0);
  } finally {
    await f.close();
  }
});

integrationTest('edit rejects a batch whose staged content exceeds 16 MiB before staging', async () => {
  const f = await makeFixture();
  try {
    const remote = createRemoteFs(f.ctx, f.transport);
    const five = 'a'.repeat(HARD);
    const extra = 'b'.repeat(1024 * 1024 + 1);
    await expectCode(
      remote.edit([
        { path: 's1.txt', create: five },
        { path: 's2.txt', create: five },
        { path: 's3.txt', create: five },
        { path: 's4.txt', create: extra },
      ]),
      'INVALID_ARGUMENT',
    );
    assert.equal(fs.existsSync(path.join(f.remoteRoot, 's1.txt')), false);
    const tmpRoot = path.join(f.remoteState, 'tmp');
    if (fs.existsSync(tmpRoot)) {
      assert.deepEqual(fs.readdirSync(tmpRoot), []);
    }
  } finally {
    await f.close();
  }
});

integrationTest('edit rolls back created files when a later create cannot be committed', async () => {
  const f = await makeFixture();
  try {
    if ((process.getuid?.() ?? 0) === 0) return;
    const remote = createRemoteFs(f.ctx, f.transport);
    const dirOk = path.join(f.remoteRoot, 'create-ok');
    const dirLocked = path.join(f.remoteRoot, 'create-locked');
    fs.mkdirSync(dirOk);
    fs.mkdirSync(dirLocked);
    fs.chmodSync(dirLocked, 0o500);
    try {
      const result = await remote.edit([
        { path: 'create-ok/first.txt', create: 'first\n' },
        { path: 'create-locked/second.txt', create: 'second\n' },
      ]);
      assert.equal(result.committed, false);
      assert.equal(result.rolledBack, true);
      assert.equal(result.files[0]?.error, undefined);
      assert.match(result.files[1]?.error ?? '', /commit failed for .*second\.txt/);
      assert.equal(
        fs.existsSync(path.join(dirOk, 'first.txt')),
        false,
        'created file must be removed on rollback',
      );
      assert.equal(fs.existsSync(path.join(dirLocked, 'second.txt')), false);
      assert.deepEqual(
        fs.readdirSync(dirOk).filter((name) => name.includes('agy-remote')),
        [],
      );
      const tmpRoot = path.join(f.remoteState, 'tmp');
      if (fs.existsSync(tmpRoot)) {
        assert.deepEqual(fs.readdirSync(tmpRoot), []);
      }
    } finally {
      fs.chmodSync(dirLocked, 0o700);
    }
  } finally {
    await f.close();
  }
});

