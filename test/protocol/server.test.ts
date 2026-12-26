import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeRuntime } from '../fakes/fake-runtime.js';
import { McpTestClient, resultText } from '../fakes/mcp-client.js';
import { DEFAULT_PROTOCOL_VERSION, SERVER_NAME } from '../../src/mcp/server.js';

function client(): McpTestClient {
  return new McpTestClient(new FakeRuntime(), '9.9.9-test');
}

test('initialize echoes protocolVersion and advertises static tools capability', async () => {
  const mcp = client();
  const response = await mcp.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  assert.deepEqual(response.result, {
    protocolVersion: '2025-06-18',
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: SERVER_NAME, version: '9.9.9-test' },
  });
  assert.equal(SERVER_NAME, 'agy-remote');
  await mcp.close();
});

test('initialize without protocolVersion falls back to the default', async () => {
  const mcp = client();
  const response = await mcp.request('initialize', {});
  const result = response.result as { protocolVersion: string };
  assert.equal(result.protocolVersion, DEFAULT_PROTOCOL_VERSION);
  await mcp.close();
});

test('ping returns an empty result', async () => {
  const mcp = client();
  const response = await mcp.request('ping');
  assert.deepEqual(response.result, {});
  await mcp.close();
});

test('tools/list returns the 17 tools with name, description and inputSchema', async () => {
  const mcp = client();
  const response = await mcp.request('tools/list');
  const result = response.result as { tools: Array<Record<string, unknown>> };
  assert.equal(result.tools.length, 17);
  for (const tool of result.tools) {
    assert.equal(typeof tool.name, 'string');
    assert.equal(typeof tool.description, 'string');
    assert.equal(typeof tool.inputSchema, 'object');
    assert.deepEqual(Object.keys(tool).sort(), ['description', 'inputSchema', 'name']);
  }
  await mcp.close();
});

test('unknown method returns -32601', async () => {
  const mcp = client();
  const response = await mcp.request('resources/list');
  assert.deepEqual(response.error, { code: -32601, message: 'method not found: resources/list' });
  assert.equal(response.result, undefined);
  await mcp.close();
});

test('notifications (no id) produce no response', async () => {
  const mcp = client();
  mcp.notify('notifications/initialized');
  mcp.notify('notifications/cancelled', { requestId: 1 });
  await mcp.request('ping');
  assert.equal(mcp.messages.length, 1);
  assert.equal(mcp.messages[0]?.id, 1);
  assert.ok(mcp.logs.some((line) => line.includes('notifications/initialized')));
  await mcp.close();
});

test('malformed JSON line returns -32700 with a null id', async () => {
  const mcp = client();
  mcp.raw('{not json');
  const response = await mcp.waitFor((message) => message.error !== undefined);
  assert.equal(response.id, null);
  assert.equal((response.error as { code: number }).code, -32700);
  await mcp.close();
});

test('JSON-RPC batches are rejected with -32600', async () => {
  const mcp = client();
  mcp.raw(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]));
  const response = await mcp.waitFor((message) => message.error !== undefined);
  assert.equal((response.error as { code: number }).code, -32600);
  await mcp.close();
});

test('a line without jsonrpc/method returns -32600', async () => {
  const mcp = client();
  mcp.raw(JSON.stringify({ id: 7, hello: 'world' }));
  const response = await mcp.waitFor((message) => message.error !== undefined);
  assert.equal(response.id, 7);
  assert.equal((response.error as { code: number }).code, -32600);
  await mcp.close();
});

test('tools/call with an unknown tool returns -32602', async () => {
  const mcp = client();
  const response = await mcp.callTool('remote_nope');
  assert.equal((response.error as { code: number }).code, -32602);
  assert.match((response.error as { message: string }).message, /unknown tool: remote_nope/);
  await mcp.close();
});

test('tools/call without a name returns -32602', async () => {
  const mcp = client();
  const response = await mcp.request('tools/call', { arguments: {} });
  assert.equal((response.error as { code: number }).code, -32602);
  await mcp.close();
});

test('stdout carries protocol messages only (one JSON-RPC object per line)', async () => {
  const mcp = client();
  await mcp.request('initialize', { protocolVersion: '2025-06-18' });
  await mcp.callTool('remote_status');
  mcp.raw('garbage');
  await mcp.waitFor((message) => message.error !== undefined);
  assert.ok(mcp.rawLines.length >= 3);
  for (const line of mcp.rawLines) {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    assert.equal(parsed.jsonrpc, '2.0');
    assert.ok('id' in parsed);
  }
  await mcp.close();
});

test('a tool result is delivered as a text content block', async () => {
  const mcp = client();
  const response = await mcp.callTool('remote_status');
  const result = response.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0]?.type, 'text');
  assert.equal(result.isError, undefined);
  assert.ok(resultText(response).length > 0);
  await mcp.close();
});
