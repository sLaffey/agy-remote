/**
 * agy-remote M3 guard — pure decision logic for whole-session remote mode.
 *
 * The guard hook is a strong nudge, never a security boundary: every failure
 * mode is fail-open (see src/guard/hook.ts). `decide` and `sessionMessage` are
 * pure functions: no fs, no process, no clock.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { GuardMode } from '../contract.js';

export type GuardState = {
  /** True when this workspace has a project mapping in config.json. */
  remote: boolean;
  host: string;
  root: string;
  readOnly: boolean;
  /** 'off' | 'deny' | 'ask'; defaults to 'deny'. */
  mode: GuardMode;
  allowAgyFast: boolean;
  allowReadPrefixes: string[];
  /** Antigravity spill directory prefix; local read_file stays allowed here. */
  brainPrefix: string;
};

export type GuardDecision =
  | { kind: 'none' }
  | { kind: 'deny'; reason: string }
  | { kind: 'ask'; reason: string };

export type GuardCall = { toolName?: string; toolArgs?: Record<string, unknown> };

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_WALK_UP = 32;
const CONFIG_REL = path.join('.agents', 'agy-remote', 'config.json');

const REMOTE = 'mcp_agy-remote_remote_';
const EXEC = `${REMOTE}exec`;
const SHELL_EXEC = `${REMOTE}shell_exec`;
const JOB_START = `${REMOTE}job_start`;
const READ = `${REMOTE}read`;
const WRITE = `${REMOTE}write`;
const EDIT = `${REMOTE}edit`;
const SEARCH = `${REMOTE}search`;

/* ------------------------------------------------------------------ helpers */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function defaultReadFile(absPath: string): string | null {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return null;
    return fs.readFileSync(absPath, 'utf8');
  } catch {
    return null;
  }
}

type LocatedConfig = { configPath: string; raw: string | null };

