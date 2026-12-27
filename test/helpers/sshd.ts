/** Start/stop the isolated sshd from scripts/sshd-test.mjs (one per test file). */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { REPO_ROOT } from './tmp.js';

export class SshdUnavailable extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'SshdUnavailable';
  }
}

export type SshdHandle = {
  host: string;
  port: number;
  user: string;
  knownHostsFile: string;
  identityFile: string;
  dir: string;
  logFile: string;
  stop(): Promise<void>;
};

type SshdInfo = {
  ok?: boolean;
  skip?: string;
  error?: string;
  log?: string;
  host?: string;
  port?: number;
  user?: string;
  knownHostsFile?: string;
  identityFile?: string;
  dir?: string;
  logFile?: string;
};

export async function startSshd(): Promise<SshdHandle> {
  const script = path.join(REPO_ROOT, 'scripts', 'sshd-test.mjs');
  const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  const info = await new Promise<SshdInfo>((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timed out waiting for the isolated sshd to report readiness: ${stderr.trim()}`));
    }, 40000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      const newline = stdout.indexOf('\n');
      if (newline < 0) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(stdout.slice(0, newline)) as SshdInfo);
      } catch (err) {
        reject(new Error(`unparseable sshd fixture output: ${String(err)}`));
      }
    });
    child.on('error', (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      reject(new Error(`sshd fixture exited early (${code ?? 'null'}): ${stderr.trim()}`));
    });
  });

  if (info.skip) {
    child.kill('SIGTERM');
    throw new SshdUnavailable(info.skip);
  }
  if (!info.ok || info.port === undefined || !info.knownHostsFile || !info.identityFile || !info.user) {
    child.kill('SIGTERM');
    throw new Error(`sshd fixture failed: ${info.error ?? 'unknown error'}${info.log ? `\n${info.log}` : ''}`);
  }

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 5000);
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end();
      child.kill('SIGTERM');
    });
  };

  return {
    host: info.host ?? '127.0.0.1',
    port: info.port,
    user: info.user,
    knownHostsFile: info.knownHostsFile,
    identityFile: info.identityFile,
    dir: info.dir ?? '',
    logFile: info.logFile ?? '',
    stop,
  };
}
