import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RemoteError } from '../../src/contract.js';
import { loadConfig } from '../../src/config/index.js';
import { createRuntime } from '../../src/runtime.js';
import { resolveControlDir } from '../../src/transport/control.js';
import { initIntegration, integrationTest, makeRuntimeFixture, shutdownIntegration } from '../helpers/integration.js';
import { makeTempDir, rmDir } from '../helpers/tmp.js';

before(async () => {
  await initIntegration();
});

after(async () => {
  await shutdownIntegration();
});

integrationTest('status() never throws and reports a missing config', async () => {
  const workspace = makeTempDir('rt-empty');
  try {
    const stateDir = path.join(workspace, '.agents', 'agy-remote');
    const runtime = createRuntime({ workspacePath: workspace, env: { AGY_REMOTE_STATE_DIR: stateDir } });
    await assert.rejects(runtime.resolve(), (err: unknown) => {
      assert.ok(err instanceof RemoteError);
      assert.equal(err.code, 'CONFIG_MISSING');
      return true;
    });
    const status = await runtime.status();
    assert.equal(status.connected, false);
    assert.equal(status.capabilities, null);
    assert.equal(status.mode, 'remote');
    assert.match(status.error ?? '', /CONFIG_MISSING/);
  } finally {
    rmDir(workspace);
  }
});

integrationTest('connect enforces the host allowlist and writes nothing on rejection', async () => {
  const f = await makeRuntimeFixture();
  try {
    const runtime = createRuntime({
      workspacePath: f.workspace,
      env: { AGY_REMOTE_STATE_DIR: f.stateDir },
    });
    await assert.rejects(runtime.connect({ host: '198.51.100.7', root: f.remoteRoot }), (err: unknown) => {
      assert.ok(err instanceof RemoteError);
      assert.equal(err.code, 'HOST_NOT_ALLOWED');
      return true;
    });
    const config = await loadConfig(f.stateDir);
    assert.deepEqual(config.projects, {}, 'a rejected connect must not persist a mapping');
  } finally {
    await f.close();
  }
});

integrationTest('connect verifies the remote root before persisting it', async () => {
  const f = await makeRuntimeFixture();
  try {
    const runtime = createRuntime({
      workspacePath: f.workspace,
      env: { AGY_REMOTE_STATE_DIR: f.stateDir },
    });
    await assert.rejects(
      runtime.connect({ host: f.hostAlias, root: `${f.remoteBase}/no-such-root` }),
      (err: unknown) => {
        assert.ok(err instanceof RemoteError);
        assert.equal(err.code, 'INVALID_ARGUMENT');
        return true;
      },
    );
    const config = await loadConfig(f.stateDir);
    assert.deepEqual(config.projects, {}, 'a bad root must not be written to config.json');

    fs.writeFileSync(path.join(f.remoteBase, 'not-a-dir'), 'x');
    await assert.rejects(
      runtime.connect({ host: f.hostAlias, root: `${f.remoteBase}/not-a-dir` }),
      (err: unknown) => {
        assert.ok(err instanceof RemoteError);
        assert.equal(err.code, 'INVALID_ARGUMENT');
        return true;
      },
    );
  } finally {
    await f.close();
  }
});

integrationTest('connect persists the mapping and the runtime reuses one transport', async () => {
  const f = await makeRuntimeFixture();
  try {
    const runtime = createRuntime({
      workspacePath: f.workspace,
      env: { AGY_REMOTE_STATE_DIR: f.stateDir },
    });

    const ctx = await runtime.connect({ host: f.hostAlias, root: f.remoteRoot, readOnly: true });
    assert.equal(ctx.project.root, f.remoteRoot);
    assert.equal(ctx.readOnly, true);
    assert.equal(ctx.remoteStateDir, f.remoteState);

    const config = await loadConfig(f.stateDir);
    assert.equal(config.projects[f.workspace]?.root, f.remoteRoot);

    const resolved = await runtime.resolve();
    assert.equal(resolved.project.root, f.remoteRoot);

    const status = await runtime.status();
    assert.equal(status.connected, true, status.error);
    assert.equal(status.readOnly, true);
    assert.ok(status.capabilities, 'capabilities must be probed');
    assert.equal(status.capabilities?.user, ctx.host.user);
    assert.equal(status.capabilities?.base64, true);
    assert.ok((status.capabilities?.hostname ?? '').length > 0);

    const first = await runtime.transport();
    const second = await runtime.transport();
    assert.equal(first, second, 'the transport must be reused');
    assert.equal((await runtime.jobs()) === (await runtime.jobs()), true);
    assert.deepEqual(await (await runtime.jobs()).list(), []);
    // tmux is per user and shared with parallel test files: only assert the namespace.
    for (const session of await (await runtime.sessions()).list()) {
      assert.ok(session.name.startsWith('agy-remote-'), `foreign session leaked: ${session.name}`);
    }

    const transport = await runtime.transport();
    const result = await transport.exec('echo runtime-ok');
    assert.equal(result.stdout.trim(), 'runtime-ok');
    const plan = resolveControlDir(f.stateDir);
    assert.ok(plan.dir, `control dir must be usable: ${plan.reason ?? ''}`);
    assert.ok(fs.readdirSync(plan.dir).length >= 1, 'ControlMaster socket expected');

    await runtime.audit.append({
      ts: new Date().toISOString(),
      tool: 'remote_exec',
      host: ctx.host.host,
      command: 'echo runtime-ok --password=hunter2',
    });
    const audit = fs.readFileSync(path.join(f.stateDir, 'audit.jsonl'), 'utf8');
    assert.ok(audit.includes('remote_exec'));
    assert.ok(!audit.includes('hunter2'), 'audit must be redacted');

    assert.equal(runtime.sliceOutput('x'.repeat(100)).truncated, false);
    const sliced = runtime.sliceOutput('x'.repeat(20000));
    assert.equal(sliced.truncated, true);
    assert.equal(sliced.originalChars, 20000);
    assert.ok(sliced.text.length <= 8000, 'the configured cap must apply');

    await transport.close();
  } finally {
    await f.close();
  }
});
