/** remote_fs core implementation: stat/list/mkdir/mv/rm/exists in the project root. */
import path from 'node:path';
import { RemoteError } from '../contract.js';
import type { FsEntry, FsOp, FsOpResult, ResolvedContext, Transport } from '../contract.js';
import { normalizeMode, normalizeRemotePath } from './paths.js';
import {
  buildFsRootGuard,
  decodeLine,
  LF,
  NL,
  p,
  parseTagged,
  runFsExec,
  tailText,
} from './script.js';

const FS_OPS = new Set(['stat', 'list', 'mkdir', 'mv', 'rm', 'exists']);
const MUTATING_OPS = new Set(['mkdir', 'mv', 'rm']);
const ENTRY_TYPES = new Set(['file', 'dir', 'link', 'other']);

type EntryMeta = {
  type: FsEntry['type'];
  bytes?: number;
  mode?: string;
  mtime?: string;
};

function entryHelpers(): string[] {
  return [
    'entry_info() {',
    '  ENTRY_T="other"',
    '  if [ -L "$1" ]; then ENTRY_T="link"; elif [ -d "$1" ]; then ENTRY_T="dir"; elif [ -f "$1" ]; then ENTRY_T="file"; fi',
    '  ENTRY_B="-"',
    '  if [ "$ENTRY_T" = "file" ]; then ENTRY_B="$(stat -c "%s" -- "$1" 2>/dev/null || stat -f "%z" -- "$1" 2>/dev/null || printf "%s" "-")"; fi',
    '  ENTRY_M="$(stat -c "%a" -- "$1" 2>/dev/null || stat -f "%Lp" -- "$1" 2>/dev/null || true)"',
    '  ENTRY_MT="$(stat -c "%Y" -- "$1" 2>/dev/null || stat -f "%m" -- "$1" 2>/dev/null || true)"',
    '  if [ -n "$ENTRY_MT" ]; then ENTRY_MT="$(date -u -d "@$ENTRY_MT" "+%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || date -u -r "$ENTRY_MT" "+%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || true)"; fi',
    '  if [ -z "$ENTRY_M" ]; then ENTRY_M="-"; fi',
    '  if [ -z "$ENTRY_MT" ]; then ENTRY_MT="-"; fi',
    '}',
    'b64_of() { printf "%s" "$1" | base64 | tr -d "' + NL + '"; }',
  ];
}

function okDetail(okValue: string, detailExpr: string): string[] {
  return [
    p('__AGY_FS_OK__ ' + okValue),
    p('__AGY_FS_DETAIL__ %s', '"$(b64_of ' + detailExpr + ')"'),
  ];
}

export function buildPreflightScript(root: string, paths: string[]): string {
  const lines: string[] = [];
  lines.push(...buildFsRootGuard(root));
  paths.forEach((item, index) => {
    lines.push(decodeLine('P_' + String(index), item));
    lines.push('resolve_inside "$P_' + String(index) + '"');
  });
  lines.push(p('__AGY_FS_PREFLIGHT__ ok'));
  return lines.join(LF) + LF;
}

