import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createAuditLog } from '../../src/audit/index.js';
import { makeTempDir, rmDir } from '../helpers/tmp.js';

test('audit log appends JSON lines and redacts commands defensively', async () => {
  const dir = makeTempDir('audit');
  try {
    const log = createAuditLog(dir, true);
    await log.append({ ts: '2026-12-26T00:00:00.000Z', tool: 'remote_exec', host: 'h', command: 'mysql --password=hunter2 -e "select 1"' });
    await log.append({ ts: '2026-12-26T00:00:01.000Z', tool: 'remote_job_start', host: 'h', jobId: 'j1', exitCode: null, durationMs: 12 });

    const raw = await fs.readFile(path.join(dir, 'audit.jsonl'), 'utf8');
    const lines = raw.trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(lines.length, 2);
    assert.equal(lines[0]?.tool, 'remote_exec');
    assert.equal(lines[0]?.command, 'mysql --password=*** -e "select 1"');
    assert.ok(!raw.includes('hunter2'));
    assert.equal(lines[1]?.jobId, 'j1');
  } finally {
    rmDir(dir);
  }
});

test('audit log serialises concurrent appends and fills a missing timestamp', async () => {
  const dir = makeTempDir('audit-concurrent');
  try {
    const log = createAuditLog(dir, true);
    await Promise.all(
      Array.from({ length: 20 }, (_unused, i) =>
        log.append({ ts: '', tool: `tool-${i}`, host: 'h' }),
      ),
    );
    const raw = await fs.readFile(path.join(dir, 'audit.jsonl'), 'utf8');
    const lines = raw.trimEnd().split('\n');
    assert.equal(lines.length, 20);
    for (const line of lines) {
      const entry = JSON.parse(line) as { ts: string; tool: string };
      assert.match(entry.ts, /^\d{4}-\d{2}-\d{2}T/);
      assert.match(entry.tool, /^tool-\d+$/);
    }
  } finally {
    rmDir(dir);
  }
});

test('audit log writes nothing when disabled', async () => {
  const dir = makeTempDir('audit-off');
  try {
    const log = createAuditLog(dir, false);
    await log.append({ ts: '2026-12-26T00:00:00.000Z', tool: 'remote_exec', host: 'h' });
    await assert.rejects(fs.readFile(path.join(dir, 'audit.jsonl'), 'utf8'));
  } finally {
    rmDir(dir);
  }
});
