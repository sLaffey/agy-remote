/**
 * agy-remote — M1 shared contract (FROZEN).
 *
 * Both the "core" (config / transport / session / jobs / audit / util) and the
 * "surface" (mcp / tools / entry) implement against this file.
 *
 * Rules:
 *  - Additive changes only (new optional fields / new types). Never change or
 *    remove existing semantics. If a change is truly required, STOP and report it
 *    instead of editing this file.
 *  - No runtime dependencies. Node >= 20.
 */

export const MARKER_PREFIX = '__AGY_REMOTE_END_';
export const MARKER_RE_SOURCE = '^' + MARKER_PREFIX + '([0-9a-f]{32})__ (\\d+)$';

/* ------------------------------------------------------------------ config */

export type HostRef = {
  /** ssh destination: an ~/.ssh/config Host alias or a config-declared host. */
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
  /** Extra `-o` options, e.g. ["ProxyJump=bastion"]. */
  sshOptions?: string[];
};

export type JobRunner = 'auto' | 'tmux' | 'nohup';

export type ProjectMapping = {
  host: string;
  /** Absolute remote root. Every remote path must resolve inside it. */
  root: string;
  readOnly?: boolean;
  /** Remote shell for the persistent shell; default "bash" when present, else "sh". */
  shell?: string;
  jobRunner?: JobRunner;
  /**
   * Strict read-only (added for M2/D18): when true together with `readOnly`, the
   * command-class tools (exec / shell / job start) are refused with READ_ONLY.
   */
  denyExec?: boolean;
};

export type Config = {
  version: 1;
  defaultHost?: string;
  hosts: Record<string, HostRef>;
  /** Key: absolute workspace path, or the literal "default". */
  projects: Record<string, ProjectMapping>;
  /** Optional narrowing of the host allowlist. */
  allowHosts?: string[];
  /** Payload cap per tool result. Default 8000, hard maximum 9000. */
  maxOutputChars: number;
  connectTimeoutSec: number;
  controlPersistSec: number;
  /** Remote state dir; "~" allowed, default "~/.cache/agy-remote". */
  remoteStateDir: string;
  audit: boolean;
  /** Guard-rail hooks for whole-session remote mode (added for M3). */
  guard?: GuardConfig;
};

export type ResolvedContext = {
  workspacePath: string;
  /** Absolute local state dir (workspace-local: <workspace>/.agents/agy-remote). */
  stateDir: string;
  config: Config;
  host: HostRef;
  project: ProjectMapping;
  /** Absolute remote state dir (no "~"). */
  remoteStateDir: string;
  readOnly: boolean;
};

/* --------------------------------------------------------------- transport */

export type Capabilities = {
  hostname: string;
  user: string;
  shell: string;
  tmux: boolean;
  rg: boolean;
  rsync: boolean;
  base64: boolean;
};

export type ExecOptions = {
  /** Remote working directory; must resolve inside the project root. */
  cwd?: string;
  timeoutSec?: number;
};

export type ExecResult = {
  stdout: string;
  stderr: string;
  /** null when the process was killed locally before an exit code was seen. */
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  /** True when local ssh was killed on timeout, so the remote command may still run. */
  remoteMayStillRun: boolean;
  /** True when output was capped in memory to protect the server (added for M4). */
  truncated?: boolean;
  /** Bytes dropped by the in-memory cap (added for M4). */
  omittedBytes?: number;
};

export type ShellRunOptions = { timeoutSec?: number };

export type ShellResult = {
  /** stdout and stderr merged, in order. */
  output: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  /** True when a previous timeout forced the shell to be abandoned and recreated. */
  shellRespawned: boolean;
  /** Human-readable note, e.g. "shell was abandoned after timeout; cwd/env lost". */
  note?: string;
  /** True when output was capped in memory to protect the server (added for M4). */
  truncated?: boolean;
  /** Characters dropped by the in-memory cap (added for M4). */
  omittedChars?: number;
};

export type ShellState = {
  alive: boolean;
  /** Remote cwd of the persistent shell, or "" when unknown. */
  cwd: string;
  respawnCount: number;
};

export interface Shell {
  /** Serialised per shell: concurrent calls are queued, never interleaved. */
  run(command: string, opts?: ShellRunOptions): Promise<ShellResult>;
  state(): Promise<ShellState>;
  close(): Promise<void>;
}

export interface Transport {
  readonly kind: 'ssh';
  /** One-shot command in a fresh channel; no state is kept. */
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
  /** Lazily created persistent shell for this transport. */
  shell(): Promise<Shell>;
  capabilities(): Promise<Capabilities>;
  close(): Promise<void>;
}

