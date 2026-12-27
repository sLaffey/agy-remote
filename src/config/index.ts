/**
 * agy-remote core — configuration, project mapping and host allowlist.
 *
 * Public surface consumed by the runtime and the MCP tool layer.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RemoteError } from '../contract.js';
import type { Config, GuardConfig, GuardMode, HostRef, JobRunner, ProjectMapping } from '../contract.js';

/** Hard ceiling for `maxOutputChars`; anything above is CONFIG_INVALID. */
export const HARD_MAX_OUTPUT_CHARS = 9000;
const DEFAULT_MAX_OUTPUT_CHARS = 8000;
const DEFAULT_CONNECT_TIMEOUT_SEC = 10;
const DEFAULT_CONTROL_PERSIST_SEC = 60;
const DEFAULT_REMOTE_STATE_DIR = '~/.cache/agy-remote';

const JOB_RUNNERS: readonly JobRunner[] = ['auto', 'tmux', 'nohup'];

/* ------------------------------------------------------------------ state */

export function resolveStateDir(workspacePath: string, env?: NodeJS.ProcessEnv): string {
  const override = env?.AGY_REMOTE_STATE_DIR;
  if (typeof override === 'string' && override.trim() !== '') {
    return path.resolve(override);
  }
  return path.resolve(workspacePath, '.agents', 'agy-remote');
}

export function defaultConfig(): Config {
  return {
    version: 1,
    hosts: {},
    projects: {},
    maxOutputChars: DEFAULT_MAX_OUTPUT_CHARS,
    connectTimeoutSec: DEFAULT_CONNECT_TIMEOUT_SEC,
    controlPersistSec: DEFAULT_CONTROL_PERSIST_SEC,
    remoteStateDir: DEFAULT_REMOTE_STATE_DIR,
    audit: true,
  };
}

/* ------------------------------------------------------------- validation */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(field: string, message: string): RemoteError {
  return new RemoteError(
    'CONFIG_INVALID',
    `config.${field}: ${message}`,
    'fix the field in <stateDir>/config.json (or delete the file and re-run remote_connect)',
  );
}

function requireString(value: unknown, field: string, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(field, `${what} must be a non-empty string`);
  }
  return value;
}

function validateHostRef(value: unknown, field: string): HostRef {
  if (!isPlainObject(value)) throw invalid(field, 'must be an object');
  const ref: HostRef = { host: requireString(value.host, `${field}.host`, 'host') };
  if (/\s/.test(ref.host)) throw invalid(`${field}.host`, 'must not contain whitespace');

  if (value.user !== undefined) {
    ref.user = requireString(value.user, `${field}.user`, 'user');
    if (/\s/.test(ref.user)) throw invalid(`${field}.user`, 'must not contain whitespace');
  }
  if (value.port !== undefined) {
    if (typeof value.port !== 'number' || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
      throw invalid(`${field}.port`, 'must be an integer between 1 and 65535');
    }
    ref.port = value.port;
  }
  if (value.identityFile !== undefined) {
    ref.identityFile = requireString(value.identityFile, `${field}.identityFile`, 'identityFile');
  }
  if (value.sshOptions !== undefined) {
    if (!Array.isArray(value.sshOptions)) throw invalid(`${field}.sshOptions`, 'must be an array of strings');
    ref.sshOptions = value.sshOptions.map((opt, i) =>
      requireString(opt, `${field}.sshOptions[${i}]`, 'ssh option'),
    );
  }
  return ref;
}

