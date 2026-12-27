import test from 'node:test';
import assert from 'node:assert/strict';
import { RemoteError } from '../../src/contract.js';
import { createTools } from '../../src/tools/index.js';
import { FakeRuntime } from '../fakes/fake-runtime.js';
import { McpTestClient, isErrorResult, resultText } from '../fakes/mcp-client.js';
import type { RpcMessage } from '../fakes/mcp-client.js';

async function withClient(fn: (mcp: McpTestClient, runtime: FakeRuntime) => Promise<void>): Promise<void> {
  const runtime = new FakeRuntime();
  const mcp = new McpTestClient(runtime);
  try {
    await fn(mcp, runtime);
  } finally {
    await mcp.close();
  }
}

function textOf(message: RpcMessage): string {
  return resultText(message);
}

const NEW_TOOLS = ['remote_read', 'remote_write', 'remote_edit', 'remote_search', 'remote_fs'] as const;

/* --------------------------------------------------------------- schemas */

test('the 5 file-layer tool schemas stay within 1280 bytes and reject extra properties', () => {
  const tools = createTools();
  for (const name of NEW_TOOLS) {
    const tool = tools.find((item) => item.name === name);
    assert.ok(tool !== undefined, `missing tool ${name}`);
    const schema = tool.inputSchema;
    assert.equal(schema.additionalProperties, false, name);
    const bytes = Buffer.byteLength(JSON.stringify(schema), 'utf8');
    assert.ok(bytes <= 1280, `${name} schema is ${bytes} bytes`);
    const summary = schema.properties.toolSummary;
    assert.ok(summary !== undefined, `${name} must declare toolSummary`);
    assert.equal(summary.type, 'string', name);
    assert.ok(!(schema.required ?? []).includes('toolSummary'), name);
  }
});

/* ------------------------------------------------------------ remote_read */

test('remote_read forwards paths, ranges and encoding, renders content and never audits', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.fsStub.readResult = [
      { path: 'src/a.ts', bytes: 11, truncated: false, binary: false, encoding: 'utf8', content: 'const a = 1', lines: 1 },
      { path: 'src/dir', bytes: 0, truncated: false, binary: false, encoding: 'utf8', content: '', error: 'is a directory; use remote_fs list' },
    ];
    const response = await mcp.callTool('remote_read', {
      paths: ['src/a.ts', 'src/dir'],
      ranges: [{ startLine: 1, endLine: 5 }, {}],
      maxBytesPerFile: 1024,
      encoding: 'utf8',
    });
    assert.equal(isErrorResult(response), false, textOf(response));
    assert.deepEqual(runtime.fsStub.readCalls, [
      {
        paths: ['src/a.ts', 'src/dir'],
        opts: { encoding: 'utf8', maxBytesPerFile: 1024, ranges: [{ startLine: 1, endLine: 5 }, {}] },
      },
    ]);
    const text = textOf(response);
    assert.match(text, /^remote_read — host=prod files=2/);
    assert.ok(text.includes('--- src/a.ts ---'), text);
    assert.match(text, /--- content ---\nconst a = 1/);
    assert.match(text, /error: is a directory; use remote_fs list/);
    assert.equal(runtime.audit.entries.length, 0);
    assert.ok(runtime.sliceCalls.length > 0);
  });
});

test('remote_read refuses binary by default and returns base64 when requested', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.fsStub.readResult = [
      {
        path: 'img.png',
        bytes: 12,
        truncated: false,
        binary: true,
        encoding: 'utf8',
        content: '',
        error: 'binary file refused (NUL byte or invalid UTF-8)',
      },
    ];
    const refused = await mcp.callTool('remote_read', { paths: ['img.png'] });
    assert.equal(isErrorResult(refused), false);
    const refusedText = textOf(refused);
    assert.match(refusedText, /binary=true encoding=utf8/);
    assert.match(refusedText, /error: binary file refused/);
    assert.match(refusedText, /hint: binary file refused; pass encoding:"base64"/);
    assert.equal(runtime.fsStub.readCalls[0]?.opts?.encoding, 'utf8');

    runtime.fsStub.readResult = [
      {
        path: 'img.png',
        bytes: 12,
        truncated: false,
        binary: true,
        encoding: 'base64',
        content: 'iVBORw0KGgo=',
      },
    ];
    const raw = await mcp.callTool('remote_read', { paths: ['img.png'], encoding: 'base64' });
    assert.equal(isErrorResult(raw), false);
    assert.match(textOf(raw), /--- content \(base64\) ---\niVBORw0KGgo=/);
    assert.equal(runtime.fsStub.readCalls[1]?.opts?.encoding, 'base64');
  });
});