export function buildOpScript(
  root: string,
  op: FsOp['op'],
  normalizedPath: string,
  normalizedTo?: string,
  recursive?: boolean,
): string {
  const lines: string[] = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(...entryHelpers());
  lines.push(decodeLine('P', normalizedPath));
  lines.push('resolve_inside "$P"');
  if (op === 'mkdir' || op === 'rm' || op === 'mv') {
    lines.push('if [ "$CAND" = "$RP" ]; then');
    lines.push(
      ...okDetail('0', '"refusing to modify the project root itself"').map((line) => '  ' + line),
    );
    lines.push('  exit 0');
    lines.push('fi');
  }
  if (op === 'mv' && normalizedTo !== undefined) {
    lines.push(decodeLine('TO', normalizedTo));
    lines.push('resolve_inside "$TO"');
    lines.push('if [ "$CAND" = "$RP" ]; then');
    lines.push(
      ...okDetail('0', '"refusing to modify the project root itself"').map((line) => '  ' + line),
    );
    lines.push('  exit 0');
    lines.push('fi');
  }
  if (op === 'stat') {
    lines.push('if [ ! -e "$P" ] && [ ! -L "$P" ]; then');
    lines.push(...okDetail('0', '"not found"').map((line) => '  ' + line));
    lines.push('  exit 0');
    lines.push('fi');
    lines.push('entry_info "$P"');
    lines.push(p('__AGY_FS_OK__ 1'));
    lines.push(
      p('__AGY_FS_STAT__ %s %s %s %s', '"$ENTRY_T"', '"$ENTRY_B"', '"$ENTRY_M"', '"$ENTRY_MT"'),
    );
  } else if (op === 'list') {
    lines.push('if [ ! -e "$P" ]; then');
    lines.push(...okDetail('0', '"not found"').map((line) => '  ' + line));
    lines.push('  exit 0');
    lines.push('fi');
    lines.push('if [ ! -d "$P" ]; then');
    lines.push(...okDetail('0', '"not a directory"').map((line) => '  ' + line));
    lines.push('  exit 0');
    lines.push('fi');
    lines.push('if [ ! -r "$P" ] || [ ! -x "$P" ]; then');
    lines.push(...okDetail('0', '"permission denied"').map((line) => '  ' + line));
    lines.push('  exit 0');
    lines.push('fi');
    lines.push(p('__AGY_FS_OK__ 1'));
    lines.push('for __AGY_E in "$P"/* "$P"/.[!.]* "$P"/..?*; do');
    lines.push('  if [ -e "$__AGY_E" ] || [ -L "$__AGY_E" ]; then');
    lines.push('    __AGY_N="$(basename -- "$__AGY_E")"');
    lines.push('    entry_info "$__AGY_E"');
    lines.push(
      '    ' +
        p(
          '__AGY_FS_ENTRY__ %s %s %s %s %s',
          '"$(b64_of "$__AGY_N")"',
          '"$ENTRY_T"',
          '"$ENTRY_B"',
          '"$ENTRY_M"',
          '"$ENTRY_MT"',
        ),
    );
    lines.push('  fi');
    lines.push('done');
  } else if (op === 'mkdir') {
    const cmd = recursive === true ? 'mkdir -p -- "$P"' : 'mkdir -- "$P"';
    lines.push('if __AGY_ERR="$(' + cmd + ' 2>&1)"; then');
    lines.push(...okDetail('1', '"created"').map((line) => '  ' + line));
    lines.push('else');
    lines.push('  ' + p('__AGY_FS_OK__ 0'));
    lines.push('  if [ -z "$__AGY_ERR" ]; then __AGY_ERR="mkdir failed"; fi');
    lines.push('  ' + p('__AGY_FS_DETAIL__ %s', '"$(b64_of "$__AGY_ERR")"'));
    lines.push('fi');
  } else if (op === 'mv') {
    lines.push('if [ ! -e "$P" ] && [ ! -L "$P" ]; then');
    lines.push(...okDetail('0', '"source not found"').map((line) => '  ' + line));
    lines.push('  exit 0');
    lines.push('fi');
    lines.push('if __AGY_ERR="$(mv -- "$P" "$TO" 2>&1)"; then');
    lines.push(...okDetail('1', '"moved"').map((line) => '  ' + line));
    lines.push('else');
    lines.push('  ' + p('__AGY_FS_OK__ 0'));
    lines.push('  if [ -z "$__AGY_ERR" ]; then __AGY_ERR="mv failed"; fi');
    lines.push('  ' + p('__AGY_FS_DETAIL__ %s', '"$(b64_of "$__AGY_ERR")"'));
    lines.push('fi');
  } else if (op === 'rm') {
    if (recursive !== true) {
      lines.push('if [ -d "$P" ] && [ ! -L "$P" ]; then');
      lines.push(
        ...okDetail('0', '"is a directory; pass recursive:true to remove it recursively"').map(
          (line) => '  ' + line,
        ),
      );
      lines.push('  exit 0');
      lines.push('fi');
    }
    lines.push('if [ ! -e "$P" ] && [ ! -L "$P" ]; then');
    lines.push(...okDetail('0', '"not found"').map((line) => '  ' + line));
    lines.push('  exit 0');
    lines.push('fi');
    const cmd = recursive === true ? 'rm -r -- "$P"' : 'rm -- "$P"';
    lines.push('if __AGY_ERR="$(' + cmd + ' 2>&1)"; then');
    lines.push(...okDetail('1', '"removed"').map((line) => '  ' + line));
    lines.push('else');
    lines.push('  ' + p('__AGY_FS_OK__ 0'));
    lines.push('  if [ -z "$__AGY_ERR" ]; then __AGY_ERR="rm failed"; fi');
    lines.push('  ' + p('__AGY_FS_DETAIL__ %s', '"$(b64_of "$__AGY_ERR")"'));
    lines.push('fi');
  } else if (op === 'exists') {
    // NOTE: exists uses ok=true whenever the check itself ran, even when the
    // path is missing: "missing" is a valid answer, not an error. Only a
    // sandbox violation or remote failure is an error (thrown by runFsExec).
    lines.push('if [ -e "$P" ] || [ -L "$P" ]; then');
    lines.push('  entry_info "$P"');
    lines.push(...okDetail('1', '"exists"').map((line) => '  ' + line));
    lines.push(
      '  ' + p('__AGY_FS_STAT__ %s %s %s %s', '"$ENTRY_T"', '"$ENTRY_B"', '"$ENTRY_M"', '"$ENTRY_MT"'),
    );
    lines.push('else');
    lines.push(...okDetail('1', '"missing"').map((line) => '  ' + line));
    lines.push('fi');
  }
  return lines.join(LF) + LF;
}

