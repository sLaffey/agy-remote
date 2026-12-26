/**
 * remote_edit: staged multi-file, multi-hunk edit with diffs, dry-run and
 * optional verify. Always audited (mutation-class; dry-run recorded as such
 * by the result body).
 */

import { RemoteError } from '../contract.js';
import type { EditHunk, EditOptions, EditResult, EditSpec, Runtime } from '../contract.js';
import {
  assertNotReadOnly,
  defineTool,
  formatExitCode,
  optionalBoolean,
  optionalNumber,
  optionalString,
  outputBudget,
  requireArray,
  requireObject,
  requireRemoteFs,
  requireString,
  requireStringAllowEmpty,
  runAudited,
  structuredObjectSchema,
} from './common.js';
import type { ToolDefinition } from './types.js';

function parseHunk(value: unknown, label: string): EditHunk {
  const obj = requireObject(value, label);
  const target = requireString(obj, 'target', `${label}: pass the exact text to replace.`);
  const replacement = requireStringAllowEmpty(obj, 'replacement');
  const startLine = optionalNumber(obj, 'startLine', { min: 1, integer: true });
  const endLine = optionalNumber(obj, 'endLine', { min: 1, integer: true });
  if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      `${label}: startLine ${startLine} is greater than endLine ${endLine}`,
    );
  }
  const replaceAll = optionalBoolean(obj, 'replaceAll');
  const hunk: EditHunk = { target, replacement };
  if (startLine !== undefined) hunk.startLine = startLine;
  if (endLine !== undefined) hunk.endLine = endLine;
  if (replaceAll !== undefined) hunk.replaceAll = replaceAll;
  return hunk;
}

function parseEditSpec(value: unknown, index: number): EditSpec {
  const label = `edits[${index}]`;
  const obj = requireObject(value, label);
  const path = requireString(obj, 'path', 'Pass a remote file path inside the project root.');
  const hasCreate = obj.create !== undefined && obj.create !== null;
  const hasHunks = obj.hunks !== undefined && obj.hunks !== null;
  if (hasCreate && hasHunks) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      `${label}: "create" and "hunks" are mutually exclusive`,
      'Pass either create (new file content) or hunks (target/replacement edits).',
    );
  }
  if (!hasCreate && !hasHunks) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      `${label}: provide either "create" or "hunks"`,
      'Use create:"..." for a new file, or hunks:[{target, replacement}] for edits.',
    );
  }
  if (hasCreate) {
    return { path, create: requireStringAllowEmpty(obj, 'create') };
  }
  if (!Array.isArray(obj.hunks) || obj.hunks.length === 0) {
    throw new RemoteError('INVALID_ARGUMENT', `${label}: "hunks" must be a non-empty array`);
  }
  const hunks = obj.hunks.map((hunk, hunkIndex) => parseHunk(hunk, `${label}.hunks[${hunkIndex}]`));
  return { path, hunks };
}

function plannedBytes(edits: EditSpec[]): number {
  let total = 0;
  for (const edit of edits) {
    if (edit.create !== undefined) total += Buffer.byteLength(edit.create, 'utf8');
    for (const hunk of edit.hunks ?? []) total += Buffer.byteLength(hunk.replacement, 'utf8');
  }
  return total;
}

function capAuditPath(edits: EditSpec[]): string {
  const joined = edits.map((edit) => edit.path).join(', ');
  return joined.length > 500 ? `${joined.slice(0, 497)}...` : joined;
}

function limitDiff(runtime: Runtime, diff: string, limit: number): string {
  if (diff.length <= limit) return diff;
  const reserve = 160;
  const slice = runtime.sliceOutput(diff, Math.max(1, limit - reserve));
  let text = `${slice.text}\n[diff truncated] ${slice.omittedChars} of ${slice.originalChars} chars omitted (per-file diff limit ${limit} chars); read the file with remote_read or split the edit.`;
  if (text.length > limit) text = text.slice(0, limit);
  return text;
}

