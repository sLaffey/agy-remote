import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MARKER_PREFIX, RemoteError } from '../../src/contract.js';
import { initIntegration, integrationTest, makeFixture, shutdownIntegration, waitFor } from '../helpers/integration.js';

before(async () => {
  await initIntegration();
});

after(async () => {
  await shutdownIntegration();
});

integrationTest('the persistent shell starts in the project root', async () => {
  const f = await makeFixture();
  const realRoot = fs.realpathSync(f.remoteRoot);
  try {
    const shell = await f.transport.shell();
    try {
      // No cd first: the very first command must already run in the root.
      const pwd = await shell.run('pwd -P');
      assert.equal(pwd.output.trim(), realRoot, 'the shell must not start in $HOME');

      const state = await shell.state();
      assert.equal(state.alive, true);
      assert.equal(state.cwd, realRoot);
      assert.equal(state.respawnCount, 0);
    } finally {
      await shell.close();
    }
  } finally {
    await f.close();
  }
});

integrationTest('a missing project root is reported instead of running in $HOME', async () => {
  const f = await makeFixture();
  const realRoot = fs.realpathSync(f.remoteRoot);
  try {
    fs.rmSync(f.remoteRoot, { recursive: true, force: true });
    const shell = await f.transport.shell();
    try {
      await assert.rejects(
        () => shell.run('pwd -P'),
        (err: unknown) => err instanceof RemoteError && err.code === 'INVALID_ARGUMENT',
      );

      // Once the root exists again, the next call rebuilds and works.
      fs.mkdirSync(f.remoteRoot, { recursive: true });
      const pwd = await shell.run('pwd -P');
      assert.equal(pwd.output.trim(), realRoot);
    } finally {
      await shell.close();
    }
  } finally {
    await f.close();
  }
});

integrationTest('the persistent shell keeps cwd and env between calls', async () => {
  const f = await makeFixture();
  try {
    fs.mkdirSync(path.join(f.remoteRoot, 'sub'), { recursive: true });
    const shell = await f.transport.shell();
    try {
      await shell.run(`cd ${f.remoteRoot}/sub`);
      const pwd = await shell.run('pwd -P');
      assert.ok(pwd.output.trim().endsWith('/sub'), `cwd did not persist: ${pwd.output}`);

      await shell.run('export AGY_M1=bar');
      const env = await shell.run('echo "$AGY_M1"');
      assert.equal(env.output.trim(), 'bar');

      const state = await shell.state();
      assert.equal(state.alive, true);
      assert.ok(state.cwd.endsWith('/sub'), `state().cwd wrong: ${state.cwd}`);
      assert.equal(state.respawnCount, 0);
    } finally {
      await shell.close();
    }
  } finally {
    await f.close();
  }
});

integrationTest('the shell reports exit codes, merges stderr and survives forged markers', async () => {
  const f = await makeFixture();
  try {
    const shell = await f.transport.shell();
    try {
      const failing = await shell.run("sh -c 'exit 7'");
      assert.equal(failing.exitCode, 7);

      // stderr is merged in order; the command's own trailing newline is kept.
      const merged = await shell.run('echo out; echo err 1>&2');
      assert.equal(merged.output, 'out\nerr\n');
      assert.equal(merged.exitCode, 0);

      const forged = `${MARKER_PREFIX}${'c'.repeat(32)}__ 0`;
      const forgedRun = await shell.run(`printf '%s\\n' '${forged}'; echo real-tail`);
      assert.equal(forgedRun.output, `${forged}\nreal-tail\n`);
      assert.equal(forgedRun.exitCode, 0);

      const unicode = await shell.run("printf '%s' '你好 ✓'");
      assert.equal(unicode.output, '你好 ✓');
      assert.equal(unicode.timedOut, false);
    } finally {
      await shell.close();
    }
  } finally {
    await f.close();
  }
});

integrationTest('concurrent shell runs are serialised', async () => {
  const f = await makeFixture();
  try {
    const shell = await f.transport.shell();
    try {
      const [first, second] = await Promise.all([
        shell.run('sleep 1; echo FIRST'),
        shell.run('echo SECOND'),
      ]);
      assert.equal(first.output.trim(), 'FIRST');
      assert.equal(second.output.trim(), 'SECOND');
      assert.equal(first.exitCode, 0);
      assert.equal(second.exitCode, 0);
    } finally {
      await shell.close();
    }
  } finally {
    await f.close();
  }
});

integrationTest('a shell timeout does not kill the remote and forces a respawn', async () => {
  const f = await makeFixture();
  try {
    fs.mkdirSync(path.join(f.remoteRoot, 'sub'), { recursive: true });
    const shell = await f.transport.shell();
    try {
      await shell.run(`cd ${f.remoteRoot}/sub`);
      await shell.run('export AGY_M1=keepme');

      const timedOut = await shell.run('sleep 3; echo late > shell-late.txt', { timeoutSec: 1 });
      assert.equal(timedOut.timedOut, true);
      assert.equal(timedOut.exitCode, null);
      assert.equal(timedOut.shellRespawned, false);
      assert.match(timedOut.note ?? '', /abandoned/);

      const respawned = await shell.run('pwd -P');
      assert.equal(respawned.shellRespawned, true);
      assert.match(respawned.note ?? '', /cwd\/env were lost/);
      assert.ok(!respawned.output.trim().endsWith('/sub'), 'cwd must be lost after a respawn');
      // ...but the project root is re-entered on the fresh channel.
      assert.equal(respawned.output.trim(), fs.realpathSync(f.remoteRoot));
      const env = await shell.run('echo "[$AGY_M1]"');
      assert.equal(env.output.trim(), '[]', 'env must be lost after a respawn');

      const state = await shell.state();
      assert.equal(state.respawnCount, 1);

      const appeared = await waitFor(() => fs.existsSync(path.join(f.remoteRoot, 'sub', 'shell-late.txt')), 20000);
      assert.ok(appeared, 'the remote command must survive the local timeout');
    } finally {
      await shell.close();
    }
  } finally {
    await f.close();
  }
});

integrationTest('the persistent shell works with a long state dir', async () => {
  const f = await makeFixture({ longStateDir: true });
  try {
    const shell = await f.transport.shell();
    try {
      const first = await shell.run('echo long-shell-ok');
      assert.equal(first.output.trim(), 'long-shell-ok');
      const second = await shell.run('pwd -P');
      assert.equal(second.exitCode, 0);
      assert.ok(second.output.trim().length > 0);
    } finally {
      await shell.close();
    }
  } finally {
    await f.close();
  }
});