test('remote_read rejects bad ranges and a >5 MB per-file cap with a chunking hint', async () => {
  await withClient(async (mcp, runtime) => {
    const mismatch = await mcp.callTool('remote_read', { paths: ['a', 'b'], ranges: [{ startLine: 1 }] });
    assert.equal(isErrorResult(mismatch), true);
    assert.match(textOf(mismatch), /^\[INVALID_ARGUMENT\] "ranges" must have the same length as "paths"/);
    assert.match(textOf(mismatch), /Hint: Pass one range object per path/);

    const inverted = await mcp.callTool('remote_read', {
      paths: ['a'],
      ranges: [{ startLine: 9, endLine: 2 }],
    });
    assert.equal(isErrorResult(inverted), true);
    assert.match(textOf(inverted), /^\[INVALID_ARGUMENT\] ranges\[0\]: startLine 9 is greater than endLine 2/);

    const tooBig = await mcp.callTool('remote_read', { paths: ['a'], maxBytesPerFile: 5 * 1024 * 1024 + 1 });
    assert.equal(isErrorResult(tooBig), true);
    assert.match(textOf(tooBig), /^\[INVALID_ARGUMENT\].*5 MB/);
    assert.match(textOf(tooBig), /Hint: Read the file in chunks with "ranges"/);
    assert.equal(runtime.fsStub.readCalls.length, 0);
  });
});

test('remote_read truncates oversized content with an omitted-chars footer', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.fsStub.readResult = [
      {
        path: 'big.txt',
        bytes: 20000,
        truncated: false,
        binary: false,
        encoding: 'utf8',
        content: 'A'.repeat(20000),
        lines: 1,
      },
    ];
    const response = await mcp.callTool('remote_read', { paths: ['big.txt'] });
    const text = textOf(response);
    assert.ok(text.length <= 8000, `payload is ${text.length} chars`);
    assert.match(text, /\[truncated\] \d+ of \d+ chars omitted \(payload cap 8000\)/);
    assert.match(text, /Re-call remote_read/);
    assert.ok((runtime.sliceCalls.at(-1)?.maxChars ?? 0) <= 8000);
  });
});

/* ----------------------------------------------------------- fs missing */

test('a runtime without fs() returns [INTERNAL] from every file-layer tool', async () => {
  const calls: Array<[string, Record<string, unknown>]> = [
    ['remote_read', { paths: ['a'] }],
    ['remote_write', { path: 'a', content: 'x' }],
    ['remote_edit', { edits: [{ path: 'a', create: 'x' }] }],
    ['remote_search', { queries: [{ type: 'text', pattern: 'x' }] }],
    ['remote_fs', { ops: [{ op: 'stat', path: 'a' }] }],
  ];
  for (const [name, args] of calls) {
    await withClient(async (mcp, runtime) => {
      runtime.fs = undefined;
      const response = await mcp.callTool(name, args);
      assert.equal(isErrorResult(response), true, name);
      const text = textOf(response);
      assert.match(text, /^\[INTERNAL\] remote file layer is unavailable/, `${name}: ${text}`);
      assert.match(text, /Hint: Use a runtime that provides Runtime\.fs\(\)/);
    });
  }
});

/* -------------------------------------------------------------- readOnly */

