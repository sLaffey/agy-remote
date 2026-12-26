import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  defaultConfig,
  isHostAllowed,
  listSshConfigHosts,
  loadConfig,
  resolveProject,
  resolveStateDir,
  saveConfig,
} from '../../src/config/index.js';
import { RemoteError } from '../../src/contract.js';
import type { Config } from '../../src/contract.js';
import { makeTempDir, rmDir } from '../helpers/tmp.js';

async function expectRemoteError(
  promise: Promise<unknown>,
  code: string,
  match?: RegExp,
): Promise<void> {
  try {
    await promise;
    assert.fail('expected a RemoteError');
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected RemoteError, got ${String(err)}`);
    assert.equal(err.code, code);
    if (match) assert.match(err.message, match);
  }
}

function expectRemoteErrorSync(fn: () => unknown, code: string, match?: RegExp): void {
  try {
    fn();
    assert.fail('expected a RemoteError');
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected RemoteError, got ${String(err)}`);
    assert.equal(err.code, code);
    if (match) assert.match(err.message, match);
  }
}

test('resolveStateDir defaults to <workspace>/.agents/agy-remote and honours the env override', () => {
  assert.equal(resolveStateDir('/workspace'), path.resolve('/workspace/.agents/agy-remote'));
  assert.equal(
    resolveStateDir('/workspace', { AGY_REMOTE_STATE_DIR: '/tmp/agy-state' }),
    path.resolve('/tmp/agy-state'),
  );
  assert.equal(resolveStateDir('/workspace', { AGY_REMOTE_STATE_DIR: '  ' }), path.resolve('/workspace/.agents/agy-remote'));
});

test('defaultConfig matches the contract defaults', () => {
  const config = defaultConfig();
  assert.deepEqual(config, {
    version: 1,
    hosts: {},
    projects: {},
    maxOutputChars: 8000,
    connectTimeoutSec: 10,
    controlPersistSec: 60,
    remoteStateDir: '~/.cache/agy-remote',
    audit: true,
  });
});

test('loadConfig reports CONFIG_MISSING when there is no config.json', async () => {
  const dir = makeTempDir('cfg-missing');
  try {
    await expectRemoteError(loadConfig(dir), 'CONFIG_MISSING');
  } finally {
    rmDir(dir);
  }
});

test('loadConfig reports CONFIG_INVALID with a field path', async () => {
  const dir = makeTempDir('cfg-invalid');
  try {
    await fs.writeFile(path.join(dir, 'config.json'), '{ not json');
    await expectRemoteError(loadConfig(dir), 'CONFIG_INVALID', /config\.\$/);

    const cases: Array<[unknown, RegExp]> = [
      [{ version: 2 }, /config\.version/],
      [{ version: 1, maxOutputChars: 9001 }, /config\.maxOutputChars/],
      [{ version: 1, maxOutputChars: 0 }, /config\.maxOutputChars/],
      [{ version: 1, maxOutputChars: 8000.5 }, /config\.maxOutputChars/],
      [{ version: 1, hosts: { prod: { host: '' } } }, /config\.hosts\.prod\.host/],
      [{ version: 1, hosts: { prod: { host: 'h', port: 70000 } } }, /config\.hosts\.prod\.port/],
      [{ version: 1, hosts: { prod: { host: 'h', port: 22.5 } } }, /config\.hosts\.prod\.port/],
      [{ version: 1, hosts: { prod: { host: 'h', sshOptions: 'x' } } }, /config\.hosts\.prod\.sshOptions/],
      [{ version: 1, projects: { '/w': { host: 'h', root: 'relative' } } }, /config\.projects\."\/w"\.root/],
      [{ version: 1, projects: { '/w': { host: 'h', root: '/r', jobRunner: 'screen' } } }, /config\.projects\."\/w"\.jobRunner/],
      [{ version: 1, projects: { '/w': { host: 'h', root: '/r', readOnly: 'yes' } } }, /config\.projects\."\/w"\.readOnly/],
      [{ version: 1, connectTimeoutSec: 0 }, /config\.connectTimeoutSec/],
      [{ version: 1, controlPersistSec: -1 }, /config\.controlPersistSec/],
      [{ version: 1, audit: 'yes' }, /config\.audit/],
      [{ version: 1, allowHosts: [''] }, /config\.allowHosts\[0\]/],
      [[], /config\.\$/],
    ];
    for (const [value, match] of cases) {
      await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(value));
      await expectRemoteError(loadConfig(dir), 'CONFIG_INVALID', match);
    }
  } finally {
    rmDir(dir);
  }
});

