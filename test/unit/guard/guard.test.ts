import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { decide, resolveGuardState, sessionMessage } from '../../../src/guard/index.js';
import type { GuardState } from '../../../src/guard/index.js';
import { makeTempDir, rmDir } from '../../helpers/tmp.js';

const HOST_HOME = '/home/tester';
const BRAIN = `${HOST_HOME}/.gemini/antigravity-cli/brain/`;

function writeConfig(workspace: string, config: unknown): void {
  const dir = path.join(workspace, '.agents', 'agy-remote');
  fs.mkdirSync(dir, { recursive: true });
  const body = typeof config === 'string' ? config : JSON.stringify(config);
  fs.writeFileSync(path.join(dir, 'config.json'), body);
}

function state(overrides: Partial<GuardState> = {}): GuardState {
  return {
    remote: true,
    host: 'prod',
    root: '/srv/app',
    readOnly: false,
    mode: 'deny',
    allowAgyFast: false,
    allowReadPrefixes: [],
    brainPrefix: BRAIN,
    ...overrides,
  };
}

const CONTEXT = 'remote mode is ON for this workspace (prod:/srv/app)';

/* ---------------------------------------------------------- resolveGuardState */

test('resolveGuardState: no config means remote mode is off with defaults', () => {
  const dir = makeTempDir('guard-none');
  try {
    // Pin the state dir: temp dirs live inside this repo, and an ancestor
    // workspace may legitimately carry a real mapping (e.g. after an
    // end-to-end run), which must not leak into this "no config" case.
    const st = resolveGuardState({
      cwd: dir,
      env: { HOME: HOST_HOME, AGY_REMOTE_STATE_DIR: path.join(dir, '.agents', 'agy-remote') },
    });
    assert.deepEqual(st, {
      remote: false,
      host: '',
      root: '',
      readOnly: false,
      mode: 'deny',
      allowAgyFast: false,
      allowReadPrefixes: [],
      brainPrefix: BRAIN,
    });
  } finally {
    rmDir(dir);
  }
});

test('resolveGuardState: exact project mapping and guard settings', () => {
  const dir = makeTempDir('guard-exact');
  try {
    writeConfig(dir, {
      version: 1,
      projects: { [dir]: { host: 'prod', root: '/srv/app', readOnly: true } },
      guard: { mode: 'ask', allowAgyFast: true, allowReadPrefixes: ['/tmp/allow', 'relative/path', ''] },
    });
    const st = resolveGuardState({ cwd: dir, env: { HOME: HOST_HOME } });
    assert.equal(st.remote, true);
    assert.equal(st.host, 'prod');
    assert.equal(st.root, '/srv/app');
    assert.equal(st.readOnly, true);
    assert.equal(st.mode, 'ask');
    assert.equal(st.allowAgyFast, true);
    assert.deepEqual(st.allowReadPrefixes, ['/tmp/allow']);
    assert.equal(st.brainPrefix, BRAIN);
  } finally {
    rmDir(dir);
  }
});

test('resolveGuardState: ancestor mapping matches a nested cwd, exact beats ancestor/default', () => {
  const dir = makeTempDir('guard-ancestor');
  try {
    writeConfig(dir, {
      version: 1,
      projects: {
        [dir]: { host: 'exact', root: '/srv/exact' },
        default: { host: 'default', root: '/srv/default' },
      },
    });
    const nested = path.join(dir, 'a', 'b');
    fs.mkdirSync(nested, { recursive: true });
    const st = resolveGuardState({ cwd: nested, env: { HOME: HOST_HOME } });
    assert.equal(st.remote, true);
    assert.equal(st.host, 'exact');
    assert.equal(st.root, '/srv/exact');
    assert.equal(st.readOnly, false);

    const exact = resolveGuardState({ cwd: dir, env: { HOME: HOST_HOME } });
    assert.equal(exact.host, 'exact');
  } finally {
    rmDir(dir);
  }
});

test('resolveGuardState: default mapping applies when no exact/ancestor key matches', () => {
  const dir = makeTempDir('guard-default');
  try {
    writeConfig(dir, {
      version: 1,
      projects: { '/some/other/workspace': { host: 'x', root: '/x' }, default: { host: 'dflt', root: '/srv/d' } },
    });
    const st = resolveGuardState({ cwd: dir, env: { HOME: HOST_HOME } });
    assert.equal(st.remote, true);
    assert.equal(st.host, 'dflt');
    assert.equal(st.root, '/srv/d');
  } finally {
    rmDir(dir);
  }
});