/* -------------------------------------------------------------------- jobs */

export type JobStatus = 'running' | 'done' | 'failed' | 'unknown';

export type JobInfo = {
  jobId: string;
  name?: string;
  runner: 'tmux' | 'nohup';
  /** tmux session name when runner === "tmux". */
  session?: string;
  host: string;
  cwd: string;
  command: string;
  /** ISO-8601 UTC. */
  startedAt: string;
  status: JobStatus;
  exitCode: number | null;
  logBytes: number;
};

export type JobStartOptions = {
  command: string;
  cwd?: string;
  name?: string;
  runner?: JobRunner;
};

export type JobOutputOptions = {
  /** Byte offset to read from (mutually exclusive with tailBytes). */
  offset?: number;
  /** Read the last N bytes instead. */
  tailBytes?: number;
  maxChars?: number;
};

export type JobOutput = {
  text: string;
  totalBytes: number;
  /** Bytes actually returned in `text` (after character slicing). */
  returnedBytes: number;
  /** Bytes read from the log for this window, before character slicing (added for paging). */
  windowBytes?: number;
  truncated: boolean;
  status: JobStatus;
  exitCode: number | null;
};

export interface JobManager {
  start(opts: JobStartOptions): Promise<JobInfo>;
  status(jobId: string): Promise<JobInfo>;
  output(jobId: string, opts?: JobOutputOptions): Promise<JobOutput>;
  cancel(jobId: string): Promise<{ jobId: string; cancelled: boolean; detail: string }>;
  list(): Promise<JobInfo[]>;
}

/* ---------------------------------------------------------------- sessions */

export type SessionInfo = {
  name: string;
  windows: number;
  /** ISO-8601 UTC or "" when unknown. */
  createdAt: string;
  attached: boolean;
};

export interface SessionManager {
  /** Only sessions in this plugin's namespace (prefix "agy-remote-"). */
  list(): Promise<SessionInfo[]>;
  kill(name: string): Promise<{ name: string; killed: boolean; detail: string }>;
}

/* ------------------------------------------------------------------- audit */

export type AuditEntry = {
  /** ISO-8601 UTC. */
  ts: string;
  tool: string;
  host: string;
  cwd?: string;
  /** Already redacted and length-capped by the caller. */
  command?: string;
  exitCode?: number | null;
  durationMs?: number;
  truncated?: boolean;
  jobId?: string;
  /** tmux session name, for session-scoped tools (added for D2). */
  session?: string;
  /** Remote path a file-layer tool touched (added for M2). */
  path?: string;
  /** Bytes read or written by a file-layer tool (added for M2). */
  bytes?: number;
  /** True when a mutation-class call only produced a diff (added for M2). */
  dryRun?: boolean;
  error?: string;
};

export interface AuditLog {
  append(entry: AuditEntry): Promise<void>;
}

/* ------------------------------------------------------------------ output */

export type OutputSlice = {
  text: string;
  truncated: boolean;
  originalChars: number;
  omittedChars: number;
};

/* ----------------------------------------------------------------- runtime */

export type ConnectArgs = {
  host?: string;
  root?: string;
  readOnly?: boolean;
  shell?: string;
  jobRunner?: JobRunner;
  /** Strict read-only: also refuse command-class tools (added for M2/D18). */
  denyExec?: boolean;
};

export type StatusReport = {
  context: ResolvedContext;
  /** null when the host could not be reached. */
  capabilities: Capabilities | null;
  connected: boolean;
  mode: 'remote';
  readOnly: boolean;
  /** Present when the connection failed. */
  error?: string;
};

export interface Runtime {
  /** Load config and resolve the project mapping for this workspace. */
  resolve(): Promise<ResolvedContext>;
  /** Create or update this workspace's project mapping (persisted to config). */
  connect(args: ConnectArgs): Promise<ResolvedContext>;
  status(): Promise<StatusReport>;
  /** Shared transport for the resolved host (created lazily, reused). */
  transport(): Promise<Transport>;
  jobs(): Promise<JobManager>;
  sessions(): Promise<SessionManager>;
  readonly audit: AuditLog;
  /** Head+tail slice that keeps the payload under maxChars. */
  sliceOutput(text: string, maxChars?: number): OutputSlice;
  /** Remote file layer (added for M2). Optional so M1 implementations stay valid. */
  fs?(): Promise<RemoteFs>;
}

/* ------------------------------------------------------------ guard (M3) */

