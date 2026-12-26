import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSshTransport } from '../../src/transport/index.js';
import { CONTROL_DIR_MAX_LENGTH, CONTROL_PATH_SUFFIX, resolveControlDir } from '../../src/transport/control.js';
import { RemoteError } from '../../src/contract.js';
import type { ResolvedContext } from '../../src/contract.js';
import { makeContext } from '../helpers/context.js';
import { INJECTION_PAYLOADS } from '../helpers/payloads.js';
import { REPO_ROOT, makeTempDir, rmDir } from '../helpers/tmp.js';

const FAKE_SSH = path.join(REPO_ROOT, 'test', 'helpers', 'fake-ssh.mjs');

type RecordEntry = Record<string, unknown>;

function readRecord(file: string): RecordEntry[] {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8').trim();
  if (text === '') return [];
  return text.split('\n').map((line) => JSON.parse(line) as RecordEntry);
}

async function withFakeEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function setup(stateDir: string): { ctx: ResolvedContext; record: string } {
  fs.chmodSync(FAKE_SSH, 0o755);
  const record = path.join(stateDir, 'record.jsonl');
  const ctx = makeContext({
    stateDir,
    host: { host: '127.0.0.1', port: 2222, user: 'me', sshOptions: ['ProxyJump=bastion'] },
  });
  return { ctx, record };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    assert.fail(`expected ${code}`);
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected RemoteError, got ${String(err)}`);
    assert.equal(err.code, code);
  }
}

function argvOf(record: string): string[] {
  const spawnEntry = readRecord(record).find((entry) => entry.kind === 'spawn');
  assert.ok(spawnEntry, 'the fake ssh must have been spawned');
  return spawnEntry.argv as string[];
}

test('exec caps stdout and stderr in memory and reports what was dropped', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-t-'));
  const { ctx, record } = setup(stateDir);
  const transport = createSshTransport(ctx, { sshBinary: FAKE_SSH, streamCapBytes: 100 });
  try {
    await withFakeEnv(
      {
        FAKE_SSH_RECORD: record,
        FAKE_SSH_STDOUT: 'A'.repeat(1000),
        FAKE_SSH_STDERR: 'B'.repeat(1000),
      },
      async () => {
        const result = await transport.exec('true');
        assert.equal(result.exitCode, 0);
        assert.equal(result.truncated, true);
        assert.equal(result.omittedBytes, 1800, '900 bytes dropped from each stream');
        assert.ok(result.stdout.startsWith('A'.repeat(50)), 'the head survives');
        assert.ok(result.stdout.endsWith('A'.repeat(50)), 'the tail survives');
        assert.ok(result.stdout.includes('omitted 900 of 1000 bytes from stdout'));
        assert.ok(result.stderr.includes('omitted 900 of 1000 bytes from stderr'));
      },
    );
  } finally {
    await transport.close();
    rmDir(stateDir);
  }
});

test('exec leaves small output untouched', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-t-'));
  const { ctx, record } = setup(stateDir);
  const transport = createSshTransport(ctx, { sshBinary: FAKE_SSH, streamCapBytes: 100 });
  try {
    await withFakeEnv({ FAKE_SSH_RECORD: record, FAKE_SSH_STDOUT: 'short' }, async () => {
      const result = await transport.exec('true');
      assert.equal(result.stdout, 'short');
      assert.equal(result.truncated, undefined);
      assert.equal(result.omittedBytes, undefined);
    });
  } finally {
    await transport.close();
    rmDir(stateDir);
  }
});

test('a short state dir keeps <stateDir>/cm as the control directory', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-t-'));
  const { ctx, record } = setup(stateDir);
  try {
    const transport = createSshTransport(ctx, { sshBinary: FAKE_SSH, knownHostsFile: '/tmp/known_hosts' });
    await withFakeEnv({ FAKE_SSH_RECORD: record }, async () => {
      const result = await transport.exec('true');
      assert.equal(result.exitCode, 0);
    });

    const argv = argvOf(record);
    assert.equal(argv[0], '-T');
    for (const expected of [
      'BatchMode=yes',
      'ControlMaster=auto',
      'ControlPersist=60s',
      `ControlPath=${path.join(stateDir, 'cm')}/%C`,
      'ServerAliveInterval=15',
      'ServerAliveCountMax=3',
      'ConnectTimeout=10',
      'StrictHostKeyChecking=yes',
      'UserKnownHostsFile=/tmp/known_hosts',
      'ProxyJump=bastion',
    ]) {
      assert.ok(argv.includes(expected), `missing ssh option ${expected}`);
    }
    assert.deepEqual(argv.slice(-3), ['127.0.0.1', 'sh', '-s']);
    assert.deepEqual(argv.slice(argv.indexOf('-p'), argv.indexOf('-p') + 2), ['-p', '2222']);
    assert.deepEqual(argv.slice(argv.indexOf('-l'), argv.indexOf('-l') + 2), ['-l', 'me']);
    assert.ok(argv.every((arg) => !/\s/.test(arg)), 'no argv element may contain whitespace');

    const cmStat = fs.statSync(path.join(stateDir, 'cm'));
    assert.equal(cmStat.mode & 0o777, 0o700, 'the control directory must be 0700');
  } finally {
    rmDir(stateDir);
  }
});

test('a long state dir falls back to a short control directory under os.tmpdir()', async () => {
  const base = makeTempDir('long-state');
  const stateDir = path.join(base, 'x'.repeat(60));
  fs.mkdirSync(stateDir, { recursive: true });
  const { ctx, record } = setup(stateDir);
  try {
    assert.ok(
      path.join(stateDir, 'cm').length + CONTROL_PATH_SUFFIX > CONTROL_DIR_MAX_LENGTH,
      'this fixture must exceed the control path budget',
    );
    const transport = createSshTransport(ctx, { sshBinary: FAKE_SSH });
    await withFakeEnv({ FAKE_SSH_RECORD: record }, async () => {
      assert.equal((await transport.exec('true')).exitCode, 0);
    });

    const argv = argvOf(record);
    assert.ok(argv.includes('ControlMaster=auto'));
    const controlPath = argv.find((arg) => arg.startsWith('ControlPath='));
    assert.ok(controlPath, 'multiplexing must stay enabled');
    assert.ok(!controlPath.includes(stateDir), 'the long state dir must not be used');
    const dir = controlPath.slice('ControlPath='.length).replace(/\/%C$/, '');
    const hash = crypto.createHash('sha256').update(stateDir).digest('hex').slice(0, 12);
    assert.equal(dir, path.join(os.tmpdir(), `agy-remote-${process.getuid?.() ?? 0}-${hash}`));
    assert.ok(dir.length + CONTROL_PATH_SUFFIX <= CONTROL_DIR_MAX_LENGTH, 'the socket path must fit');
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.ok(!fs.existsSync(path.join(stateDir, 'cm')), 'no control dir inside the long state dir');
  } finally {
    rmDir(base);
  }
});

test('an unusable control directory degrades to no ControlMaster instead of failing', async () => {
  const base = makeTempDir('degrade');
  const stateDir = path.join(base, 'y'.repeat(60));
  fs.mkdirSync(stateDir, { recursive: true });
  const { ctx, record } = setup(stateDir);
  const blocker = path.join(base, 'not-a-dir');
  fs.writeFileSync(blocker, 'file');
  const stderrLines: string[] = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  try {
    (process.stderr as { write: unknown }).write = (chunk: unknown): boolean => {
      stderrLines.push(String(chunk));
      return true;
    };
    const transport = createSshTransport(ctx, { sshBinary: FAKE_SSH });
    await withFakeEnv({ FAKE_SSH_RECORD: record, TMPDIR: path.join(blocker, 'nope') }, async () => {
      const result = await transport.exec('true');
      assert.equal(result.exitCode, 0, 'ssh must still work without multiplexing');
    });

    const argv = argvOf(record);
    assert.ok(!argv.some((arg) => arg.startsWith('ControlMaster=')), 'no ControlMaster when degraded');
    assert.ok(!argv.some((arg) => arg.startsWith('ControlPath=')));
    assert.ok(!argv.some((arg) => arg.startsWith('ControlPersist=')));
    assert.ok(argv.includes('BatchMode=yes'));
    assert.ok(stderrLines.some((line) => line.includes('ControlMaster disabled')));
  } finally {
    (process.stderr as { write: unknown }).write = originalWrite;
    rmDir(base);
  }
});

test('resolveControlDir rejects a symlinked control directory and falls back', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-t-'));
  try {
    const real = path.join(stateDir, 'real');
    fs.mkdirSync(real, { mode: 0o700 });
    fs.symlinkSync(real, path.join(stateDir, 'cm'));
    const result = resolveControlDir(stateDir);
    assert.equal(result.degraded, false);
    assert.ok(result.dir && result.dir !== path.join(stateDir, 'cm'), 'a symlink must not be used');
    assert.ok(result.dir.startsWith(os.tmpdir()));

    const degraded = resolveControlDir(path.join(stateDir, 'z'.repeat(60)), { tmpDir: '/dev/null/nope' });
    assert.equal(degraded.degraded, true);
    assert.equal(degraded.dir, null);
  } finally {
    rmDir(stateDir);
  }
});

test('exec sends a base64-only script on stdin and separates stdout from stderr', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-t-'));
  const { ctx, record } = setup(stateDir);
  try {
    const transport = createSshTransport(ctx, { sshBinary: FAKE_SSH });
    const payload = INJECTION_PAYLOADS[2] ?? 'x';
    await withFakeEnv(
      { FAKE_SSH_RECORD: record, FAKE_SSH_STDOUT: 'out', FAKE_SSH_STDERR: 'err', FAKE_SSH_EXIT: '7' },
      async () => {
        const result = await transport.exec(`echo ${payload}`, { cwd: '/remote/project/sub' });
        assert.equal(result.stdout, 'out');
        assert.equal(result.stderr, 'err');
        assert.equal(result.exitCode, 7);
        assert.equal(result.timedOut, false);
        assert.equal(result.remoteMayStillRun, false);
      },
    );

    const stdinEntry = readRecord(record).find((entry) => entry.kind === 'exec-stdin');
    const script = (stdinEntry?.stdin ?? '') as string;
    assert.ok(!script.includes(payload), 'raw payload must not reach the remote script');
    assert.ok(script.includes('__AGY_REMOTE_OUTSIDE_ROOT__'));
    assert.ok(script.includes('__AGY_REMOTE_CWD_MISSING__'));
    assert.ok(script.includes(Buffer.from(`echo ${payload}`, 'utf8').toString('base64')));
  } finally {
    rmDir(stateDir);
  }
});

test('exec timeout kills the local ssh and flags that the remote may still run', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-t-'));
  const { ctx } = setup(stateDir);
  try {
    const transport = createSshTransport(ctx, { sshBinary: FAKE_SSH });
    await withFakeEnv({ FAKE_SSH_HANG: '1' }, async () => {
      const result = await transport.exec('sleep 30', { timeoutSec: 1 });
      assert.equal(result.timedOut, true);
      assert.equal(result.remoteMayStillRun, true);
      assert.equal(result.exitCode, null);
      assert.ok(result.durationMs >= 900);
    });
  } finally {
    rmDir(stateDir);
  }
});

test('ssh exit 255 is classified from stderr', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-t-'));
  const { ctx } = setup(stateDir);
  try {
    const transport = createSshTransport(ctx, { sshBinary: FAKE_SSH });

    await withFakeEnv(
      { FAKE_SSH_EXIT: '255', FAKE_SSH_STDERR: 'me@127.0.0.1: Permission denied (publickey,password).\r\n' },
      async () => {
        await expectCode(transport.exec('true'), 'SSH_AUTH_FAILED');
      },
    );

    await withFakeEnv(
      { FAKE_SSH_EXIT: '255', FAKE_SSH_STDERR: 'ssh: connect to host 127.0.0.1 port 2222: Connection refused\r\n' },
      async () => {
        await expectCode(transport.exec('true'), 'SSH_CONNECT_FAILED');
      },
    );

    await withFakeEnv({ FAKE_SSH_EXIT: '255', FAKE_SSH_STDERR: 'my-program: boom\n' }, async () => {
      const result = await transport.exec('true');
      assert.equal(result.exitCode, 255, "an unrecognised 255 is the command's own exit status");
    });
  } finally {
    rmDir(stateDir);
  }
});

test('exec refuses paths outside the root locally and maps the remote sentinels', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-t-'));
  const { ctx, record } = setup(stateDir);
  try {
    const transport = createSshTransport(ctx, { sshBinary: FAKE_SSH });
    await withFakeEnv({ FAKE_SSH_RECORD: record }, async () => {
      await expectCode(transport.exec('true', { cwd: '/etc' }), 'PATH_OUTSIDE_ROOT');
      await expectCode(transport.exec('true', { cwd: '../outside' }), 'PATH_OUTSIDE_ROOT');
      await expectCode(transport.exec('  '), 'INVALID_ARGUMENT');
      await expectCode(transport.exec('a\u0000b'), 'INVALID_ARGUMENT');
      assert.equal(readRecord(record).length, 0, 'nothing may be sent for a rejected request');

      await withFakeEnv(
        { FAKE_SSH_RECORD: record, FAKE_SSH_EXIT: '127', FAKE_SSH_STDERR: '__AGY_REMOTE_OUTSIDE_ROOT__\n' },
        async () => {
          await expectCode(transport.exec('true'), 'PATH_OUTSIDE_ROOT');
        },
      );

      await withFakeEnv(
        { FAKE_SSH_RECORD: record, FAKE_SSH_EXIT: '126', FAKE_SSH_STDERR: '__AGY_REMOTE_CWD_MISSING__\n' },
        async () => {
          await expectCode(transport.exec('true'), 'INVALID_ARGUMENT');
        },
      );

      await withFakeEnv(
        { FAKE_SSH_RECORD: record, FAKE_SSH_EXIT: '127', FAKE_SSH_STDERR: 'sh: line 1: base64: command not found\n' },
        async () => {
          await expectCode(transport.exec('true'), 'REMOTE_MISSING_TOOL');
        },
      );
    });
  } finally {
    rmDir(stateDir);
  }
});

test('capabilities parses a single probe round trip', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-t-'));
  const { ctx } = setup(stateDir);
  try {
    const transport = createSshTransport(ctx, { sshBinary: FAKE_SSH });
    await withFakeEnv(
      {
        FAKE_SSH_STDOUT: [
          'hostname=box',
          'user=me',
          'shell=/bin/bash',
          'home=/home/me',
          'has_tmux=1',
          'has_rg=0',
          'has_rsync=1',
          'has_base64=1',
          'has_bash=1',
          '',
        ].join('\n'),
      },
      async () => {
        const caps = await transport.capabilities();
        assert.deepEqual(caps, {
          hostname: 'box',
          user: 'me',
          shell: '/bin/bash',
          tmux: true,
          rg: false,
          rsync: true,
          base64: true,
        });
      },
    );
  } finally {
    rmDir(stateDir);
  }
});

test('the persistent shell defaults to bash when present, else sh', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-t-'));
  const { ctx } = setup(stateDir);
  try {
    const withBash = path.join(stateDir, 'bash.jsonl');
    const bashTransport = createSshTransport(ctx, { sshBinary: FAKE_SSH });
    await withFakeEnv({ FAKE_SSH_RECORD: withBash, FAKE_SSH_STDOUT: 'has_bash=1\n' }, async () => {
      const shell = await bashTransport.shell();
      try {
        await shell.run('true');
      } finally {
        await shell.close();
      }
    });
    const bashSpawn = readRecord(withBash).find((entry) => entry.kind === 'spawn' && entry.mode === 'shell');
    assert.equal((bashSpawn?.argv as string[]).at(-1), 'bash');
    await bashTransport.close();

    const withSh = path.join(stateDir, 'sh.jsonl');
    const shTransport = createSshTransport(ctx, { sshBinary: FAKE_SSH });
    await withFakeEnv({ FAKE_SSH_RECORD: withSh, FAKE_SSH_STDOUT: 'has_bash=0\n' }, async () => {
      const shell = await shTransport.shell();
      try {
        await shell.run('true');
      } finally {
        await shell.close();
      }
    });
    const shSpawn = readRecord(withSh).find((entry) => entry.kind === 'spawn' && entry.mode === 'shell');
    assert.equal((shSpawn?.argv as string[]).at(-1), 'sh');
    await shTransport.close();
  } finally {
    rmDir(stateDir);
  }
});
