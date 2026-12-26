/** remote_edit core implementation: stage -> diff -> commit (with rollback). */
import crypto from 'node:crypto';
import { RemoteError } from '../contract.js';
import type {
  EditFileResult,
  EditHunk,
  EditOptions,
  EditResult,
  EditSpec,
  ExecResult,
  ResolvedContext,
  Transport,
} from '../contract.js';
import { unifiedDiff } from './diff.js';
import { applyHunks } from './hunks.js';
import { normalizeRemotePath, tmpDirFor } from './paths.js';
import {
  buildFsRootGuard,
  contentAppendLines,
  decodeLine,
  HARD_MAX_BYTES,
  LF,
  MAX_STAGE_TOTAL_BYTES,
  NL,
  p,
  parseTagged,
  runFsExec,
  tailText,
  VERIFY_OUTPUT_TAIL_CHARS,
} from './script.js';

type ProbeStatus = 'ok' | 'missing' | 'dir' | 'notfile' | 'unreadable' | 'toolarge' | 'readerr';

type Probe = {
  status: ProbeStatus;
  canonical: string;
  parentExists: boolean;
  link: boolean;
  data: Buffer;
  size: string;
  stderr: string;
};

type Plan = {
  result: EditFileResult;
  target: string;
  created: boolean;
  buffer: Buffer;
};

type StageEntry = {
  plan: Plan;
  stagedPath: string;
};

type CommitItem = {
  result: EditFileResult;
  target: string;
  created: boolean;
  stagedPath: string;
  backupPath: string;
};

function describeError(err: unknown): string {
  if (err instanceof RemoteError) return '[' + err.code + '] ' + err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

function clipTail(text: string, max: number): string {
  return text.length > max ? text.slice(-max) : text;
}

function buildProbeScript(root: string, path: string): string {
  const lines: string[] = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine('P', path));
  lines.push('resolve_inside "$P"');
  lines.push('CAND_PATH="$CAND"');
  lines.push(p('__AGY_EDIT_CAND__ %s', '"$(printf "%s" "$CAND_PATH" | base64 | tr -d "' + NL + '")"'));
  lines.push('DIR="$(dirname -- "$CAND_PATH")"');
  lines.push('if [ -d "$DIR" ]; then ' + p('__AGY_EDIT_PARENT__ 1') + '; else ' + p('__AGY_EDIT_PARENT__ 0') + '; fi');
  lines.push('if [ -L "$P" ]; then ' + p('__AGY_EDIT_LINK__ 1') + '; else ' + p('__AGY_EDIT_LINK__ 0') + '; fi');
  lines.push('if [ -d "$CAND_PATH" ]; then ' + p('__AGY_EDIT_STATUS__ dir') + '; exit 0; fi');
  lines.push('if [ -e "$CAND_PATH" ]; then');
  lines.push('  if [ ! -f "$CAND_PATH" ]; then ' + p('__AGY_EDIT_STATUS__ notfile') + '; exit 0; fi');
  lines.push('  if [ ! -r "$CAND_PATH" ]; then ' + p('__AGY_EDIT_STATUS__ unreadable') + '; exit 0; fi');
  lines.push('  SIZE="$(wc -c < "$CAND_PATH" 2>/dev/null | tr -d "[:space:]")"');
  lines.push('  if [ -z "$SIZE" ]; then ' + p('__AGY_EDIT_STATUS__ readerr') + '; exit 0; fi');
  lines.push('  if [ "$SIZE" -gt ' + String(HARD_MAX_BYTES) + ' ]; then');
  lines.push('    ' + p('__AGY_EDIT_STATUS__ toolarge'));
  lines.push('    ' + p('__AGY_EDIT_SIZE__ %s', '"$SIZE"'));
  lines.push('    exit 0');
  lines.push('  fi');
  lines.push('  RAW="$(base64 < "$CAND_PATH" 2>/dev/null)"; RC=$?');
  lines.push('  if [ "$RC" != "0" ]; then ' + p('__AGY_EDIT_STATUS__ readerr') + '; exit 0; fi');
  lines.push('  ' + p('__AGY_EDIT_STATUS__ ok'));
  lines.push('  ' + p('__AGY_EDIT_SIZE__ %s', '"$SIZE"'));
  lines.push('  printf "__AGY_EDIT_DATA__ "');
  lines.push('  printf "%s" "$RAW" | tr -d "' + NL + '"');
  lines.push('  ' + p(''));
  lines.push('  exit 0');
  lines.push('fi');
  lines.push(p('__AGY_EDIT_STATUS__ missing'));
  return lines.join(LF) + LF;
}

