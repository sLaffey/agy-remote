import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RemoteError } from '../../src/contract.js';
import { createSshTransport } from '../../src/transport/index.js';
import { resolveControlDir } from '../../src/transport/control.js';
import {
  initIntegration,
  integrationTest,
  makeFixture,
  shutdownIntegration,
  waitFor,
} from '../helpers/integration.js';

before(async () => {
  await initIntegration();
});

after(async () => {
  await shutdownIntegration();
});

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    assert.fail(`expected ${code}`);
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected RemoteError, got ${String(err)}`);
    assert.equal(err.code, code);
  }
}

integrationTest('exec returns the exit code and keeps stdout and stderr separate', async () => {
  const f = await makeFixture();
  try {
    const result = await f.transport.exec('echo out; echo err 1>&2; exit 3');
    assert.equal(result.stdout.trim(), 'out');
    assert.equal(result.stderr.trim(), 'err');
    assert.equal(result.exitCode, 3);
    assert.equal(result.timedOut, false);
    assert.equal(result.remoteMayStillRun, false);
    assert.equal((await f.transport.exec('true')).exitCode, 0);
  } finally {
    await f.close();
  }
});

integrationTest('exec honours a cwd inside the root and preserves unicode', async () => {
  const f = await makeFixture();
  try {
    fs.mkdirSync(path.join(f.remoteRoot, 'sub'), { recursive: true });
    const pwd = await f.transport.exec('pwd -P', { cwd: `${f.remoteRoot}/sub` });
    assert.equal(pwd.exitCode, 0);
    assert.ok(pwd.stdout.trim().endsWith('/sub'), `unexpected cwd: ${pwd.stdout}`);

    const unicode = await f.transport.exec("printf '%s' '你好 ✓'");
    assert.equal(unicode.stdout, '你好 ✓');
    assert.equal(unicode.exitCode, 0);
  } finally {
    await f.close();
  }
});

integrationTest('model text stays inert: payloads in cwd and command cannot escape', async () => {
  const f = await makeFixture();
  try {
    const weirdDir = `sub; touch pwned-cwd; $(touch pwned-sub)`;
    fs.mkdirSync(path.join(f.remoteRoot, weirdDir), { recursive: true });
    const pwd = await f.transport.exec('pwd -P', { cwd: `${f.remoteRoot}/${weirdDir}` });
    assert.equal(pwd.exitCode, 0, pwd.stderr);
    assert.ok(pwd.stdout.includes('sub; touch pwned-cwd'), `cwd was not honoured verbatim: ${pwd.stdout}`);
    assert.ok(!fs.existsSync(path.join(f.remoteRoot, 'pwned-cwd')));
    assert.ok(!fs.existsSync(path.join(f.remoteRoot, 'pwned-sub')));

    const breakOut = await f.transport.exec("'; touch pwned-cmd; echo '");
    assert.notEqual(breakOut.exitCode, 0, 'a quoted payload is not a command');
    assert.ok(!fs.existsSync(path.join(f.remoteRoot, 'pwned-cmd')), 'the payload must not run');
  } finally {
    await f.close();
  }
});

integrationTest('a timeout kills the local ssh but the remote command keeps running', async () => {
  const f = await makeFixture();
  try {
    const result = await f.transport.exec('sleep 2; echo late > late.txt', { timeoutSec: 1 });
    assert.equal(result.timedOut, true);
    assert.equal(result.remoteMayStillRun, true);
    assert.equal(result.exitCode, null);

    const appeared = await waitFor(() => fs.existsSync(path.join(f.remoteRoot, 'late.txt')), 20000);
    assert.ok(appeared, 'the remote command must not be killed by a local timeout');
  } finally {
    await f.close();
  }
});

integrationTest('paths outside the root are rejected locally and re-checked remotely', async () => {
  const f = await makeFixture();
  try {
    await expectCode(f.transport.exec('true', { cwd: '/etc' }), 'PATH_OUTSIDE_ROOT');
    await expectCode(f.transport.exec('true', { cwd: '../outside' }), 'PATH_OUTSIDE_ROOT');

    // A symlink inside the root that escapes it is refused by the remote `pwd -P` check.
    fs.symlinkSync('/tmp', path.join(f.remoteRoot, 'escape'));
    await expectCode(f.transport.exec('pwd -P', { cwd: `${f.remoteRoot}/escape` }), 'PATH_OUTSIDE_ROOT');
  } finally {
    await f.close();
  }
});

integrationTest('a project root that is itself a symlink is accepted', async () => {
  const f = await makeFixture();
  try {
    const realRoot = path.join(f.remoteBase, 'realroot');
    const linkRoot = path.join(f.remoteBase, 'rootlink');
    fs.mkdirSync(path.join(realRoot, 'sub'), { recursive: true });
    fs.symlinkSync(realRoot, linkRoot);

    const ctx = { ...f.ctx, project: { ...f.ctx.project, root: linkRoot } };
    const transport = createSshTransport(ctx, { knownHostsFile: f.knownHostsFile });
    try {
      const result = await transport.exec('pwd -P', { cwd: `${linkRoot}/sub` });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.ok(result.stdout.trim().endsWith('/realroot/sub'), `unexpected cwd: ${result.stdout}`);
    } finally {
      await transport.close();
    }
  } finally {
    await f.close();
  }
});

integrationTest('a missing remote cwd or root is INVALID_ARGUMENT, not a bare exit code', async () => {
  const f = await makeFixture();
  try {
    await expectCode(f.transport.exec('true', { cwd: `${f.remoteRoot}/does-not-exist` }), 'INVALID_ARGUMENT');
    fs.writeFileSync(path.join(f.remoteRoot, 'a-file'), 'not a directory');
    await expectCode(f.transport.exec('true', { cwd: `${f.remoteRoot}/a-file` }), 'INVALID_ARGUMENT');
  } finally {
    await f.close();
  }
});

integrationTest('ControlMaster creates a socket in the resolved control directory', async () => {
  const f = await makeFixture();
  try {
    assert.equal((await f.transport.exec('true')).exitCode, 0);
    const plan = resolveControlDir(f.stateDir);
    assert.ok(plan.dir, `control dir must be usable: ${plan.reason ?? ''}`);
    const sockets = fs.readdirSync(plan.dir);
    assert.ok(sockets.length >= 1, 'ControlMaster must create a socket');
  } finally {
    await f.close();
  }
});

integrationTest('a long state dir still connects through the short control directory', async () => {
  const f = await makeFixture({ longStateDir: true });
  try {
    assert.ok(f.stateDir.length > 60, 'the fixture must use a long state dir');
    const result = await f.transport.exec('echo long-path-ok');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'long-path-ok');
    assert.ok(!fs.existsSync(path.join(f.stateDir, 'cm')), 'no control dir may be created in a long state dir');
  } finally {
    await f.close();
  }
});
