/**
 * agy-remote core — persistent remote shell.
 *
 * One long-lived `ssh -T <opts> <host> <shell>` channel (no PTY). Commands are
 * queued (never interleaved), wrapped with a per-command marker, and parsed
 * line-wise. On timeout the remote process is NOT signalled: the local ssh is
 * killed, the shell is marked tainted, and the next call transparently
 * respawns it (reporting that cwd/env were lost).
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { RemoteError } from '../contract.js';
import type { Shell, ShellResult, ShellRunOptions, ShellState } from '../contract.js';
import { buildShellWrapper } from '../util/script.js';
import { findMarker, newMarker } from './marker.js';

export type ShellSpawn = () => ChildProcessWithoutNullStreams;
export type ShellFailureClassifier = (stderr: string, exitCode: number | null) => RemoteError | null;

export type PersistentShellDeps = {
  spawn: ShellSpawn;
  classify: ShellFailureClassifier;
  defaultTimeoutSec?: number;
  /**
   * Optional command run once on every freshly spawned channel, before the
   * first caller command (the transport uses it to enter the project root).
   * A non-zero exit, a timeout or a closed channel aborts the call with a
   * structured error and leaves no half-initialised shell behind.
   */
  initCommand?: string;
  /** In-memory cap for one channel's pending output (M4 / D20). */
  outputCapChars?: number;
};

const DEFAULT_TIMEOUT_SEC = 300;
const TIMEOUT_NOTE =
  'shell was abandoned after a timeout: the remote command may still be running, and cwd/env were lost';
const RESPAWN_NOTE =
  'shell was abandoned after a previous timeout and recreated; cwd/env were lost';
/** Initialisation is a single `cd`; it must never hold a call for long. */
const INIT_TIMEOUT_MS = 30_000;
/** Oldest characters are dropped past this cap; the marker is always at the end. */
const DEFAULT_OUTPUT_CAP_CHARS = 8 * 1024 * 1024;

const formatCapChars = (chars: number): string =>
  chars % (1024 * 1024) === 0 ? `${chars / (1024 * 1024)} MiB` : `${chars} chars`;

const capNote = (omitted: number, capChars: number): string =>
  `\n… [agy-remote: omitted ${omitted} chars of shell output (${formatCapChars(capChars)} buffer cap); ` +
  'narrow the command, or use remote_job_start for large output]\n';

const withCapNote = (text: string, dropped: number, capChars: number): string =>
  dropped > 0 ? text + capNote(dropped, capChars) : text;

type WaitResult =
  | { kind: 'ok'; output: string; exitCode: number; dropped: number }
  | { kind: 'timeout'; partial: string; dropped: number }
  | { kind: 'closed' };

