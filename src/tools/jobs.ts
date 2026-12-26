/**
 * Background job tools: start, status, output (paged), cancel, list.
 */

import type { JobInfo, JobOutput, JobRunner } from '../contract.js';
import { RemoteError } from '../contract.js';
import {
  HARD_MAX_OUTPUT_CHARS,
  HOW_NARROW,
  JOB_HEADER_RESERVE_CHARS,
  assertExecAllowed,
  currentHost,
  defineTool,
  finalizeOutput,
  jsonResult,
  jsonText,
  optionalEnum,
  optionalNumber,
  optionalString,
  outputBudget,
  requireIdentifier,
  requireString,
  runAudited,
  textResult,
} from './common.js';
import { objectSchema } from './schema.js';
import type { ToolDefinition } from './types.js';

const JOB_RUNNERS: readonly JobRunner[] = ['auto', 'tmux', 'nohup'];

export const jobStartTool: ToolDefinition = defineTool({
  name: 'remote_job_start',
  description:
    'Start a long-running command as a detached background job (tmux, or nohup when tmux is missing) and return its jobId immediately. Poll with remote_job_status and read the log with remote_job_output.',
  inputSchema: objectSchema(
    {
      command: { type: 'string', description: 'Command to run detached on the remote host.' },
      cwd: { type: 'string', description: 'Remote working directory; must resolve inside the project root.' },
      name: { type: 'string', description: 'Optional human-readable label for the job.' },
      runner: {
        type: 'string',
        enum: [...JOB_RUNNERS],
        description: 'auto (tmux when present), tmux or nohup.',
      },
    },
    ['command'],
  ),
  handler: async (args, ctx) => {
    const command = requireString(args, 'command', 'Pass a non-empty command, for example "npm test".');
    const cwd = optionalString(args, 'cwd');
    const name = optionalString(args, 'name');
    const runner = optionalEnum(args, 'runner', JOB_RUNNERS);

    return await runAudited(
      ctx,
      { tool: 'remote_job_start', command, ...(cwd !== undefined ? { cwd } : {}) },
      async () => {
        await assertExecAllowed(ctx.runtime);
        const jobs = await ctx.runtime.jobs();
        return await jobs.start({
          command,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(runner !== undefined ? { runner } : {}),
        });
      },
      (info: JobInfo) => ({
        body: jsonText(info),
        how: HOW_NARROW,
        extra: { jobId: info.jobId },
      }),
    );
  },
});

export const jobStatusTool: ToolDefinition = defineTool({
  name: 'remote_job_status',
  description: 'Report one background job: status (running/done/failed), exit code, runner, cwd, start time and log size.',
  inputSchema: objectSchema(
    { jobId: { type: 'string', description: 'Job id from remote_job_start or remote_job_list.' } },
    ['jobId'],
  ),
  handler: async (args, ctx) => {
    const jobId = requireIdentifier(args, 'jobId');
    const jobs = await ctx.runtime.jobs();
    const info = await jobs.status(jobId);
    return await jsonResult(ctx, info);
  },
});

