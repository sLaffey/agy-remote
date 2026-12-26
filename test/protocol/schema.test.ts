import test from 'node:test';
import assert from 'node:assert/strict';
import { createTools, TOOL_NAMES } from '../../src/tools/index.js';
import type { JsonSchema } from '../../src/tools/types.js';
import { FakeRuntime } from '../fakes/fake-runtime.js';
import { McpTestClient } from '../fakes/mcp-client.js';

const MAX_SCHEMA_BYTES = 1280;

const EXPECTED: Record<string, { params: string[]; required: string[] }> = {
  remote_status: { params: [], required: [] },
  remote_connect: {
    params: ['host', 'root', 'readOnly', 'denyExec', 'shell', 'jobRunner'],
    required: [],
  },
  remote_exec: { params: ['command', 'cwd', 'timeoutSec'], required: ['command'] },
  remote_shell_exec: { params: ['command', 'timeoutSec'], required: ['command'] },
  remote_shell_state: { params: [], required: [] },
  remote_job_start: { params: ['command', 'cwd', 'name', 'runner'], required: ['command'] },
  remote_job_status: { params: ['jobId'], required: ['jobId'] },
  remote_job_output: {
    params: ['jobId', 'offset', 'tailBytes', 'maxChars'],
    required: ['jobId'],
  },
  remote_job_cancel: { params: ['jobId'], required: ['jobId'] },
  remote_job_list: { params: [], required: [] },
  remote_session_list: { params: [], required: [] },
  remote_session_kill: { params: ['name'], required: ['name'] },
  remote_read: {
    params: ['paths', 'ranges', 'maxBytesPerFile', 'encoding'],
    required: ['paths'],
  },
  remote_write: {
    params: ['path', 'content', 'overwrite', 'backup', 'mode'],
    required: ['path', 'content'],
  },
  remote_edit: {
    params: ['edits', 'dryRun', 'bestEffort', 'verify', 'verifyTimeoutSec'],
    required: ['edits'],
  },
  remote_search: {
    params: ['queries', 'maxChars'],
    required: ['queries'],
  },
  remote_fs: {
    params: ['ops'],
    required: ['ops'],
  },
};

test('the registry exposes exactly the 17 expected tool names, in order', () => {
  const tools = createTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...TOOL_NAMES],
  );
  assert.deepEqual([...TOOL_NAMES], Object.keys(EXPECTED));
  assert.equal(new Set(tools.map((tool) => tool.name)).size, 17);
});

test('every tool declares toolSummary as an optional string and rejects extra properties', () => {
  for (const tool of createTools()) {
    const schema: JsonSchema = tool.inputSchema;
    assert.equal(schema.type, 'object', tool.name);
    assert.equal(schema.additionalProperties, false, tool.name);
    const summary = schema.properties.toolSummary;
    assert.ok(summary !== undefined, `${tool.name} must declare toolSummary`);
    assert.equal(summary.type, 'string', tool.name);
    assert.ok((summary.description ?? '').length > 0, tool.name);
    assert.ok(!(schema.required ?? []).includes('toolSummary'), `${tool.name} must not require toolSummary`);
  }
});

test('tool parameters and required lists match the M1+M2 contract', () => {
  for (const tool of createTools()) {
    const expected = EXPECTED[tool.name];
    assert.ok(expected !== undefined, `unexpected tool ${tool.name}`);
    const declared = Object.keys(tool.inputSchema.properties)
      .filter((key) => key !== 'toolSummary')
      .sort();
    assert.deepEqual(declared, [...expected.params].sort(), tool.name);
    assert.deepEqual([...(tool.inputSchema.required ?? [])].sort(), [...expected.required].sort(), tool.name);
    for (const [key, property] of Object.entries(tool.inputSchema.properties)) {
      assert.ok(property.description.length > 0, `${tool.name}.${key} needs a description`);
      const propertyType: string = property.type;
      assert.ok(
        ['string', 'number', 'integer', 'boolean', 'array'].includes(propertyType),
        `${tool.name}.${key} has type ${propertyType}`,
      );
      if (propertyType === 'array') {
        const items = (property as unknown as { items?: unknown }).items;
        assert.ok(items !== undefined, `${tool.name}.${key} array schema needs items`);
      }
    }
  }
});

test('every inputSchema serialises to at most 1280 bytes', () => {
  const sizes: Record<string, number> = {};
  for (const tool of createTools()) {
    const bytes = Buffer.byteLength(JSON.stringify(tool.inputSchema), 'utf8');
    sizes[tool.name] = bytes;
    assert.ok(bytes <= MAX_SCHEMA_BYTES, `${tool.name} schema is ${bytes} bytes (> ${MAX_SCHEMA_BYTES})`);
  }
  assert.equal(Object.keys(sizes).length, 17);
});

test('tools/list advertises the same schemas as the registry', async () => {
  const mcp = new McpTestClient(new FakeRuntime());
  const response = await mcp.request('tools/list');
  const listed = (response.result as { tools: Array<{ name: string; inputSchema: unknown }> }).tools;
  const registry = createTools();
  assert.deepEqual(
    listed.map((tool) => tool.name),
    registry.map((tool) => tool.name),
  );
  for (const [index, tool] of listed.entries()) {
    assert.deepEqual(tool.inputSchema, registry[index]?.inputSchema);
  }
  await mcp.close();
});