async function probeFile(
  ctx: ResolvedContext,
  transport: Transport,
  path: string,
): Promise<Probe> {
  const script = buildProbeScript(ctx.project.root, path);
  const run = await runFsExec(ctx, transport, script, 'edit probe ' + path);
  const statusRaw = parseTagged(run.stdout, '__AGY_EDIT_STATUS__');
  if (statusRaw === undefined) {
    throw new RemoteError(
      'INTERNAL',
      'edit probe failed for ' + path + ': ' + tailText(run.stderr || 'no status returned'),
    );
  }
  let status: ProbeStatus = 'missing';
  if (
    statusRaw === 'ok' ||
    statusRaw === 'dir' ||
    statusRaw === 'notfile' ||
    statusRaw === 'unreadable' ||
    statusRaw === 'toolarge' ||
    statusRaw === 'readerr'
  ) {
    status = statusRaw;
  }
  const canonicalB64 = parseTagged(run.stdout, '__AGY_EDIT_CAND__') ?? '';
  const canonical = Buffer.from(canonicalB64, 'base64').toString('utf8');
  if (canonical === '') {
    throw new RemoteError('INTERNAL', 'edit probe returned no canonical path for ' + path);
  }
  const dataB64 = parseTagged(run.stdout, '__AGY_EDIT_DATA__') ?? '';
  return {
    status,
    canonical,
    parentExists: parseTagged(run.stdout, '__AGY_EDIT_PARENT__') === '1',
    link: parseTagged(run.stdout, '__AGY_EDIT_LINK__') === '1',
    data: Buffer.from(dataB64, 'base64'),
    size: parseTagged(run.stdout, '__AGY_EDIT_SIZE__') ?? '',
    stderr: tailText(run.stderr),
  };
}

function buildStageScript(
  root: string,
  tmpDir: string,
  files: { stagedPath: string; data: Buffer }[],
): string {
  const fail = '{ echo "__AGY_EDIT_STAGE_FAIL__" >&2; exit 1; }';
  const lines: string[] = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine('TMPDIR', tmpDir));
  lines.push('if ! mkdir -p -m 700 -- "$TMPDIR"; then echo "__AGY_EDIT_STAGE_FAIL__" >&2; exit 1; fi');
  lines.push('if [ -L "$TMPDIR" ]; then echo "__AGY_EDIT_STAGE_FAIL__" >&2; exit 1; fi');
  for (const file of files) {
    lines.push(decodeLine('S', file.stagedPath));
    lines.push(...contentAppendLines('S', file.data, fail));
  }
  lines.push(p('__AGY_EDIT_STAGE__ ok'));
  return lines.join(LF) + LF;
}