export const jobOutputTool: ToolDefinition = defineTool({
  name: 'remote_job_output',
  description:
    'Read a slice of a job log: from a byte offset, or the last N bytes. The reply always states totalBytes, how many bytes were returned and how to continue.',
  inputSchema: objectSchema(
    {
      jobId: { type: 'string', description: 'Job id from remote_job_start or remote_job_list.' },
      offset: { type: 'integer', description: 'Byte offset to read from. Mutually exclusive with tailBytes.' },
      tailBytes: { type: 'integer', description: 'Read the last N bytes instead of using offset.' },
      maxChars: { type: 'integer', description: 'Payload cap for this reply (100-9000, default from config).' },
    },
    ['jobId'],
  ),
  handler: async (args, ctx) => {
    const jobId = requireIdentifier(args, 'jobId');
    const offset = optionalNumber(args, 'offset', { min: 0, integer: true });
    const tailBytes = optionalNumber(args, 'tailBytes', { min: 1, integer: true });
    const requestedMax = optionalNumber(args, 'maxChars', { min: 100, integer: true });
    if (offset !== undefined && tailBytes !== undefined) {
      throw new RemoteError(
        'INVALID_ARGUMENT',
        '"offset" and "tailBytes" are mutually exclusive',
        'Pass only one of them: offset to page forward, tailBytes to read the end.',
      );
    }

    const configMax = await outputBudget(ctx.runtime);
    const cap = requestedMax === undefined ? configMax : Math.min(requestedMax, HARD_MAX_OUTPUT_CHARS);
    const coreMax = Math.max(100, cap - JOB_HEADER_RESERVE_CHARS);

    const jobs = await ctx.runtime.jobs();
    const out: JobOutput = await jobs.output(jobId, {
      ...(offset !== undefined ? { offset } : {}),
      ...(tailBytes !== undefined ? { tailBytes } : {}),
      maxChars: coreMax,
    });

    const host = await currentHost(ctx);

    // Paging must advance by the bytes read from the log, not by the bytes that
    // survived character slicing, otherwise the next page re-reads the same range.
    const windowBytes = out.windowBytes ?? out.returnedBytes;
    const start = offset ?? (tailBytes !== undefined ? Math.max(0, out.totalBytes - windowBytes) : 0);
    const end = Math.min(out.totalBytes, start + windowBytes);
    const hasMore = out.truncated || end < out.totalBytes;
    const tailHint = Math.max(1, Math.min(2000, out.totalBytes));

    const lines = [
      `remote_job_output — job ${jobId} on ${host}`,
      `status: ${out.status}`,
      `exit code: ${out.exitCode === null ? 'n/a' : String(out.exitCode)}`,
      `log: totalBytes=${out.totalBytes} returnedBytes=${out.returnedBytes} window=bytes[${start},${end})`,
      '--- log ---',
      out.text,
      '--- end of log ---',
    ];
    if (hasMore) {
      lines.push('--- next ---');
      lines.push(`more bytes available: remote_job_output jobId="${jobId}" offset=${end}`);
      lines.push(`read the tail instead: remote_job_output jobId="${jobId}" tailBytes=${tailHint}`);
    }

    const how = `Re-call remote_job_output with jobId="${jobId}" offset=${end} (or tailBytes=${tailHint}); totalBytes=${out.totalBytes}, returnedBytes=${out.returnedBytes}.`;
    const { text } = finalizeOutput(ctx.runtime, lines.join('\n'), cap, how);
    return textResult(text);
  },
});

export const jobCancelTool: ToolDefinition = defineTool({
  name: 'remote_job_cancel',
  description: 'Cancel a background job (kills the tmux session or the nohup process group) and report what was done.',
  inputSchema: objectSchema(
    { jobId: { type: 'string', description: 'Job id from remote_job_start or remote_job_list.' } },
    ['jobId'],
  ),
  handler: async (args, ctx) => {
    const jobId = requireIdentifier(args, 'jobId');
    return await runAudited(
      ctx,
      { tool: 'remote_job_cancel', jobId },
      async () => {
        const jobs = await ctx.runtime.jobs();
        return await jobs.cancel(jobId);
      },
      (result, base) => ({
        body: [
          `remote_job_cancel — job ${result.jobId} on ${base.host}`,
          `cancelled: ${result.cancelled}`,
          `detail: ${result.detail}`,
        ].join('\n'),
        how: HOW_NARROW,
        extra: { jobId: result.jobId },
      }),
    );
  },
});

export const jobListTool: ToolDefinition = defineTool({
  name: 'remote_job_list',
  description: 'List the background jobs known on the remote host, including jobs started by earlier plugin sessions.',
  inputSchema: objectSchema({}),
  handler: async (_args, ctx) => {
    const jobs = await ctx.runtime.jobs();
    const list = await jobs.list();
    return await jsonResult(ctx, { count: list.length, jobs: list });
  },
});