test('readOnly refuses remote_write, remote_edit and mutating remote_fs on the surface', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.context.readOnly = true;

    const write = await mcp.callTool('remote_write', { path: 'a.txt', content: 'hello' });
    assert.equal(isErrorResult(write), true);
    assert.match(textOf(write), /^\[READ_ONLY\] remote is read-only; remote_write is refused/);
    assert.equal(runtime.fsStub.writeCalls.length, 0);

    const edit = await mcp.callTool('remote_edit', { edits: [{ path: 'b.txt', create: 'x' }] });
    assert.equal(isErrorResult(edit), true);
    assert.match(textOf(edit), /^\[READ_ONLY\] remote is read-only; remote_edit is refused/);
    assert.equal(runtime.fsStub.editCalls.length, 0);

    // Read-only fs ops stay allowed and are not audited.
    const readFs = await mcp.callTool('remote_fs', {
      ops: [
        { op: 'stat', path: 'a.txt' },
        { op: 'list', path: '.' },
        { op: 'exists', path: 'a.txt' },
      ],
    });
    assert.equal(isErrorResult(readFs), false, textOf(readFs));
    assert.equal(runtime.fsStub.fsCalls.length, 1);
    assert.equal(runtime.audit.entries.length, 2);

    const mkdir = await mcp.callTool('remote_fs', { ops: [{ op: 'mkdir', path: 'newdir' }] });
    assert.equal(isErrorResult(mkdir), true);
    assert.match(textOf(mkdir), /^\[READ_ONLY\] remote is read-only; remote_fs mkdir\/mv\/rm is refused/);
    assert.equal(runtime.fsStub.fsCalls.length, 1);

    assert.deepEqual(
      runtime.audit.entries.map((entry) => entry.tool),
      ['remote_write', 'remote_edit', 'remote_fs'],
    );
    assert.equal(runtime.audit.entries[0]?.path, 'a.txt');
    assert.equal(runtime.audit.entries[0]?.bytes, 5);
    assert.match(String(runtime.audit.entries[0]?.error), /READ_ONLY/);
    assert.equal(runtime.audit.entries[2]?.path, 'newdir');
    assert.match(String(runtime.audit.entries[2]?.error), /READ_ONLY/);
  });
});

test('a core READ_ONLY error is passed through unchanged', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.fsStub.failures.set('write', new RemoteError('READ_ONLY', 'core refused write', 'core hint'));
    const response = await mcp.callTool('remote_write', { path: 'a.txt', content: 'x' });
    assert.equal(isErrorResult(response), true);
    assert.equal(textOf(response), '[READ_ONLY] core refused write\nHint: core hint');
    assert.equal(runtime.audit.entries.length, 1);
  });
});

test('remote_connect forwards denyExec to runtime.connect', async () => {
  await withClient(async (mcp, runtime) => {
    const response = await mcp.callTool('remote_connect', { denyExec: true });
    assert.equal(isErrorResult(response), false, textOf(response));
    assert.deepEqual(runtime.connectCalls, [{ denyExec: true }]);
  });
});

/* -------------------------------------------------------------- denyExec */

test('denyExec blocks remote_exec, remote_shell_exec and remote_job_start when readOnly', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.context.readOnly = true;
    runtime.context.project.denyExec = true;

    const exec = await mcp.callTool('remote_exec', { command: 'id' });
    assert.equal(isErrorResult(exec), true);
    assert.match(textOf(exec), /^\[READ_ONLY\] command execution is refused/);
    assert.match(textOf(exec), /Hint: Re-run remote_connect/);

    const shell = await mcp.callTool('remote_shell_exec', { command: 'id' });
    assert.equal(isErrorResult(shell), true);
    assert.match(textOf(shell), /^\[READ_ONLY\]/);

    const job = await mcp.callTool('remote_job_start', { command: 'sleep 1' });
    assert.equal(isErrorResult(job), true);
    assert.match(textOf(job), /^\[READ_ONLY\]/);

    assert.equal(runtime.transportStub.execCalls.length, 0);
    assert.equal(runtime.transportStub.shellStub.runCalls.length, 0);
    assert.equal(runtime.jobsStub.startCalls.length, 0);
    assert.deepEqual(
      runtime.audit.entries.map((entry) => entry.tool),
      ['remote_exec', 'remote_shell_exec', 'remote_job_start'],
    );
    for (const entry of runtime.audit.entries) assert.match(String(entry.error), /READ_ONLY/);
  });
});

test('denyExec only applies when the project is also readOnly', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.context.readOnly = false;
    runtime.context.project.denyExec = true;
    const allowed = await mcp.callTool('remote_exec', { command: 'true' });
    assert.equal(isErrorResult(allowed), false, textOf(allowed));
    assert.equal(runtime.transportStub.execCalls.length, 1);

    runtime.context.readOnly = true;
    runtime.context.project.denyExec = undefined;
    const readOnlyExec = await mcp.callTool('remote_exec', { command: 'true' });
    assert.equal(isErrorResult(readOnlyExec), false, textOf(readOnlyExec));
    assert.equal(runtime.transportStub.execCalls.length, 2);
  });
});