function buildAtomicCommitScript(root: string, tmpDir: string, items: CommitItem[]): string {
  const lines: string[] = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine('TMPDIR', tmpDir));
  lines.push('STATUS=0');
  lines.push('FAILED=""');
  items.forEach((item, index) => {
    const k = String(index + 1);
    lines.push(decodeLine('T_' + k, item.target));
    lines.push(decodeLine('S_' + k, item.stagedPath));
    lines.push(decodeLine('B_' + k, item.backupPath));
    lines.push('HAD_' + k + '=0');
    lines.push('MOVED_' + k + '=0');
    lines.push('if [ "$STATUS" = "0" ]; then');
    if (item.created) {
      lines.push('  if [ -e "$T_' + k + '" ] || [ -L "$T_' + k + '" ]; then STATUS=1; FAILED="' + k + '"; else');
      lines.push(
        '    if mv -f -- "$S_' + k + '" "$T_' + k + '" 2>/dev/null; then MOVED_' + k + '=1; else STATUS=1; FAILED="' + k + '"; fi',
      );
      lines.push('  fi');
    } else {
      lines.push('  if [ ! -e "$T_' + k + '" ]; then STATUS=1; FAILED="' + k + '"; else');
      lines.push(
        '    if cp -p -- "$T_' + k + '" "$B_' + k + '" 2>/dev/null; then HAD_' + k + '=1; else STATUS=1; FAILED="' + k + '"; fi',
      );
      lines.push('    if [ "$STATUS" = "0" ]; then');
      lines.push('      chmod --reference="$B_' + k + '" "$S_' + k + '" 2>/dev/null || true');
      lines.push(
        '      if mv -f -- "$S_' + k + '" "$T_' + k + '" 2>/dev/null; then MOVED_' + k + '=1; else STATUS=1; FAILED="' + k + '"; fi',
      );
      lines.push('    fi');
      lines.push('  fi');
    }
    lines.push('fi');
  });
  lines.push('if [ "$STATUS" = "0" ]; then');
  items.forEach((_item, index) => {
    lines.push('  rm -f -- "$B_' + String(index + 1) + '" 2>/dev/null || true');
  });
  lines.push('  rm -rf -- "$TMPDIR" 2>/dev/null || true');
  lines.push('  ' + p('__AGY_EDIT_RESULT__ ok'));
  lines.push('  exit 0');
  lines.push('fi');
  lines.push('ROLLBACK_FAILED=0');
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const k = String(i + 1);
    lines.push('if [ "$MOVED_' + k + '" = "1" ]; then');
    lines.push(
      '  if [ "$HAD_' + k + '" = "1" ]; then mv -f -- "$B_' + k + '" "$T_' + k + '" 2>/dev/null || ROLLBACK_FAILED=1; else rm -f -- "$T_' + k + '" 2>/dev/null || ROLLBACK_FAILED=1; fi',
    );
    lines.push(
      'elif [ "$HAD_' + k + '" = "1" ]; then rm -f -- "$B_' + k + '" 2>/dev/null || true',
    );
    lines.push('fi');
  }
  lines.push('rm -rf -- "$TMPDIR" 2>/dev/null || true');
  lines.push(p('__AGY_EDIT_RESULT__ failed %s', '"$FAILED"'));
  lines.push(p('__AGY_EDIT_ROLLBACK__ %s', '"$ROLLBACK_FAILED"'));
  return lines.join(LF) + LF;
}

function buildBestEffortCommitScript(root: string, tmpDir: string, items: CommitItem[]): string {
  const lines: string[] = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine('TMPDIR', tmpDir));
  items.forEach((item, index) => {
    const k = String(index + 1);
    lines.push(decodeLine('T_' + k, item.target));
    lines.push(decodeLine('S_' + k, item.stagedPath));
    lines.push(decodeLine('B_' + k, item.backupPath));
    lines.push('OK_' + k + '=1');
    lines.push('HAD_' + k + '=0');
    if (item.created) {
      lines.push('if [ -e "$T_' + k + '" ] || [ -L "$T_' + k + '" ]; then OK_' + k + '=0; else');
      lines.push('  if ! mv -f -- "$S_' + k + '" "$T_' + k + '" 2>/dev/null; then OK_' + k + '=0; fi');
      lines.push('fi');
    } else {
      lines.push('if [ ! -e "$T_' + k + '" ]; then OK_' + k + '=0; else');
      lines.push(
        '  if cp -p -- "$T_' + k + '" "$B_' + k + '" 2>/dev/null; then HAD_' + k + '=1; else OK_' + k + '=0; fi',
      );
      lines.push('  if [ "$OK_' + k + '" = "1" ]; then');
      lines.push('    chmod --reference="$B_' + k + '" "$S_' + k + '" 2>/dev/null || true');
      lines.push('    if ! mv -f -- "$S_' + k + '" "$T_' + k + '" 2>/dev/null; then OK_' + k + '=0; fi');
      lines.push('  fi');
      lines.push(
        '  if [ "$OK_' + k + '" = "1" ] || [ "$HAD_' + k + '" = "1" ]; then rm -f -- "$B_' + k + '" 2>/dev/null || true; fi',
      );
      lines.push('fi');
    }
    lines.push(
      'if [ "$OK_' + k + '" = "1" ]; then ' +
        p('__AGY_EDIT_ITEM__ ' + k + ' ok') +
        '; else ' +
        p('__AGY_EDIT_ITEM__ ' + k + ' fail') +
        '; fi',
    );
  });
  lines.push('rm -rf -- "$TMPDIR" 2>/dev/null || true');
  return lines.join(LF) + LF;
}

