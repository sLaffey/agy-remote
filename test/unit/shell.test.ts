import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSshTransport } from '../../src/transport/index.js';
import { MARKER_PREFIX, RemoteError } from '../../src/contract.js';
import type { ResolvedContext } from '../../src/contract.js';
import { buildShellInitCommand } from '../../src/util/script.js';
import { makeContext } from '../helpers/context.js';
import { REPO_ROOT, rmDir } from '../helpers/tmp.js';

const FAKE_SSH = path.join(REPO_ROOT, 'test', 'helpers', 'fake-ssh.mjs');

type RecordEntry = Record<string, unknown>;

function readRecord(file: string): RecordEntry[] {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8').trim();
  if (text === '') return [];
  return text.split('\n').map((line) => JSON.parse(line) as RecordEntry);
}

/**
 * The shell channel is spawned lazily on the first `run()`, and respawned after
 * a timeout, so the fake-ssh environment must stay in place for the whole body.
 */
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

function setup(): { ctx: ResolvedContext; record: string; dir: string; transport: ReturnType<typeof createSshTransport> } {
  fs.chmodSync(FAKE_SSH, 0o755);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shell-'));
  const record = path.join(dir, 'record.jsonl');
  const ctx = makeContext({
    stateDir: dir,
    host: { host: '127.0.0.1' },
    project: { host: '127.0.0.1', root: '/remote/project', shell: 'bash' },
  });
  return { ctx, record, dir, transport: createSshTransport(ctx, { sshBinary: FAKE_SSH }) };
}

function commandsIn(record: string): string[] {
  return readRecord(record)
    .filter((entry) => entry.kind === 'shell-command')
    .map((entry) => String(entry.command));
}

test('shell run returns output and exit code without corrupting the payload', async () => {
  const { record, dir, transport } = setup();
  try {
    await withFakeEnv(
      {
        FAKE_SSH_RECORD: record,
        FAKE_SSH_SHELL_SCRIPT: JSON.stringify([
          { match: 'plain', output: 'hello' },
          { match: 'trailing', output: 'hello\n' },
          { match: 'unicode', output: '你好 ✓' },
          { match: 'failing', output: 'boom', exit: 7 },
        ]),
      },
      async () => {
        const shell = await transport.shell();
        try {
          const plain = await shell.run('echo plain');
          assert.equal(plain.output, 'hello');
          assert.equal(plain.exitCode, 0);
          assert.equal(plain.timedOut, false);
          assert.equal(plain.shellRespawned, false);

          assert.equal((await shell.run('echo trailing')).output, 'hello\n');
          assert.equal((await shell.run('echo unicode')).output, '你好 ✓');
          assert.equal((await shell.run('echo failing')).exitCode, 7);
        } finally {
          await shell.close();
        }
      },
    );
  } finally {
    await transport.close();
    rmDir(dir);
  }
});

test('a forged marker in the output does not end the command', async () => {
  const { record, dir, transport } = setup();
  try {
    const forged = `${MARKER_PREFIX}${'c'.repeat(32)}__ 0\nreal-tail`;
    await withFakeEnv(
      {
        FAKE_SSH_RECORD: record,
        FAKE_SSH_SHELL_SCRIPT: JSON.stringify([{ match: 'forge', output: forged }]),
      },
      async () => {
        const shell = await transport.shell();
        try {
          const result = await shell.run('echo forge');
          assert.equal(result.output, forged);
          assert.equal(result.exitCode, 0);
        } finally {
          await shell.close();
        }
      },
    );
  } finally {
    await transport.close();
    rmDir(dir);
  }
});

test('concurrent shell runs are queued, never interleaved', async () => {
  const { record, dir, transport } = setup();
  try {
    await withFakeEnv(
      {
        FAKE_SSH_RECORD: record,
        FAKE_SSH_SHELL_SCRIPT: JSON.stringify([
          { match: 'slow', output: 'SLOW', delayMs: 250 },
          { match: 'fast', output: 'FAST' },
        ]),
      },
      async () => {
        const shell = await transport.shell();
        try {
          const [slow, fast] = await Promise.all([shell.run('echo slow'), shell.run('echo fast')]);
          assert.equal(slow.output, 'SLOW');
          assert.equal(fast.output, 'FAST');
          const all = commandsIn(record);
          assert.equal(all[0], buildShellInitCommand('/remote/project'), 'init must run first');
          assert.deepEqual(all.slice(1), ['echo slow', 'echo fast']);
        } finally {
          await shell.close();
        }
      },
    );
  } finally {
    await transport.close();
    rmDir(dir);
  }
});

