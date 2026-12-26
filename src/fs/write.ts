/** remote_write core implementation (atomic temp file in the same directory + mv). */
import crypto from 'node:crypto';
import { RemoteError } from '../contract.js';
import type { ResolvedContext, Transport, WriteOptions, WriteResult } from '../contract.js';
import { backupPathFor, normalizeMode, normalizeRemotePath, utcCompactTimestamp, validateMode } from './paths.js';
import {
  buildFsRootGuard,
  contentAppendLines,
  decodeLine,
  HARD_MAX_BYTES,
  p,
  parseTagged,
  runFsExec,
  tailText,
  LF,
} from './script.js';

export function buildWriteScript(
  root: string,
  path: string,
  content: string,
  opts: { overwrite: boolean; backup: boolean; mode?: string; backupPath: string; nonce: string },
): string {
  const data = Buffer.from(content, 'utf8');
  const fail = '{ rm -f -- "$TMP"; rm -f -- "$BAK"; ' + p('__AGY_WRITE_STATUS__ fail') + '; exit 0; }';
  const lines: string[] = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine('P', path));
  lines.push('resolve_inside "$P"');
  lines.push('CAND_PATH="$CAND"');
  lines.push('OVERWRITE=' + (opts.overwrite ? '1' : '0'));
  lines.push('BACKUP=' + (opts.backup ? '1' : '0'));
  lines.push('HAS_MODE=' + (opts.mode !== undefined ? '1' : '0'));
  lines.push(decodeLine('MODE', opts.mode ?? ''));
  lines.push(decodeLine('BAK', opts.backupPath));
  lines.push('DIR="$(dirname -- "$CAND_PATH")"');
  lines.push('if [ ! -d "$DIR" ]; then ' + p('__AGY_WRITE_STATUS__ noparent') + '; exit 0; fi');
  lines.push('if [ -d "$CAND_PATH" ]; then ' + p('__AGY_WRITE_STATUS__ isdir') + '; exit 0; fi');
  lines.push('EXISTS=0');
  lines.push('if [ -e "$CAND_PATH" ] || [ -L "$CAND_PATH" ]; then EXISTS=1; fi');
  lines.push('if [ "$EXISTS" = "0" ]; then CREATED=1; else CREATED=0; fi');
  lines.push(
    'if [ "$EXISTS" = "1" ] && [ "$OVERWRITE" = "0" ]; then ' + p('__AGY_WRITE_STATUS__ exists') + '; exit 0; fi',
  );
  lines.push('TMP="$DIR/.agy-remote-tmp-' + opts.nonce + '"');
  lines.push(...contentAppendLines('TMP', data, fail));
  lines.push('if [ "$HAS_MODE" = "1" ]; then');
  lines.push('  chmod "$MODE" "$TMP" || ' + fail);
  lines.push('else');
  lines.push('  if [ "$EXISTS" = "1" ]; then chmod --reference="$CAND_PATH" "$TMP" 2>/dev/null || true; fi');
  lines.push('fi');
  lines.push(
    'if [ "$BACKUP" = "1" ] && [ "$EXISTS" = "1" ]; then cp -p -- "$CAND_PATH" "$BAK" || ' + fail + '; fi',
  );
  lines.push('if ! mv -f -- "$TMP" "$CAND_PATH"; then');
  lines.push('  rm -f -- "$TMP"');
  lines.push('  if [ "$BACKUP" = "1" ] && [ "$EXISTS" = "1" ]; then rm -f -- "$BAK"; fi');
  lines.push('  ' + p('__AGY_WRITE_STATUS__ fail'));
  lines.push('  exit 0');
  lines.push('fi');
  lines.push('M="$(stat -c "%a" -- "$CAND_PATH" 2>/dev/null || stat -f "%Lp" -- "$CAND_PATH" 2>/dev/null || true)"');
  lines.push(p('__AGY_WRITE_STATUS__ ok'));
  lines.push(p('__AGY_WRITE_CREATED__ %s', '"$CREATED"'));
  lines.push(p('__AGY_WRITE_EXISTED__ %s', '"$EXISTS"'));
  lines.push(p('__AGY_WRITE_MODE__ %s', '"$M"'));
  return lines.join(LF) + LF;
}

export async function runWrite(
  ctx: ResolvedContext,
  transport: Transport,
  path: string,
  content: string,
  opts?: WriteOptions,
): Promise<WriteResult> {
  if (ctx.readOnly === true) {
    throw new RemoteError(
      'READ_ONLY',
      'remote is read-only; write is refused',
      'Re-run remote_connect with readOnly:false to allow writes.',
    );
  }
  if (typeof content !== 'string') {
    throw new RemoteError('INVALID_ARGUMENT', '"content" must be a string');
  }
  const normalized = normalizeRemotePath(ctx.project.root, path, 'path');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > HARD_MAX_BYTES) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      'content is ' + bytes + ' bytes; the 5 MB per-file limit is ' + HARD_MAX_BYTES + ' bytes',
      'Write the file in chunks: create it with remote_edit or remote_write, then append/replace parts with remote_edit hunks.',
    );
  }
  const overwrite = opts?.overwrite ?? true;
  const backup = opts?.backup ?? false;
  if (typeof overwrite !== 'boolean') {
    throw new RemoteError('INVALID_ARGUMENT', '"overwrite" must be a boolean');
  }
  if (typeof backup !== 'boolean') {
    throw new RemoteError('INVALID_ARGUMENT', '"backup" must be a boolean');
  }
  let mode: string | undefined;
  if (opts?.mode !== undefined) {
    mode = validateMode(opts.mode);
  }
  const timestamp = utcCompactTimestamp();
  const backupPath = backupPathFor(normalized, timestamp);
  const nonce = crypto.randomBytes(8).toString('hex');
  const script = buildWriteScript(ctx.project.root, normalized, content, {
    overwrite,
    backup,
    ...(mode !== undefined ? { mode } : {}),
    backupPath,
    nonce,
  });
  const run = await runFsExec(ctx, transport, script, 'write ' + normalized);
  const status = parseTagged(run.stdout, '__AGY_WRITE_STATUS__');
  if (status === 'exists') {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      'remote file already exists and overwrite is false: ' + normalized,
      'Pass overwrite:true to replace the file.',
    );
  }
  if (status === 'isdir') {
    throw new RemoteError('INVALID_ARGUMENT', 'remote path is a directory: ' + normalized);
  }
  if (status === 'noparent') {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      'parent directory does not exist for ' + normalized,
      'Create the parent directory first with remote_fs mkdir.',
    );
  }
  if (status !== 'ok') {
    throw new RemoteError(
      'INTERNAL',
      'write failed for ' + normalized + ': ' + tailText(run.stderr || 'no status returned'),
    );
  }
  const created = parseTagged(run.stdout, '__AGY_WRITE_CREATED__') === '1';
  const existed = parseTagged(run.stdout, '__AGY_WRITE_EXISTED__') === '1';
  const modeOut = parseTagged(run.stdout, '__AGY_WRITE_MODE__') ?? '';
  const result: WriteResult = { path: normalized, bytes, created };
  if (backup && existed) result.backupPath = backupPath;
  if (modeOut !== '') result.mode = normalizeMode(modeOut);
  return result;
}