function formatEditBody(
  result: EditResult,
  host: string,
  runtime: Runtime,
  cap: number,
  flags: { dryRun: boolean },
): string {
  const totalFiles = result.files.length;
  const perFileLimit = Math.max(800, totalFiles > 0 ? Math.floor(cap / totalFiles) : cap);
  const lines = [`remote_edit — host=${host}`, `files: ${totalFiles}`];
  lines.push(
    `dryRun: ${flags.dryRun}${flags.dryRun ? ' — no files were written (未落盘)' : ''}`,
  );
  lines.push(`committed: ${result.committed}`);
  lines.push(`rolledBack: ${result.rolledBack}`);
  const errors = result.files.filter((file) => file.error !== undefined && file.error !== '').length;
  if (errors > 0) lines.push(`errors: ${errors}`);

  result.files.forEach((file, index) => {
    lines.push(`--- file ${index + 1}/${totalFiles}: ${file.path} ---`);
    lines.push(
      `applied=${file.applied} created=${file.created} bytesBefore=${file.bytesBefore} bytesAfter=${file.bytesAfter}`,
    );
    if (file.error !== undefined && file.error !== '') lines.push(`error: ${file.error}`);
    if (file.diff !== '') {
      lines.push(limitDiff(runtime, file.diff, perFileLimit));
    } else {
      lines.push('(no diff)');
    }
  });

  if (result.verify !== undefined) {
    const verify = result.verify;
    lines.push('--- verify ---');
    lines.push(`command: ${verify.command}`);
    lines.push(`exit code: ${formatExitCode(verify.exitCode)}`);
    lines.push(`timed out: ${verify.timedOut ? 'yes' : 'no'}`);
    lines.push('--- verify output ---');
    lines.push(verify.output === '' ? '(empty)' : verify.output);
  }
  return lines.join('\n');
}

export const editTool: ToolDefinition = defineTool({
  name: 'remote_edit',
  description:
    'Stage hunk-based edits or file creates for 1-50 files, diff each file, then commit atomically (rollback by default on failure). dryRun returns diffs without writing. Refused in read-only mode.',
  inputSchema: structuredObjectSchema(
    {
      edits: {
        type: 'array',
        description:
          'Edit specs: {path, hunks?: [{target, replacement, startLine?, endLine?, replaceAll?}], create?}; create and hunks are mutually exclusive.',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            hunks: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  target: { type: 'string' },
                  replacement: { type: 'string' },
                  startLine: { type: 'integer' },
                  endLine: { type: 'integer' },
                  replaceAll: { type: 'boolean' },
                },
                required: ['target', 'replacement'],
                additionalProperties: false,
              },
            },
            create: { type: 'string' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
      dryRun: { type: 'boolean', description: 'Return diffs only; write nothing.' },
      bestEffort: {
        type: 'boolean',
        description: 'Keep successful files and report per-file errors instead of rolling back.',
      },
      verify: { type: 'string', description: 'Optional command run in the project root after commit.' },
      verifyTimeoutSec: { type: 'integer', description: 'Verify timeout in seconds (1-3600).' },
    },
    ['edits'],
  ),
  handler: async (args, ctx) => {
    const rawEdits = requireArray(args, 'edits', 1, 50);
    const edits = rawEdits.map((item, index) => parseEditSpec(item, index));
    const dryRun = optionalBoolean(args, 'dryRun');
    const bestEffort = optionalBoolean(args, 'bestEffort');
    const verify = optionalString(args, 'verify');
    const verifyTimeoutSec = optionalNumber(args, 'verifyTimeoutSec', { min: 1, max: 3600, integer: true });

    const opts: EditOptions = {};
    if (dryRun !== undefined) opts.dryRun = dryRun;
    if (bestEffort !== undefined) opts.bestEffort = bestEffort;
    if (verify !== undefined) opts.verify = verify;
    if (verifyTimeoutSec !== undefined) opts.verifyTimeoutSec = verifyTimeoutSec;

    const auditPath = capAuditPath(edits);
    const planned = plannedBytes(edits);
    const cap = await outputBudget(ctx.runtime);

    return await runAudited(
      ctx,
      { tool: 'remote_edit', path: auditPath, bytes: planned },
      async () => {
        await assertNotReadOnly(ctx.runtime, 'remote_edit');
        const fs = await requireRemoteFs(ctx.runtime);
        return await fs.edit(edits, opts);
      },
      (result, base) => {
        const totalAfter = result.files.reduce((sum, file) => sum + file.bytesAfter, 0);
        return {
          body: formatEditBody(result, base.host, ctx.runtime, cap, { dryRun: dryRun === true }),
          how: 'Re-call remote_edit with fewer files/hunks to inspect the remaining diffs; use remote_read for full contents.',
          extra: {
            path: result.files.length === 1 && result.files[0] !== undefined ? result.files[0].path : auditPath,
            bytes: totalAfter,
            dryRun: dryRun === true,
          },
        };
      },
    );
  },
});
