/**
 * Integration fixture: one isolated sshd per test file plus a workspace, a
 * local state dir and a remote root/state dir.
 *
 * The isolated sshd runs on this machine as the current user, so the "remote"
 * filesystem is the local one; remote temp dirs live under /tmp and are
 * removed again in `close()`.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { defaultConfig, saveConfig } from '../../src/config/index.js';
import type { Config, ResolvedContext, Transport } from '../../src/contract.js';
import { createSshTransport } from '../../src/transport/index.js';
import { makeTempDir } from './tmp.js';
import { SshdUnavailable, startSshd } from './sshd.js';
import type { SshdHandle } from './sshd.js';

export { SshdUnavailable };
export type { SshdHandle };

export const HOST_ALIAS = 'agy-remote-test-host';

/**
 * Every fixture gets its own tmux server: `TMUX_TMPDIR` is pushed to the remote
 * side with `ssh -o SetEnv` (the isolated sshd accepts it), so parallel test
 * files and interrupted runs cannot see each other's `agy-remote-*` sessions.
 * The fixture runs on this machine as the current user, so the same env also
 * addresses the server locally for cleanup.
 */
function killTmuxServer(tmuxTmpDir: string): void {
  // Hard guards, learned the hard way: tmux prefers $TMUX over TMUX_TMPDIR, so
  // inheriting the caller's environment makes `kill-server` hit the *caller's*
  // own server (an agent harness session, an interactive shell). Always address
  // the socket explicitly, never inherit TMUX/TMUX_PANE, and refuse anything
  // that is not inside this fixture's private directory.
  if (typeof tmuxTmpDir !== 'string' || tmuxTmpDir === '' || !path.isAbsolute(tmuxTmpDir)) return;
  const uid = process.getuid?.() ?? 0;
  const socket = path.join(tmuxTmpDir, `tmux-${uid}`, 'default');
  if (!socket.startsWith(`${tmuxTmpDir}${path.sep}`)) return;
  try {
    spawnSync('tmux', ['-S', socket, 'kill-server'], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '',
        TMUX_TMPDIR: tmuxTmpDir,
      },
      stdio: 'ignore',
      timeout: 5000,
    });
  } catch {
    /* best effort: the directory is removed right after */
  }
}

/**
 * Remove the ControlMaster fallback directory that `resolveControlDir` derives
 * from this state dir, so a test run does not litter the OS temp dir.
 */
function removeControlDir(stateDir: string): void {
  try {
    const uid = process.getuid?.() ?? 0;
    const hash = crypto.createHash('sha256').update(stateDir).digest('hex').slice(0, 12);
    const dir = path.join(os.tmpdir(), `agy-remote-${uid}-${hash}`);
    if (dir.startsWith(path.join(os.tmpdir(), `agy-remote-${uid}-`))) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    /* best effort */
  }
}

let sshd: SshdHandle | null = null;
let skipReason = '';

export async function initIntegration(): Promise<void> {
  try {
    sshd = await startSshd();
  } catch (err) {
    if (err instanceof SshdUnavailable) {
      skipReason = err.message;
      process.stderr.write(`[integration] skipped: ${skipReason}\n`);
      return;
    }
    throw err;
  }
}

export async function shutdownIntegration(): Promise<void> {
  await sshd?.stop();
  sshd = null;
}

