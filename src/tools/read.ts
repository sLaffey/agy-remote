/**
 * remote_read: batch read remote files (whole file or 1-based line ranges).
 * Read-only tool: never audited.
 */

import { RemoteError } from '../contract.js';
import type { ReadFileResult, ReadOptions, ReadRange } from '../contract.js';
import {
  MAX_FILE_BYTES,
  currentHost,
  defineTool,
  finalizeOutput,
  optionalEnum,
  optionalNumber,
  outputBudget,
  requireArray,
  requireObject,
  requireRemoteFs,
  requireStringItem,
  structuredObjectSchema,
  textResult,
} from './common.js';
import type { ToolDefinition } from './types.js';

const ENCODINGS = ['utf8', 'base64'] as const;

function parseRanges(args: Record<string, unknown>, pathCount: number): ReadRange[] | undefined {
  const raw = args.ranges;
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new RemoteError('INVALID_ARGUMENT', '"ranges" must be an array of {startLine?, endLine?}');
  }
  if (raw.length !== pathCount) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      `"ranges" must have the same length as "paths" (paths=${pathCount}, ranges=${raw.length})`,
      'Pass one range object per path (use {} for a whole-file read), or omit "ranges".',
    );
  }
  return raw.map((item, index) => {
    const obj = requireObject(item, `ranges[${index}]`);
    const startLine = optionalNumber(obj, 'startLine', { min: 1, integer: true });
    const endLine = optionalNumber(obj, 'endLine', { min: 1, integer: true });
    if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
      throw new RemoteError(
        'INVALID_ARGUMENT',
        `ranges[${index}]: startLine ${startLine} is greater than endLine ${endLine}`,
      );
    }
    const range: ReadRange = {};
    if (startLine !== undefined) range.startLine = startLine;
    if (endLine !== undefined) range.endLine = endLine;
    return range;
  });
}

function formatReadResult(result: ReadFileResult): string {
  const lines = [
    `--- ${result.path} ---`,
    `bytes=${result.bytes} truncated=${result.truncated} binary=${result.binary} encoding=${result.encoding}`,
  ];
  if (result.lines !== undefined) lines.push(`lines=${result.lines}`);
  if (result.error !== undefined && result.error !== '') {
    lines.push(`error: ${result.error}`);
    if (result.binary && result.encoding === 'utf8') {
      lines.push('hint: binary file refused; pass encoding:"base64" to read the raw bytes.');
    }
    if (/size|limit|large|exceed|byte/i.test(result.error)) {
      lines.push('hint: read the file in chunks with "ranges" or a lower maxBytesPerFile (5 MB per file max).');
    }
  }
  if (result.truncated) {
    lines.push(
      `note: content truncated at ${result.bytes} bytes; narrow with "ranges" or raise maxBytesPerFile (5 MB max).`,
    );
  }
  if (result.content !== '') {
    lines.push(result.encoding === 'base64' ? '--- content (base64) ---' : '--- content ---');
    lines.push(result.content);
  } else if (result.error === undefined || result.error === '') {
    lines.push('(empty)');
  }
  return lines.join('\n');
}

export const readTool: ToolDefinition = defineTool({
  name: 'remote_read',
  description:
    'Batch-read remote files (1-20), whole or 1-based inclusive line ranges. Binary files are refused unless encoding is base64; directories report an error (use remote_fs list).',
  inputSchema: structuredObjectSchema(
    {
      paths: {
        type: 'array',
        items: { type: 'string', description: 'Remote file path.' },
        description: 'Remote file paths (1-20), relative to root or absolute inside it.',
      },
      ranges: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            startLine: { type: 'integer', description: 'First line (1-based, inclusive).' },
            endLine: { type: 'integer', description: 'Last line (1-based, inclusive).' },
          },
          additionalProperties: false,
        },
        description: 'Optional line ranges, same length and order as paths; 1-based closed intervals.',
      },
      maxBytesPerFile: {
        type: 'integer',
        description: 'Per-file byte cap (1-5242880, default 5 MB).',
      },
      encoding: {
        type: 'string',
        enum: [...ENCODINGS],
        description: 'utf8 (default, refuses binary) or base64 (raw bytes as base64).',
      },
    },
    ['paths'],
  ),
  handler: async (args, ctx) => {
    const rawPaths = requireArray(args, 'paths', 1, 20);
    const paths = rawPaths.map((item, index) => requireStringItem(item, `paths[${index}]`));
    const ranges = parseRanges(args, paths.length);
    const requestedMax = optionalNumber(args, 'maxBytesPerFile', { min: 1, integer: true });
    if (requestedMax !== undefined && requestedMax > MAX_FILE_BYTES) {
      throw new RemoteError(
        'INVALID_ARGUMENT',
        `"maxBytesPerFile" ${requestedMax} exceeds the 5 MB per-file limit (${MAX_FILE_BYTES} bytes)`,
        'Read the file in chunks with "ranges" or lower maxBytesPerFile.',
      );
    }
    const encoding = optionalEnum(args, 'encoding', ENCODINGS) ?? 'utf8';

    const opts: ReadOptions = {
      encoding,
      maxBytesPerFile: requestedMax === undefined ? MAX_FILE_BYTES : requestedMax,
    };
    if (ranges !== undefined) opts.ranges = ranges;

    const fs = await requireRemoteFs(ctx.runtime);
    const results = await fs.read(paths, opts);
    const host = await currentHost(ctx);
    const cap = await outputBudget(ctx.runtime);
    const body = [`remote_read — host=${host} files=${results.length}`, ...results.map(formatReadResult)].join(
      '\n',
    );
    const how =
      'Re-call remote_read with fewer paths, narrower "ranges", or encoding:"base64" for binary files.';
    const { text } = finalizeOutput(ctx.runtime, body, cap, how);
    return textResult(text);
  },
});
