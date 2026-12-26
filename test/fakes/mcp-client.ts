/**
 * In-memory MCP client: drives `startMcpServer` over stream pairs so protocol
 * tests never spawn a process and never touch core.
 */

import { PassThrough, Writable } from 'node:stream';
import type { Runtime } from '../../src/contract.js';
import { startMcpServer } from '../../src/mcp/server.js';
import type { McpServerHandle } from '../../src/mcp/server.js';

export type RpcMessage = Record<string, unknown>;

export class McpTestClient {
  readonly messages: RpcMessage[] = [];
  readonly rawLines: string[] = [];
  readonly logs: string[] = [];
  readonly handle: McpServerHandle;

  private readonly input = new PassThrough();
  private readonly pending = new Map<string, (message: RpcMessage) => void>();
  private readonly waiters: Array<{
    predicate: (message: RpcMessage) => boolean;
    resolve: (message: RpcMessage) => void;
  }> = [];
  private buffer = '';
  private nextId = 1;

  constructor(runtime: Runtime, version = '0.1.0-test') {
    const output = new Writable({
      write: (chunk, _encoding, callback) => {
        this.onOutput(String(chunk));
        callback();
      },
    });
    this.handle = startMcpServer({
      runtime,
      version,
      input: this.input,
      output,
      log: (message) => {
        this.logs.push(message);
      },
    });
  }

  private onOutput(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
      if (line.trim() === '') continue;
      this.rawLines.push(line);
      // Throws (and fails the test) if the server ever writes non-JSON to stdout.
      const message = JSON.parse(line) as RpcMessage;
      this.messages.push(message);
      const id = message.id;
      if (typeof id === 'string' || typeof id === 'number') {
        const waiter = this.pending.get(String(id));
        if (waiter !== undefined) {
          this.pending.delete(String(id));
          waiter(message);
        }
      }
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(message)) {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    }
  }

  /** Write one raw line (used for malformed input). */
  raw(line: string): void {
    this.input.write(`${line}\n`);
  }

  notify(method: string, params?: unknown): void {
    const message: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) message.params = params;
    this.input.write(`${JSON.stringify(message)}\n`);
  }

  async request(method: string, params?: unknown, timeoutMs = 5000): Promise<RpcMessage> {
    const id = this.nextId++;
    const message: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) message.params = params;
    const response = new Promise<RpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`timed out waiting for a response to ${method}`));
      }, timeoutMs);
      this.pending.set(String(id), (value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
    this.input.write(`${JSON.stringify(message)}\n`);
    return await response;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<RpcMessage> {
    return await this.request('tools/call', { name, arguments: args });
  }

  async waitFor(predicate: (message: RpcMessage) => boolean, timeoutMs = 5000): Promise<RpcMessage> {
    const existing = this.messages.find(predicate);
    if (existing !== undefined) return existing;
    return await new Promise<RpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('timed out waiting for a matching message'));
      }, timeoutMs);
      this.waiters.push({
        predicate,
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
      });
    });
  }

  async close(): Promise<void> {
    this.handle.close();
    await this.handle.done;
  }
}

/** Text payload of a `tools/call` result. */
export function resultText(message: RpcMessage): string {
  const result = message.result as { content?: Array<{ type?: string; text?: string }> } | undefined;
  const blocks = result?.content ?? [];
  return blocks.map((block) => block.text ?? '').join('');
}

export function isErrorResult(message: RpcMessage): boolean {
  const result = message.result as { isError?: boolean } | undefined;
  return result?.isError === true;
}
