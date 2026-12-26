/**
 * Tool registry: the 17 MCP tools exposed by agy-remote (M1 + M2 file layer).
 */

import { connectTool, shellStateTool, statusTool } from './connection.js';
import { editTool } from './edit.js';
import { execTool, shellExecTool } from './exec.js';
import { fsTool } from './fs.js';
import { jobCancelTool, jobListTool, jobOutputTool, jobStartTool, jobStatusTool } from './jobs.js';
import { readTool } from './read.js';
import { searchTool } from './search.js';
import { sessionKillTool, sessionListTool } from './sessions.js';
import { writeTool } from './write.js';
import type { ToolDefinition } from './types.js';

export type { ToolCallResult, ToolContext, ToolDefinition, ToolHandler, JsonSchema } from './types.js';

export const TOOL_NAMES = [
  'remote_status',
  'remote_connect',
  'remote_exec',
  'remote_shell_exec',
  'remote_shell_state',
  'remote_job_start',
  'remote_job_status',
  'remote_job_output',
  'remote_job_cancel',
  'remote_job_list',
  'remote_session_list',
  'remote_session_kill',
  'remote_read',
  'remote_write',
  'remote_edit',
  'remote_search',
  'remote_fs',
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/** Registry order matches TOOL_NAMES. */
export function createTools(): ToolDefinition[] {
  return [
    statusTool,
    connectTool,
    execTool,
    shellExecTool,
    shellStateTool,
    jobStartTool,
    jobStatusTool,
    jobOutputTool,
    jobCancelTool,
    jobListTool,
    sessionListTool,
    sessionKillTool,
    readTool,
    writeTool,
    editTool,
    searchTool,
    fsTool,
  ];
}
