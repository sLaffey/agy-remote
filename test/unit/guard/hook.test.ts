import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir, rmDir } from '../../helpers/tmp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HOOK = path.join(REPO_ROOT, 'dist', 'hooks', 'guard.mjs');
const BRAIN_HOME = '/home/guard-tester';

function ensureBuilt(): void {
  if (fs.existsSync(HOOK)) return;
  const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build.mjs')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `build failed: ${res.stderr}`);
}

type HookResult = { status: number | null; stdout: string; stderr: string; json: Record<string, unknown> | null };

function runHook(input: string, extraEnv: NodeJS.ProcessEnv = {}): HookResult {
  ensureBuilt();
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: BRAIN_HOME, ...extraEnv };
  delete env.AGY_REMOTE_STATE_DIR;
  delete env.AGY_REMOTE_GUARD_DEBUG;
  Object.assign(env, extraEnv);
  const res = spawnSync(process.execPath, [HOOK], {
    cwd: REPO_ROOT,
    input,
    encoding: 'utf8',
    timeout: 10000,
    env,
  });
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse((res.stdout ?? '').trim());
    json = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', json };
}

function writeConfig(workspace: string): void {
  const dir = path.join(workspace, '.agents', 'agy-remote');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      version: 1,
      projects: { [workspace]: { host: 'prod', root: '/srv/app' } },
    }),
  );
}

test('guard hook: empty stdin emits {} with exit 0 and no stderr noise', () => {
  const r = runHook('');
  assert.equal(r.status, 0);
  assert.deepEqual(r.json, {});
  assert.equal(r.stderr, '');
});

test('guard hook: bad JSON fails open', () => {
  const r = runHook('{ not json');
  assert.equal(r.status, 0);
  assert.deepEqual(r.json, {});
  assert.equal(r.stderr, '');
});

test('guard hook: oversized stdin fails open', () => {
  const big = `{"hookEventName":"PreToolUse","cwd":"/tmp","toolCall":{"name":"run_command","args":{"CommandLine":"${'x'.repeat(1024 * 1024 + 128)}"}}}`;
  const r = runHook(big);
  assert.equal(r.status, 0);
  assert.deepEqual(r.json, {});
  assert.equal(r.stderr, '');
});

test('guard hook: SessionStart injects the OFF message when unmapped', () => {
  const dir = makeTempDir('hook-off');
  try {
    // Pin the state dir so an ancestor workspace mapping (this repo after an
    // end-to-end run) cannot turn this case into "remote mode ON".
    const r = runHook(JSON.stringify({ hookEventName: 'SessionStart', cwd: dir, conversationId: 'c1' }), {
      AGY_REMOTE_STATE_DIR: path.join(dir, '.agents', 'agy-remote'),
    });
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
    const steps = r.json?.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }> | undefined;
    const msg = steps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(msg.includes('AGY_REMOTE_SESSION_OFF'));
    assert.ok(msg.length <= 1200);
  } finally {
    rmDir(dir);
  }
});

test('guard hook: SessionStart injects the ON message when mapped', () => {
  const dir = makeTempDir('hook-on');
  try {
    writeConfig(dir);
    const r = runHook(JSON.stringify({ hookEventName: 'SessionStart', cwd: dir }));
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
    const steps = r.json?.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }> | undefined;
    const msg = steps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(msg.includes('AGY_REMOTE_SESSION_OK'));
    assert.ok(msg.includes('prod:/srv/app'));
  } finally {
    rmDir(dir);
  }
});

test('guard hook: PreToolUse denies run_command with replacement tool names', () => {
  const dir = makeTempDir('hook-deny');
  try {
    writeConfig(dir);
    const input = {
      hookEventName: 'PreToolUse',
      cwd: dir,
      conversationId: 'c1',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'ls', WaitMsBeforeAsync: 5000, toolSummary: 'ls' },
      },
      stepIdx: 1,
    };
    const r = runHook(JSON.stringify(input));
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
    assert.equal(r.json?.decision, 'deny');
    const reason = typeof r.json?.reason === 'string' ? r.json.reason : '';
    assert.ok(reason.includes('mcp_agy-remote_remote_exec'));
    assert.ok(reason.includes('mcp_agy-remote_remote_shell_exec'));
    assert.ok(reason.includes('mcp_agy-remote_remote_job_start'));
    assert.ok(reason.includes('prod:/srv/app'));
    assert.ok(!('overwrite' in (r.json ?? {})));
  } finally {
    rmDir(dir);
  }
});

test('guard hook: PreToolUse allows brain read_file and denies local read_file', () => {
  const dir = makeTempDir('hook-read');
  try {
    writeConfig(dir);
    const brain = `${BRAIN_HOME}/.gemini/antigravity-cli/brain/conv-1/steps/3/output.txt`;
    const allowed = runHook(
      JSON.stringify({
        hookEventName: 'PreToolUse',
        cwd: dir,
        toolCall: { name: 'read_file', args: { Path: brain, StartLine: 1, EndLine: 10 } },
      }),
    );
    assert.equal(allowed.status, 0);
    assert.deepEqual(allowed.json, {});

    const denied = runHook(
      JSON.stringify({
        hookEventName: 'PreToolUse',
        cwd: dir,
        toolCall: { name: 'read_file', args: { Path: '/home/guard-tester/project/a.ts' } },
      }),
    );
    assert.equal(denied.status, 0);
    assert.equal(denied.json?.decision, 'deny');
    assert.ok(String(denied.json?.reason).includes('mcp_agy-remote_remote_read'));
  } finally {
    rmDir(dir);
  }
});

test('guard hook: PreToolUse allows its own remote tools', () => {
  const dir = makeTempDir('hook-self');
  try {
    writeConfig(dir);
    const r = runHook(
      JSON.stringify({
        hookEventName: 'PreToolUse',
        cwd: dir,
        toolCall: { name: 'mcp_agy-remote_remote_exec', args: { command: 'pwd' } },
      }),
    );
    assert.equal(r.status, 0);
    assert.deepEqual(r.json, {});
  } finally {
    rmDir(dir);
  }
});

test('guard hook: unknown events emit {}', () => {
  const dir = makeTempDir('hook-unknown');
  try {
    writeConfig(dir);
    for (const event of ['PreInvocation', 'PostToolUse', 'Stop', 'NotARealEvent']) {
      const r = runHook(
        JSON.stringify({
          hookEventName: event,
          cwd: dir,
          toolCall: { name: 'run_command', args: { CommandLine: 'ls' } },
        }),
      );
      assert.equal(r.status, 0);
      assert.deepEqual(r.json, {});
      assert.equal(r.stderr, '');
    }
  } finally {
    rmDir(dir);
  }
});
