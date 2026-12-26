/**
 * Programmable fakes implementing the frozen `src/contract.ts` interfaces.
 * Protocol tests drive the MCP server through these only: no core, no SSH.
 */

import type {
  AuditEntry,
  AuditLog,
  Capabilities,
  ConnectArgs,
  EditOptions,
  EditResult,
  EditSpec,
  ExecOptions,
  ExecResult,
  FsOp,
  FsOpResult,
  JobInfo,
  JobManager,
  JobOutput,
  JobOutputOptions,
  JobStartOptions,
  OutputSlice,
  ReadFileResult,
  ReadOptions,
  RemoteFs,
  ResolvedContext,
  Runtime,
  SearchQuery,
  SearchQueryResult,
  SessionInfo,
  SessionManager,
  Shell,
  ShellResult,
  ShellRunOptions,
  ShellState,
  StatusReport,
  Transport,
  WriteOptions,
  WriteResult,
} from '../../src/contract.js';

/** Reference head+tail slice, independent from core's implementation. */
export function referenceSlice(text: string, maxChars?: number): OutputSlice {
  const originalChars = text.length;
  const cap = maxChars === undefined ? 8000 : Math.max(0, Math.floor(maxChars));
  if (originalChars <= cap) {
    return { text, truncated: false, originalChars, omittedChars: 0 };
  }
  const head = Math.floor(cap * 0.6);
  const tail = cap - head;
  const sliced = text.slice(0, head) + text.slice(originalChars - tail);
  return {
    text: sliced,
    truncated: true,
    originalChars,
    omittedChars: originalChars - sliced.length,
  };
}

export function makeContext(overrides: Partial<ResolvedContext> = {}): ResolvedContext {
  return {
    workspacePath: '/work/proj',
    stateDir: '/work/proj/.agents/agy-remote',
    config: {
      version: 1,
      hosts: { prod: { host: 'prod', user: 'dev' } },
      projects: { '/work/proj': { host: 'prod', root: '/srv/app' } },
      maxOutputChars: 8000,
      connectTimeoutSec: 10,
      controlPersistSec: 60,
      remoteStateDir: '~/.cache/agy-remote',
      audit: true,
    },
    host: { host: 'prod', user: 'dev' },
    project: { host: 'prod', root: '/srv/app' },
    remoteStateDir: '/home/dev/.cache/agy-remote',
    readOnly: false,
    ...overrides,
  };
}

export function makeCapabilities(overrides: Partial<Capabilities> = {}): Capabilities {
  return {
    hostname: 'prod-box',
    user: 'dev',
    shell: '/bin/bash',
    tmux: true,
    rg: true,
    rsync: false,
    base64: true,
    ...overrides,
  };
}

export function makeJobInfo(overrides: Partial<JobInfo> = {}): JobInfo {
  return {
    jobId: 'job-1',
    name: 'build',
    runner: 'tmux',
    session: 'agy-remote-job-1',
    host: 'prod',
    cwd: '/srv/app',
    command: 'npm test',
    startedAt: '2026-12-26T00:00:00.000Z',
    status: 'running',
    exitCode: null,
    logBytes: 0,
    ...overrides,
  };
}

export class FakeAuditLog implements AuditLog {
  readonly entries: AuditEntry[] = [];
  failure: unknown = null;

  async append(entry: AuditEntry): Promise<void> {
    if (this.failure !== null) throw this.failure;
    this.entries.push({ ...entry });
  }
}

export class FakeShell implements Shell {
  readonly runCalls: Array<{ command: string; opts?: ShellRunOptions }> = [];
  readonly stateCalls: number[] = [];
  runResult: ShellResult = {
    output: '',
    exitCode: 0,
    durationMs: 1,
    timedOut: false,
    shellRespawned: false,
  };
  stateResult: ShellState = { alive: true, cwd: '/srv/app', respawnCount: 0 };
  runFailure: unknown = null;
  stateFailure: unknown = null;
  closed = false;

  async run(command: string, opts?: ShellRunOptions): Promise<ShellResult> {
    this.runCalls.push({ command, ...(opts !== undefined ? { opts } : {}) });
    if (this.runFailure !== null) throw this.runFailure;
    return this.runResult;
  }

