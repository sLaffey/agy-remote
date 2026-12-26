/**
 * agy-remote MCP server: stdio transport, NDJSON framing, JSON-RPC 2.0.
 *
 * stdout carries protocol messages only (one JSON object per line); every
 * diagnostic goes to stderr through the injected `log` sink.
 */

import type { Readable, Writable } from 'node:stream';
import type { Runtime } from '../contract.js';
import { createTools } from '../tools/index.js';
import type { ToolCallResult, ToolDefinition } from '../tools/types.js';
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  METHOD_NOT_FOUND,
  PARSE_ERROR,
  RpcError,
  errorResponse,
  isObject,
  successResponse,
} from './jsonrpc.js';
import type { JsonRpcId, JsonRpcRequest, JsonRpcResponse } from './jsonrpc.js';

export const SERVER_NAME = 'agy-remote';
export const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

export type McpServerOptions = {
  runtime: Runtime;
  version: string;
  /** Defaults to process.stdin. */
  input?: Readable;
  /** Defaults to process.stdout. */
  output?: Writable;
  /** Diagnostics sink; defaults to stderr. Never writes to stdout. */
  log?: (message: string) => void;
  /** Tool registry override (tests). */
  tools?: ToolDefinition[];
};

export type McpServerHandle = {
  /** Stop reading requests. The caller keeps ownership of the streams. */
  close(): void;
  /** Resolves once the input stream ends or close() is called. */
  readonly done: Promise<void>;
};

function describeTool(tool: ToolDefinition): Record<string, unknown> {
  return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
}

export function startMcpServer(opts: McpServerOptions): McpServerHandle {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const ownsInput = opts.input !== undefined;
  const log =
    opts.log ??
    ((message: string): void => {
      process.stderr.write(`[${SERVER_NAME}] ${message}\n`);
    });

  const tools = opts.tools ?? createTools();
  const byName = new Map<string, ToolDefinition>();
  for (const tool of tools) byName.set(tool.name, tool);

  let closed = false;

  const write = (message: JsonRpcResponse): void => {
    try {
      output.write(`${JSON.stringify(message)}\n`);
    } catch (err) {
      log(`failed to write response: ${String(err)}`);
    }
  };

  const callTool = async (params: unknown): Promise<ToolCallResult> => {
    if (!isObject(params) || typeof params.name !== 'string' || params.name === '') {
      throw new RpcError(INVALID_PARAMS, 'invalid params: "name" must be a non-empty string');
    }
    const tool = byName.get(params.name);
    if (!tool) {
      throw new RpcError(INVALID_PARAMS, `unknown tool: ${params.name}`);
    }
    const args = isObject(params.arguments) ? params.arguments : {};
    return await tool.handler(args, { runtime: opts.runtime, log });
  };

  const dispatch = async (method: string, params: unknown): Promise<unknown> => {
    switch (method) {
      case 'initialize': {
        const p = isObject(params) ? params : {};
        const protocolVersion =
          typeof p.protocolVersion === 'string' && p.protocolVersion !== ''
            ? p.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        return {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: opts.version },
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: tools.map(describeTool) };
      case 'tools/call':
        return await callTool(params);
      default:
        throw new RpcError(METHOD_NOT_FOUND, `method not found: ${method}`);
    }
  };

  const handleRequest = async (request: JsonRpcRequest): Promise<void> => {
    const id: JsonRpcId = request.id ?? null;
    try {
      const result = await dispatch(request.method, request.params);
      write(successResponse(id, result));
    } catch (err) {
      if (err instanceof RpcError) {
        write(errorResponse(id, err.code, err.message));
        return;
      }
      log(`internal error while handling ${request.method}: ${String(err)}`);
      write(errorResponse(id, INTERNAL_ERROR, 'internal error'));
    }
  };

  const onLine = (line: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      write(errorResponse(null, PARSE_ERROR, 'parse error: expected one JSON-RPC message per line'));
      return;
    }
    if (Array.isArray(parsed)) {
      write(errorResponse(null, INVALID_REQUEST, 'invalid request: JSON-RPC batches are not supported'));
      return;
    }
    if (!isObject(parsed) || parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
      const id = isObject(parsed) && (typeof parsed.id === 'string' || typeof parsed.id === 'number') ? parsed.id : null;
      write(errorResponse(id, INVALID_REQUEST, 'invalid request: expected {jsonrpc:"2.0", method, id}'));
      return;
    }
    if (!('id' in parsed) || parsed.id === undefined) {
      // Notification: nothing to answer.
      log(`ignoring notification: ${parsed.method}`);
      return;
    }
    void handleRequest(parsed as unknown as JsonRpcRequest);
  };

  const done = (async (): Promise<void> => {
    let buffer = '';
    try {
      for await (const chunk of input) {
        if (closed) break;
        buffer += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line !== '') onLine(line);
          newline = buffer.indexOf('\n');
        }
      }
    } catch (err) {
      if (!closed) log(`input stream failed: ${String(err)}`);
    }
  })();

  return {
    close(): void {
      closed = true;
      if (ownsInput) input.destroy();
    },
    done,
  };
}