/* ------------------------------------------------------------ remote_write */

test('remote_write forwards options, reports the result and audits path + bytes', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.fsStub.writeResult = {
      path: 'src/a.ts',
      bytes: 3,
      created: false,
      backupPath: '/srv/app/src/a.ts.agy-remote-bak-20261226T000000Z',
      mode: '640',
    };
    const response = await mcp.callTool('remote_write', {
      path: 'src/a.ts',
      content: 'hi\n',
      overwrite: true,
      backup: true,
      mode: '640',
    });
    assert.equal(isErrorResult(response), false, textOf(response));
    assert.deepEqual(runtime.fsStub.writeCalls, [
      { path: 'src/a.ts', content: 'hi\n', opts: { overwrite: true, backup: true, mode: '640' } },
    ]);
    const text = textOf(response);
    assert.match(text, /^remote_write — host=prod/);
    assert.match(text, /bytes: 3/);
    assert.match(text, /created: false/);
    assert.match(text, /mode: 640/);
    assert.match(text, /backupPath: \/srv\/app\/src\/a\.ts\.agy-remote-bak-/);

    assert.equal(runtime.audit.entries.length, 1);
    const entry = runtime.audit.entries[0]!;
    assert.equal(entry.tool, 'remote_write');
    assert.equal(entry.path, 'src/a.ts');
    assert.equal(entry.bytes, 3);
    assert.equal(entry.host, 'prod');
  });
});

test('remote_write rejects a bad mode and content over 5 MB, but allows empty content', async () => {
  await withClient(async (mcp, runtime) => {
    const badMode = await mcp.callTool('remote_write', { path: 'a', content: 'x', mode: '9999' });
    assert.equal(isErrorResult(badMode), true);
    assert.match(textOf(badMode), /^\[INVALID_ARGUMENT\] "mode" must be a 3-4 digit octal string/);

    const tooBig = await mcp.callTool('remote_write', {
      path: 'big.txt',
      content: 'x'.repeat(5 * 1024 * 1024 + 1),
    });
    assert.equal(isErrorResult(tooBig), true);
    assert.match(textOf(tooBig), /^\[INVALID_ARGUMENT\] content is .* the 5 MB per-file limit/);
    assert.match(textOf(tooBig), /Hint: Write the file in chunks/);
    assert.equal(runtime.fsStub.writeCalls.length, 0);

    const empty = await mcp.callTool('remote_write', { path: 'empty.txt', content: '' });
    assert.equal(isErrorResult(empty), false, textOf(empty));
    assert.equal(runtime.fsStub.writeCalls[0]?.content, '');
  });
});

/* ------------------------------------------------------------- remote_edit */

test('remote_edit dryRun reports "未落盘", forwards options, diffs in order and is audited', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.fsStub.editResult = {
      files: [
        {
          path: 'a.ts',
          applied: 1,
          created: false,
          diff: '--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new\n',
          bytesBefore: 4,
          bytesAfter: 4,
        },
        {
          path: 'b.ts',
          applied: 0,
          created: true,
          diff: '--- /dev/null\n+++ b.ts\n@@ -0,0 +1 @@\n+hi\n',
          bytesBefore: 0,
          bytesAfter: 3,
        },
      ],
      committed: false,
      rolledBack: false,
    };
    const response = await mcp.callTool('remote_edit', {
      edits: [
        { path: 'a.ts', hunks: [{ target: 'old', replacement: 'new' }] },
        { path: 'b.ts', create: 'hi\n' },
      ],
      dryRun: true,
    });
    assert.equal(isErrorResult(response), false, textOf(response));
    assert.deepEqual(runtime.fsStub.editCalls[0]?.opts, { dryRun: true });
    const text = textOf(response);
    assert.match(text, /dryRun: true — no files were written \(未落盘\)/);
    assert.match(text, /committed: false/);
    assert.match(text, /rolledBack: false/);
    const indexA = text.indexOf('--- file 1/2: a.ts ---');
    const indexB = text.indexOf('--- file 2/2: b.ts ---');
    assert.ok(indexA >= 0 && indexB > indexA, 'diffs must follow the edit order');
    assert.match(text, /\+new/);
    assert.match(text, /\+hi/);

    assert.equal(runtime.audit.entries.length, 1);
    const entry = runtime.audit.entries[0]!;
    assert.equal(entry.tool, 'remote_edit');
    assert.equal(entry.path, 'a.ts, b.ts');
    assert.equal(entry.bytes, 7);
  });
});