function parseMeta(typeRaw: string, bytesRaw: string, modeRaw: string, mtimeRaw: string): EntryMeta {
  const type = (ENTRY_TYPES.has(typeRaw) ? typeRaw : 'other') as FsEntry['type'];
  const meta: EntryMeta = { type };
  if (/^[0-9]+$/.test(bytesRaw)) meta.bytes = Number.parseInt(bytesRaw, 10);
  if (modeRaw !== '-' && /^[0-7]+$/.test(modeRaw)) meta.mode = normalizeMode(modeRaw);
  if (mtimeRaw !== '-' && mtimeRaw !== '') meta.mtime = mtimeRaw;
  return meta;
}

function buildEntry(name: string, meta: EntryMeta): FsEntry {
  const entry: FsEntry = { name, type: meta.type };
  if (meta.bytes !== undefined) entry.bytes = meta.bytes;
  if (meta.mode !== undefined) entry.mode = meta.mode;
  if (meta.mtime !== undefined) entry.mtime = meta.mtime;
  return entry;
}

function parseFsOutput(
  op: FsOp['op'],
  normalizedPath: string,
  stdout: string,
  stderr: string,
  exitCode: number | null,
): FsOpResult {
  const okRaw = parseTagged(stdout, '__AGY_FS_OK__');
  if (okRaw === undefined) {
    return {
      op,
      path: normalizedPath,
      ok: false,
      detail: '[INTERNAL] fs ' + op + ' failed (exit ' + String(exitCode ?? 'null') + '): ' + tailText(stderr || 'no status returned'),
    };
  }
  const ok = okRaw === '1';
  const detailB64 = parseTagged(stdout, '__AGY_FS_DETAIL__');
  const result: FsOpResult = { op, path: normalizedPath, ok };
  if (detailB64 !== undefined) {
    const detail = Buffer.from(detailB64, 'base64').toString('utf8');
    if (detail !== '') result.detail = detail;
  }
  if (op === 'list') {
    const entries: FsEntry[] = [];
    const prefix = '__AGY_FS_ENTRY__ ';
    for (const raw of stdout.split(LF)) {
      const line = raw.endsWith(String.fromCharCode(13)) ? raw.slice(0, -1) : raw;
      if (!line.startsWith(prefix)) continue;
      const fields = line.slice(prefix.length).split(' ');
      const nameB64 = fields[0] ?? '';
      const name = Buffer.from(nameB64, 'base64').toString('utf8');
      const meta = parseMeta(fields[1] ?? 'other', fields[2] ?? '-', fields[3] ?? '-', fields[4] ?? '-');
      entries.push(buildEntry(name, meta));
    }
    result.entries = entries;
  }
  const statRaw = parseTagged(stdout, '__AGY_FS_STAT__');
  if ((op === 'stat' || op === 'exists') && statRaw !== undefined) {
    const fields = statRaw.split(' ');
    const meta = parseMeta(fields[0] ?? 'other', fields[1] ?? '-', fields[2] ?? '-', fields[3] ?? '-');
    const baseName = path.posix.basename(normalizedPath);
    const stat: FsEntry & { path: string } = {
      ...buildEntry(baseName === '' ? normalizedPath : baseName, meta),
      path: normalizedPath,
    };
    result.stat = stat;
  }
  return result;
}