function validateProject(value: unknown, field: string): ProjectMapping {
  if (!isPlainObject(value)) throw invalid(field, 'must be an object');
  const mapping: ProjectMapping = {
    host: requireString(value.host, `${field}.host`, 'host'),
    root: requireString(value.root, `${field}.root`, 'root'),
  };
  if (/\s/.test(mapping.host)) throw invalid(`${field}.host`, 'must not contain whitespace');
  if (!path.posix.isAbsolute(mapping.root)) {
    throw invalid(`${field}.root`, 'must be an absolute remote path');
  }
  if (mapping.root.includes('\0')) throw invalid(`${field}.root`, 'must not contain a NUL byte');
  if (value.readOnly !== undefined) {
    if (typeof value.readOnly !== 'boolean') throw invalid(`${field}.readOnly`, 'must be a boolean');
    mapping.readOnly = value.readOnly;
  }
  if (value.shell !== undefined) {
    mapping.shell = requireString(value.shell, `${field}.shell`, 'shell');
    if (/\s/.test(mapping.shell)) throw invalid(`${field}.shell`, 'must not contain whitespace');
  }
  if (value.jobRunner !== undefined) {
    if (typeof value.jobRunner !== 'string' || !JOB_RUNNERS.includes(value.jobRunner as JobRunner)) {
      throw invalid(`${field}.jobRunner`, 'must be one of "auto" | "tmux" | "nohup"');
    }
    mapping.jobRunner = value.jobRunner as JobRunner;
  }
  if (value.denyExec !== undefined) {
    if (typeof value.denyExec !== 'boolean') throw invalid(`${field}.denyExec`, 'must be a boolean');
    mapping.denyExec = value.denyExec;
  }
  return mapping;
}

function validateConfig(value: unknown): Config {
  if (!isPlainObject(value)) throw invalid('$', 'must be a JSON object');
  if (value.version !== 1) throw invalid('version', 'must be 1');

  const config = defaultConfig();

  if (value.defaultHost !== undefined) {
    config.defaultHost = requireString(value.defaultHost, 'defaultHost', 'defaultHost');
  }

  if (value.hosts !== undefined) {
    if (!isPlainObject(value.hosts)) throw invalid('hosts', 'must be an object keyed by host alias');
    for (const [key, raw] of Object.entries(value.hosts)) {
      if (key.trim() === '') throw invalid('hosts', 'host alias must not be empty');
      config.hosts[key] = validateHostRef(raw, `hosts.${key}`);
    }
  }

  if (value.projects !== undefined) {
    if (!isPlainObject(value.projects)) {
      throw invalid('projects', 'must be an object keyed by workspace path or "default"');
    }
    for (const [key, raw] of Object.entries(value.projects)) {
      if (key.trim() === '') throw invalid('projects', 'project key must not be empty');
      config.projects[key] = validateProject(raw, `projects.${JSON.stringify(key)}`);
    }
  }

  if (value.allowHosts !== undefined) {
    if (!Array.isArray(value.allowHosts)) throw invalid('allowHosts', 'must be an array of host names');
    config.allowHosts = value.allowHosts.map((entry, i) =>
      requireString(entry, `allowHosts[${i}]`, 'host name'),
    );
  }

  if (value.maxOutputChars !== undefined) {
    const n = value.maxOutputChars;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
      throw invalid('maxOutputChars', 'must be a positive integer');
    }
    if (n > HARD_MAX_OUTPUT_CHARS) {
      throw invalid('maxOutputChars', `must not exceed ${HARD_MAX_OUTPUT_CHARS} (host truncates at 10240)`);
    }
    config.maxOutputChars = n;
  }

  if (value.connectTimeoutSec !== undefined) {
    const n = value.connectTimeoutSec;
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
      throw invalid('connectTimeoutSec', 'must be a positive number of seconds');
    }
    config.connectTimeoutSec = n;
  }

  if (value.controlPersistSec !== undefined) {
    const n = value.controlPersistSec;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
      throw invalid('controlPersistSec', 'must be a non-negative number of seconds');
    }
    config.controlPersistSec = n;
  }

  if (value.remoteStateDir !== undefined) {
    const dir = requireString(value.remoteStateDir, 'remoteStateDir', 'remoteStateDir');
    if (dir.includes('\0')) throw invalid('remoteStateDir', 'must not contain a NUL byte');
    config.remoteStateDir = dir;
  }

  if (value.audit !== undefined) {
    if (typeof value.audit !== 'boolean') throw invalid('audit', 'must be a boolean');
    config.audit = value.audit;
  }

  if (value.guard !== undefined) {
    if (!isPlainObject(value.guard)) throw invalid('guard', 'must be an object');
    const guard: GuardConfig = {};
    const rawMode = value.guard.mode;
    if (rawMode !== undefined) {
      if (rawMode !== 'off' && rawMode !== 'deny' && rawMode !== 'ask') {
        throw invalid('guard.mode', 'must be one of "off" | "deny" | "ask"');
      }
      guard.mode = rawMode as GuardMode;
    }
    const rawAllowAgyFast = value.guard.allowAgyFast;
    if (rawAllowAgyFast !== undefined) {
      if (typeof rawAllowAgyFast !== 'boolean') {
        throw invalid('guard.allowAgyFast', 'must be a boolean');
      }
      guard.allowAgyFast = rawAllowAgyFast;
    }
    const rawPrefixes = value.guard.allowReadPrefixes;
    if (rawPrefixes !== undefined) {
      if (!Array.isArray(rawPrefixes)) {
        throw invalid('guard.allowReadPrefixes', 'must be an array of absolute path prefixes');
      }
      guard.allowReadPrefixes = rawPrefixes.map((entry, i) => {
        const prefix = requireString(entry, `guard.allowReadPrefixes[${i}]`, 'path prefix');
        if (!path.posix.isAbsolute(prefix)) {
          throw invalid(`guard.allowReadPrefixes[${i}]`, 'must be an absolute path');
        }
        return prefix;
      });
    }
    config.guard = guard;
  }

  return config;
}