test('a timeout abandons the shell without killing the remote, and the next run respawns', async () => {
  const { record, dir, transport } = setup();
  try {
    await withFakeEnv(
      {
        FAKE_SSH_RECORD: record,
        FAKE_SSH_PWD: '/remote/project',
        FAKE_SSH_SHELL_SCRIPT: JSON.stringify([
          { match: 'sleep', hang: true },
          { match: 'echo after', output: 'after' },
        ]),
      },
      async () => {
        const shell = await transport.shell();
        try {
          const first = await shell.run('sleep 30', { timeoutSec: 0.4 });
          assert.equal(first.timedOut, true);
          assert.equal(first.exitCode, null);
          assert.equal(first.shellRespawned, false);
          assert.match(first.note ?? '', /abandoned/);

          const stateAfterTimeout = await shell.state();
          assert.equal(stateAfterTimeout.alive, false);

          const second = await shell.run('echo after');
          assert.equal(second.timedOut, false);
          assert.equal(second.output, 'after');
          assert.equal(second.shellRespawned, true, 'the respawn must be reported');
          assert.match(second.note ?? '', /cwd\/env were lost/);

          const spawns = readRecord(record).filter((entry) => entry.kind === 'spawn');
          assert.equal(spawns.length, 2, 'the abandoned channel must be replaced by a fresh one');

          const state = await shell.state();
          assert.equal(state.alive, true);
          assert.equal(state.cwd, '/remote/project');
          assert.equal(state.respawnCount, 1);
        } finally {
          await shell.close();
        }
      },
    );
  } finally {
    await transport.close();
    rmDir(dir);
  }
});

test('a late close from the abandoned channel does not break the respawned shell', async () => {
  const { record, dir, transport } = setup();
  try {
    await withFakeEnv(
      {
        FAKE_SSH_RECORD: record,
        FAKE_SSH_SHELL_SCRIPT: JSON.stringify([
          { match: 'sleep', hang: true },
          { match: 'echo one', output: 'one' },
          { match: 'echo two', output: 'two' },
        ]),
      },
      async () => {
        const shell = await transport.shell();
        try {
          await shell.run('sleep 30', { timeoutSec: 0.3 });
          assert.equal((await shell.run('echo one')).output, 'one');
          // Give the killed channel time to emit its close event.
          await new Promise((resolve) => setTimeout(resolve, 300));
          const third = await shell.run('echo two');
          assert.equal(third.output, 'two');
          assert.equal(third.exitCode, 0);
        } finally {
          await shell.close();
        }
      },
    );
  } finally {
    await transport.close();
    rmDir(dir);
  }
});

test('the shell enters the project root before the first command', async () => {
  const { record, dir, transport } = setup();
  const init = buildShellInitCommand('/remote/project');
  try {
    await withFakeEnv(
      {
        FAKE_SSH_RECORD: record,
        FAKE_SSH_PWD: '/remote/project',
        FAKE_SSH_SHELL_SCRIPT: JSON.stringify([{ match: 'echo first', output: 'first' }]),
      },
      async () => {
        const shell = await transport.shell();
        try {
          const first = await shell.run('echo first');
          assert.equal(first.output, 'first');
          assert.deepEqual(commandsIn(record), [init, 'echo first']);

          // Initialisation happens once per channel, not once per command.
          await shell.run('echo second');
          assert.deepEqual(commandsIn(record), [init, 'echo first', 'echo second']);

          const state = await shell.state();
          assert.equal(state.alive, true);
          assert.equal(state.cwd, '/remote/project');
        } finally {
          await shell.close();
        }
      },
    );
  } finally {
    await transport.close();
    rmDir(dir);
  }
});