test('loadConfig fills defaults and accepts the hard maximum output cap', async () => {
  const dir = makeTempDir('cfg-ok');
  try {
    await fs.writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({ version: 1, maxOutputChars: 9000, hosts: { prod: { host: '10.0.0.1', port: 2222, user: 'me' } } }),
    );
    const config = await loadConfig(dir);
    assert.equal(config.maxOutputChars, 9000);
    assert.equal(config.connectTimeoutSec, 10);
    assert.equal(config.controlPersistSec, 60);
    assert.equal(config.remoteStateDir, '~/.cache/agy-remote');
    assert.equal(config.audit, true);
    assert.deepEqual(config.projects, {});
    assert.deepEqual(config.hosts['prod'], { host: '10.0.0.1', port: 2222, user: 'me' });
  } finally {
    rmDir(dir);
  }
});

test('saveConfig round-trips through loadConfig', async () => {
  const dir = makeTempDir('cfg-roundtrip');
  try {
    const config: Config = defaultConfig();
    config.defaultHost = 'prod';
    config.hosts = { prod: { host: '10.0.0.1', port: 2222, user: 'me', sshOptions: ['ProxyJump=bastion'] } };
    config.projects = { '/workspace': { host: 'prod', root: '/srv/app', readOnly: true, shell: 'bash', jobRunner: 'tmux' } };
    config.allowHosts = ['prod'];
    await saveConfig(dir, config);
    const loaded = await loadConfig(dir);
    assert.deepEqual(loaded, config);
  } finally {
    rmDir(dir);
  }
});

test('resolveProject prefers the exact workspace path, then "default", else PROJECT_UNMAPPED', () => {
  const config = defaultConfig();
  config.projects = {
    '/workspace/a': { host: 'a', root: '/srv/a' },
    default: { host: 'd', root: '/srv/d' },
  };
  assert.equal(resolveProject(config, '/workspace/a').root, '/srv/a');
  assert.equal(resolveProject(config, '/workspace/b').root, '/srv/d');

  const bare = defaultConfig();
  expectRemoteErrorSync(() => resolveProject(bare, '/workspace/a'), 'PROJECT_UNMAPPED');
});

test('listSshConfigHosts returns only concrete Host aliases', async () => {
  const dir = makeTempDir('sshcfg');
  try {
    const file = path.join(dir, 'config');
    await fs.writeFile(
      file,
      [
        '# comment',
        'Host prod staging',
        '  HostName 10.0.0.1',
        'Host *.internal wild?host !negated',
        'HostName not-a-host-line',
        'host lower-case-alias',
        'Host prod',
        'Host "quoted alias"',
        '',
      ].join('\n'),
    );
    const hosts = await listSshConfigHosts(file);
    assert.deepEqual(hosts, ['prod', 'staging', 'lower-case-alias']);
  } finally {
    rmDir(dir);
  }
});

test('listSshConfigHosts returns [] for a missing file', async () => {
  assert.deepEqual(await listSshConfigHosts('/nonexistent/ssh/config'), []);
});

