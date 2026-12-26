import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { RemoteError } from '../../src/contract.js';
import { createRemoteFs } from '../../src/fs/index.js';
import {
  splitSearchEnvelope,
  parseSearchStderr,
  parseRgJsonHits,
  parseGrepLineHits,
  parsePathHits,
  parseCountHits,
  parseSearchHits,
  truncateHitText,
  normalizeHitPath,
} from '../../src/fs/search-parse.js';
import { createFakeTransport } from '../helpers/fake-transport.js';
import type { FakeExecResult } from '../helpers/fake-transport.js';
import { makeContext } from '../helpers/context.js';

const ROOT = '/remote/project';
const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

function scripted(results: FakeExecResult[]) {
  const queue = [...results];
  const transport = createFakeTransport(() => queue.shift() ?? { stdout: '' });
  return { transport };
}

function rgLine(path: string, line: number, text: string): string {
  return JSON.stringify({
    type: 'match',
    data: { path: { text: path }, lines: { text: text + '\n' }, line_number: line },
  });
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

test('truncateHitText strips one line ending and caps at 500 chars with an ellipsis', () => {
  assert.equal(truncateHitText('hello\n'), 'hello');
  assert.equal(truncateHitText('hello\r\n'), 'hello');
  const long = 'a'.repeat(520);
  const cut = truncateHitText(long + '\n');
  assert.equal(Array.from(cut).length, 500);
  assert.equal(cut.endsWith('…'), true);
});

test('normalizeHitPath returns a normalized absolute remote path', () => {
  assert.equal(normalizeHitPath(ROOT, 'src/a.ts'), '/remote/project/src/a.ts');
  assert.equal(normalizeHitPath(ROOT, './src/../a.ts'), '/remote/project/a.ts');
  assert.equal(normalizeHitPath(ROOT, '/remote/project/x/y.ts'), '/remote/project/x/y.ts');
});

test('parseRgJsonHits parses match events, ignores context and malformed lines, and normalizes paths', () => {
  const lines = [
    JSON.stringify({ type: 'begin', data: { path: { text: 'src/a.ts' } } }),
    rgLine('src/a.ts', 3, 'const foo = 1'),
    JSON.stringify({ type: 'context', data: { path: { text: 'src/a.ts' }, lines: { text: 'ctx\n' }, line_number: 4 } }),
    'not json',
    JSON.stringify({
      type: 'match',
      data: { path: { bytes: b64('src/b.ts') }, lines: { bytes: b64('second\n') }, line_number: 9 },
    }),
  ];
  const hits = parseRgJsonHits(ROOT, lines);
  assert.deepEqual(hits, [
    { path: '/remote/project/src/a.ts', line: 3, text: 'const foo = 1' },
    { path: '/remote/project/src/b.ts', line: 9, text: 'second' },
  ]);
});

test('parseGrepLineHits parses path:line:text and skips context/group lines', () => {
  const lines = [
    '/remote/project/a.ts:12:const x = 1',
    '/remote/project/a.ts-13-ctx',
    '--',
    'Binary file /remote/project/b.bin matches',
    '/remote/project/c.ts:notnum:text',
  ];
  assert.deepEqual(parseGrepLineHits(ROOT, lines), [
    { path: '/remote/project/a.ts', line: 12, text: 'const x = 1' },
  ]);
});

test('parsePathHits and parseCountHits handle glob/files/count output', () => {
  assert.deepEqual(parsePathHits(ROOT, ['a.ts', '/remote/project/sub/b.ts', '']), [
    { path: '/remote/project/a.ts' },
    { path: '/remote/project/sub/b.ts' },
  ]);
  assert.deepEqual(parseCountHits(ROOT, ['/remote/project/a.ts:2', '/remote/project/b.ts:0', 'bad']), [
    { path: '/remote/project/a.ts', count: 2 },
  ]);
});

test('splitSearchEnvelope strips engine/rc markers and reports them', () => {
  const env = splitSearchEnvelope(
    '__AGY_SEARCH_ENGINE__ grep\nfile:1:x\n__AGY_SEARCH_RC__ 2\n',
  );
  assert.equal(env.engine, 'grep');
  assert.equal(env.rc, 2);
  assert.equal(env.cut, false);
  assert.deepEqual(env.body, ['file:1:x', '']);
});

test('splitSearchEnvelope strips the cut sentinel and flags truncation', () => {
  const env = splitSearchEnvelope(
    '__AGY_SEARCH_ENGINE__ rg\n{"type":"match"}\n__AGY_SEARCH_CUT__ 1\n',
  );
  assert.equal(env.engine, 'rg');
  assert.equal(env.cut, true);
  assert.deepEqual(env.body, ['{"type":"match"}', '']);
});

test('parseSearchStderr extracts the producer rc and strips our sentinel line', () => {
  const info = parseSearchStderr('regex parse error\n__AGY_SEARCH_SRC_RC__ 2\nmore detail\n');
  assert.equal(info.rc, 2);
  assert.equal(info.text, 'regex parse error\nmore detail');
  assert.deepEqual(parseSearchStderr(''), { rc: undefined, text: '' });
});

test('parseSearchHits dispatches by query type and engine', () => {
  assert.deepEqual(parseSearchHits('glob', 'rg', ROOT, ['a.ts']), [
    { path: '/remote/project/a.ts' },
  ]);
  assert.deepEqual(parseSearchHits('files_with_matches', 'grep', ROOT, ['a.ts']), [
    { path: '/remote/project/a.ts' },
  ]);
  assert.deepEqual(parseSearchHits('count', 'rg', ROOT, ['/remote/project/a.ts:4']), [
    { path: '/remote/project/a.ts', count: 4 },
  ]);
  assert.deepEqual(parseSearchHits('text', 'grep', ROOT, ['/remote/project/a.ts:5:hello']), [
    { path: '/remote/project/a.ts', line: 5, text: 'hello' },
  ]);
});

test('runSearch parses rg --json hits, sets engine and applies maxResults truncation', async () => {
  const body = [
    '__AGY_SEARCH_ENGINE__ rg',
    rgLine('/remote/project/a.ts', 1, 'foo'),
    rgLine('/remote/project/a.ts', 2, 'foo'),
    rgLine('/remote/project/b.ts', 7, 'foo'),
    '__AGY_SEARCH_RC__ 0',
    '',
  ].join('\n');
  const { transport } = scripted([{ stdout: body }]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.search([
    {
      type: 'text',
      pattern: 'foo',
      path: 'src',
      glob: '*.ts',
      caseSensitive: true,
      contextLines: 2,
      maxResults: 2,
    },
  ]);
  assert.equal(results.length, 1);
  const result = results[0];
  assert.ok(result !== undefined);
  assert.equal(result.engine, 'rg');
  assert.equal(result.truncated, true);
  assert.equal(result.hits.length, 2);
  assert.deepEqual(result.hits[0], { path: '/remote/project/a.ts', line: 1, text: 'foo' });
  assert.equal(result.error, undefined);
  assert.equal(result.query.pattern, 'foo');
  const script = transport.scripts[0] ?? '';
  assert.ok(script.includes('--json'));
  assert.ok(script.includes('--fixed-strings'));
  assert.ok(script.includes('--case-sensitive'));
  assert.ok(script.includes('--context 2'));
  assert.ok(script.includes('--glob "$GLOB"'));
  assert.ok(script.includes('--regexp "$PAT"'));
  assert.ok(script.includes(b64('/remote/project/src')));
});

test('runSearch falls back to grep flags and reports engine grep', async () => {
  const { transport } = scripted([
    { stdout: '__AGY_SEARCH_ENGINE__ grep\n/remote/project/a.ts:1:Hello\n__AGY_SEARCH_RC__ 0\n' },
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.search([
    { type: 'regex', pattern: 'Hello', caseSensitive: false, contextLines: 1 },
  ]);
  const result = results[0];
  assert.equal(result?.engine, 'grep');
  assert.deepEqual(result?.hits, [{ path: '/remote/project/a.ts', line: 1, text: 'Hello' }]);
  const script = transport.scripts[0] ?? '';
  assert.ok(script.includes('grep -r -n -I -i -C 1 -- "$PAT" "$SEARCH_PATH"'));
});

test('runSearch handles glob, files_with_matches and count hits', async () => {
  const { transport } = scripted([
    { stdout: '__AGY_SEARCH_ENGINE__ rg\n/remote/project/a.ts\n__AGY_SEARCH_RC__ 0\n' },
    { stdout: '__AGY_SEARCH_ENGINE__ rg\n/remote/project/b.ts\n__AGY_SEARCH_RC__ 0\n' },
    { stdout: '__AGY_SEARCH_ENGINE__ rg\n/remote/project/c.ts:3\n__AGY_SEARCH_RC__ 0\n' },
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.search([
    { type: 'glob', pattern: '*.ts' },
    { type: 'files_with_matches', pattern: 'needle' },
    { type: 'count', pattern: 'needle' },
  ]);
  assert.deepEqual(results[0]?.hits, [{ path: '/remote/project/a.ts' }]);
  assert.deepEqual(results[1]?.hits, [{ path: '/remote/project/b.ts' }]);
  assert.deepEqual(results[2]?.hits, [{ path: '/remote/project/c.ts', count: 3 }]);
  assert.equal(results[0]?.hits[0]?.line, undefined);
  assert.equal(results[0]?.hits[0]?.text, undefined);
  assert.equal(results[2]?.hits[0]?.count, 3);
  assert.ok((transport.scripts[0] ?? '').includes('rg --files --glob "$PAT"'));
  assert.ok((transport.scripts[1] ?? '').includes('--files-with-matches'));
  assert.ok((transport.scripts[1] ?? '').includes('--fixed-strings'));
  assert.ok((transport.scripts[2] ?? '').includes('--count'));
});

test('runSearch keeps other queries when one query fails and reports its error', async () => {
  const { transport } = scripted([
    { stdout: '__AGY_SEARCH_ENGINE__ rg\n__AGY_SEARCH_RC__ 2\n', stderr: 'regex parse error\n' },
    { stdout: '__AGY_SEARCH_ENGINE__ rg\n' + rgLine('/remote/project/a.ts', 1, 'ok') + '\n__AGY_SEARCH_RC__ 0\n' },
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.search([
    { type: 'regex', pattern: '[' },
    { type: 'text', pattern: 'ok' },
  ]);
  assert.match(results[0]?.error ?? '', /regex parse error/);
  assert.deepEqual(results[0]?.hits, []);
  assert.equal(results[0]?.truncated, false);
  assert.equal(results[1]?.error, undefined);
  assert.equal(results[1]?.hits.length, 1);
});

test('runSearch applies the cumulative maxChars budget and drops trailing hits', async () => {
  const lines = ['__AGY_SEARCH_ENGINE__ rg'];
  for (let i = 0; i < 5; i += 1) lines.push(rgLine('/remote/project/a.ts', i + 1, 'foo'));
  lines.push('__AGY_SEARCH_RC__ 0');
  const { transport } = scripted([
    { stdout: lines.join('\n') + '\n' },
    { stdout: '__AGY_SEARCH_ENGINE__ rg\n' + rgLine('/remote/project/b.ts', 1, 'foo') + '\n__AGY_SEARCH_RC__ 0\n' },
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.search(
    [
      { type: 'text', pattern: 'foo' },
      { type: 'text', pattern: 'foo' },
    ],
    { maxChars: 70 },
  );
  assert.equal(results[0]?.truncated, true);
  assert.ok((results[0]?.hits.length ?? 0) < 5);
  assert.equal(results[1]?.hits.length, 0);
  assert.equal(results[1]?.truncated, true);
  assert.equal(results[1]?.engine, 'rg');
});

test('search script caps remote output with awk limits and reports producer rc on stderr', async () => {
  const { transport } = scripted([
    { stdout: '__AGY_SEARCH_ENGINE__ rg\n', stderr: '__AGY_SEARCH_SRC_RC__ 0\n' },
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.search([
    { type: 'text', pattern: 'needle', contextLines: 3, maxResults: 5 },
  ]);
  assert.equal(results[0]?.error, undefined);
  const script = transport.scripts[0] ?? '';
  const maxLines = 5 * (2 * 3 + 4) + 64;
  assert.ok(script.includes('maxlines=' + String(maxLines)));
  assert.ok(script.includes('maxbytes=4194304'));
  assert.ok(script.includes('"$AWKPROG"'));
  assert.ok(script.includes('__AGY_SEARCH_SRC_RC__ %s'));
  assert.ok(!script.includes('__AGY_SEARCH_RC__'));
  const match = script.match(/AWKPROG="\$\(printf "%s" '([^']*)' \| base64 -d\)"/);
  assert.ok(match !== null, 'AWK program must be base64 embedded');
  const decoded = Buffer.from(match[1] ?? '', 'base64').toString('utf8');
  assert.ok(decoded.includes('__AGY_SEARCH_CUT__ 1'));
  assert.ok(decoded.includes('NR > maxlines'));
  assert.ok(decoded.includes('total + length($0) + 1 > maxbytes'));
  const syntax = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr ?? '');
});

test('runSearch marks truncation from the cut sentinel and reads rc from stderr', async () => {
  const body = [
    '__AGY_SEARCH_ENGINE__ rg',
    rgLine('/remote/project/a.ts', 1, 'foo'),
    '__AGY_SEARCH_CUT__ 1',
    '',
  ].join('\n');
  const { transport } = scripted([
    { stdout: body, stderr: '__AGY_SEARCH_SRC_RC__ 0\n' },
    { stdout: body, stderr: '__AGY_SEARCH_SRC_RC__ 141\n' },
    { stdout: '__AGY_SEARCH_ENGINE__ rg\n', stderr: '__AGY_SEARCH_SRC_RC__ 1\n' },
    { stdout: '__AGY_SEARCH_ENGINE__ rg\n', stderr: '__AGY_SEARCH_SRC_RC__ 2\nbad regex\n' },
  ]);
  const fs = createRemoteFs(makeContext(), transport);
  const results = await fs.search([
    { type: 'text', pattern: 'foo', maxResults: 5 },
    { type: 'text', pattern: 'foo', maxResults: 5 },
    { type: 'text', pattern: 'nomatch', maxResults: 5 },
    { type: 'regex', pattern: '[', maxResults: 5 },
  ]);
  assert.equal(results[0]?.truncated, true);
  assert.equal(results[0]?.hits.length, 1);
  assert.equal(results[0]?.error, undefined);
  assert.equal(results[1]?.truncated, true);
  assert.equal(results[1]?.error, undefined);
  assert.equal(results[2]?.error, undefined);
  assert.deepEqual(results[2]?.hits, []);
  assert.equal(results[2]?.truncated, false);
  assert.match(results[3]?.error ?? '', /bad regex/);
  assert.equal((results[3]?.error ?? '').includes('__AGY_SEARCH_SRC_RC__'), false);
});

test('runSearch validates args and rejects path escapes', async () => {
  const { transport } = scripted([]);
  const fs = createRemoteFs(makeContext(), transport);
  await expectCode(fs.search([{ type: 'text', pattern: 'x', maxResults: 5000 }]), 'INVALID_ARGUMENT');
  await expectCode(fs.search([{ type: 'nope' as never, pattern: 'x' }]), 'INVALID_ARGUMENT');
  await expectCode(fs.search([{ type: 'text', pattern: 'x', path: '../etc' }]), 'PATH_OUTSIDE_ROOT');
  assert.equal(transport.scripts.length, 0);

  const remote = scripted([{ stderr: '__AGY_FS_OUTSIDE_ROOT__\n', exitCode: 127 }]);
  await expectCode(
    createRemoteFs(makeContext(), remote.transport).search([{ type: 'text', pattern: 'x' }]),
    'PATH_OUTSIDE_ROOT',
  );
});