/* -------------------------------------------------------------- load/save */

export async function loadConfig(stateDir: string): Promise<Config> {
  const file = path.join(stateDir, 'config.json');
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new RemoteError(
        'CONFIG_MISSING',
        `no configuration at ${file}`,
        'run remote_connect for this workspace to create it',
      );
    }
    throw new RemoteError(
      'CONFIG_INVALID',
      `cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`,
      'check permissions on the state directory',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw invalid('$', `not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  return validateConfig(parsed);
}

export async function saveConfig(stateDir: string, config: Config): Promise<void> {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const file = path.join(stateDir, 'config.json');
  const tmp = `${file}.tmp-${process.pid}`;
  const body = `${JSON.stringify(config, null, 2)}\n`;
  await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, file);
}

/* --------------------------------------------------------- project mapping */

export function resolveProject(config: Config, workspacePath: string): ProjectMapping {
  const projects = config.projects ?? {};
  for (const key of [workspacePath, path.resolve(workspacePath)]) {
    const mapping = projects[key];
    if (mapping) return mapping;
  }
  const fallback = projects['default'];
  if (fallback) return fallback;

  throw new RemoteError(
    'PROJECT_UNMAPPED',
    `no project mapping for workspace ${workspacePath}`,
    'run remote_connect for this workspace, or add a "default" entry to config.projects',
  );
}

/* --------------------------------------------------------- host allowlist */

/**
 * Concrete `Host` aliases from an ssh_config (default `~/.ssh/config`).
 * Patterns containing `*`, `?`, `!` or quotes are never returned; `Include` is
 * not followed (a host hidden behind an Include must be declared in config.hosts).
 */
export async function listSshConfigHosts(sshConfigPath?: string): Promise<string[]> {
  const file = sshConfigPath ?? path.join(os.homedir(), '.ssh', 'config');
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return [];
  }

  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const match = /^\s*host\s+(.+)$/i.exec(rawLine);
    if (!match) continue;
    const rest = match[1] ?? '';
    for (const token of rest.split(/\s+/)) {
      if (token === '') continue;
      if (/[*?!'"]/.test(token)) continue;
      if (seen.has(token)) continue;
      seen.add(token);
      hosts.push(token);
    }
  }
  return hosts;
}

/**
 * Allowed hosts = concrete ~/.ssh/config aliases ∪ hosts declared in the
 * plugin config; when `allowHosts` is set, the intersection with it.
 * Bare IPs / arbitrary strings are rejected unless they are in that set.
 */
export function isHostAllowed(host: string, config: Config, sshConfigHosts: string[]): boolean {
  if (typeof host !== 'string') return false;
  const name = host.trim();
  if (name === '' || /[\s*?!]/.test(name)) return false;

  const declared = new Set<string>(sshConfigHosts);
  for (const [alias, ref] of Object.entries(config.hosts ?? {})) {
    declared.add(alias);
    if (ref && typeof ref.host === 'string' && ref.host !== '') declared.add(ref.host);
  }
  if (!declared.has(name)) return false;

  if (config.allowHosts !== undefined) {
    if (!config.allowHosts.includes(name)) return false;
  }
  return true;
}