test('isHostAllowed unions ssh config aliases with declared hosts and honours allowHosts', () => {
  const config = defaultConfig();
  config.hosts = { prod: { host: '10.0.0.1' }, build: { host: 'build.example' } };
  const sshHosts = ['staging', 'bastion'];

  assert.equal(isHostAllowed('staging', config, sshHosts), true);
  assert.equal(isHostAllowed('prod', config, sshHosts), true);
  assert.equal(isHostAllowed('10.0.0.1', config, sshHosts), true, 'a declared HostRef.host is allowed');
  assert.equal(isHostAllowed('build.example', config, sshHosts), true);
  assert.equal(isHostAllowed('198.51.100.7', config, sshHosts), false, 'bare IP is rejected');
  assert.equal(isHostAllowed('anything', config, sshHosts), false);
  assert.equal(isHostAllowed('', config, sshHosts), false);
  assert.equal(isHostAllowed('pro d', config, sshHosts), false);
  assert.equal(isHostAllowed('*', config, sshHosts), false);
  assert.equal(isHostAllowed('prod*', config, sshHosts), false);

  config.allowHosts = ['prod'];
  assert.equal(isHostAllowed('prod', config, sshHosts), true);
  assert.equal(isHostAllowed('staging', config, sshHosts), false, 'allowHosts narrows the union');
  assert.equal(isHostAllowed('10.0.0.1', config, sshHosts), false, 'intersection uses the requested name');
});

test('loadConfig keeps guard and denyExec, validates their shape and survives a save round-trip', async () => {
  const dir = makeTempDir('cfg-guard');
  try {
    const good = {
      version: 1,
      hosts: {},
      projects: { '/w': { host: 'prod', root: '/srv/app', readOnly: true, denyExec: true } },
      guard: { mode: 'ask', allowAgyFast: true, allowReadPrefixes: ['/opt/docs'] },
      maxOutputChars: 8000,
      connectTimeoutSec: 10,
      controlPersistSec: 60,
      remoteStateDir: '~/.cache/agy-remote',
      audit: true,
    };
    const file = path.join(dir, 'config.json');

    await fs.writeFile(file, JSON.stringify(good), 'utf8');
    const loaded = await loadConfig(dir);
    assert.equal(loaded.projects['/w']?.denyExec, true);
    assert.deepEqual(loaded.guard, {
      mode: 'ask',
      allowAgyFast: true,
      allowReadPrefixes: ['/opt/docs'],
    });

    // remote_connect rewrites the config through saveConfig: the new fields must survive.
    await saveConfig(dir, loaded);
    const again = await loadConfig(dir);
    assert.equal(again.projects['/w']?.denyExec, true);
    assert.deepEqual(again.guard, loaded.guard);

    await fs.writeFile(file, JSON.stringify({ ...good, guard: { mode: 'maybe' } }), 'utf8');
    await expectRemoteError(loadConfig(dir), 'CONFIG_INVALID', /guard\.mode/);

    await fs.writeFile(
      file,
      JSON.stringify({ ...good, guard: { allowReadPrefixes: ['relative/path'] } }),
      'utf8',
    );
    await expectRemoteError(loadConfig(dir), 'CONFIG_INVALID', /allowReadPrefixes/);

    await fs.writeFile(
      file,
      JSON.stringify({
        ...good,
        projects: { '/w': { host: 'prod', root: '/srv/app', denyExec: 'yes' } },
      }),
      'utf8',
    );
    await expectRemoteError(loadConfig(dir), 'CONFIG_INVALID', /denyExec/);
  } finally {
    rmDir(dir);
  }
});

test('guard stays optional and unknown top-level keys remain tolerated', async () => {
  const dir = makeTempDir('cfg-guard-optional');
  try {
    await fs.writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({ version: 1, somethingNewerThanThisPlugin: 1 }),
      'utf8',
    );
    const loaded = await loadConfig(dir);
    assert.equal(loaded.guard, undefined);
    assert.deepEqual(loaded.projects, {});
  } finally {
    rmDir(dir);
  }
});