test('remote_edit shows rolledBack, committed and per-file errors under bestEffort', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.fsStub.editResult = {
      files: [
        {
          path: 'a.ts',
          applied: 0,
          created: false,
          diff: '',
          bytesBefore: 5,
          bytesAfter: 5,
          error: 'target not found in a.ts',
        },
        {
          path: 'b.ts',
          applied: 1,
          created: false,
          diff: '--- b.ts\n+++ b.ts\n',
          bytesBefore: 1,
          bytesAfter: 2,
          error: 'disk full while committing b.ts',
        },
      ],
      committed: false,
      rolledBack: true,
      verify: { command: 'npm test', exitCode: 1, output: '1 failing test', timedOut: false },
    };
    const response = await mcp.callTool('remote_edit', {
      edits: [
        { path: 'a.ts', hunks: [{ target: 'x', replacement: 'y' }] },
        { path: 'b.ts', hunks: [{ target: 'p', replacement: 'q' }] },
      ],
      bestEffort: true,
      verify: 'npm test',
      verifyTimeoutSec: 30,
    });
    assert.equal(isErrorResult(response), false, textOf(response));
    assert.deepEqual(runtime.fsStub.editCalls[0]?.opts, {
      bestEffort: true,
      verify: 'npm test',
      verifyTimeoutSec: 30,
    });
    const text = textOf(response);
    assert.match(text, /dryRun: false/);
    assert.match(text, /committed: false/);
    assert.match(text, /rolledBack: true/);
    assert.match(text, /errors: 2/);
    assert.match(text, /error: target not found in a\.ts/);
    assert.match(text, /error: disk full while committing b\.ts/);
    assert.match(text, /--- verify ---/);
    assert.match(text, /command: npm test/);
    assert.match(text, /exit code: 1/);
    assert.match(text, /1 failing test/);
  });
});

test('remote_edit limits each file diff and states how many chars were omitted', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.fsStub.editResult = {
      files: [
        {
          path: 'huge.ts',
          applied: 1,
          created: false,
          diff: 'D'.repeat(30000),
          bytesBefore: 10,
          bytesAfter: 10,
        },
      ],
      committed: true,
      rolledBack: false,
    };
    const response = await mcp.callTool('remote_edit', {
      edits: [{ path: 'huge.ts', hunks: [{ target: 'a', replacement: 'b' }] }],
    });
    const text = textOf(response);
    assert.ok(text.length <= 8000, `payload is ${text.length} chars`);
    assert.match(text, /\[diff truncated\] \d+ of 30000 chars omitted \(per-file diff limit 8000 chars\)/);
    assert.match(text, /\[truncated\] \d+ of \d+ chars omitted \(payload cap 8000\)/);
  });
});

test('remote_edit rejects create together with hunks before touching the fs layer', async () => {
  await withClient(async (mcp, runtime) => {
    const both = await mcp.callTool('remote_edit', {
      edits: [{ path: 'a.ts', create: 'x', hunks: [{ target: 'a', replacement: 'b' }] }],
    });
    assert.equal(isErrorResult(both), true);
    assert.match(textOf(both), /^\[INVALID_ARGUMENT\] edits\[0\]: "create" and "hunks" are mutually exclusive/);

    const neither = await mcp.callTool('remote_edit', { edits: [{ path: 'a.ts' }] });
    assert.equal(isErrorResult(neither), true);
    assert.match(textOf(neither), /^\[INVALID_ARGUMENT\] edits\[0\]: provide either "create" or "hunks"/);
    assert.equal(runtime.fsStub.editCalls.length, 0);
    assert.equal(runtime.audit.entries.length, 0);
  });
});

/* ----------------------------------------------------------- remote_search */

