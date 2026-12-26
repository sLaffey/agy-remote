/**
 * tmux session tools: remote_session_list, remote_session_kill.
 */

import { RemoteError } from '../contract.js';
import { HOW_NARROW, defineTool, jsonResult, requireIdentifier, runAudited } from './common.js';
import { objectSchema } from './schema.js';
import type { ToolDefinition } from './types.js';

/**
 * Only sessions in this plugin's namespace may ever be killed. This mirrors the
 * core guard in src/sessions/index.ts so a foreign tmux session is refused
 * before the plugin ever touches the remote host.
 */
const SESSION_PREFIX = 'agy-remote-';
const SESSION_NAME_RE = /^agy-remote-[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function requireSessionName(args: Record<string, unknown>): string {
  const name = requireIdentifier(args, 'name');
  if (!SESSION_NAME_RE.test(name)) {
    throw new RemoteError(
      'INVALID_ARGUMENT',
      `"${name}" is not a session this plugin manages`,
      `Only sessions named ${SESSION_PREFIX}<id> (exactly as returned by remote_session_list) can be killed.`,
    );
  }
  return name;
}

export const sessionListTool: ToolDefinition = defineTool({
  name: 'remote_session_list',
  description: 'List the tmux sessions that belong to this plugin namespace (prefix "agy-remote-") on the remote host.',
  inputSchema: objectSchema({}),
  handler: async (_args, ctx) => {
    const sessions = await ctx.runtime.sessions();
    const list = await sessions.list();
    return await jsonResult(ctx, { count: list.length, sessions: list });
  },
});

export const sessionKillTool: ToolDefinition = defineTool({
  name: 'remote_session_kill',
  description:
    'Kill one tmux session owned by this plugin (the name must start with "agy-remote-", exactly as returned by remote_session_list) and report what was done.',
  inputSchema: objectSchema(
    { name: { type: 'string', description: 'Exact "agy-remote-*" tmux session name from remote_session_list.' } },
    ['name'],
  ),
  handler: async (args, ctx) => {
    const name = requireSessionName(args);
    return await runAudited(
      ctx,
      { tool: 'remote_session_kill', session: name },
      async () => {
        const sessions = await ctx.runtime.sessions();
        return await sessions.kill(name);
      },
      (result, base) => ({
        body: [
          `remote_session_kill — session ${result.name} on ${base.host}`,
          `killed: ${result.killed}`,
          `detail: ${result.detail}`,
        ].join('\n'),
        how: HOW_NARROW,
      }),
    );
  },
});