async function cleanupTmp(ctx: ResolvedContext, transport: Transport, tmpDir: string): Promise<void> {
  try {
    const script = [
      ...buildFsRootGuard(ctx.project.root),
      decodeLine('TMPDIR', tmpDir),
      'rm -rf -- "$TMPDIR" 2>/dev/null || true',
      '',
    ].join(LF);
    await transport.exec(script, { cwd: ctx.project.root });
  } catch {
    /* best effort cleanup */
  }
}

function validateHunk(hunk: EditHunk, label: string): void {
  if (hunk === null || typeof hunk !== 'object') {
    throw new RemoteError('INVALID_ARGUMENT', label + ' must be an object');
  }
  if (typeof hunk.target !== 'string' || hunk.target.length === 0) {
    throw new RemoteError('INVALID_ARGUMENT', label + ': "target" must be a non-empty string');
  }
  if (typeof hunk.replacement !== 'string') {
    throw new RemoteError('INVALID_ARGUMENT', label + ': "replacement" must be a string');
  }
  if (hunk.startLine !== undefined && (!Number.isInteger(hunk.startLine) || hunk.startLine < 1)) {
    throw new RemoteError('INVALID_ARGUMENT', label + ': "startLine" must be an integer >= 1');
  }
  if (hunk.endLine !== undefined && (!Number.isInteger(hunk.endLine) || hunk.endLine < 1)) {
    throw new RemoteError('INVALID_ARGUMENT', label + ': "endLine" must be an integer >= 1');
  }
  if (hunk.startLine !== undefined && hunk.endLine !== undefined && hunk.startLine > hunk.endLine) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      label + ': startLine ' + hunk.startLine + ' is greater than endLine ' + hunk.endLine,
    );
  }
  if (hunk.replaceAll !== undefined && typeof hunk.replaceAll !== 'boolean') {
    throw new RemoteError('INVALID_ARGUMENT', label + ': "replaceAll" must be a boolean');
  }
}

function validateEditSpec(spec: EditSpec, index: number): void {
  const label = 'edits[' + index + ']';
  if (spec === null || typeof spec !== 'object') {
    throw new RemoteError('INVALID_ARGUMENT', label + ' must be an object');
  }
  if (typeof spec.path !== 'string' || spec.path.trim() === '') {
    throw new RemoteError('INVALID_ARGUMENT', label + ': "path" must be a non-empty string');
  }
  const hasCreate = spec.create !== undefined;
  const hasHunks = spec.hunks !== undefined;
  if (hasCreate && hasHunks) {
    throw new RemoteError('INVALID_ARGUMENT', label + ': "create" and "hunks" are mutually exclusive');
  }
  if (!hasCreate && !hasHunks) {
    throw new RemoteError('INVALID_ARGUMENT', label + ': provide either "create" or "hunks"');
  }
  if (hasCreate) {
    if (typeof spec.create !== 'string') {
      throw new RemoteError('INVALID_ARGUMENT', label + ': "create" must be a string');
    }
    return;
  }
  if (!Array.isArray(spec.hunks) || spec.hunks.length === 0) {
    throw new RemoteError('INVALID_ARGUMENT', label + ': "hunks" must be a non-empty array');
  }
  spec.hunks.forEach((hunk, hunkIndex) => validateHunk(hunk, label + '.hunks[' + hunkIndex + ']'));
}