export function createPersistentShell(deps: PersistentShellDeps): Shell {
  const defaultTimeoutSec = deps.defaultTimeoutSec ?? DEFAULT_TIMEOUT_SEC;
  const outputCapChars = deps.outputCapChars ?? DEFAULT_OUTPUT_CAP_CHARS;

  let proc: ChildProcessWithoutNullStreams | null = null;
  let buf = '';
  let stderrBuf = '';
  let closed = false;
  let tainted = false;
  let startedOnce = false;
  /** True until `deps.initCommand` has run on the current channel. */
  let needsInit = false;
  /** Characters dropped from the front of `buf` by the cap, since the channel started. */
  let droppedTotal = 0;
  let mustRespawn = false;
  let respawnAfterTimeout = false;
  let spawnCount = 0;
  let lastExit: { code: number | null; signal: string | null } | null = null;
  let spawnError: Error | null = null;
  /** Bumped per spawn so a superseded channel cannot corrupt the new one. */
  let generation = 0;
  const waiters = new Set<() => void>();

  let queue: Promise<unknown> = Promise.resolve();

  const wake = (): void => {
    for (const w of [...waiters]) w();
  };

  const respawnCount = (): number => Math.max(0, spawnCount - 1);

  const start = (): void => {
    buf = '';
    stderrBuf = '';
    closed = false;
    tainted = false;
    needsInit = true;
    droppedTotal = 0;
    lastExit = null;
    spawnError = null;
    startedOnce = true;
    spawnCount += 1;
    generation += 1;
    const gen = generation;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = deps.spawn();
    } catch (err) {
      closed = true;
      throw new RemoteError(
        'SSH_CONNECT_FAILED',
        `failed to start the persistent shell: ${err instanceof Error ? err.message : String(err)}`,
        'check that the ssh binary exists and is executable',
      );
    }
    proc = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (gen !== generation) return;
      buf += chunk;
      if (buf.length > outputCapChars) {
        // Drop the oldest output: the end marker is always the last line, so
        // parsing still works and the caller is told how much was dropped.
        const cut = buf.length - outputCapChars;
        buf = buf.slice(cut);
        droppedTotal += cut;
      }
      wake();
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (gen !== generation) return;
      stderrBuf += chunk;
      if (stderrBuf.length > 65536) stderrBuf = stderrBuf.slice(-32768);
    });
    child.stdin.on('error', () => {
      /* EPIPE: the remote side went away; the close handler reports it */
    });
    child.on('error', (err: Error) => {
      if (gen !== generation) return;
      spawnError = err;
      closed = true;
      wake();
    });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      // An abandoned channel can close after we already respawned: ignore it.
      if (gen !== generation) return;
      lastExit = { code, signal };
      closed = true;
      wake();
    });
  };

  const killLocal = (): void => {
    const child = proc;
    proc = null;
    // Detach the abandoned channel: its late events must not touch live state.
    generation += 1;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      /* already gone */
    }
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  };

  const waitFor = async (
    nonce: string,
    from: number,
    fromDropped: number,
    timeoutMs: number,
  ): Promise<WaitResult> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // The buffer drops its oldest characters past the cap, so an index
      // captured earlier shifts left by whatever was dropped since then.
      const dropped = droppedTotal - fromDropped;
      const adjFrom = Math.max(0, from - dropped);
      const hit = findMarker(buf, nonce, adjFrom);
      if (hit) {
        const body = buf.slice(adjFrom, hit.index);
        // Strip exactly the one newline this wrapper injected before the marker.
        const output = body.endsWith('\n') ? body.slice(0, -1) : body;
        buf = buf.slice(hit.index + hit.length + 1);
        return { kind: 'ok', output, exitCode: hit.exitCode, dropped };
      }
      if (closed) return { kind: 'closed' };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { kind: 'timeout', partial: buf.slice(adjFrom), dropped };
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          resolve();
        }, Math.min(remaining, 250));
        const waiter = (): void => {
          clearTimeout(timer);
          waiters.delete(waiter);
          resolve();
        };
        waiters.add(waiter);
      });
    }
  };

  const tailText = (text: string): string => {
    const trimmed = text.trim();
    return trimmed.length > 500 ? trimmed.slice(-500) : trimmed;
  };

  /** Wrap `command` with a fresh marker, write it, and report where to parse from. */
  const send = (command: string): { nonce: string; from: number; fromDropped: number } => {
    const child = proc;
    if (!child) throw new RemoteError('INTERNAL', 'persistent shell is not available');
    const marker = newMarker();
    const wrapper = buildShellWrapper(command, marker.text);
    const from = buf.length;
    try {
      child.stdin.write(wrapper);
    } catch (err) {
      throw new RemoteError(
        'INTERNAL',
        `failed to write to the persistent shell: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { nonce: marker.nonce, from, fromDropped: droppedTotal };
  };

  /**
   * Run `deps.initCommand` once per spawn. On failure the channel is dropped
   * so the caller never runs a command in an uninitialised (wrong-cwd) shell.
   */
  const initialise = async (): Promise<void> => {
    const initCommand = deps.initCommand;
    if (!initCommand) return;
    const sent = send(initCommand);
    const waited = await waitFor(sent.nonce, sent.from, sent.fromDropped, INIT_TIMEOUT_MS);
    if (waited.kind === 'ok' && waited.exitCode === 0) return;

    const stderr = stderrBuf;
    killLocal();
    closed = true;
    mustRespawn = true;
    respawnAfterTimeout = false;
    if (waited.kind === 'ok') {
      throw new RemoteError(
        'INVALID_ARGUMENT',
        `the persistent shell could not enter the project root (initialisation exited ${waited.exitCode})`,
        tailText(waited.output) || 'check that the remote project root exists and is a directory',
      );
    }
    if (waited.kind === 'timeout') {
      throw new RemoteError(
        'TIMEOUT',
        'the persistent shell did not answer its initialisation command in time',
        'the remote host may be slow, or a shell startup file may block the channel',
      );
    }
    throw (
      deps.classify(stderr, lastExit?.code ?? null) ??
      new RemoteError(
        'INTERNAL',
        `the persistent shell closed during initialisation (exit ${lastExit?.code ?? 'null'})`,
        tailText(stderr) || 'the ssh channel was closed by the remote side',
      )
    );
  };

  const runInternal = async (command: string, opts?: ShellRunOptions): Promise<ShellResult> => {
    if (typeof command !== 'string' || command.trim() === '') {
      throw new RemoteError('INVALID_ARGUMENT', 'command must be a non-empty string');
    }
    if (command.includes('\0')) {
      throw new RemoteError('INVALID_ARGUMENT', 'command must not contain a NUL byte');
    }

    const t0 = Date.now();
    const respawned = startedOnce && (mustRespawn || proc === null || closed) && respawnAfterTimeout;
    if (mustRespawn || proc === null || closed) {
      mustRespawn = false;
      respawnAfterTimeout = false;
      start();
    }
    if (!proc) {
      throw new RemoteError('INTERNAL', 'persistent shell is not available');
    }
    if (needsInit) {
      needsInit = false;
      await initialise();
    }

    const sent = send(command);
    const timeoutSec = opts?.timeoutSec ?? defaultTimeoutSec;
    const timeoutMs = Math.max(1, Math.floor(timeoutSec * 1000));
    const waited = await waitFor(sent.nonce, sent.from, sent.fromDropped, timeoutMs);
    const durationMs = Date.now() - t0;

    if (waited.kind === 'ok') {
      const result: ShellResult = {
        output: withCapNote(waited.output, waited.dropped, outputCapChars),
        exitCode: waited.exitCode,
        durationMs,
        timedOut: false,
        shellRespawned: respawned,
      };
      if (waited.dropped > 0) {
        result.truncated = true;
        result.omittedChars = waited.dropped;
      }
      if (respawned) result.note = RESPAWN_NOTE;
      return result;
    }

    if (waited.kind === 'timeout') {
      // Never signal the remote process: drop the channel, respawn on demand.
      tainted = true;
      mustRespawn = true;
      respawnAfterTimeout = true;
      killLocal();
      closed = true;
      return {
        output: withCapNote(waited.partial, waited.dropped, outputCapChars),
        exitCode: null,
        durationMs,
        timedOut: true,
        shellRespawned: false,
        note: TIMEOUT_NOTE,
        ...(waited.dropped > 0 ? { truncated: true, omittedChars: waited.dropped } : {}),
      };
    }

    // Channel died before the marker arrived.
    mustRespawn = true;
    respawnAfterTimeout = false;
    const stderr = stderrBuf;
    const classified =
      deps.classify(stderr, lastExit?.code ?? null) ??
      new RemoteError(
        'INTERNAL',
        `persistent shell closed unexpectedly (exit ${lastExit?.code ?? 'null'}${
          lastExit?.signal ? `, signal ${lastExit.signal}` : ''
        })${spawnError ? `: ${spawnError.message}` : ''}`,
        stderr.trim() ? stderr.trim().slice(-500) : 'the ssh channel was closed by the remote side',
      );
    proc = null;
    throw classified;
  };

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = queue.then(fn);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  return {
    run(command: string, opts?: ShellRunOptions): Promise<ShellResult> {
      return enqueue(() => runInternal(command, opts));
    },

    async state(): Promise<ShellState> {
      const aliveNow = (): boolean => proc !== null && !closed && !tainted && !mustRespawn;
      if (!aliveNow()) {
        return { alive: false, cwd: '', respawnCount: respawnCount() };
      }
      let cwd = '';
      try {
        const probe = await enqueue(() => runInternal('pwd -P', { timeoutSec: 15 }));
        cwd = probe.output.trim();
      } catch {
        cwd = '';
      }
      return { alive: aliveNow(), cwd, respawnCount: respawnCount() };
    },

    async close(): Promise<void> {
      mustRespawn = true;
      respawnAfterTimeout = false;
      tainted = true;
      closed = true;
      killLocal();
    },
  };
}