test('resolveGuardState: default mapping also matches when projects has no exact key (subdir of unmapped tmp)', () => {
  const dir = makeTempDir('guard-default-2');
  try {
    writeConfig(dir, { version: 1, projects: { default: { host: 'd', root: '/d' } } });
    const nested = path.join(dir, 'sub');
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(resolveGuardState({ cwd: nested, env: { HOME: HOST_HOME } }).remote, true);
  } finally {
    rmDir(dir);
  }
});

test('resolveGuardState: bad JSON is treated as unmapped', () => {
  const dir = makeTempDir('guard-badjson');
  try {
    writeConfig(dir, '{ not valid json');
    const st = resolveGuardState({ cwd: dir, env: { HOME: HOST_HOME } });
    assert.equal(st.remote, false);
  } finally {
    rmDir(dir);
  }
});

test('resolveGuardState: config larger than 64 KiB is rejected', () => {
  const dir = makeTempDir('guard-big');
  try {
    const big = {
      version: 1,
      projects: { [dir]: { host: 'prod', root: '/srv/app' } },
      padding: 'x'.repeat(70 * 1024),
    };
    writeConfig(dir, JSON.stringify(big));
    const st = resolveGuardState({ cwd: dir, env: { HOME: HOST_HOME } });
    assert.equal(st.remote, false);
  } finally {
    rmDir(dir);
  }
});

test('resolveGuardState: AGY_REMOTE_STATE_DIR overrides workspace discovery', () => {
  const stateDir = makeTempDir('guard-statedir');
  const workspace = makeTempDir('guard-ws');
  const other = makeTempDir('guard-other');
  try {
    // AGY_REMOTE_STATE_DIR is the state dir itself: <stateDir>/config.json.
    fs.writeFileSync(
      path.join(stateDir, 'config.json'),
      JSON.stringify({ version: 1, projects: { [workspace]: { host: 'prod', root: '/srv/app' } } }),
    );
    const mapped = resolveGuardState({
      cwd: workspace,
      env: { HOME: HOST_HOME, AGY_REMOTE_STATE_DIR: stateDir },
    });
    assert.equal(mapped.remote, true);
    assert.equal(mapped.host, 'prod');

    // With the override pointing at an empty dir the workspace config is ignored.
    const unmapped = resolveGuardState({
      cwd: workspace,
      env: { HOME: HOST_HOME, AGY_REMOTE_STATE_DIR: other },
    });
    assert.equal(unmapped.remote, false);
  } finally {
    rmDir(stateDir);
    rmDir(workspace);
    rmDir(other);
  }
});

test('resolveGuardState: injected readFile is used and errors fail open', () => {
  const virtual = '/virtual/ws';
  const configPath = path.join(virtual, '.agents', 'agy-remote', 'config.json');
  const st = resolveGuardState({
    cwd: virtual,
    env: { HOME: HOST_HOME },
    readFile: (abs) =>
      abs === configPath ? JSON.stringify({ projects: { [virtual]: { host: 'prod', root: '/srv' } } }) : null,
  });
  assert.equal(st.remote, true);
  assert.equal(st.host, 'prod');
  assert.equal(st.root, '/srv');

  const broken = resolveGuardState({
    cwd: virtual,
    env: { HOME: HOST_HOME },
    readFile: () => {
      throw new Error('boom');
    },
  });
  assert.equal(broken.remote, false);
});

test('resolveGuardState: unknown guard.mode falls back to deny', () => {
  const dir = makeTempDir('guard-mode');
  try {
    writeConfig(dir, {
      version: 1,
      projects: { [dir]: { host: 'prod', root: '/srv' } },
      guard: { mode: 'weird' },
    });
    assert.equal(resolveGuardState({ cwd: dir, env: { HOME: HOST_HOME } }).mode, 'deny');
  } finally {
    rmDir(dir);
  }
});

/* -------------------------------------------------------------------- decide */

test('decide: run_command is denied with all replacement tools and context', () => {
  const d = decide(state(), { toolName: 'run_command', toolArgs: { CommandLine: 'ls' } });
  assert.equal(d.kind, 'deny');
  assert.ok(d.kind === 'deny');
  assert.ok(d.reason.includes(CONTEXT));
  assert.ok(d.reason.includes('mcp_agy-remote_remote_exec'));
  assert.ok(d.reason.includes('mcp_agy-remote_remote_shell_exec'));
  assert.ok(d.reason.includes('mcp_agy-remote_remote_job_start'));
});