test('remote_search forwards queries, renders hits/errors and never audits', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.fsStub.searchResult = [
      {
        query: { type: 'text', pattern: 'foo', path: 'src', glob: '*.ts', caseSensitive: true, contextLines: 1 },
        hits: [{ path: 'src/a.ts', line: 3, text: 'const foo = 1' }],
        truncated: true,
        engine: 'rg',
      },
      {
        query: { type: 'count', pattern: 'bar' },
        hits: [{ path: 'src/b.ts', count: 2 }],
        truncated: false,
        engine: 'grep',
      },
      {
        query: { type: 'regex', pattern: '[' },
        hits: [],
        truncated: false,
        engine: 'rg',
        error: 'invalid regex',
      },
    ];
    const response = await mcp.callTool('remote_search', {
      queries: [
        { type: 'text', pattern: 'foo', path: 'src', glob: '*.ts', caseSensitive: true, contextLines: 1 },
        { type: 'count', pattern: 'bar' },
        { type: 'regex', pattern: '[' },
      ],
      maxChars: 3000,
    });
    assert.equal(isErrorResult(response), false, textOf(response));
    assert.deepEqual(runtime.fsStub.searchCalls, [
      {
        queries: [
          { type: 'text', pattern: 'foo', path: 'src', glob: '*.ts', caseSensitive: true, contextLines: 1 },
          { type: 'count', pattern: 'bar' },
          { type: 'regex', pattern: '[' },
        ],
        opts: { maxChars: 3000 },
      },
    ]);
    const text = textOf(response);
    assert.match(text, /^remote_search — host=prod queries=3/);
    assert.match(text, /engine=rg hits=1 truncated=true/);
    assert.match(text, /src\/a\.ts:3: const foo = 1/);
    assert.match(text, /src\/b\.ts: 2/);
    assert.match(text, /engine=grep hits=1 truncated=false/);
    assert.match(text, /error: invalid regex/);
    assert.match(text, /note: hits truncated by maxResults/);
    assert.equal(runtime.audit.entries.length, 0);
  });
});

test('remote_search truncates the reply with a footer and validates query arguments', async () => {
  await withClient(async (mcp, runtime) => {
    const hits = Array.from({ length: 500 }, (_, index) => ({
      path: `src/file${index}.ts`,
      line: index + 1,
      text: 'x'.repeat(50),
    }));
    runtime.fsStub.searchResult = [
      { query: { type: 'text', pattern: 'x' }, hits, truncated: false, engine: 'rg' },
    ];
    const response = await mcp.callTool('remote_search', {
      queries: [{ type: 'text', pattern: 'x' }],
      maxChars: 500,
    });
    const text = textOf(response);
    assert.ok(text.length <= 500, `payload is ${text.length} chars`);
    assert.match(text, /\[truncated\] \d+ of \d+ chars omitted \(payload cap 500\)/);
    assert.match(text, /Re-call remote_search/);
    assert.equal(runtime.fsStub.searchCalls[0]?.opts?.maxChars, 500);

    const badMax = await mcp.callTool('remote_search', {
      queries: [{ type: 'text', pattern: 'x', maxResults: 5000 }],
    });
    assert.equal(isErrorResult(badMax), true);
    assert.match(textOf(badMax), /^\[INVALID_ARGUMENT\] "maxResults" must be <= 1000/);

    const missingType = await mcp.callTool('remote_search', { queries: [{ pattern: 'x' }] });
    assert.equal(isErrorResult(missingType), true);
    assert.match(textOf(missingType), /^\[INVALID_ARGUMENT\] "type" must be one of/);
  });
});

/* --------------------------------------------------------------- remote_fs */

test('remote_fs read-only ops are not audited and render stat/list/exists details', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.fsStub.fsResult = [
      {
        op: 'stat',
        path: 'a.txt',
        ok: true,
        stat: { path: '/srv/app/a.txt', name: 'a.txt', type: 'file', bytes: 12, mode: '644', mtime: '2026-12-26T00:00:00Z' },
      },
      {
        op: 'list',
        path: 'src',
        ok: true,
        entries: [
          { name: 'a.ts', type: 'file', bytes: 4, mode: '644' },
          { name: 'sub', type: 'dir' },
        ],
      },
      { op: 'exists', path: 'missing', ok: false, detail: 'not found' },
    ];
    const response = await mcp.callTool('remote_fs', {
      ops: [
        { op: 'stat', path: 'a.txt' },
        { op: 'list', path: 'src' },
        { op: 'exists', path: 'missing' },
      ],
    });
    assert.equal(isErrorResult(response), false, textOf(response));
    assert.deepEqual(runtime.fsStub.fsCalls[0]?.ops, [
      { op: 'stat', path: 'a.txt' },
      { op: 'list', path: 'src' },
      { op: 'exists', path: 'missing' },
    ]);
    const text = textOf(response);
    assert.match(text, /^remote_fs — host=prod ops=3/);
    assert.match(text, /stat: path=\/srv\/app\/a\.txt name=a\.txt type=file bytes=12 mode=644/);
    assert.match(text, /entries \(2\):/);
    assert.match(text, /a\.ts  file  4b  mode=644/);
    assert.match(text, /sub  dir/);
    assert.match(text, /ok: false\ndetail: not found/);
    assert.equal(runtime.audit.entries.length, 0);
  });
});