test('the project root is re-entered after a timeout respawn', async () => {
  const { record, dir, transport } = setup();
  const init = buildShellInitCommand('/remote/project');
  try {
    await withFakeEnv(
      {
        FAKE_SSH_RECORD: record,
        FAKE_SSH_PWD: '/remote/project',
        FAKE_SSH_SHELL_SCRIPT: JSON.stringify([
          { match: 'sleep', hang: true },
          { match: 'echo after', output: 'after' },
        ]),
      },
      async () => {
        const shell = await transport.shell();
        try {
          const timedOut = await shell.run('sleep 30', { timeoutSec: 0.4 });
          assert.equal(timedOut.timedOut, true);

          const second = await shell.run('echo after');
          assert.equal(second.output, 'after');
          assert.equal(second.shellRespawned, true);
          assert.deepEqual(commandsIn(record), [init, 'sleep 30', init, 'echo after']);
        } finally {
          await shell.close();
        }
      },
    );
  } finally {
    await transport.close();
    rmDir(dir);
  }
});

test('a failing initialisation aborts the call and never runs the command', async () => {
  const { record, dir, transport } = setup();
  const init = buildShellInitCommand('/remote/project');
  try {
    await withFakeEnv(
      {
        FAKE_SSH_RECORD: record,
        FAKE_SSH_SHELL_SCRIPT: JSON.stringify([
          { match: 'cd --', exit: 3, output: 'cd: no such file or directory' },
        ]),
      },
      async () => {
        const shell = await transport.shell();
        try {
          await assert.rejects(
            () => shell.run('echo hi'),
            (err: unknown) => err instanceof RemoteError && err.code === 'INVALID_ARGUMENT',
          );
          // The model command must never reach a shell that is not in the root.
          assert.deepEqual(commandsIn(record), [init]);

          // The broken channel is dropped: the next call builds a fresh one.
          await assert.rejects(
            () => shell.run('echo hi'),
            (err: unknown) => err instanceof RemoteError && err.code === 'INVALID_ARGUMENT',
          );
          assert.deepEqual(commandsIn(record), [init, init]);
          assert.equal(
            readRecord(record).filter((entry) => entry.kind === 'spawn').length,
            2,
            'a failed initialisation must not leave a reusable channel',
          );
          assert.equal((await shell.state()).alive, false);
        } finally {
          await shell.close();
        }
      },
    );
  } finally {
    await transport.close();
    rmDir(dir);
  }
});

test('shell output beyond the cap is dropped from the front and still parses the marker', async () => {
  fs.chmodSync(FAKE_SSH, 0o755);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shell-'));
  const record = path.join(dir, 'record.jsonl');
  const ctx = makeContext({
    stateDir: dir,
    host: { host: '127.0.0.1' },
    project: { host: '127.0.0.1', root: '/remote/project', shell: 'bash' },
  });
  const transport = createSshTransport(ctx, { sshBinary: FAKE_SSH, shellOutputCapChars: 200 });
  try {
    await withFakeEnv(
      {
        FAKE_SSH_RECORD: record,
        FAKE_SSH_SHELL_SCRIPT: JSON.stringify([{ match: 'big', output: 'X'.repeat(1000) }]),
      },
      async () => {
        const shell = await transport.shell();
        try {
          const result = await shell.run('echo big');
          // The marker is the last line, so dropping the oldest output must not
          // break parsing.
          assert.equal(result.exitCode, 0);
          assert.equal(result.timedOut, false);
          assert.equal(result.truncated, true);
          assert.ok((result.omittedChars ?? 0) > 700, `omittedChars=${result.omittedChars}`);
          assert.ok(result.output.includes('[agy-remote: omitted'), result.output.slice(-200));
          assert.ok(result.output.includes('X'), 'the tail of the output survives');
        } finally {
          await shell.close();
        }
      },
    );
  } finally {
    await transport.close();
    rmDir(dir);
  }
});

test('shell state reports a dead shell before the first run and after close', async () => {
  const { record, dir, transport } = setup();
  try {
    await withFakeEnv({ FAKE_SSH_RECORD: record }, async () => {
      const shell = await transport.shell();
      const before = await shell.state();
      assert.deepEqual(before, { alive: false, cwd: '', respawnCount: 0 });
      assert.equal(readRecord(record).length, 0, 'state() must not spawn a shell');

      await shell.run('true');
      await shell.close();
      const after = await shell.state();
      assert.equal(after.alive, false);
    });
  } finally {
    await transport.close();
    rmDir(dir);
  }
});
