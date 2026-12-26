/**
 * agy-remote core — SSH transport (M1-CONTRACT.md §6 / §7).
 *
 * Every ssh invocation is `spawn(binary, [...argv])`: no `shell: true`, no
 * string concatenation of a command line. Model text only ever reaches the
 * remote side base64-encoded inside a fixed script skeleton.
 */
import { spawn } from 'node:child_process';
import { RemoteError } from '../contract.js';
import type {
  Capabilities,
  ExecOptions,
  ExecResult,
  ResolvedContext,
  Shell,
  Transport,
} from '../contract.js';
import { createPersistentShell } from '../session/index.js';
import { CappedStream, STREAM_CAP_BYTES } from './capped.js';
import { classifySshFailure, tail } from './classify.js';
import { resolveControlDir } from './control.js';
import type { ControlDirResult } from './control.js';
import { assertInsideRoot } from '../util/index.js';
import {
  CWD_MISSING_SENTINEL,
  OUTSIDE_ROOT_SENTINEL,
  buildCapabilitiesScript,
  buildExecScript,
  buildShellInitCommand,
} from '../util/script.js';

const DEFAULT_EXEC_TIMEOUT_SEC = 300;

const MISSING_BASE64_RE = /base64: (?:command )?not found|base64: no such file|base64: not found/i;

type SshRun = {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  durationMs: number;
  /** True when either stream hit the in-memory cap (D20). */
  truncated: boolean;
  /** Bytes dropped from stdout + stderr by the cap. */
  omittedBytes: number;
};

