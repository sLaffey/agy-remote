/**
 * agy-remote core — remote jobs (see docs/protocols.md).
 *
 * All state lives on the remote host under `<remoteStateDir>/jobs/<jobId>/`
 * (`cmd.sh`, `log`, `status`, `meta`, `pid`), so a job stays queryable after
 * the plugin restarts. Model text (command, cwd, job name) is only ever
 * embedded base64-encoded; `meta` values are base64 as well.
 */
import crypto from 'node:crypto';
import { RemoteError } from '../contract.js';
import type {
  JobInfo,
  JobManager,
  JobOutput,
  JobOutputOptions,
  JobRunner,
  JobStartOptions,
  JobStatus,
  ResolvedContext,
  Transport,
} from '../contract.js';
import { assertInsideRoot, sliceOutput, toBase64 } from '../util/index.js';
import { CWD_MISSING_SENTINEL, NO_TMUX_SENTINEL, OUTSIDE_ROOT_SENTINEL, buildRootGuard } from '../util/script.js';

const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const READ_CAP_BYTES = 1024 * 1024;
const LIST_CAP = 200;
const HARD_MAX_CHARS = 9000;

const NOT_FOUND = '__AGY_JOB_NOT_FOUND__';
const META_TAG = '__AGY_META__';
const STATUS_TAG = '__AGY_STATUS__';
const LOGBYTES_TAG = '__AGY_LOGBYTES__';
const JOB_TAG = '__AGY_JOB__';
const END_TAG = '__AGY_END__';
const TOTAL_TAG = '__AGY_TOTAL__';
const START_TAG = '__AGY_START__';
const LEN_TAG = '__AGY_LEN__';
const DATA_TAG = '__AGY_DATA__';
const CANCEL_TAG = '__AGY_CANCEL__';

type JobMeta = {
  jobId?: string;
  name?: string;
  cwd?: string;
  command?: string;
  host?: string;
  startedAt?: string;
  runner?: 'tmux' | 'nohup';
  session?: string;
  setsid?: boolean;
};

