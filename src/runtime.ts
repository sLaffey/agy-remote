/**
 * agy-remote core — Runtime assembly (M1-CONTRACT.md §2.1).
 *
 * Wires config + host allowlist + transport + jobs + sessions + audit for one
 * workspace. `transport()` / `jobs()` / `sessions()` share a single transport
 * instance and rebuild it when the resolved host changes.
 *
 * M1 note: `readOnly` is surfaced (context + status) but not yet enforced;
 * write-class interception lands with the file tools in M2.
 */
import path from 'node:path';
import { RemoteError } from './contract.js';
import type {
  AuditEntry,
  AuditLog,
  ConnectArgs,
  Config,
  HostRef,
  JobManager,
  OutputSlice,
  ProjectMapping,
  RemoteFs,
  ResolvedContext,
  Runtime,
  SessionManager,
  StatusReport,
  Transport,
} from './contract.js';
import { createAuditLog } from './audit/index.js';
import {
  defaultConfig,
  isHostAllowed,
  listSshConfigHosts,
  loadConfig,
  resolveProject,
  resolveStateDir,
  saveConfig,
} from './config/index.js';
import { createRemoteFs } from './fs/index.js';
import { createJobManager } from './jobs/index.js';
import { createSessionManager } from './sessions/index.js';
import { createSshTransport } from './transport/index.js';
import { sliceOutput as sliceOutputUtil, toBase64 } from './util/index.js';

const JOB_RUNNERS = new Set(['auto', 'tmux', 'nohup']);