test('decide: write_file and edit_file are denied with their replacement tool', () => {
  const w = decide(state(), { toolName: 'write_file', toolArgs: { Path: '/x', Content: 'y' } });
  assert.ok(w.kind === 'deny');
  assert.ok(w.reason.includes('mcp_agy-remote_remote_write'));
  assert.ok(w.reason.includes(CONTEXT));

  const e = decide(state(), { toolName: 'edit_file', toolArgs: { Path: '/x' } });
  assert.ok(e.kind === 'deny');
  assert.ok(e.reason.includes('mcp_agy-remote_remote_edit'));
  assert.ok(e.reason.includes(CONTEXT));
});

test('decide: read_file is denied for local paths and allowed under brainPrefix', () => {
  const local = decide(state(), { toolName: 'read_file', toolArgs: { Path: '/home/tester/project/a.ts' } });
  assert.ok(local.kind === 'deny');
  assert.ok(local.reason.includes('mcp_agy-remote_remote_read'));
  assert.ok(local.reason.includes(CONTEXT));

  const missing = decide(state(), { toolName: 'read_file', toolArgs: {} });
  assert.equal(missing.kind, 'deny');

  const brain = decide(state(), {
    toolName: 'read_file',
    toolArgs: { Path: `${BRAIN}conv-1/.system_generated/steps/7/output.txt` },
  });
  assert.equal(brain.kind, 'none');

  const escape = decide(state(), {
    toolName: 'read_file',
    toolArgs: { Path: `${BRAIN}../../../etc/passwd` },
  });
  assert.equal(escape.kind, 'deny');
});

test('decide: read_file honours absolute allowReadPrefixes only', () => {
  const st = state({ allowReadPrefixes: ['/tmp/allowed', '/srv/shared/'] });
  assert.equal(
    decide(st, { toolName: 'read_file', toolArgs: { Path: '/tmp/allowed/report.txt' } }).kind,
    'none',
  );
  assert.equal(decide(st, { toolName: 'read_file', toolArgs: { Path: '/tmp/allowed' } }).kind, 'none');
  assert.equal(
    decide(st, { toolName: 'read_file', toolArgs: { Path: '/srv/shared/x/y' } }).kind,
    'none',
  );
  assert.equal(
    decide(st, { toolName: 'read_file', toolArgs: { Path: '/tmp/allowed2/report.txt' } }).kind,
    'deny',
  );
  assert.equal(
    decide(st, { toolName: 'read_file', toolArgs: { Path: '/tmp/allowed/../secret' } }).kind,
    'deny',
  );
});

test('decide: agy-fast tools are denied unless allowAgyFast is set', () => {
  const d = decide(state(), {
    toolName: 'mcp_agy-fast_fast_batch_search',
    toolArgs: { queries: [] },
  });
  assert.ok(d.kind === 'deny');
  assert.ok(d.reason.includes('mcp_agy-remote_remote_search'));
  assert.ok(d.reason.includes('mcp_agy-remote_remote_read'));
  assert.ok(d.reason.includes('mcp_agy-remote_remote_write'));
  assert.ok(d.reason.includes('mcp_agy-remote_remote_edit'));
  assert.ok(d.reason.includes(CONTEXT));

  const allowed = decide(state({ allowAgyFast: true }), {
    toolName: 'mcp_agy-fast_fast_batch_search',
  });
  assert.equal(allowed.kind, 'none');
});

test('decide: call_mcp_tool is denied only when args serialise with agy-fast', () => {
  const denied = decide(state(), {
    toolName: 'call_mcp_tool',
    toolArgs: { ServerName: 'agy-fast_fast', ToolName: 'batch_search', Arguments: {} },
  });
  assert.ok(denied.kind === 'deny');
  assert.ok(denied.reason.includes('mcp_agy-remote_remote_search'));
  assert.ok(denied.reason.includes(CONTEXT));

  const allowed = decide(state(), {
    toolName: 'call_mcp_tool',
    toolArgs: { ServerName: 'other_server', ToolName: 'ping', Arguments: {} },
  });
  assert.equal(allowed.kind, 'none');

  const noArgs = decide(state(), { toolName: 'call_mcp_tool' });
  assert.equal(noArgs.kind, 'none');
});

