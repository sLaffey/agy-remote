/**
 * remote_write: atomic single-file write. Audited (mutation-class).
 */

import { RemoteError } from '../contract.js';
import type { WriteOptions, WriteResult } from '../contract.js';
import {
  MAX_FILE_BYTES,
  assertNotReadOnly,
  defineTool,
  optionalBoolean,
  optionalString,
  requireRemoteFs,
  requireString,
  requireStringAllowEmpty,
  runAudited,
  structuredObjectSchema,
} from './common.js';
import type { ToolDefinition } from './types.js';

const MODE_RE = /^[0-7]{3,4}$/;

function writeBody(result: WriteResult, host: string): string {
  const lines = [
    `remote_write — host=${host}`,
    `path: ${result.path}`,
    `bytes: ${result.bytes}`,
    `created: ${result.created}`,
  ];
  if (result.mode !== undefined) lines.push(`mode: ${result.mode}`);
  if (result.backupPath !== undefined) lines.push(`backupPath: ${result.backupPath}`);
  return lines.join('\n');
}

export const writeTool: ToolDefinition = defineTool({
  name: 'remote_write',
  description:
    'Atomically write one remote file (temp file in the same directory + mv). Overwrite keeps the original mode unless mode is given. Refused in read-only mode.',
  inputSchema: structuredObjectSchema(
    {
      path: { type: 'string', description: 'Remote file path inside the project root.' },
      content: { type: 'string', description: 'Exact file content (UTF-8 text, up to 5 MB).' },
      overwrite: { type: 'boolean', description: 'Allow replacing an existing file (default true).' },
      backup: { type: 'boolean', description: 'Keep a timestamped backup before overwriting (default false).' },
      mode: { type: 'string', description: 'Explicit octal file mode, e.g. "644".' },
    },
    ['path', 'content'],
  ),
  handler: async (args, ctx) => {
    const path = requireString(args, 'path', 'Pass a remote file path inside the project root.');
    const content = requireStringAllowEmpty(args, 'content');
    const overwrite = optionalBoolean(args, 'overwrite');
    const backup = optionalBoolean(args, 'backup');
    const mode = optionalString(args, 'mode');
    if (mode !== undefined && !MODE_RE.test(mode)) {
      throw new RemoteError(
        'INVALID_ARGUMENT',
        `"mode" must be a 3-4 digit octal string, got "${mode}"`,
        'Pass an octal mode such as "644" or "0755".',
      );
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_FILE_BYTES) {
      throw new RemoteError(
        'INVALID_ARGUMENT',
        `content is ${bytes} bytes; the 5 MB per-file limit is ${MAX_FILE_BYTES} bytes`,
        'Write the file in chunks: create it with remote_edit or remote_write, then append/replace parts with remote_edit hunks.',
      );
    }

    const opts: WriteOptions = {};
    if (overwrite !== undefined) opts.overwrite = overwrite;
    if (backup !== undefined) opts.backup = backup;
    if (mode !== undefined) opts.mode = mode;

    return await runAudited(
      ctx,
      { tool: 'remote_write', path, bytes },
      async () => {
        await assertNotReadOnly(ctx.runtime, 'remote_write');
        const fs = await requireRemoteFs(ctx.runtime);
        return await fs.write(path, content, opts);
      },
      (result, base) => ({
        body: writeBody(result, base.host),
        how: 'Re-call remote_write with corrected arguments; verify the result with remote_read.',
        extra: { path: result.path, bytes: result.bytes },
      }),
    );
  },
});
