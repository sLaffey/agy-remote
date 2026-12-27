#!/usr/bin/env node
/**
 * Start an isolated OpenSSH server for the integration tests.
 *
 * - listens on 127.0.0.1 on a random free port
 * - generates its own throwaway host key and its own throwaway client key pair
 *   in a private temp dir; it never reads or writes ~/.ssh and never touches
 *   the system sshd
 * - prints exactly one JSON line on stdout and then stays alive until SIGTERM,
 *   SIGINT, stdin EOF or process exit (sshd is always stopped again and the
 *   temp dir is removed)
 *
 * Usage:
 *   node scripts/sshd-test.mjs             # start + print JSON, wait
 *   node scripts/sshd-test.mjs --selfcheck # start, run one ssh round trip, stop
 *
 * Optional environment overrides:
 *   AGY_REMOTE_TEST_SSHD       absolute path to the sshd binary
 *   AGY_REMOTE_TEST_SSH_KEYGEN absolute path to the ssh-keygen binary
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const selfcheck = process.argv.slice(2).includes('--selfcheck');

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const SSHD = firstExisting([process.env.AGY_REMOTE_TEST_SSHD, '/usr/sbin/sshd', '/usr/bin/sshd']);
const SSH_KEYGEN = firstExisting([
  process.env.AGY_REMOTE_TEST_SSH_KEYGEN,
  '/usr/bin/ssh-keygen',
  '/usr/local/bin/ssh-keygen',
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function run(binary, argv) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(undefined);
      else reject(new Error(`${binary} exited ${code}: ${stderr.trim()}`));
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(500);
    socket.on('connect', () => done(true));
    socket.on('error', () => done(false));
    socket.on('timeout', () => done(false));
  });
}

async function main() {
  if (!SSHD) {
    emit({
      skip: 'no sshd binary found (set AGY_REMOTE_TEST_SSHD): integration tests need an OpenSSH server',
    });
    return;
  }
  if (!SSH_KEYGEN) {
    emit({
      skip: 'no ssh-keygen binary found (set AGY_REMOTE_TEST_SSH_KEYGEN): cannot generate throwaway keys',
    });
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-remote-sshd-'));

  const hostKey = path.join(dir, 'host_key');
  await run(SSH_KEYGEN, ['-q', '-t', 'ed25519', '-N', '', '-C', 'agy-remote-test-host', '-f', hostKey]);
  const clientKey = path.join(dir, 'client_key');
  await run(SSH_KEYGEN, ['-q', '-t', 'ed25519', '-N', '', '-C', 'agy-remote-test-client', '-f', clientKey]);
  fs.writeFileSync(path.join(dir, 'authorized_keys'), fs.readFileSync(`${clientKey}.pub`, 'utf8'), {
    mode: 0o600,
  });

  const port = await freePort();
  const configPath = path.join(dir, 'sshd_config');
  fs.writeFileSync(
    configPath,
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${hostKey}`,
      `AuthorizedKeysFile ${path.join(dir, 'authorized_keys')}`,
      `PidFile ${path.join(dir, 'sshd.pid')}`,
      'UsePAM no',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'PubkeyAuthentication yes',
      'StrictModes no',
      // Lets the fixtures pin a private tmux server via `ssh -o SetEnv=TMUX_TMPDIR=...`.
      'AcceptEnv TMUX_TMPDIR',
      'LogLevel VERBOSE',
      'Subsystem sftp internal-sftp',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );

  const knownHostsFile = path.join(dir, 'known_hosts');
  const hostPublicKey = fs.readFileSync(`${hostKey}.pub`, 'utf8').trim();
  fs.writeFileSync(knownHostsFile, `[127.0.0.1]:${port} ${hostPublicKey}\n`, { mode: 0o600 });

  const logFile = path.join(dir, 'sshd.log');
  const sshd = spawn(SSHD, ['-f', configPath, '-D', '-E', logFile], { stdio: ['ignore', 'ignore', 'ignore'] });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try {
      sshd.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  };
  process.on('exit', stop);
  process.on('SIGTERM', () => {
    stop();
    process.exit(0);
  });
  process.on('SIGINT', () => {
    stop();
    process.exit(0);
  });

  const deadline = Date.now() + 15000;
  let ready = false;
  while (Date.now() < deadline) {
    if (sshd.exitCode !== null) break;
    if (await canConnect(port)) {
      ready = true;
      break;
    }
    await sleep(100);
  }
  if (!ready) {
    let log = '';
    try {
      log = fs.readFileSync(logFile, 'utf8').slice(-2000);
    } catch {
      log = '(no log)';
    }
    emit({ error: `isolated sshd did not start on 127.0.0.1:${port}`, log });
    stop();
    process.exit(1);
  }

  const info = {
    ok: true,
    host: '127.0.0.1',
    port,
    user: os.userInfo().username,
    knownHostsFile,
    identityFile: clientKey,
    dir,
    logFile,
    pid: sshd.pid,
  };
  emit(info);

  if (selfcheck) {
    const out = await new Promise((resolve) => {
      const child = spawn(
        'ssh',
        [
          '-T',
          '-o',
          'BatchMode=yes',
          '-o',
          'StrictHostKeyChecking=yes',
          '-o',
          `UserKnownHostsFile=${knownHostsFile}`,
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'LogLevel=ERROR',
          '-i',
          clientKey,
          '-p',
          String(port),
          '-l',
          info.user,
          '127.0.0.1',
          'echo',
          'selfcheck-ok',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.on('close', (code) => resolve({ code, stdout: stdout.trim() }));
    });
    emit({ selfcheck: out });
    stop();
    process.exit(out.code === 0 && out.stdout === 'selfcheck-ok' ? 0 : 1);
  }

  process.stdin.resume();
  process.stdin.on('end', () => {
    stop();
    process.exit(0);
  });
}

main().catch((err) => {
  emit({ error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