export function createRuntime(opts: { workspacePath: string; env?: NodeJS.ProcessEnv }): Runtime {
  const workspacePath = path.resolve(opts.workspacePath);
  const stateDir = resolveStateDir(workspacePath, opts.env);

  let config: Config | null = null;
  let ctx: ResolvedContext | null = null;
  let transport: Transport | null = null;
  let transportKey = '';
  let transportCtx: ResolvedContext | null = null;
  let jobManager: JobManager | null = null;
  let sessionManager: SessionManager | null = null;
  let fsLayer: RemoteFs | null = null;
  const remoteHomeCache = new Map<string, string>();

  const describe = (err: unknown): string => {
    if (err instanceof RemoteError) return `${err.code}: ${err.message}`;
    return err instanceof Error ? err.message : String(err);
  };

  const transportKeyOf = (c: ResolvedContext): string =>
    JSON.stringify([
      c.stateDir,
      c.host,
      c.project.root,
      c.remoteStateDir,
      c.config.connectTimeoutSec,
      c.config.controlPersistSec,
    ]);

  const hostHint = (name: string): string =>
    `add "${name}" as a concrete Host in ~/.ssh/config, or declare it in config.hosts (hosts.<alias>.host)`;

  /** Resolve `~` in remoteStateDir; needs one remote round trip, cached per host. */
  const probeRemoteHome = async (c: ResolvedContext): Promise<string> => {
    const key = JSON.stringify([c.stateDir, c.host]);
    const cached = remoteHomeCache.get(key);
    if (cached) return cached;

    const probeCtx: ResolvedContext = {
      ...c,
      project: { host: c.project.host, root: '/' },
      remoteStateDir: '/tmp',
    };
    const probe = createSshTransport(probeCtx);
    try {
      const run = await probe.exec('printf %s "$HOME"');
      if (run.exitCode !== 0) {
        throw new RemoteError(
          'SSH_CONNECT_FAILED',
          `cannot read the remote home directory (exit ${run.exitCode ?? 'null'}): ${run.stderr.trim().slice(-300)}`,
          'check the remote login shell and that $HOME is set',
        );
      }
      const home = run.stdout.trim();
      if (home === '' || !path.posix.isAbsolute(home)) {
        throw new RemoteError(
          'SSH_CONNECT_FAILED',
          `remote $HOME is not an absolute path: "${home}"`,
          'set HOME for the remote login shell',
        );
      }
      remoteHomeCache.set(key, home);
      return home;
    } finally {
      await probe.close();
    }
  };

  /** One-shot probe: the root must exist, be a directory, and be enterable. */
  const verifyRemoteRoot = async (c: ResolvedContext, root: string): Promise<void> => {
    const probeCtx: ResolvedContext = {
      ...c,
      project: { host: c.project.host, root: '/' },
      remoteStateDir: '/tmp',
    };
    const probe = createSshTransport(probeCtx);
    try {
      const command =
        `R="$(printf '%s' '${toBase64(root)}' | base64 -d)"; ` +
        'test -d "$R" && cd -- "$R" 2>/dev/null && pwd -P';
      const run = await probe.exec(command);
      if (run.exitCode !== 0 || run.stdout.trim() === '') {
        throw new RemoteError(
          'INVALID_ARGUMENT',
          `remote root "${root}" is not an existing, enterable directory on ${c.host.host}`,
          'check the path: it must exist, be a directory, and be enterable by the ssh user',
        );
      }
    } finally {
      await probe.close();
    }
  };

  const expandRemoteStateDir = async (c: ResolvedContext): Promise<string> => {
    const raw = c.config.remoteStateDir;
    if (raw === '~' || raw.startsWith('~/')) {
      const home = await probeRemoteHome(c);
      const rest = raw === '~' ? '' : raw.slice(2);
      const joined = rest === '' ? home : `${home.replace(/\/+$/, '')}/${rest}`;
      return path.posix.normalize(joined);
    }
    if (!path.posix.isAbsolute(raw)) {
      throw new RemoteError(
        'CONFIG_INVALID',
        `config.remoteStateDir: must be absolute or start with "~/" (got "${raw}")`,
      );
    }
    return path.posix.normalize(raw);
  };

  const buildContext = async (
    cfg: Config,
    mapping: ProjectMapping,
    hostRef: HostRef,
  ): Promise<ResolvedContext> => {
    const base: ResolvedContext = {
      workspacePath,
      stateDir,
      config: cfg,
      host: hostRef,
      project: mapping,
      remoteStateDir: '/',
      readOnly: mapping.readOnly ?? false,
    };
    const remoteStateDir = await expandRemoteStateDir(base);
    return { ...base, remoteStateDir };
  };

  const hostRefFor = (name: string, cfg: Config, sshHosts: string[]): HostRef => {
    const declared = cfg.hosts[name];
    if (declared) return declared;
    if (sshHosts.includes(name)) return { host: name };
    throw new RemoteError('HOST_NOT_ALLOWED', `host "${name}" is not allowed`, hostHint(name));
  };

  const assertHostAllowed = (name: string, cfg: Config, sshHosts: string[]): void => {
    if (!isHostAllowed(name, cfg, sshHosts)) {
      throw new RemoteError(
        'HOST_NOT_ALLOWED',
        `host "${name}" is not in the allowlist`,
        `${hostHint(name)}; config.allowHosts narrows the allowlist further when set`,
      );
    }
  };

  const degradedContext = (): ResolvedContext => ({
    workspacePath,
    stateDir,
    config: config ?? defaultConfig(),
    host: { host: '' },
    project: { host: '', root: '' },
    remoteStateDir: '',
    readOnly: false,
  });

  const resolve = async (): Promise<ResolvedContext> => {
    const cfg = await loadConfig(stateDir);
    config = cfg;
    const mapping = resolveProject(cfg, workspacePath);
    const sshHosts = await listSshConfigHosts();
    assertHostAllowed(mapping.host, cfg, sshHosts);
    const hostRef = hostRefFor(mapping.host, cfg, sshHosts);
    const next = await buildContext(cfg, mapping, hostRef);
    ctx = next;
    return next;
  };

  const dropTransport = async (): Promise<void> => {
    const old = transport;
    transport = null;
    transportKey = '';
    transportCtx = null;
    jobManager = null;
    sessionManager = null;
    fsLayer = null;
    if (old) {
      try {
        await old.close();
      } catch {
        /* closing must never break a reconnect */
      }
    }
  };

  const getTransport = async (): Promise<Transport> => {
    const current = ctx ?? (await resolve());
    const key = transportKeyOf(current);
    if (!transport || key !== transportKey || transportCtx === null) {
      await dropTransport();
      transport = createSshTransport(current);
      transportKey = key;
      transportCtx = current;
    }
    return transport;
  };

  const connect = async (args: ConnectArgs): Promise<ResolvedContext> => {
    let cfg: Config;
    try {
      cfg = await loadConfig(stateDir);
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'CONFIG_MISSING') {
        cfg = defaultConfig();
      } else {
        throw err;
      }
    }

    const sshHosts = await listSshConfigHosts();
    const existing =
      cfg.projects[workspacePath] ?? cfg.projects[path.resolve(workspacePath)] ?? cfg.projects['default'];

    const wanted = args.host ?? cfg.defaultHost ?? existing?.host;
    if (typeof wanted !== 'string' || wanted.trim() === '') {
      throw new RemoteError(
        'INVALID_ARGUMENT',
        'host is required',
        'pass host (a concrete ~/.ssh/config alias or a host declared in config.hosts)',
      );
    }
    assertHostAllowed(wanted, cfg, sshHosts);
    const hostRef = hostRefFor(wanted, cfg, sshHosts);

    const root = args.root ?? existing?.root;
    if (typeof root !== 'string' || root.trim() === '') {
      throw new RemoteError(
        'INVALID_ARGUMENT',
        'root is required (absolute remote path)',
        'pass root, e.g. /home/user/project',
      );
    }
    if (root.includes('\0')) {
      throw new RemoteError('INVALID_ARGUMENT', 'root must not contain a NUL byte');
    }
    if (!path.posix.isAbsolute(root)) {
      throw new RemoteError('INVALID_ARGUMENT', `root must be an absolute remote path: ${root}`);
    }
    if (args.jobRunner !== undefined && !JOB_RUNNERS.has(args.jobRunner)) {
      throw new RemoteError('INVALID_ARGUMENT', 'jobRunner must be "auto", "tmux" or "nohup"');
    }

    const normRoot = path.posix.normalize(root).replace(/\/+$/, '') || '/';
    const mapping: ProjectMapping = {
      host: wanted,
      root: normRoot,
      readOnly: args.readOnly ?? existing?.readOnly ?? false,
    };
    const denyExec = args.denyExec ?? existing?.denyExec;
    if (denyExec !== undefined) mapping.denyExec = denyExec;
    const shell = args.shell ?? existing?.shell;
    if (shell !== undefined) mapping.shell = shell;
    const jobRunner = args.jobRunner ?? existing?.jobRunner;
    if (jobRunner !== undefined) mapping.jobRunner = jobRunner;

    // Verify the remote root BEFORE persisting anything: a typo must not be
    // written into config.json and then fail on every later exec.
    const draft: ResolvedContext = {
      workspacePath,
      stateDir,
      config: cfg,
      host: hostRef,
      project: mapping,
      remoteStateDir: '/',
      readOnly: mapping.readOnly ?? false,
    };
    await verifyRemoteRoot(draft, normRoot);
    const remoteStateDir = await expandRemoteStateDir(draft);

    cfg.projects[workspacePath] = mapping;
    await saveConfig(stateDir, cfg);
    config = cfg;

    await dropTransport();
    const next: ResolvedContext = { ...draft, remoteStateDir };
    ctx = next;
    return next;
  };

  const status = async (): Promise<StatusReport> => {
    try {
      const current = await resolve();
      const active = await getTransport();
      const capabilities = await active.capabilities();
      return {
        context: current,
        capabilities,
        connected: true,
        mode: 'remote',
        readOnly: current.readOnly,
      };
    } catch (err) {
      const fallback = ctx ?? degradedContext();
      return {
        context: fallback,
        capabilities: null,
        connected: false,
        mode: 'remote',
        readOnly: fallback.readOnly,
        error: describe(err),
      };
    }
  };

  // One audit instance for the runtime: the serialisation chain lives inside
  // the instance, so it must not be recreated per append.
  let auditLog: AuditLog | null = null;
  let auditEnabled: boolean | null = null;

  const audit: AuditLog = {
    async append(entry: AuditEntry): Promise<void> {
      let enabled = defaultConfig().audit;
      try {
        const cfg = config ?? (await loadConfig(stateDir));
        config = cfg;
        enabled = cfg.audit;
      } catch {
        /* no readable config yet: fall back to the default (audit on) */
      }
      if (!auditLog || auditEnabled !== enabled) {
        auditLog = createAuditLog(stateDir, enabled);
        auditEnabled = enabled;
      }
      await auditLog.append(entry);
    },
  };

  return {
    resolve,

    connect,

    status,

    async transport(): Promise<Transport> {
      return getTransport();
    },

    async jobs(): Promise<JobManager> {
      const active = await getTransport();
      if (!jobManager) {
        jobManager = createJobManager(transportCtx ?? (ctx ?? (await resolve())), active);
      }
      return jobManager;
    },

    async sessions(): Promise<SessionManager> {
      const active = await getTransport();
      if (!sessionManager) {
        sessionManager = createSessionManager(transportCtx ?? (ctx ?? (await resolve())), active);
      }
      return sessionManager;
    },

    async fs(): Promise<RemoteFs> {
      const active = await getTransport();
      if (!fsLayer) {
        fsLayer = createRemoteFs(transportCtx ?? (ctx ?? (await resolve())), active);
      }
      return fsLayer;
    },

    audit,

    sliceOutput(text: string, maxChars?: number): OutputSlice {
      const cap = maxChars ?? config?.maxOutputChars ?? defaultConfig().maxOutputChars;
      return sliceOutputUtil(text, cap);
    },
  };
}