/** Test wrapper: an unavailable sshd becomes a skip with a printed reason. */
export function integrationTest(name: string, fn: () => Promise<void>): void {
  test(name, async (t: TestContext) => {
    try {
      await fn();
    } catch (err) {
      if (err instanceof SshdUnavailable) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
  });
}

export type FixtureOptions = {
  /** Use a deliberately long state dir to exercise the ControlPath fallback. */
  longStateDir?: boolean;
};

export type Fixture = {
  ctx: ResolvedContext;
  transport: Transport;
  config: Config;
  workspace: string;
  stateDir: string;
  remoteBase: string;
  remoteRoot: string;
  remoteState: string;
  /** Private tmux socket directory for this fixture. */
  tmuxTmpDir: string;
  knownHostsFile: string;
  close(): Promise<void>;
};

function requireSshd(): SshdHandle {
  if (!sshd) throw new SshdUnavailable(skipReason || 'isolated sshd unavailable');
  return sshd;
}

export async function makeFixture(opts: FixtureOptions = {}): Promise<Fixture> {
  const handle = requireSshd();

  const rand = crypto.randomBytes(4).toString('hex');
  const remoteBase = `/tmp/agy-remote-it-${rand}`;
  const remoteRoot = `${remoteBase}/root`;
  const remoteState = `${remoteBase}/state`;
  const tmuxTmpDir = `${remoteBase}/tmux`;
  fs.mkdirSync(remoteRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(remoteState, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmuxTmpDir, { recursive: true, mode: 0o700 });

  const workspace = makeTempDir(`ws-${rand}`);
  const longStateBase = path.join(os.tmpdir(), 'agy-remote-long-state', rand);
  const stateDir = opts.longStateDir
    ? path.join(longStateBase, 'x'.repeat(60))
    : path.join(workspace, '.agents', 'agy-remote');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const config = defaultConfig();
  config.hosts = {
    [HOST_ALIAS]: {
      host: handle.host,
      port: handle.port,
      user: handle.user,
      identityFile: handle.identityFile,
      sshOptions: [
        'GlobalKnownHostsFile=/dev/null',
        'IdentitiesOnly=yes',
        `SetEnv=TMUX_TMPDIR=${tmuxTmpDir}`,
      ],
    },
  };
  config.projects = { [workspace]: { host: HOST_ALIAS, root: remoteRoot } };
  config.remoteStateDir = remoteState;
  await saveConfig(stateDir, config);

  const hostRef = config.hosts[HOST_ALIAS];
  const project = config.projects[workspace];
  if (!hostRef || !project) throw new Error('fixture config was not built');
  const ctx: ResolvedContext = {
    workspacePath: workspace,
    stateDir,
    config,
    host: hostRef,
    project,
    remoteStateDir: remoteState,
    readOnly: false,
  };
  const transport = createSshTransport(ctx, { knownHostsFile: handle.knownHostsFile });

  return {
    ctx,
    transport,
    config,
    workspace,
    stateDir,
    remoteBase,
    remoteRoot,
    remoteState,
    tmuxTmpDir,
    knownHostsFile: handle.knownHostsFile,
    async close(): Promise<void> {
      await transport.close();
      killTmuxServer(tmuxTmpDir);
      removeControlDir(stateDir);
      fs.rmSync(remoteBase, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
      if (opts.longStateDir) {
        fs.rmSync(longStateBase, { recursive: true, force: true });
      }
    },
  };
}

export type RuntimeFixture = {
  workspace: string;
  stateDir: string;
  remoteBase: string;
  remoteRoot: string;
  remoteState: string;
  tmuxTmpDir: string;
  hostAlias: string;
  close(): Promise<void>;
};

/**
 * Runtime-level fixture: the host is declared in config.hosts (so the
 * allowlist accepts it) with the isolated known_hosts passed through
 * `HostRef.sshOptions`, and no project mapping exists yet.
 */
export async function makeRuntimeFixture(): Promise<RuntimeFixture> {
  const handle = requireSshd();
  const rand = crypto.randomBytes(4).toString('hex');
  const remoteBase = `/tmp/agy-remote-it-rt-${rand}`;
  const remoteRoot = `${remoteBase}/root`;
  const remoteState = `${remoteBase}/state`;
  const tmuxTmpDir = `${remoteBase}/tmux`;
  fs.mkdirSync(remoteRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(remoteState, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmuxTmpDir, { recursive: true, mode: 0o700 });

  const workspace = makeTempDir(`rt-ws-${rand}`);
  const stateDir = path.join(workspace, '.agents', 'agy-remote');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const config = defaultConfig();
  config.hosts = {
    [HOST_ALIAS]: {
      host: handle.host,
      port: handle.port,
      user: handle.user,
      identityFile: handle.identityFile,
      sshOptions: [
        `UserKnownHostsFile=${handle.knownHostsFile}`,
        'GlobalKnownHostsFile=/dev/null',
        'IdentitiesOnly=yes',
        `SetEnv=TMUX_TMPDIR=${tmuxTmpDir}`,
      ],
    },
  };
  config.remoteStateDir = remoteState;
  await saveConfig(stateDir, config);

  return {
    workspace,
    stateDir,
    remoteBase,
    remoteRoot,
    remoteState,
    tmuxTmpDir,
    hostAlias: HOST_ALIAS,
    async close(): Promise<void> {
      killTmuxServer(tmuxTmpDir);
      removeControlDir(stateDir);
      fs.rmSync(remoteBase, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    },
  };
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15000,
  intervalMs = 100,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