const formatCap = (bytes: number): string =>
  bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes} bytes`;

const capNote = (name: string, capBytes: number) => (omitted: number, total: number): string =>
  `\n… [agy-remote: omitted ${omitted} of ${total} bytes from ${name} (${formatCap(capBytes)} buffer cap); ` +
  'narrow the command, or write the output to a file and read it with remote_read / remote_job_output]\n';

export function createSshTransport(
  ctx: ResolvedContext,
  opts?: {
    sshBinary?: string;
    knownHostsFile?: string;
    streamCapBytes?: number;
    shellOutputCapChars?: number;
  },
): Transport {
  const sshBinary = opts?.sshBinary ?? 'ssh';
  const knownHostsFile = opts?.knownHostsFile;
  const streamCapBytes = opts?.streamCapBytes ?? STREAM_CAP_BYTES;
  const shellOutputCapChars = opts?.shellOutputCapChars;

  // Decided once per transport: never mkdir/validate on every spawn.
  let controlPlan: ControlDirResult | null = null;
  const control = (): ControlDirResult => {
    if (!controlPlan) {
      controlPlan = resolveControlDir(ctx.stateDir);
      if (controlPlan.degraded) {
        process.stderr.write(
          `agy-remote: ControlMaster disabled (${controlPlan.reason ?? 'no usable control directory'}); ` +
            'connections still work, only connection reuse is lost\n',
        );
      }
    }
    return controlPlan;
  };

  const baseArgs = (): string[] => {
    const plan = control();
    const args = ['-T', '-o', 'BatchMode=yes'];
    if (plan.dir) {
      args.push(
        '-o',
        'ControlMaster=auto',
        '-o',
        `ControlPersist=${ctx.config.controlPersistSec}s`,
        '-o',
        `ControlPath=${plan.dir}/%C`,
      );
    }
    args.push(
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      `ConnectTimeout=${ctx.config.connectTimeoutSec}`,
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'LogLevel=ERROR',
    );
    if (knownHostsFile) args.push('-o', `UserKnownHostsFile=${knownHostsFile}`);
    if (ctx.host.identityFile) args.push('-i', ctx.host.identityFile);
    if (typeof ctx.host.port === 'number') args.push('-p', String(ctx.host.port));
    if (ctx.host.user) args.push('-l', ctx.host.user);
    for (const extra of ctx.host.sshOptions ?? []) args.push('-o', extra);
    args.push(ctx.host.host);
    return args;
  };

  const runSsh = (tailArgs: string[], script: string, timeoutSec: number): Promise<SshRun> =>
    new Promise<SshRun>((resolve) => {
      const t0 = Date.now();
      const child = spawn(sshBinary, [...baseArgs(), ...tailArgs], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const stdout = new CappedStream(streamCapBytes);
      const stderr = new CappedStream(streamCapBytes);
      let timedOut = false;
      let settled = false;

      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const omittedBytes = stdout.omitted + stderr.omitted;
        resolve({
          stdout: stdout.text(capNote('stdout', streamCapBytes)),
          stderr: stderr.text(capNote('stderr', streamCapBytes)),
          code,
          timedOut,
          durationMs: Date.now() - t0,
          truncated: omittedBytes > 0,
          omittedBytes,
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, Math.max(1, Math.floor(timeoutSec * 1000)));

      child.stdout.on('data', (chunk: Buffer) => {
        stdout.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr.push(chunk);
      });
      child.stdin.on('error', () => {
        /* EPIPE when ssh dies early; the close handler reports it */
      });
      child.on('error', (err: Error) => {
        stderr.push(Buffer.from(`\n${err.message}`, 'utf8'));
        finish(null);
      });
      child.on('close', (code: number | null) => finish(code));
      try {
        child.stdin.end(script);
      } catch {
        /* handled by close/error */
      }
    });

  const assertCommand = (command: string): void => {
    if (typeof command !== 'string' || command.trim() === '') {
      throw new RemoteError('INVALID_ARGUMENT', 'command must be a non-empty string');
    }
    if (command.includes('\0')) {
      throw new RemoteError('INVALID_ARGUMENT', 'command must not contain a NUL byte');
    }
  };

  let capsPromise: Promise<{ caps: Capabilities; hasBash: boolean }> | null = null;
  let shellInstance: Shell | null = null;

  const probe = (): Promise<{ caps: Capabilities; hasBash: boolean }> => {
    if (!capsPromise) {
      capsPromise = doProbe().catch((err: unknown) => {
        capsPromise = null;
        throw err;
      });
    }
    return capsPromise;
  };

  const doProbe = async (): Promise<{ caps: Capabilities; hasBash: boolean }> => {
    const run = await runSsh(['sh', '-s'], buildCapabilitiesScript(), ctx.config.connectTimeoutSec + 20);
    if (run.timedOut) {
      throw new RemoteError('TIMEOUT', 'capability probe timed out', 'the host did not answer in time');
    }
    const failure = classifySshFailure(run.stderr, run.code);
    if (failure) throw failure;
    if (run.code !== 0) {
      throw new RemoteError(
        'INTERNAL',
        `capability probe failed with exit ${run.code ?? 'null'}: ${tail(run.stderr)}`,
      );
    }
    const caps: Capabilities = {
      hostname: '',
      user: '',
      shell: '',
      tmux: false,
      rg: false,
      rsync: false,
      base64: false,
    };
    let hasBash = false;
    for (const line of run.stdout.split('\n')) {
      const idx = line.indexOf('=');
      if (idx <= 0) continue;
      const key = line.slice(0, idx);
      const value = line.slice(idx + 1);
      switch (key) {
        case 'hostname':
          caps.hostname = value;
          break;
        case 'user':
          caps.user = value;
          break;
        case 'shell':
          caps.shell = value;
          break;
        case 'has_tmux':
          caps.tmux = value === '1';
          break;
        case 'has_rg':
          caps.rg = value === '1';
          break;
        case 'has_rsync':
          caps.rsync = value === '1';
          break;
        case 'has_base64':
          caps.base64 = value === '1';
          break;
        case 'has_bash':
          hasBash = value === '1';
          break;
        default:
          break;
      }
    }
    return { caps, hasBash };
  };

  const transport: Transport = {
    kind: 'ssh',

    async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
      assertCommand(command);
      const root = ctx.project.root;
      const cwd = assertInsideRoot(root, opts?.cwd ?? root);
      const script = buildExecScript({ root, cwd, command });
      const timeoutSec = opts?.timeoutSec ?? DEFAULT_EXEC_TIMEOUT_SEC;
      const run = await runSsh(['sh', '-s'], script, timeoutSec);

      if (run.timedOut) {
        const timedOut: ExecResult = {
          stdout: run.stdout,
          stderr: run.stderr,
          exitCode: null,
          durationMs: run.durationMs,
          timedOut: true,
          remoteMayStillRun: true,
        };
        if (run.truncated) {
          timedOut.truncated = true;
          timedOut.omittedBytes = run.omittedBytes;
        }
        return timedOut;
      }
      const failure = classifySshFailure(run.stderr, run.code);
      if (failure) throw failure;
      if (run.stderr.includes(CWD_MISSING_SENTINEL)) {
        throw new RemoteError(
          'INVALID_ARGUMENT',
          `remote cwd or project root does not exist (or cannot be entered): cwd "${cwd}", root "${root}"`,
          'the remote path does not exist or is not a directory',
        );
      }
      if (run.stderr.includes(OUTSIDE_ROOT_SENTINEL)) {
        throw new RemoteError(
          'PATH_OUTSIDE_ROOT',
          `remote cwd "${cwd}" resolved outside the project root "${root}"`,
          'the remote check uses `pwd -P`, so symlinks cannot escape the root',
        );
      }
      if (MISSING_BASE64_RE.test(run.stderr)) {
        throw new RemoteError(
          'REMOTE_MISSING_TOOL',
          'the remote host has no `base64`, which this transport requires',
          'install coreutils on the remote host',
        );
      }
      const result: ExecResult = {
        stdout: run.stdout,
        stderr: run.stderr,
        exitCode: run.code,
        durationMs: run.durationMs,
        timedOut: false,
        remoteMayStillRun: false,
      };
      if (run.truncated) {
        result.truncated = true;
        result.omittedBytes = run.omittedBytes;
      }
      return result;
    },

    async shell(): Promise<Shell> {
      if (shellInstance) return shellInstance;
      // Default shell: bash when the remote has it, else sh (M1-CONTRACT §2.1).
      const resolvedShell = ctx.project.shell ?? ((await probe()).hasBash ? 'bash' : 'sh');
      shellInstance = createPersistentShell({
        spawn: () =>
          spawn(sshBinary, [...baseArgs(), resolvedShell], {
            stdio: ['pipe', 'pipe', 'pipe'],
          }),
        classify: classifySshFailure,
        // A fresh channel starts in the login shell's $HOME; enter the project
        // root first (re-applied after every timeout respawn).
        initCommand: buildShellInitCommand(ctx.project.root),
        ...(shellOutputCapChars !== undefined ? { outputCapChars: shellOutputCapChars } : {}),
      });
      return shellInstance;
    },

    async capabilities(): Promise<Capabilities> {
      return (await probe()).caps;
    },

    async close(): Promise<void> {
      const shell = shellInstance;
      shellInstance = null;
      if (shell) await shell.close();
    },
  };

  return transport;
}