test('remote_fs audits the batch only when it contains mkdir/mv/rm and carries path + bytes', async () => {
  await withClient(async (mcp, runtime) => {
    const response = await mcp.callTool('remote_fs', {
      ops: [
        { op: 'mkdir', path: 'newdir', recursive: true },
        { op: 'mv', path: 'a.txt', to: 'newdir/a.txt' },
        { op: 'rm', path: 'old.txt', recursive: true },
      ],
    });
    assert.equal(isErrorResult(response), false, textOf(response));
    assert.deepEqual(runtime.fsStub.fsCalls[0]?.ops, [
      { op: 'mkdir', path: 'newdir', recursive: true },
      { op: 'mv', path: 'a.txt', to: 'newdir/a.txt' },
      { op: 'rm', path: 'old.txt', recursive: true },
    ]);
    assert.equal(runtime.audit.entries.length, 1);
    const entry = runtime.audit.entries[0]!;
    assert.equal(entry.tool, 'remote_fs');
    assert.equal(entry.path, 'newdir, a.txt, old.txt');
    assert.equal(entry.bytes, 0);

    const badMv = await mcp.callTool('remote_fs', { ops: [{ op: 'mv', path: 'a.txt' }] });
    assert.equal(isErrorResult(badMv), true);
    assert.match(textOf(badMv), /^\[INVALID_ARGUMENT\] ops\[0\]: "to" is required for mv/);

    const badTo = await mcp.callTool('remote_fs', { ops: [{ op: 'stat', path: 'a.txt', to: 'b' }] });
    assert.equal(isErrorResult(badTo), true);
    assert.match(textOf(badTo), /^\[INVALID_ARGUMENT\] ops\[0\]: "to" is only valid for mv/);
  });
});

test('remote_fs list output is sliced and footered when it exceeds the configured cap', async () => {
  await withClient(async (mcp, runtime) => {
    runtime.context.config.maxOutputChars = 600;
    runtime.fsStub.fsResult = [
      {
        op: 'list',
        path: 'huge',
        ok: true,
        entries: Array.from({ length: 200 }, (_, index) => ({
          name: `file-${index}.txt`,
          type: 'file' as const,
          bytes: index,
        })),
      },
    ];
    const response = await mcp.callTool('remote_fs', { ops: [{ op: 'list', path: 'huge' }] });
    const text = textOf(response);
    assert.ok(text.length <= 600, `payload is ${text.length} chars`);
    assert.match(text, /\[truncated\] \d+ of \d+ chars omitted \(payload cap 600\)/);
    assert.equal(runtime.audit.entries.length, 0);
  });
});

/* ---------------------------------------------------------- output budget */

test('every file-layer tool routes its payload through runtime.sliceOutput', async () => {
  await withClient(async (mcp, runtime) => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ['remote_read', { paths: ['a.txt'] }],
      ['remote_write', { path: 'a.txt', content: 'x' }],
      ['remote_edit', { edits: [{ path: 'a.txt', create: 'x' }] }],
      ['remote_search', { queries: [{ type: 'text', pattern: 'x' }] }],
      ['remote_fs', { ops: [{ op: 'stat', path: 'a.txt' }] }],
    ];
    for (const [name, args] of calls) {
      const before = runtime.sliceCalls.length;
      const response = await mcp.callTool(name, args);
      assert.equal(isErrorResult(response), false, `${name} failed: ${textOf(response)}`);
      assert.ok(runtime.sliceCalls.length > before, `${name} did not slice its payload`);
      assert.ok(textOf(response).length <= 9000, `${name} payload too large`);
    }
  });
});
