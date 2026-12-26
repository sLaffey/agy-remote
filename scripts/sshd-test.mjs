#!/usr/bin/env node
/**
 * Start an isolated OpenSSH server for the integration tests.
 *
 * - listens on 127.0.0.1 on a random free port
 * - uses its own host key and its own authorized_keys (a read-only copy of
 *   ~/.ssh/id_ed25519.pub); it never writes to ~/.ssh and never touches the
 *   system sshd
 * - prints exactly one JSON line on stdout and then stays alive until SIGTERM,
 *   SIGINT, stdin EOF or process exit (sshd is always stopped again)
 *
 * Usage:
 *   node scripts/sshd-test.mjs            # start + print JSON, wait
 *   node scripts/sshd-test.mjs --selfcheck # start, run one ssh round trip, stop
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SSHD = '/usr/bin/sshd';
const SSH_KEYGEN = '/usr/bin/ssh-keygen';
const selfcheck = process.argv.slice(2).includes('--selfcheck');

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
  if (!fs.existsSync(SSHD)) {
    emit({ skip: `${SSHD} not found: integration tests need an OpenSSH server binary` });
    return;
  }
  if (!fs.existsSync(SSH_KEYGEN)) {
    emit({ skip: `${SSH_KEYGEN} not found: cannot generate a throwaway host key` });
    return;
  }

  const publicKeyPath = path.join(os.homedir(), '.ssh', 'id_ed25519.pub');
  let authorizedKeys;
  try {
    authorizedKeys = fs.readFileSync(publicKeyPath, 'utf8');
  } catch {
    emit({ skip: `${publicKeyPath} is not readable: the fixture needs a public key to authorize` });
    return;
  }
  if (authorizedKeys.trim() === '') {
    emit({ skip: `${publicKeyPath} is empty` });
    return;
  }

  const runId = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const dir = path.join(REPO_ROOT, '.research', 'm1-sshd', runId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const hostKey = path.join(dir, 'host_key');
  await run(SSH_KEYGEN, ['-q', '-t', 'ed25519', '-N', '', '-C', 'agy-remote-m1-test', '-f', hostKey]);
  fs.writeFileSync(path.join(dir, 'authorized_keys'), authorizedKeys, { mode: 0o600 });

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
    stop();
    emit({ error: `isolated sshd did not start on 127.0.0.1:${port}`, log });
    process.exit(1);
  }

  const info = {
    ok: true,
    host: '127.0.0.1',
    port,
    user: os.userInfo().username,
    knownHostsFile,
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
          'LogLevel=ERROR',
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
    stop();
    emit({ selfcheck: out });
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
