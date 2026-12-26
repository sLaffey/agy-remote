/**
 * Command tools: remote_exec (one-shot channel) and remote_shell_exec
 * (persistent shell). Both return readable text blocks and are audited.
 */

import type { ExecResult, ShellResult } from '../contract.js';
import {
  HOW_NARROW,
  assertExecAllowed,
  defineTool,
  formatExitCode,
  optionalNumber,
  optionalString,
  requireString,
  runAudited,
  section,
} from './common.js';
import { objectSchema } from './schema.js';
import type { ToolDefinition } from './types.js';

function execBody(result: ExecResult, host: string, cwd: string | undefined): string {
  const lines = [
    `remote_exec — host=${host} cwd=${cwd ?? '(project root)'}`,
    `exit code: ${formatExitCode(result.exitCode)}`,
    `duration: ${result.durationMs} ms`,
  ];
  if (result.timedOut) {
    lines.push('timed out: yes — local ssh was killed; the remote command may still be running');
  } else if (result.remoteMayStillRun) {
    lines.push('warning: the remote command may still be running');
  }
  lines.push(section('stdout', result.stdout));
  lines.push(section('stderr', result.stderr));
  return lines.join('\n');
}

export const execTool: ToolDefinition = defineTool({
  name: 'remote_exec',
  description:
    'Run one command in a fresh SSH channel (no state kept) and return exit code, duration, stdout and stderr. Use remote_shell_exec when cwd or environment must persist.',
  inputSchema: objectSchema(
    {
      command: { type: 'string', description: 'Shell command to run on the remote host.' },
      cwd: { type: 'string', description: 'Remote working directory; must resolve inside the project root.' },
      timeoutSec: { type: 'integer', description: 'Local timeout in seconds (1-3600). Does not kill the remote process.' },
    },
    ['command'],
  ),
  handler: async (args, ctx) => {
    const command = requireString(args, 'command', 'Pass a non-empty shell command, for example "git status".');
    const cwd = optionalString(args, 'cwd');
    const timeoutSec = optionalNumber(args, 'timeoutSec', { min: 1, max: 3600, integer: true });

    return await runAudited(
      ctx,
      { tool: 'remote_exec', command, ...(cwd !== undefined ? { cwd } : {}) },
      async () => {
        await assertExecAllowed(ctx.runtime);
        const transport = await ctx.runtime.transport();
        return await transport.exec(command, {
          ...(cwd !== undefined ? { cwd } : {}),
          ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        });
      },
      (result, base) => ({
        body: execBody(result, base.host, base.cwd),
        how: HOW_NARROW,
        extra: { exitCode: result.exitCode },
      }),
    );
  },
});

function shellBody(result: ShellResult, host: string, root: string | undefined): string {
  const lines = [
    `remote_shell_exec — host=${host} root=${root ?? '(unknown)'} (persistent shell)`,
    `exit code: ${formatExitCode(result.exitCode)}`,
    `duration: ${result.durationMs} ms`,
  ];
  if (result.timedOut) {
    lines.push('timed out: yes — the shell was abandoned; the remote command may still be running');
  }
  if (result.shellRespawned) {
    lines.push('shell respawned: yes — cwd and environment were lost');
  }
  if (result.note !== undefined && result.note !== '') {
    lines.push(`note: ${result.note}`);
  }
  lines.push(section('output (stdout+stderr merged)', result.output));
  return lines.join('\n');
}

export const shellExecTool: ToolDefinition = defineTool({
  name: 'remote_shell_exec',
  description:
    'Run one command in the persistent shell so cwd and environment carry over between calls. Output is stdout and stderr merged in order.',
  inputSchema: objectSchema(
    {
      command: { type: 'string', description: 'Shell command to run in the persistent shell.' },
      timeoutSec: { type: 'integer', description: 'Local timeout in seconds (1-3600). On timeout the shell is abandoned and rebuilt.' },
    },
    ['command'],
  ),
  handler: async (args, ctx) => {
    const command = requireString(args, 'command', 'Pass a non-empty shell command, for example "cd build && make".');
    const timeoutSec = optionalNumber(args, 'timeoutSec', { min: 1, max: 3600, integer: true });

    return await runAudited(
      ctx,
      { tool: 'remote_shell_exec', command },
      async () => {
        await assertExecAllowed(ctx.runtime);
        const transport = await ctx.runtime.transport();
        const shell = await transport.shell();
        return await shell.run(command, timeoutSec !== undefined ? { timeoutSec } : undefined);
      },
      (result, base) => ({
        body: shellBody(result, base.host, base.cwd),
        how: HOW_NARROW,
        extra: { exitCode: result.exitCode },
      }),
    );
  },
});