function newJobId(): string {
  return `j${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
}

function assertJobId(jobId: string): string {
  if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      `invalid job id: ${String(jobId)}`,
      'job ids come from remote_job_start / remote_job_list',
    );
  }
  return jobId;
}

function intArg(value: unknown, field: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new RemoteError('INVALID_ARGUMENT', `${field} must be an integer >= ${min}`);
  }
  return value;
}

function b64Line(key: string, value: string): string {
  return `printf '%s\\n' '${key}=${toBase64(value)}' >> "$JOB_DIR/meta"`;
}

function parseMeta(b64: string): JobMeta {
  const meta: JobMeta = {};
  if (b64.trim() === '') return meta;
  let text: string;
  try {
    text = Buffer.from(b64, 'base64').toString('utf8');
  } catch {
    return meta;
  }
  for (const line of text.split('\n')) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const rawValue = line.slice(idx + 1).trim();
    let value: string;
    try {
      value = Buffer.from(rawValue, 'base64').toString('utf8');
    } catch {
      continue;
    }
    switch (key) {
      case 'jobId':
        meta.jobId = value;
        break;
      case 'name':
        meta.name = value;
        break;
      case 'cwd':
        meta.cwd = value;
        break;
      case 'command':
        meta.command = value;
        break;
      case 'host':
        meta.host = value;
        break;
      case 'startedAt':
        meta.startedAt = value;
        break;
      case 'runner':
        meta.runner = value === 'tmux' ? 'tmux' : 'nohup';
        break;
      case 'session':
        meta.session = value;
        break;
      case 'setsid':
        meta.setsid = value === '1';
        break;
      default:
        break;
    }
  }
  return meta;
}

function statusFrom(statusText: string): { status: JobStatus; exitCode: number | null } {
  const trimmed = statusText.trim();
  if (trimmed === '') return { status: 'running', exitCode: null };
  const code = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(code)) return { status: 'unknown', exitCode: null };
  return { status: code === 0 ? 'done' : 'failed', exitCode: code };
}

function tailText(text: string, max = 400): string {
  const trimmed = text.trim();
  return trimmed.length > max ? trimmed.slice(-max) : trimmed;
}

export function createJobManager(ctx: ResolvedContext, transport: Transport): JobManager {
  const stateB64 = toBase64(ctx.remoteStateDir);
  const jobDirLine = (jobId: string): string =>
    `JOB_DIR="$(printf '%s' '${stateB64}' | base64 -d)/jobs/${jobId}"`;

  const runScript = async (script: string, what: string): Promise<string> => {
    const run = await transport.exec(script);
    if (run.timedOut) {
      throw new RemoteError('TIMEOUT', `${what} timed out`, 'the remote host did not answer in time');
    }
    if (run.exitCode !== 0) {
      if (run.stderr.includes(CWD_MISSING_SENTINEL)) {
        throw new RemoteError(
          'INVALID_ARGUMENT',
          `job working directory or project root does not exist on ${ctx.host.host}`,
          'the remote path does not exist or is not a directory',
        );
      }
      if (run.stderr.includes(OUTSIDE_ROOT_SENTINEL)) {
        throw new RemoteError(
          'PATH_OUTSIDE_ROOT',
          `job working directory resolved outside the project root "${ctx.project.root}"`,
          'the remote check uses `pwd -P`, so symlinks cannot escape the root',
        );
      }
      if (run.stderr.includes(NO_TMUX_SENTINEL)) {
        throw new RemoteError(
          'REMOTE_MISSING_TOOL',
          'tmux is not installed on the remote host',
          'use runner "nohup" (or "auto") instead',
        );
      }
      throw new RemoteError(
        'INTERNAL',
        `${what} failed (exit ${run.exitCode ?? 'null'}): ${tailText(run.stderr)}`,
        'check the remote state directory permissions',
      );
    }
    return run.stdout;
  };

  const infoFrom = (
    jobId: string,
    meta: JobMeta,
    statusText: string,
    logBytes: number,
    hasMeta: boolean,
  ): JobInfo => {
    const { status, exitCode } = statusFrom(statusText);
    const info: JobInfo = {
      jobId,
      runner: meta.runner ?? 'nohup',
      host: meta.host ?? ctx.host.host,
      cwd: meta.cwd ?? ctx.project.root,
      command: meta.command ?? '',
      startedAt: meta.startedAt ?? '',
      status: hasMeta ? status : 'unknown',
      exitCode,
      logBytes,
    };
    if (meta.name !== undefined && meta.name !== '') info.name = meta.name;
    if (meta.session !== undefined && meta.session !== '') info.session = meta.session;
    return info;
  };

  const readFields = (stdout: string): Map<string, string> => {
    const fields = new Map<string, string>();
    for (const line of stdout.split('\n')) {
      for (const tag of [META_TAG, STATUS_TAG, LOGBYTES_TAG, TOTAL_TAG, START_TAG, LEN_TAG, DATA_TAG]) {
        if (line.startsWith(`${tag} `)) {
          fields.set(tag, line.slice(tag.length + 1));
        } else if (line === tag) {
          fields.set(tag, '');
        }
      }
    }
    return fields;
  };

  const assertFound = (stdout: string, jobId: string): void => {
    if (stdout.includes(NOT_FOUND)) {
      throw new RemoteError(
        'JOB_NOT_FOUND',
        `job ${jobId} does not exist on ${ctx.host.host}`,
        'run remote_job_list to see the jobs on this host',
      );
    }
  };

  return {
    async start(opts: JobStartOptions): Promise<JobInfo> {
      const command = opts?.command;
      if (typeof command !== 'string' || command.trim() === '') {
        throw new RemoteError('INVALID_ARGUMENT', 'command must be a non-empty string');
      }
      if (command.includes('\0')) {
        throw new RemoteError('INVALID_ARGUMENT', 'command must not contain a NUL byte');
      }
      const name = opts.name;
      if (name !== undefined && (typeof name !== 'string' || name.includes('\0'))) {
        throw new RemoteError('INVALID_ARGUMENT', 'name must be a string without NUL bytes');
      }
      const want: JobRunner = opts.runner ?? ctx.project.jobRunner ?? 'auto';
      if (want !== 'auto' && want !== 'tmux' && want !== 'nohup') {
        throw new RemoteError('INVALID_ARGUMENT', 'runner must be "auto", "tmux" or "nohup"');
      }

      const cwd = assertInsideRoot(ctx.project.root, opts.cwd ?? ctx.project.root);
      const jobId = newJobId();
      const session = `agy-remote-${jobId}`;
      const startedAt = new Date().toISOString();
      const cmdB64 = toBase64(command);

      const metaLines = [
        b64Line('jobId', jobId),
        b64Line('cwd', cwd),
        b64Line('command', command),
        b64Line('host', ctx.host.host),
        b64Line('startedAt', startedAt),
      ];
      if (name !== undefined) metaLines.push(b64Line('name', name));

      const script = [
        jobDirLine(jobId),
        'mkdir -p "$JOB_DIR" || exit 1',
        `printf '%s' '${cmdB64}' | base64 -d > "$JOB_DIR/cmd.sh" || exit 1`,
        ': > "$JOB_DIR/meta" || exit 1',
        ...metaLines,
        ...buildRootGuard(ctx.project.root, cwd),
        'RUNNER="sh \\"$JOB_DIR/cmd.sh\\" > \\"$JOB_DIR/log\\" 2>&1; echo \\$? > \\"$JOB_DIR/status\\""',
        'HAVE_TMUX=0',
        'if command -v tmux >/dev/null 2>&1; then HAVE_TMUX=1; fi',
        `if [ "$HAVE_TMUX" = 0 ] && [ '${want}' = tmux ]; then echo '${NO_TMUX_SENTINEL}' >&2; exit 127; fi`,
        `if [ "$HAVE_TMUX" = 1 ] && [ '${want}' != nohup ]; then`,
        `  tmux new-session -d -s '${session}' "$RUNNER" || exit 1`,
        `  printf '%s\\n' 'runner=${toBase64('tmux')}' 'session=${toBase64(session)}' >> "$JOB_DIR/meta"`,
        "  printf 'runner=tmux\\n'",
        'else',
        '  if command -v setsid >/dev/null 2>&1; then',
        '    setsid nohup sh -c "$RUNNER" >/dev/null 2>&1 &',
        `    printf '%s\\n' 'setsid=${toBase64('1')}' >> "$JOB_DIR/meta"`,
        '  else',
        '    nohup sh -c "$RUNNER" >/dev/null 2>&1 &',
        `    printf '%s\\n' 'setsid=${toBase64('0')}' >> "$JOB_DIR/meta"`,
        '  fi',
        "  printf '%s\\n' \"$!\" > \"$JOB_DIR/pid\"",
        `  printf '%s\\n' 'runner=${toBase64('nohup')}' >> "$JOB_DIR/meta"`,
        "  printf 'runner=nohup\\n'",
        'fi',
        '',
      ].join('\n');

      const stdout = await runScript(script, 'job start');
      const runner: 'tmux' | 'nohup' = stdout.includes('runner=tmux') ? 'tmux' : 'nohup';
      const info: JobInfo = {
        jobId,
        runner,
        host: ctx.host.host,
        cwd,
        command,
        startedAt,
        status: 'running',
        exitCode: null,
        logBytes: 0,
      };
      if (name !== undefined) info.name = name;
      if (runner === 'tmux') info.session = session;
      return info;
    },

    async status(jobId: string): Promise<JobInfo> {
      const id = assertJobId(jobId);
      const script = [
        jobDirLine(id),
        `if [ ! -d "$JOB_DIR" ]; then printf '${NOT_FOUND}\\n'; exit 0; fi`,
        `printf '${META_TAG} '`,
        'if [ -f "$JOB_DIR/meta" ]; then base64 < "$JOB_DIR/meta" | tr -d \'\\n\'; fi',
        "printf '\\n'",
        `printf '${STATUS_TAG} '`,
        'if [ -f "$JOB_DIR/status" ]; then tr -d \' \\n\' < "$JOB_DIR/status"; fi',
        "printf '\\n'",
        `printf '${LOGBYTES_TAG} '`,
        'if [ -f "$JOB_DIR/log" ]; then wc -c < "$JOB_DIR/log" | tr -d \' \\n\'; else printf \'0\'; fi',
        "printf '\\n'",
        '',
      ].join('\n');

      const stdout = await runScript(script, `job status ${id}`);
      assertFound(stdout, id);
      const fields = readFields(stdout);
      const metaB64 = fields.get(META_TAG) ?? '';
      const meta = parseMeta(metaB64);
      const logBytes = Number.parseInt((fields.get(LOGBYTES_TAG) ?? '0').trim(), 10);
      return infoFrom(id, meta, fields.get(STATUS_TAG) ?? '', Number.isFinite(logBytes) ? logBytes : 0, metaB64 !== '');
    },

    async output(jobId: string, opts?: JobOutputOptions): Promise<JobOutput> {
      const id = assertJobId(jobId);
      if (opts?.offset !== undefined && opts?.tailBytes !== undefined) {
        throw new RemoteError('INVALID_ARGUMENT', 'offset and tailBytes are mutually exclusive');
      }
      const offset = opts?.offset !== undefined ? intArg(opts.offset, 'offset', 0) : 0;
      const tailBytes = opts?.tailBytes !== undefined ? intArg(opts.tailBytes, 'tailBytes', 1) : null;
      const maxCharsRaw = opts?.maxChars !== undefined ? intArg(opts.maxChars, 'maxChars', 1) : ctx.config.maxOutputChars;
      const maxChars = Math.min(maxCharsRaw, HARD_MAX_CHARS);

      const script = [
        jobDirLine(id),
        `if [ ! -d "$JOB_DIR" ]; then printf '${NOT_FOUND}\\n'; exit 0; fi`,
        'LOG="$JOB_DIR/log"',
        'TOTAL=0',
        'if [ -f "$LOG" ]; then TOTAL=$(wc -c < "$LOG" | tr -d \' \\n\'); fi',
        `START=${offset}`,
        'if [ \'tail\' = ' + `'${tailBytes === null ? 'offset' : 'tail'}'` + ' ]; then',
        `  START=$(( TOTAL - ${tailBytes ?? 0} ))`,
        '  if [ "$START" -lt 0 ]; then START=0; fi',
        'fi',
        'LEN=$(( TOTAL - START ))',
        'if [ "$LEN" -lt 0 ]; then LEN=0; fi',
        `if [ "$LEN" -gt ${READ_CAP_BYTES} ]; then LEN=${READ_CAP_BYTES}; fi`,
        `printf '${TOTAL_TAG} %s\\n' "$TOTAL"`,
        `printf '${START_TAG} %s\\n' "$START"`,
        `printf '${LEN_TAG} %s\\n' "$LEN"`,
        `printf '${STATUS_TAG} '`,
        'if [ -f "$JOB_DIR/status" ]; then tr -d \' \\n\' < "$JOB_DIR/status"; fi',
        "printf '\\n'",
        `printf '${DATA_TAG} '`,
        'if [ "$LEN" -gt 0 ]; then tail -c "+$(( START + 1 ))" "$LOG" | head -c "$LEN" | base64 | tr -d \'\\n\'; fi',
        "printf '\\n'",
        '',
      ].join('\n');

      const stdout = await runScript(script, `job output ${id}`);
      assertFound(stdout, id);
      const fields = readFields(stdout);
      const total = Number.parseInt((fields.get(TOTAL_TAG) ?? '0').trim(), 10) || 0;
      const start = Number.parseInt((fields.get(START_TAG) ?? '0').trim(), 10) || 0;
      const len = Number.parseInt((fields.get(LEN_TAG) ?? '0').trim(), 10) || 0;
      const windowBytes = tailBytes === null ? Math.max(0, total - start) : Math.min(tailBytes, total);

      let text = Buffer.from((fields.get(DATA_TAG) ?? '').trim(), 'base64').toString('utf8');
      let truncated = len < windowBytes;
      const slice = sliceOutput(text, maxChars);
      if (slice.truncated) {
        text = slice.text;
        truncated = true;
      }
      const { status, exitCode } = statusFrom(fields.get(STATUS_TAG) ?? '');

      return {
        text,
        totalBytes: total,
        returnedBytes: Buffer.byteLength(text, 'utf8'),
        // Bytes read from the log for this window, before character slicing.
        windowBytes: len,
        truncated,
        status,
        exitCode,
      };
    },

    async cancel(jobId: string): Promise<{ jobId: string; cancelled: boolean; detail: string }> {
      const id = assertJobId(jobId);
      const script = [
        jobDirLine(id),
        `if [ ! -d "$JOB_DIR" ]; then printf '${NOT_FOUND}\\n'; exit 0; fi`,
        `if [ -f "$JOB_DIR/status" ]; then printf '${CANCEL_TAG} already-finished\\n'; exit 0; fi`,
        'META="$JOB_DIR/meta"',
        'RUNNER=""',
        'SESSION=""',
        'SETSID=0',
        'if [ -f "$META" ]; then',
        "  RUNNER=$(sed -n 's/^runner=//p' \"$META\" | head -n 1 | base64 -d 2>/dev/null)",
        "  SESSION=$(sed -n 's/^session=//p' \"$META\" | head -n 1 | base64 -d 2>/dev/null)",
        "  S=$(sed -n 's/^setsid=//p' \"$META\" | head -n 1 | base64 -d 2>/dev/null)",
        '  if [ "$S" = 1 ]; then SETSID=1; fi',
        'fi',
        'DETAIL=unknown',
        'if [ "$RUNNER" = tmux ]; then',
        '  if command -v tmux >/dev/null 2>&1 && [ -n "$SESSION" ] && tmux has-session -t "$SESSION" 2>/dev/null; then',
        '    if tmux kill-session -t "$SESSION" 2>/dev/null; then DETAIL=tmux-session-killed; else DETAIL=tmux-kill-failed; fi',
        '  else',
        '    DETAIL=tmux-session-already-gone',
        '  fi',
        'else',
        '  PID=""',
        '  if [ -f "$JOB_DIR/pid" ]; then PID=$(tr -d \' \\n\' < "$JOB_DIR/pid"); fi',
        '  case "$PID" in',
        `    ''|*[!0-9]*) printf '${CANCEL_TAG} no-pid\\n'; printf '143' > "$JOB_DIR/status"; exit 0 ;;`,
        '  esac',
        '  KILLED=0',
        '  if [ "$SETSID" = 1 ]; then',
        '    if kill -TERM -- "-$PID" 2>/dev/null || kill -TERM "-$PID" 2>/dev/null; then KILLED=1; fi',
        '  fi',
        '  if [ "$KILLED" = 0 ]; then',
        '    if kill -TERM "$PID" 2>/dev/null; then KILLED=1; fi',
        '  fi',
        '  sleep 1',
        '  if [ "$SETSID" = 1 ]; then',
        '    kill -KILL -- "-$PID" 2>/dev/null || kill -KILL "-$PID" 2>/dev/null || true',
        '  else',
        '    kill -KILL "$PID" 2>/dev/null || true',
        '  fi',
        '  if [ "$KILLED" = 1 ]; then DETAIL=process-group-killed; else DETAIL=process-already-gone; fi',
        'fi',
        `printf '143' > "$JOB_DIR/status"`,
        `printf '${CANCEL_TAG} %s\\n' "$DETAIL"`,
        '',
      ].join('\n');

      const stdout = await runScript(script, `job cancel ${id}`);
      assertFound(stdout, id);
      const line = stdout.split('\n').find((l) => l.startsWith(`${CANCEL_TAG} `)) ?? '';
      const detail = line.slice(CANCEL_TAG.length + 1).trim() || 'unknown';
      const cancelled = detail === 'tmux-session-killed' || detail === 'process-group-killed';
      return { jobId: id, cancelled, detail };
    },

    async list(): Promise<JobInfo[]> {
      const script = [
        `JOBS="$(printf '%s' '${stateB64}' | base64 -d)/jobs"`,
        'if [ ! -d "$JOBS" ]; then exit 0; fi',
        'COUNT=0',
        'for D in "$JOBS"/*; do',
        '  [ -d "$D" ] || continue',
        '  COUNT=$(( COUNT + 1 ))',
        `  if [ "$COUNT" -gt ${LIST_CAP} ]; then break; fi`,
        `  printf '${JOB_TAG} %s\\n' "$(basename "$D")"`,
        `  printf '${META_TAG} '`,
        '  if [ -f "$D/meta" ]; then base64 < "$D/meta" | tr -d \'\\n\'; fi',
        "  printf '\\n'",
        `  printf '${STATUS_TAG} '`,
        '  if [ -f "$D/status" ]; then tr -d \' \\n\' < "$D/status"; fi',
        "  printf '\\n'",
        `  printf '${LOGBYTES_TAG} '`,
        '  if [ -f "$D/log" ]; then wc -c < "$D/log" | tr -d \' \\n\'; else printf \'0\'; fi',
        "  printf '\\n'",
        `  printf '${END_TAG}\\n'`,
        'done',
        '',
      ].join('\n');

      const stdout = await runScript(script, 'job list');
      const jobs: JobInfo[] = [];
      let current: { id: string; metaB64: string; status: string; logBytes: number } | null = null;
      for (const line of stdout.split('\n')) {
        if (line.startsWith(`${JOB_TAG} `)) {
          const id = line.slice(JOB_TAG.length + 1).trim();
          current = JOB_ID_RE.test(id) ? { id, metaB64: '', status: '', logBytes: 0 } : null;
          continue;
        }
        if (!current) continue;
        if (line === END_TAG) {
          const meta = parseMeta(current.metaB64);
          jobs.push(infoFrom(current.id, meta, current.status, current.logBytes, current.metaB64 !== ''));
          current = null;
          continue;
        }
        if (line.startsWith(`${META_TAG} `)) current.metaB64 = line.slice(META_TAG.length + 1);
        else if (line.startsWith(`${STATUS_TAG} `)) current.status = line.slice(STATUS_TAG.length + 1);
        else if (line.startsWith(`${LOGBYTES_TAG} `)) {
          const n = Number.parseInt(line.slice(LOGBYTES_TAG.length + 1).trim(), 10);
          current.logBytes = Number.isFinite(n) ? n : 0;
        }
      }
      jobs.sort((a, b) => (a.startedAt === b.startedAt ? a.jobId.localeCompare(b.jobId) : b.startedAt.localeCompare(a.startedAt)));
      return jobs;
    },
  };
}