test('decide: never blocks mcp_agy-remote_remote_* tools', () => {
  for (const name of [
    'mcp_agy-remote_remote_exec',
    'mcp_agy-remote_remote_shell_exec',
    'mcp_agy-remote_remote_job_start',
    'mcp_agy-remote_remote_read',
    'mcp_agy-remote_remote_write',
    'mcp_agy-remote_remote_edit',
    'mcp_agy-remote_remote_search',
    'mcp_agy-remote_remote_fs',
    'mcp_agy-remote_remote_status',
  ]) {
    assert.equal(decide(state(), { toolName: name, toolArgs: { Path: '/local' } }).kind, 'none');
  }
});

test('decide: other built-in tools are allowed in remote mode', () => {
  for (const name of [
    'manage_task',
    'update_steps',
    'ask_question',
    'search_web',
    'define_subagent',
    'invoke_subagent',
    'manage_subagents',
    'send_message',
    'schedule',
    'run_workflow',
    'swarm',
    'list_resources',
    'read_resource',
    'some_unknown_tool',
  ]) {
    assert.equal(decide(state(), { toolName: name, toolArgs: {} }).kind, 'none');
  }
  assert.equal(decide(state(), {}).kind, 'none');
});

test('decide: mode ask returns ask instead of deny with the same reasons', () => {
  const st = state({ mode: 'ask' });
  const rc = decide(st, { toolName: 'run_command' });
  assert.ok(rc.kind === 'ask');
  assert.ok(rc.reason.includes('mcp_agy-remote_remote_exec'));
  assert.ok(decide(st, { toolName: 'write_file' }).kind === 'ask');
  assert.ok(decide(st, { toolName: 'edit_file' }).kind === 'ask');
  assert.ok(decide(st, { toolName: 'read_file', toolArgs: { Path: '/local/x' } }).kind === 'ask');
  assert.ok(decide(st, { toolName: 'mcp_agy-fast_fast_batch_search' }).kind === 'ask');
  assert.equal(decide(st, { toolName: 'mcp_agy-remote_remote_exec' }).kind, 'none');
});

test('decide: mode off allows everything', () => {
  const st = state({ mode: 'off' });
  for (const name of ['run_command', 'write_file', 'edit_file', 'read_file', 'mcp_agy-fast_fast_batch_search', 'call_mcp_tool']) {
    assert.equal(decide(st, { toolName: name, toolArgs: { ServerName: 'agy-fast_fast', Path: '/local/x' } }).kind, 'none');
  }
});

test('decide: remote false allows everything', () => {
  const st = state({ remote: false });
  for (const name of ['run_command', 'write_file', 'edit_file', 'read_file', 'mcp_agy-fast_fast_batch_search', 'call_mcp_tool']) {
    assert.equal(decide(st, { toolName: name, toolArgs: { ServerName: 'agy-fast_fast', Path: '/local/x' } }).kind, 'none');
  }
});

/* ------------------------------------------------------------ sessionMessage */

test('sessionMessage: ON text carries the OK marker, mapping and tool guidance', () => {
  const msg = sessionMessage(state());
  assert.ok(msg.includes('AGY_REMOTE_SESSION_OK'));
  assert.ok(msg.includes('prod:/srv/app'));
  assert.ok(msg.includes('readOnly=false'));
  assert.ok(msg.includes('mcp_agy-remote_remote_exec'));
  assert.ok(msg.includes('remote_job_start'));
  assert.ok(msg.length <= 1200);

  const ro = sessionMessage(state({ readOnly: true }));
  assert.ok(ro.includes('readOnly=true'));
  assert.ok(ro.length <= 1200);
});

test('sessionMessage: ON text with mode off still says ON and notes the guard is off', () => {
  const msg = sessionMessage(state({ mode: 'off' }));
  assert.ok(msg.includes('AGY_REMOTE_SESSION_OK'));
  assert.match(msg, /guard/i);
  assert.match(msg, /off/i);
  assert.ok(msg.length <= 1200);
});

test('sessionMessage: OFF text carries the OFF marker and stays short', () => {
  const msg = sessionMessage(state({ remote: false, host: '', root: '' }));
  assert.ok(msg.includes('AGY_REMOTE_SESSION_OFF'));
  assert.ok(msg.includes('mcp_agy-remote_remote_connect'));
  assert.ok(msg.length <= 1200);
});
