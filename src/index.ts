/**
 * agy-remote MCP server entry point (bundled to dist/mcp-server.mjs).
 */

import { readFileSync } from 'node:fs';
import { createRuntime } from './runtime.js';
import { SERVER_NAME, startMcpServer } from './mcp/server.js';
import { resolveWorkspace } from './mcp/workspace.js';

const FALLBACK_VERSION = '0.1.0';

function readPluginVersion(): string {
  try {
    const raw = readFileSync(new URL('../plugin.json', import.meta.url), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null) {
      const version = (parsed as { version?: unknown }).version;
      if (typeof version === 'string' && version !== '') return version;
    }
  } catch {
    // plugin.json is optional at runtime (e.g. when the bundle is relocated).
  }
  return FALLBACK_VERSION;
}

function main(): void {
  const workspacePath = resolveWorkspace(process.env, process.cwd());
  process.stderr.write(`[${SERVER_NAME}] workspace: ${workspacePath}\n`);

  let runtime;
  try {
    runtime = createRuntime({ workspacePath, env: process.env });
  } catch (err) {
    process.stderr.write(`[${SERVER_NAME}] failed to create runtime: ${String(err)}\n`);
    process.exitCode = 1;
    return;
  }

  const handle = startMcpServer({ runtime, version: readPluginVersion() });

  const shutdown = (signal: string): void => {
    process.stderr.write(`[${SERVER_NAME}] ${signal} received, stopping\n`);
    handle.close();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();
