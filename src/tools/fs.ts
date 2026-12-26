/**
 * remote_fs: sandboxed remote filesystem operations (stat/list/mkdir/mv/rm/
 * exists). Audited only when the batch contains a mutating op (mkdir/mv/rm).
 */

import { RemoteError } from '../contract.js';
import type { FsOp, FsOpResult } from '../contract.js';
import {
  assertNotReadOnly,
  currentHost,
  defineTool,
  finalizeOutput,
  optionalBoolean,
  optionalString,
  outputBudget,
  requireArray,
  requireEnum,
  requireObject,
  requireRemoteFs,
  requireString,
  runAudited,
  structuredObjectSchema,
  textResult,
} from './common.js';
import type { ToolDefinition } from './types.js';

const FS_OPS = ['stat', 'list', 'mkdir', 'mv', 'rm', 'exists'] as const;
const MUTATING_OPS = new Set<FsOp['op']>(['mkdir', 'mv', 'rm']);
const FS_HOW = 'Re-call remote_fs with fewer ops; use stat/exists or list subdirectories to narrow.';

function parseOp(value: unknown, index: number): FsOp {
  const label = `ops[${index}]`;
  const obj = requireObject(value, label);
  const op = requireEnum(obj, 'op', FS_OPS);
  const path = requireString(obj, 'path', 'Pass a remote path inside the project root.');
  const to = optionalString(obj, 'to');
  const recursive = optionalBoolean(obj, 'recursive');
  if (op === 'mv' && to === undefined) {
    throw new RemoteError('INVALID_ARGUMENT', `${label}: "to" is required for mv`, 'Pass the destination path in "to".');
  }
  if (op !== 'mv' && to !== undefined) {
    throw new RemoteError('INVALID_ARGUMENT', `${label}: "to" is only valid for mv`);
  }
  const parsed: FsOp = { op, path };
  if (to !== undefined) parsed.to = to;
  if (recursive !== undefined) parsed.recursive = recursive;
  return parsed;
}

function formatFsBody(results: FsOpResult[], host: string): string {
  const lines = [`remote_fs — host=${host} ops=${results.length}`];
  results.forEach((result, index) => {
    lines.push(`--- op ${index + 1}: ${result.op} ${result.path} ---`);
    lines.push(`ok: ${result.ok}`);
    if (result.detail !== undefined && result.detail !== '') lines.push(`detail: ${result.detail}`);
    if (result.stat !== undefined) {
      const stat = result.stat;
      const parts = [`path=${stat.path}`, `name=${stat.name}`, `type=${stat.type}`];
      if (stat.bytes !== undefined) parts.push(`bytes=${stat.bytes}`);
      if (stat.mode !== undefined) parts.push(`mode=${stat.mode}`);
      if (stat.mtime !== undefined) parts.push(`mtime=${stat.mtime}`);
      lines.push(`stat: ${parts.join(' ')}`);
    }
    if (result.entries !== undefined) {
      if (result.entries.length === 0) {
        lines.push('entries: (empty)');
      } else {
        lines.push(`entries (${result.entries.length}):`);
        for (const entry of result.entries) {
          const parts = [entry.name, entry.type];
          if (entry.bytes !== undefined) parts.push(`${entry.bytes}b`);
          if (entry.mode !== undefined) parts.push(`mode=${entry.mode}`);
          if (entry.mtime !== undefined) parts.push(`mtime=${entry.mtime}`);
          lines.push(`  ${parts.join('  ')}`);
        }
      }
    }
  });
  return lines.join('\n');
}

function capAuditPath(ops: FsOp[]): string {
  const joined = ops.map((op) => op.path).join(', ');
  return joined.length > 500 ? `${joined.slice(0, 497)}...` : joined;
}

export const fsTool: ToolDefinition = defineTool({
  name: 'remote_fs',
  description:
    'Run 1-20 remote filesystem ops inside the project root (stat, list, mkdir, mv, rm, exists). rm is non-recursive unless recursive:true; mv requires "to". mkdir/mv/rm are refused in read-only mode.',
  inputSchema: structuredObjectSchema(
    {
      ops: {
        type: 'array',
        description:
          'FS ops: {op: stat|list|mkdir|mv|rm|exists, path, to? (mv only), recursive?}. rm is non-recursive unless recursive:true.',
        items: {
          type: 'object',
          properties: {
            op: { type: 'string', enum: [...FS_OPS] },
            path: { type: 'string' },
            to: { type: 'string' },
            recursive: { type: 'boolean' },
          },
          required: ['op', 'path'],
          additionalProperties: false,
        },
      },
    },
    ['ops'],
  ),
  handler: async (args, ctx) => {
    const rawOps = requireArray(args, 'ops', 1, 20);
    const ops = rawOps.map((item, index) => parseOp(item, index));
    const mutating = ops.some((op) => MUTATING_OPS.has(op.op));
    const auditPath = capAuditPath(ops);

    const runOps = async (): Promise<FsOpResult[]> => {
      if (mutating) await assertNotReadOnly(ctx.runtime, 'remote_fs mkdir/mv/rm');
      const fs = await requireRemoteFs(ctx.runtime);
      return await fs.fs(ops);
    };

    if (!mutating) {
      const results = await runOps();
      const host = await currentHost(ctx);
      const cap = await outputBudget(ctx.runtime);
      const { text } = finalizeOutput(ctx.runtime, formatFsBody(results, host), cap, FS_HOW);
      return textResult(text);
    }

    return await runAudited(
      ctx,
      { tool: 'remote_fs', path: auditPath, bytes: 0 },
      runOps,
      (results, base) => ({
        body: formatFsBody(results, base.host),
        how: FS_HOW,
        extra: {
          path: results.length === 1 && results[0] !== undefined ? results[0].path : auditPath,
        },
      }),
    );
  },
});