export async function runEdit(
  ctx: ResolvedContext,
  transport: Transport,
  edits: EditSpec[],
  opts?: EditOptions,
): Promise<EditResult> {
  const verifyCmd = opts?.verify;
  if (verifyCmd !== undefined) {
    if (typeof verifyCmd !== 'string' || verifyCmd.trim() === '') {
      throw new RemoteError('INVALID_ARGUMENT', '"verify" must be a non-empty string');
    }
    if (verifyCmd.includes(String.fromCharCode(0))) {
      throw new RemoteError('INVALID_ARGUMENT', '"verify" must not contain a NUL byte');
    }
  }
  if (ctx.readOnly === true && verifyCmd !== undefined && ctx.project.denyExec === true) {
    throw new RemoteError(
      'READ_ONLY',
      'command execution is refused: project is read-only and denyExec is enabled',
      'Re-run remote_connect with readOnly:false (or denyExec:false) to allow commands.',
    );
  }
  if (ctx.readOnly === true) {
    throw new RemoteError(
      'READ_ONLY',
      'remote is read-only; remote_edit is refused',
      'Re-run remote_connect with readOnly:false to allow writes.',
    );
  }
  if (!Array.isArray(edits)) {
    throw new RemoteError('INVALID_ARGUMENT', '"edits" must be an array');
  }
  const verifyTimeoutSec = opts?.verifyTimeoutSec;
  if (
    verifyTimeoutSec !== undefined &&
    (!Number.isInteger(verifyTimeoutSec) || verifyTimeoutSec < 1 || verifyTimeoutSec > 3600)
  ) {
    throw new RemoteError('INVALID_ARGUMENT', '"verifyTimeoutSec" must be an integer between 1 and 3600');
  }
  edits.forEach((spec, index) => validateEditSpec(spec, index));
  const normalizedPaths = edits.map((spec, index) =>
    normalizeRemotePath(ctx.project.root, spec.path, 'edits[' + index + '].path'),
  );
  const seen = new Set<string>();
  for (const p of normalizedPaths) {
    if (seen.has(p)) {
      throw new RemoteError('INVALID_ARGUMENT', 'duplicate edit path: ' + p + ' (combine hunks for one file in a single edit)');
    }
    seen.add(p);
  }
  const dryRun = opts?.dryRun === true;
  const bestEffort = opts?.bestEffort === true;
  const results: EditFileResult[] = [];
  const plans: Plan[] = [];
  for (let i = 0; i < edits.length; i += 1) {
    const spec = edits[i] as EditSpec;
    const normalized = normalizedPaths[i] as string;
    const result: EditFileResult = {
      path: normalized,
      applied: 0,
      created: false,
      diff: '',
      bytesBefore: 0,
      bytesAfter: 0,
    };
    results.push(result);
    try {
      if (spec.create !== undefined) {
        const contentBuf = Buffer.from(spec.create, 'utf8');
        if (contentBuf.length > HARD_MAX_BYTES) {
          result.error =
            '[INVALID_ARGUMENT] ' + normalized + ' (' + String(contentBuf.length) + ' bytes) exceeds the 5 MB per-file limit (' + String(HARD_MAX_BYTES) + ' bytes)';
          continue;
        }
        const probe = await probeFile(ctx, transport, normalized);
        if (probe.status !== 'missing' || probe.link) {
          result.error = '[INVALID_ARGUMENT] file already exists: ' + normalized;
          continue;
        }
        if (!probe.parentExists) {
          result.error = '[INVALID_ARGUMENT] parent directory does not exist for ' + normalized;
          continue;
        }
        result.applied = 1;
        result.created = true;
        result.bytesBefore = 0;
        result.bytesAfter = contentBuf.length;
        result.diff = unifiedDiff(null, contentBuf, normalized);
        plans.push({ result, target: probe.canonical, created: true, buffer: contentBuf });
      } else {
        const probe = await probeFile(ctx, transport, normalized);
        if (probe.status === 'missing') {
          result.error = '[INVALID_ARGUMENT] file not found: ' + normalized;
          continue;
        }
        if (probe.status === 'dir') {
          result.error = '[INVALID_ARGUMENT] ' + normalized + ' is a directory';
          continue;
        }
        if (probe.status === 'notfile') {
          result.error = '[INVALID_ARGUMENT] ' + normalized + ' is not a regular file';
          continue;
        }
        if (probe.status === 'unreadable') {
          result.error = '[INVALID_ARGUMENT] ' + normalized + ' is not readable (permission denied)';
          continue;
        }
        if (probe.status === 'readerr') {
          result.error =
            '[INTERNAL] read failed for ' +
            normalized +
            (probe.stderr !== '' ? ': ' + probe.stderr : '');
          continue;
        }
        if (probe.status === 'toolarge') {
          result.error =
            '[INVALID_ARGUMENT] ' +
            normalized +
            ' (' +
            (probe.size !== '' ? probe.size : 'unknown size') +
            ' bytes) exceeds the 5 MB per-file limit (' +
            String(HARD_MAX_BYTES) +
            ' bytes)';
          continue;
        }
        const original = probe.data;
        result.bytesBefore = original.length;
        result.bytesAfter = original.length;
        const hunks = spec.hunks as EditHunk[];
        const applied = applyHunks(original, hunks);
        if (!applied.ok) {
          result.error = '[INVALID_ARGUMENT] ' + applied.error;
          continue;
        }
        if (applied.output.length > HARD_MAX_BYTES) {
          result.error =
            '[INVALID_ARGUMENT] ' + normalized + ' (' + String(applied.output.length) + ' bytes) exceeds the 5 MB per-file limit (' + String(HARD_MAX_BYTES) + ' bytes)';
          continue;
        }
        result.applied = applied.applied;
        result.created = false;
        result.bytesAfter = applied.output.length;
        result.diff = unifiedDiff(original, applied.output, normalized);
        plans.push({ result, target: probe.canonical, created: false, buffer: applied.output });
      }
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'PATH_OUTSIDE_ROOT') throw err;
      result.error = describeError(err);
    }
  }

  if (dryRun) {
    return { files: results, committed: false, rolledBack: false };
  }
  const anyError = results.some((item) => item.error !== undefined && item.error !== '');
  if (!bestEffort && anyError) {
    return { files: results, committed: false, rolledBack: false };
  }
  if (plans.length === 0) {
    return { files: results, committed: false, rolledBack: false };
  }
  let stageTotalBytes = 0;
  for (const plan of plans) stageTotalBytes += plan.buffer.length;
  if (stageTotalBytes > MAX_STAGE_TOTAL_BYTES) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      'this edit stages ' +
        String(stageTotalBytes) +
        ' bytes across ' +
        String(plans.length) +
        ' files; the per-call limit is ' +
        String(MAX_STAGE_TOTAL_BYTES) +
        ' bytes',
      'split the edit into smaller calls (fewer files, or smaller files)',
    );
  }

  const nonce = crypto.randomBytes(8).toString('hex');
  const tmpDir = tmpDirFor(ctx.remoteStateDir, nonce);
  const stageEntries: StageEntry[] = plans.map((plan) => ({
    plan,
    stagedPath: tmpDir + '/' + String(results.indexOf(plan.result)) + '.new',
  }));
  const stageScript = buildStageScript(
    ctx.project.root,
    tmpDir,
    stageEntries.map((entry) => ({ stagedPath: entry.stagedPath, data: entry.plan.buffer })),
  );
  let stageRun: ExecResult;
  try {
    stageRun = await runFsExec(ctx, transport, stageScript, 'edit stage');
  } catch (err) {
    await cleanupTmp(ctx, transport, tmpDir);
    throw err;
  }
  const stagedOk =
    stageRun.exitCode === 0 && parseTagged(stageRun.stdout, '__AGY_EDIT_STAGE__') === 'ok';
  if (!stagedOk) {
    await cleanupTmp(ctx, transport, tmpDir);
    const message = '[INTERNAL] staging failed: ' + tailText(stageRun.stderr || 'exit ' + String(stageRun.exitCode));
    for (const entry of stageEntries) entry.plan.result.error = message;
    return { files: results, committed: false, rolledBack: true };
  }

  const commitItems: CommitItem[] = stageEntries.map((entry) => ({
    result: entry.plan.result,
    target: entry.plan.target,
    created: entry.plan.created,
    stagedPath: entry.stagedPath,
    backupPath: entry.plan.target + '.agy-remote-edit-bak-' + nonce,
  }));

  let committed = false;
  let rolledBack = false;
  if (bestEffort) {
    const script = buildBestEffortCommitScript(ctx.project.root, tmpDir, commitItems);
    let run: ExecResult;
    try {
      run = await runFsExec(ctx, transport, script, 'edit commit');
    } catch (err) {
      throw commitFailureError(nonce, err);
    }
    const markers = new Map<number, string>();
    for (const value of extractItemMarkers(run.stdout)) {
      const parts = value.split(' ');
      const idx = Number.parseInt(parts[0] ?? '', 10);
      if (Number.isInteger(idx) && idx >= 1) markers.set(idx, parts[1] ?? '');
    }
    let okCount = 0;
    commitItems.forEach((item, index) => {
      const state = markers.get(index + 1);
      if (state === 'ok') {
        okCount += 1;
      } else {
        const detail = tailText(run.stderr);
        item.result.error =
          '[INTERNAL] commit failed for ' + item.result.path + (detail !== '' ? ': ' + detail : '');
      }
    });
    committed = okCount > 0;
    rolledBack = false;
  } else {
    const script = buildAtomicCommitScript(ctx.project.root, tmpDir, commitItems);
    let run: ExecResult;
    try {
      run = await runFsExec(ctx, transport, script, 'edit commit');
    } catch (err) {
      throw commitFailureError(nonce, err);
    }
    const value = parseTagged(run.stdout, '__AGY_EDIT_RESULT__');
    if (value === 'ok') {
      committed = true;
      rolledBack = false;
    } else if (value !== undefined && value.startsWith('failed ')) {
      const failedIndex = Number.parseInt(value.slice('failed '.length).trim(), 10);
      const failedItem = Number.isInteger(failedIndex) ? commitItems[failedIndex - 1] : undefined;
      if (failedItem !== undefined) {
        const detail = tailText(run.stderr);
        failedItem.result.error =
          '[INTERNAL] commit failed for ' + failedItem.result.path + (detail !== '' ? ': ' + detail : '');
      }
      const rollbackFlag = parseTagged(run.stdout, '__AGY_EDIT_ROLLBACK__') === '1';
      committed = false;
      rolledBack = !rollbackFlag;
    } else {
      const message = '[INTERNAL] commit failed: ' + tailText(run.stderr || 'no result returned');
      for (const item of commitItems) item.result.error = message;
      committed = false;
      rolledBack = true;
    }
  }

  const out: EditResult = { files: results, committed, rolledBack };
  if (committed && verifyCmd !== undefined) {
    let verify: { command: string; exitCode: number | null; output: string; timedOut: boolean };
    try {
      const execOpts: { cwd: string; timeoutSec?: number } = { cwd: ctx.project.root };
      if (verifyTimeoutSec !== undefined) execOpts.timeoutSec = verifyTimeoutSec;
      const res = await transport.exec(verifyCmd, execOpts);
      let output = res.stdout;
      if (res.stderr !== '') {
        const sep = output === '' || output.endsWith(LF) ? '' : LF;
        output += sep + '--- stderr ---' + LF + res.stderr;
      }
      verify = {
        command: verifyCmd,
        exitCode: res.exitCode,
        output: clipTail(output, VERIFY_OUTPUT_TAIL_CHARS),
        timedOut: res.timedOut,
      };
    } catch (err) {
      const timedOut = err instanceof RemoteError && err.code === 'TIMEOUT';
      verify = {
        command: verifyCmd,
        exitCode: null,
        output: clipTail(describeError(err), VERIFY_OUTPUT_TAIL_CHARS),
        timedOut,
      };
    }
    out.verify = verify;
  }
  return out;
}

function commitFailureError(nonce: string, err: unknown): RemoteError {
  const code = err instanceof RemoteError ? err.code : 'INTERNAL';
  const message =
    err instanceof RemoteError ? err.message : 'edit commit failed: ' + describeError(err);
  return new RemoteError(
    code,
    message,
    'the remote commit may have partially applied; backup files named .agy-remote-edit-bak-' +
      nonce +
      ' may remain',
  );
}

function extractItemMarkers(stdout: string): string[] {
  const prefix = '__AGY_EDIT_ITEM__ ';
  const values: string[] = [];
  for (const raw of stdout.split(LF)) {
    const line = raw.endsWith(String.fromCharCode(13)) ? raw.slice(0, -1) : raw;
    if (line.startsWith(prefix)) values.push(line.slice(prefix.length));
  }
  return values;
}