function locateConfig(
  cwd: string,
  env: NodeJS.ProcessEnv,
  readFile: (absPath: string) => string | null,
  injected: boolean,
): LocatedConfig | null {
  const readIfMock = (candidate: string, present: boolean): LocatedConfig | null => {
    if (injected) {
      const raw = readFile(candidate);
      return raw === null ? null : { configPath: candidate, raw };
    }
    return present ? { configPath: candidate, raw: readFile(candidate) } : null;
  };

  const override = env.AGY_REMOTE_STATE_DIR;
  if (typeof override === 'string' && override.trim() !== '') {
    const trimmed = override.trim();
    const stateDir = path.isAbsolute(trimmed)
      ? path.normalize(trimmed)
      : path.resolve(cwd !== '' ? cwd : '.', trimmed);
    const candidate = path.join(stateDir, 'config.json');
    return readIfMock(candidate, fs.existsSync(candidate));
  }

  if (cwd === '') return null;

  let dir = path.resolve(cwd);
  for (let i = 0; i < MAX_WALK_UP; i++) {
    const candidate = path.join(dir, CONFIG_REL);
    const found = readIfMock(candidate, fs.existsSync(candidate));
    if (found) return found;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function parseConfig(raw: string): Record<string, unknown> | null {
  if (Buffer.byteLength(raw, 'utf8') > MAX_CONFIG_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseGuardMode(value: unknown): GuardMode {
  return value === 'off' || value === 'ask' || value === 'deny' ? value : 'deny';
}

function parseAllowReadPrefixes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item === '' || item.includes('\0')) continue;
    if (!path.isAbsolute(item)) continue;
    out.push(item);
  }
  return out;
}

type Mapping = { host: string; root: string; readOnly: boolean };

function readMapping(entry: unknown): Mapping | null {
  if (!isRecord(entry)) return null;
  const { host, root } = entry;
  if (typeof host !== 'string' || host === '') return null;
  if (typeof root !== 'string' || root === '') return null;
  return { host, root, readOnly: entry.readOnly === true };
}

function findMapping(projects: Record<string, unknown>, cwd: string): Mapping | null {
  const normCwd = path.resolve(cwd);
  const exactKeys = cwd === normCwd ? [cwd] : [cwd, normCwd];
  for (const key of exactKeys) {
    if (hasOwn(projects, key)) {
      const mapping = readMapping(projects[key]);
      if (mapping) return mapping;
    }
  }

  let dir = path.dirname(normCwd);
  for (let i = 0; i < MAX_WALK_UP; i++) {
    if (hasOwn(projects, dir)) {
      const mapping = readMapping(projects[dir]);
      if (mapping) return mapping;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  if (hasOwn(projects, 'default')) {
    const mapping = readMapping(projects['default']);
    if (mapping) return mapping;
  }
  return null;
}

/* --------------------------------------------------------------- state load */

export function resolveGuardState(opts: {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  readFile?: (absPath: string) => string | null;
}): GuardState {
  const env = opts.env ?? {};
  const cwd = typeof opts.cwd === 'string' && opts.cwd !== '' ? opts.cwd : '';
  const brainPrefix = `${env.HOME ?? ''}/.gemini/antigravity-cli/brain/`;
  const base: GuardState = {
    remote: false,
    host: '',
    root: '',
    readOnly: false,
    mode: 'deny',
    allowAgyFast: false,
    allowReadPrefixes: [],
    brainPrefix,
  };

  try {
    const injected = typeof opts.readFile === 'function';
    const readFile = opts.readFile ?? defaultReadFile;
    const located = locateConfig(cwd, env, readFile, injected);
    if (!located || located.raw === null) return base;

    const config = parseConfig(located.raw);
    if (!config) return base;

    const guard = isRecord(config.guard) ? config.guard : {};
    const mode = parseGuardMode(guard.mode);
    const allowAgyFast = guard.allowAgyFast === true;
    const allowReadPrefixes = parseAllowReadPrefixes(guard.allowReadPrefixes);

    const projects = isRecord(config.projects) ? config.projects : {};
    const mapping = cwd !== '' ? findMapping(projects, cwd) : readMapping(projects['default']);
    if (!mapping) {
      return { ...base, mode, allowAgyFast, allowReadPrefixes };
    }

    return {
      remote: true,
      host: mapping.host,
      root: mapping.root,
      readOnly: mapping.readOnly,
      mode,
      allowAgyFast,
      allowReadPrefixes,
      brainPrefix,
    };
  } catch {
    return base;
  }
}

/* ---------------------------------------------------------------- path check */

function normalizePosix(p: string): string {
  let norm = path.posix.normalize(p);
  if (norm.startsWith('//')) norm = '/' + norm.replace(/^\/+/, '');
  if (norm.length > 1 && norm.endsWith('/')) norm = norm.replace(/\/+$/, '') || '/';
  return norm;
}

function isUnderPrefix(candidate: string, prefix: string): boolean {
  if (typeof candidate !== 'string' || candidate === '' || candidate.includes('\0')) return false;
  if (typeof prefix !== 'string' || prefix === '' || !path.posix.isAbsolute(prefix)) return false;
  if (!path.posix.isAbsolute(candidate)) return false;
  const normPrefix = normalizePosix(prefix);
  const normCandidate = normalizePosix(candidate);
  if (normPrefix === '/') return normCandidate.startsWith('/');
  return normCandidate === normPrefix || normCandidate.startsWith(`${normPrefix}/`);
}

function isAllowedLocalRead(readPath: string, state: GuardState): boolean {
  if (isUnderPrefix(readPath, state.brainPrefix)) return true;
  for (const prefix of state.allowReadPrefixes) {
    if (isUnderPrefix(readPath, prefix)) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ decision */

function contextLine(state: GuardState): string {
  return `remote mode is ON for this workspace (${state.host}:${state.root}).`;
}

const RUN_COMMAND_REASON = `run_command is blocked here: run commands on the remote host with ${EXEC} (one-shot) or ${SHELL_EXEC} (persistent shell); for long-running tasks use ${JOB_START}.`;
const WRITE_FILE_REASON = `write_file is blocked here: write remote files with ${WRITE} instead of changing the local workspace.`;
const EDIT_FILE_REASON = `edit_file is blocked here: edit remote files with ${EDIT} (use dryRun first to review the diff).`;
const READ_FILE_REASON = `read_file is blocked for local paths here: read remote files with ${READ} (or search with remote_search). Only Antigravity's spill directory and configured allowReadPrefixes stay readable.`;
const AGY_FAST_REASON = `agy-fast tools are blocked here: use ${SEARCH} to search, ${READ} to read, ${WRITE} to write or ${EDIT} to edit on the remote host.`;
const CALL_MCP_AGY_FAST_REASON = `call_mcp_tool to agy-fast is blocked here: use ${SEARCH} to search, ${READ} to read, ${WRITE} to write or ${EDIT} to edit on the remote host.`;

export function decide(state: GuardState, call: GuardCall): GuardDecision {
  const none: GuardDecision = { kind: 'none' };
  if (!state.remote) return none;
  if (state.mode === 'off') return none;

  const toolName = typeof call.toolName === 'string' ? call.toolName.trim() : '';
  if (toolName === '') return none;
  const toolArgs = isRecord(call.toolArgs) ? call.toolArgs : {};

  // Never block our own remote tools.
  if (toolName.startsWith(REMOTE)) return none;

  const block = (detail: string): GuardDecision => ({
    kind: state.mode === 'ask' ? 'ask' : 'deny',
    reason: `${contextLine(state)} ${detail}`,
  });

  if (toolName === 'run_command') return block(RUN_COMMAND_REASON);
  if (toolName === 'write_file') return block(WRITE_FILE_REASON);
  if (toolName === 'edit_file') return block(EDIT_FILE_REASON);

  if (toolName === 'read_file') {
    const readPath = typeof toolArgs.Path === 'string' ? toolArgs.Path : '';
    if (readPath !== '' && isAllowedLocalRead(readPath, state)) return none;
    return block(READ_FILE_REASON);
  }

  if (toolName === 'call_mcp_tool') {
    if (state.allowAgyFast) return none;
    let serialized = '';
    try {
      serialized = JSON.stringify(toolArgs) ?? '';
    } catch {
      serialized = '';
    }
    if (/agy-fast/.test(serialized)) return block(CALL_MCP_AGY_FAST_REASON);
    return none;
  }

  if (toolName.startsWith('mcp_agy-fast_')) {
    if (state.allowAgyFast) return none;
    return block(AGY_FAST_REASON);
  }

  return none;
}

/* ------------------------------------------------------------- session text */

export function sessionMessage(state: GuardState): string {
  if (!state.remote) {
    return '[agy-remote] remote mode OFF (AGY_REMOTE_SESSION_OFF) — this workspace has no agy-remote project mapping. Call mcp_agy-remote_remote_connect(host, root) to attach it, or ignore this plugin.';
  }

  const lines = [
    `[agy-remote] remote mode ON (AGY_REMOTE_SESSION_OK) — this workspace is attached to ${state.host}:${state.root} (readOnly=${state.readOnly}).`,
    'Project work must go through the remote tools: mcp_agy-remote_remote_exec / _shell_exec (commands), _job_start / _status / _output / _cancel (long tasks), _read / _write / _edit / _search / _fs (files), _status (attach info).',
    'Local run_command / read_file / write_file / edit_file and agy-fast tools are blocked by a guard hook. If a local tool is genuinely needed, tell the user instead of working around the block.',
    'Anything that may run longer than ~60 s must use remote_job_start, not remote_exec.',
  ];
  if (state.mode === 'off') {
    lines.push('Guard mode is "off": local tools are NOT blocked this session.');
  }
  return lines.join('\n');
}