export async function runFsOps(
  ctx: ResolvedContext,
  transport: Transport,
  ops: FsOp[],
): Promise<FsOpResult[]> {
  if (!Array.isArray(ops)) {
    throw new RemoteError('INVALID_ARGUMENT', '"ops" must be an array');
  }
  const normalizedRoot = normalizeRemotePath(ctx.project.root, '.', 'project root');
  const prepared: {
    op: FsOp;
    normalizedPath: string;
    normalizedTo?: string;
    rootRefused?: boolean;
  }[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    const item = ops[i] as FsOp;
    const label = 'ops[' + i + ']';
    if (item === null || typeof item !== 'object') {
      throw new RemoteError('INVALID_ARGUMENT', label + ' must be an object');
    }
    if (!FS_OPS.has(item.op)) {
      throw new RemoteError('INVALID_ARGUMENT', label + ': unsupported op ' + JSON.stringify(item.op));
    }
    if (typeof item.path !== 'string') {
      throw new RemoteError('INVALID_ARGUMENT', label + ': "path" must be a string');
    }
    if (item.recursive !== undefined && typeof item.recursive !== 'boolean') {
      throw new RemoteError('INVALID_ARGUMENT', label + ': "recursive" must be a boolean');
    }
    const normalizedPath = normalizeRemotePath(ctx.project.root, item.path, label + '.path');
    if (item.op === 'mv') {
      if (typeof item.to !== 'string' || item.to.trim() === '') {
        throw new RemoteError('INVALID_ARGUMENT', label + ': "to" is required for mv');
      }
      const normalizedTo = normalizeRemotePath(ctx.project.root, item.to, label + '.to');
      const rootRefused = normalizedPath === normalizedRoot || normalizedTo === normalizedRoot;
      prepared.push({ op: item, normalizedPath, normalizedTo, rootRefused });
    } else {
      if (item.to !== undefined) {
        throw new RemoteError('INVALID_ARGUMENT', label + ': "to" is only valid for mv');
      }
      const rootRefused = MUTATING_OPS.has(item.op) && normalizedPath === normalizedRoot;
      prepared.push({ op: item, normalizedPath, rootRefused });
    }
  }
  const hasMutating = prepared.some((entry) => MUTATING_OPS.has(entry.op.op));
  if (ctx.readOnly === true && hasMutating) {
    throw new RemoteError(
      'READ_ONLY',
      'remote is read-only; remote_fs mkdir/mv/rm is refused',
      'Re-run remote_connect with readOnly:false to allow writes.',
    );
  }
  if (prepared.length === 0) return [];
  const hasActiveMutating = prepared.some(
    (entry) => MUTATING_OPS.has(entry.op.op) && entry.rootRefused !== true,
  );
  if (hasActiveMutating) {
    const allPaths: string[] = [];
    for (const entry of prepared) {
      if (entry.rootRefused === true) continue;
      allPaths.push(entry.normalizedPath);
      if (entry.normalizedTo !== undefined) allPaths.push(entry.normalizedTo);
    }
    const uniquePaths = Array.from(new Set(allPaths));
    const preflight = buildPreflightScript(ctx.project.root, uniquePaths);
    await runFsExec(ctx, transport, preflight, 'fs sandbox check');
  }
  const results: FsOpResult[] = [];
  for (const entry of prepared) {
    if (entry.rootRefused === true) {
      results.push({
        op: entry.op.op,
        path: entry.normalizedPath,
        ok: false,
        detail: 'refusing to modify the project root itself',
      });
      continue;
    }
    const script = buildOpScript(
      ctx.project.root,
      entry.op.op,
      entry.normalizedPath,
      entry.normalizedTo,
      entry.op.recursive,
    );
    const run = await runFsExec(ctx, transport, script, 'fs ' + entry.op.op + ' ' + entry.normalizedPath);
    results.push(parseFsOutput(entry.op.op, entry.normalizedPath, run.stdout, run.stderr, run.exitCode));
  }
  return results;
}