export type GuardMode = 'off' | 'deny' | 'ask';

/**
 * Guard-rail configuration for whole-session remote mode. Hooks are fail-open
 * by design, so this is a strong nudge, never a security boundary.
 */
export type GuardConfig = {
  /** Default "deny" when a project mapping exists for the workspace. */
  mode?: GuardMode;
  /** Keep agy-fast tools usable in remote mode (default false). */
  allowAgyFast?: boolean;
  /** Extra absolute path prefixes where local `read_file` stays allowed. */
  allowReadPrefixes?: string[];
};

/* --------------------------------------------------------------- fs (M2) */

export type ReadRange = { startLine?: number; endLine?: number };
export type ReadOptions = { ranges?: ReadRange[]; maxBytesPerFile?: number; encoding?: 'utf8' | 'base64' };
export type ReadFileResult = {
  path: string;
  bytes: number;
  truncated: boolean;
  binary: boolean;
  encoding: 'utf8' | 'base64';
  content: string;
  lines?: number;
  error?: string;
};
export type WriteOptions = { overwrite?: boolean; backup?: boolean; mode?: string };
export type WriteResult = { path: string; bytes: number; created: boolean; backupPath?: string; mode?: string };
export type EditHunk = {
  target: string;
  replacement: string;
  startLine?: number;
  endLine?: number;
  replaceAll?: boolean;
};
export type EditSpec = { path: string; hunks?: EditHunk[]; create?: string };
export type EditOptions = {
  dryRun?: boolean;
  bestEffort?: boolean;
  verify?: string;
  verifyTimeoutSec?: number;
};
export type EditFileResult = {
  path: string;
  applied: number;
  created: boolean;
  diff: string;
  bytesBefore: number;
  bytesAfter: number;
  error?: string;
};
export type EditResult = {
  files: EditFileResult[];
  committed: boolean;
  rolledBack: boolean;
  verify?: { command: string; exitCode: number | null; output: string; timedOut: boolean };
};
export type SearchQuery = {
  type: 'text' | 'regex' | 'glob' | 'files_with_matches' | 'count';
  pattern: string;
  path?: string;
  glob?: string;
  caseSensitive?: boolean;
  contextLines?: number;
  maxResults?: number;
};
export type SearchHit = { path: string; line?: number; text?: string; count?: number };
export type SearchQueryResult = {
  query: SearchQuery;
  hits: SearchHit[];
  truncated: boolean;
  engine: 'rg' | 'grep';
  error?: string;
};
export type FsOp = {
  op: 'stat' | 'list' | 'mkdir' | 'mv' | 'rm' | 'exists';
  path: string;
  to?: string;
  recursive?: boolean;
};
export type FsEntry = {
  name: string;
  type: 'file' | 'dir' | 'link' | 'other';
  bytes?: number;
  mode?: string;
  mtime?: string;
};
export type FsOpResult = {
  op: FsOp['op'];
  path: string;
  ok: boolean;
  detail?: string;
  entries?: FsEntry[];
  stat?: FsEntry & { path: string };
};

export interface RemoteFs {
  read(paths: string[], opts?: ReadOptions): Promise<ReadFileResult[]>;
  write(path: string, content: string, opts?: WriteOptions): Promise<WriteResult>;
  edit(edits: EditSpec[], opts?: EditOptions): Promise<EditResult>;
  search(queries: SearchQuery[], opts?: { maxChars?: number }): Promise<SearchQueryResult[]>;
  fs(ops: FsOp[]): Promise<FsOpResult[]>;
}
/* ------------------------------------------------------------------ errors */

export type RemoteErrorCode =
  | 'CONFIG_MISSING'
  | 'CONFIG_INVALID'
  | 'PROJECT_UNMAPPED'
  | 'HOST_NOT_ALLOWED'
  | 'PATH_OUTSIDE_ROOT'
  | 'READ_ONLY'
  | 'SSH_AUTH_FAILED'
  | 'SSH_CONNECT_FAILED'
  | 'REMOTE_MISSING_TOOL'
  | 'TIMEOUT'
  | 'JOB_NOT_FOUND'
  | 'SESSION_NOT_FOUND'
  | 'INVALID_ARGUMENT'
  | 'INTERNAL';

export class RemoteError extends Error {
  readonly code: RemoteErrorCode;
  readonly hint?: string;

  constructor(code: RemoteErrorCode, message: string, hint?: string) {
    super(message);
    this.name = 'RemoteError';
    this.code = code;
    this.hint = hint;
  }
}