  async state(): Promise<ShellState> {
    this.stateCalls.push(this.stateCalls.length);
    if (this.stateFailure !== null) throw this.stateFailure;
    return this.stateResult;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export class FakeTransport implements Transport {
  readonly kind = 'ssh' as const;
  readonly execCalls: Array<{ command: string; opts?: ExecOptions }> = [];
  readonly shellStub = new FakeShell();
  execResult: ExecResult = {
    stdout: '',
    stderr: '',
    exitCode: 0,
    durationMs: 1,
    timedOut: false,
    remoteMayStillRun: false,
  };
  capabilitiesResult: Capabilities = makeCapabilities();
  execFailure: unknown = null;
  shellFailure: unknown = null;
  closed = false;

  async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    this.execCalls.push({ command, ...(opts !== undefined ? { opts } : {}) });
    if (this.execFailure !== null) throw this.execFailure;
    return this.execResult;
  }

  async shell(): Promise<Shell> {
    if (this.shellFailure !== null) throw this.shellFailure;
    return this.shellStub;
  }

  async capabilities(): Promise<Capabilities> {
    return this.capabilitiesResult;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export class FakeJobManager implements JobManager {
  readonly startCalls: JobStartOptions[] = [];
  readonly statusCalls: string[] = [];
  readonly outputCalls: Array<{ jobId: string; opts?: JobOutputOptions }> = [];
  readonly cancelCalls: string[] = [];
  readonly listCalls: number[] = [];
  startResult: JobInfo = makeJobInfo();
  statusResult: JobInfo = makeJobInfo();
  outputResult: JobOutput = {
    text: '',
    totalBytes: 0,
    returnedBytes: 0,
    truncated: false,
    status: 'running',
    exitCode: null,
  };
  cancelResult = { jobId: 'job-1', cancelled: true, detail: 'tmux session killed' };
  listResult: JobInfo[] = [makeJobInfo()];
  failures = new Map<string, unknown>();

  private maybeFail(name: string): void {
    const failure = this.failures.get(name);
    if (failure !== undefined) throw failure;
  }

  async start(opts: JobStartOptions): Promise<JobInfo> {
    this.startCalls.push({ ...opts });
    this.maybeFail('start');
    return this.startResult;
  }

  async status(jobId: string): Promise<JobInfo> {
    this.statusCalls.push(jobId);
    this.maybeFail('status');
    return this.statusResult;
  }

  async output(jobId: string, opts?: JobOutputOptions): Promise<JobOutput> {
    this.outputCalls.push({ jobId, ...(opts !== undefined ? { opts } : {}) });
    this.maybeFail('output');
    return this.outputResult;
  }

  async cancel(jobId: string): Promise<{ jobId: string; cancelled: boolean; detail: string }> {
    this.cancelCalls.push(jobId);
    this.maybeFail('cancel');
    return this.cancelResult;
  }

  async list(): Promise<JobInfo[]> {
    this.listCalls.push(this.listCalls.length);
    this.maybeFail('list');
    return this.listResult;
  }
}

export class FakeSessionManager implements SessionManager {
  readonly listCalls: number[] = [];
  readonly killCalls: string[] = [];
  listResult: SessionInfo[] = [
    { name: 'agy-remote-job-1', windows: 1, createdAt: '2026-12-26T00:00:00.000Z', attached: false },
  ];
  killResult = { name: 'agy-remote-job-1', killed: true, detail: 'session killed' };
  failures = new Map<string, unknown>();

  private maybeFail(name: string): void {
    const failure = this.failures.get(name);
    if (failure !== undefined) throw failure;
  }

  async list(): Promise<SessionInfo[]> {
    this.listCalls.push(this.listCalls.length);
    this.maybeFail('list');
    return this.listResult;
  }

  async kill(name: string): Promise<{ name: string; killed: boolean; detail: string }> {
    this.killCalls.push(name);
    this.maybeFail('kill');
    return this.killResult;
  }
}

export class FakeRemoteFs implements RemoteFs {
  readonly readCalls: Array<{ paths: string[]; opts?: ReadOptions }> = [];
  readonly writeCalls: Array<{ path: string; content: string; opts?: WriteOptions }> = [];
  readonly editCalls: Array<{ edits: EditSpec[]; opts?: EditOptions }> = [];
  readonly searchCalls: Array<{ queries: SearchQuery[]; opts?: { maxChars?: number } }> = [];
  readonly fsCalls: Array<{ ops: FsOp[] }> = [];
  readResult: ReadFileResult[] | null = null;
  writeResult: WriteResult | null = null;
  editResult: EditResult | null = null;
  searchResult: SearchQueryResult[] | null = null;
  fsResult: FsOpResult[] | null = null;
  failures = new Map<string, unknown>();

  private maybeFail(name: string): void {
    const failure = this.failures.get(name);
    if (failure !== undefined) throw failure;
  }

  async read(paths: string[], opts?: ReadOptions): Promise<ReadFileResult[]> {
    this.readCalls.push({ paths: [...paths], ...(opts !== undefined ? { opts } : {}) });
    this.maybeFail('read');
    if (this.readResult !== null) return this.readResult;
    const encoding = opts?.encoding ?? 'utf8';
    return paths.map((p) => ({
      path: p,
      bytes: 0,
      truncated: false,
      binary: false,
      encoding,
      content: '',
      lines: 0,
    }));
  }

  async write(path: string, content: string, opts?: WriteOptions): Promise<WriteResult> {
    this.writeCalls.push({ path, content, ...(opts !== undefined ? { opts } : {}) });
    this.maybeFail('write');
    if (this.writeResult !== null) return this.writeResult;
    return { path, bytes: Buffer.byteLength(content, 'utf8'), created: true };
  }

  async edit(edits: EditSpec[], opts?: EditOptions): Promise<EditResult> {
    this.editCalls.push({ edits, ...(opts !== undefined ? { opts } : {}) });
    this.maybeFail('edit');
    if (this.editResult !== null) return this.editResult;
    const dryRun = opts?.dryRun === true;
    return {
      files: edits.map((edit) => ({
        path: edit.path,
        applied: edit.hunks?.length ?? 0,
        created: edit.create !== undefined,
        diff: '',
        bytesBefore: 0,
        bytesAfter: 0,
      })),
      committed: !dryRun,
      rolledBack: false,
    };
  }

  async search(queries: SearchQuery[], opts?: { maxChars?: number }): Promise<SearchQueryResult[]> {
    this.searchCalls.push({ queries, ...(opts !== undefined ? { opts } : {}) });
    this.maybeFail('search');
    if (this.searchResult !== null) return this.searchResult;
    return queries.map((query) => ({ query, hits: [], truncated: false, engine: 'rg' as const }));
  }

  async fs(ops: FsOp[]): Promise<FsOpResult[]> {
    this.fsCalls.push({ ops });
    this.maybeFail('fs');
    if (this.fsResult !== null) return this.fsResult;
    return ops.map((op) => ({ op: op.op, path: op.path, ok: true }));
  }
}

export class FakeRuntime implements Runtime {
  readonly audit = new FakeAuditLog();
  readonly transportStub = new FakeTransport();
  readonly jobsStub = new FakeJobManager();
  readonly sessionsStub = new FakeSessionManager();
  readonly fsStub = new FakeRemoteFs();
  readonly calls: string[] = [];
  readonly sliceCalls: Array<{ text: string; maxChars: number | undefined }> = [];
  readonly connectCalls: ConnectArgs[] = [];
  readonly failures = new Map<string, unknown>();

  context: ResolvedContext = makeContext();
  statusReport: StatusReport | null = null;
  connectResult: ResolvedContext | null = null;
  fs?: () => Promise<RemoteFs>;

  constructor() {
    this.fs = async () => {
      this.calls.push('fs');
      this.maybeFail('fs');
      return this.fsStub;
    };
  }

  private maybeFail(name: string): void {
    const failure = this.failures.get(name);
    if (failure !== undefined) throw failure;
  }

  async resolve(): Promise<ResolvedContext> {
    this.calls.push('resolve');
    this.maybeFail('resolve');
    return this.context;
  }

  async connect(args: ConnectArgs): Promise<ResolvedContext> {
    this.calls.push('connect');
    this.connectCalls.push({ ...args });
    this.maybeFail('connect');
    return this.connectResult ?? this.context;
  }

  async status(): Promise<StatusReport> {
    this.calls.push('status');
    this.maybeFail('status');
    return (
      this.statusReport ?? {
        context: this.context,
        capabilities: makeCapabilities(),
        connected: true,
        mode: 'remote',
        readOnly: this.context.readOnly,
      }
    );
  }

  async transport(): Promise<Transport> {
    this.calls.push('transport');
    this.maybeFail('transport');
    return this.transportStub;
  }

  async jobs(): Promise<JobManager> {
    this.calls.push('jobs');
    this.maybeFail('jobs');
    return this.jobsStub;
  }

  async sessions(): Promise<SessionManager> {
    this.calls.push('sessions');
    this.maybeFail('sessions');
    return this.sessionsStub;
  }

  sliceOutput(text: string, maxChars?: number): OutputSlice {
    this.sliceCalls.push({ text, maxChars });
    return referenceSlice(text, maxChars);
  }
}
