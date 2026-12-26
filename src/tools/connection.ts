/**
 * Connection-level tools: remote_status, remote_connect, remote_shell_state.
 * All three return JSON text (2-space indent).
 */

import type { ConnectArgs, JobRunner, ResolvedContext } from '../contract.js';
import {
  currentHost,
  defineTool,
  jsonResult,
  optionalBoolean,
  optionalEnum,
  optionalString,
} from './common.js';
import { objectSchema } from './schema.js';
import type { ToolDefinition } from './types.js';

const JOB_RUNNERS: readonly JobRunner[] = ['auto', 'tmux', 'nohup'];

export function contextSummary(ctx: ResolvedContext): Record<string, unknown> {
  return {
    workspacePath: ctx.workspacePath,
    stateDir: ctx.stateDir,
    remoteStateDir: ctx.remoteStateDir,
    host: ctx.host.host,
    user: ctx.host.user ?? null,
    port: ctx.host.port ?? null,
    root: ctx.project.root,
    readOnly: ctx.readOnly,
    denyExec: ctx.project.denyExec ?? false,
    shell: ctx.project.shell ?? null,
    jobRunner: ctx.project.jobRunner ?? 'auto',
    maxOutputChars: ctx.config.maxOutputChars,
    audit: ctx.config.audit,
  };
}

export const statusTool: ToolDefinition = defineTool({
  name: 'remote_status',
  description:
    'Report the remote host, project root, read-only mode and probed capabilities for this workspace. Call it first when unsure where the session is attached.',
  inputSchema: objectSchema({}),
  handler: async (_args, ctx) => {
    const report = await ctx.runtime.status();
    const payload: Record<string, unknown> = {
      connected: report.connected,
      mode: report.mode,
      ...contextSummary(report.context),
      capabilities: report.capabilities ?? null,
    };
    if (report.error !== undefined) payload.error = report.error;
    return await jsonResult(ctx, payload);
  },
});

export const connectTool: ToolDefinition = defineTool({
  name: 'remote_connect',
  description:
    'Create or update this workspace project mapping: which allowed SSH host, which remote root, read-only mode, shell and job runner. Omitted fields keep their current value.',
  inputSchema: objectSchema({
    host: { type: 'string', description: 'SSH host alias from ~/.ssh/config or plugin config hosts.' },
    root: { type: 'string', description: 'Absolute remote project root; every remote path must stay inside it.' },
    readOnly: { type: 'boolean', description: 'true refuses write and destructive operations with READ_ONLY.' },
    denyExec: {
      type: 'boolean',
      description: 'With readOnly, also refuse command tools (exec, shell, job start).',
    },
    shell: { type: 'string', description: 'Remote shell for the persistent shell (default bash, else sh).' },
    jobRunner: {
      type: 'string',
      enum: [...JOB_RUNNERS],
      description: 'Background job runner: auto (tmux when present), tmux or nohup.',
    },
  }),
  handler: async (args, ctx) => {
    const connect: ConnectArgs = {};
    const host = optionalString(args, 'host');
    if (host !== undefined) connect.host = host;
    const root = optionalString(args, 'root');
    if (root !== undefined) connect.root = root;
    const readOnly = optionalBoolean(args, 'readOnly');
    if (readOnly !== undefined) connect.readOnly = readOnly;
    const denyExec = optionalBoolean(args, 'denyExec');
    if (denyExec !== undefined) connect.denyExec = denyExec;
    const shell = optionalString(args, 'shell');
    if (shell !== undefined) connect.shell = shell;
    const jobRunner = optionalEnum(args, 'jobRunner', JOB_RUNNERS);
    if (jobRunner !== undefined) connect.jobRunner = jobRunner;

    const resolved = await ctx.runtime.connect(connect);
    return await jsonResult(ctx, contextSummary(resolved));
  },
});

export const shellStateTool: ToolDefinition = defineTool({
  name: 'remote_shell_state',
  description:
    'Report the persistent shell: whether it is alive, its remote cwd and how often it was respawned after a timeout.',
  inputSchema: objectSchema({}),
  handler: async (_args, ctx) => {
    const transport = await ctx.runtime.transport();
    const shell = await transport.shell();
    const state = await shell.state();
    const host = await currentHost(ctx);
    return await jsonResult(ctx, {
      host,
      alive: state.alive,
      cwd: state.cwd,
      respawnCount: state.respawnCount,
    });
  },
});
