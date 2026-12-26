/**
 * Shared types for the agy-remote MCP tool surface.
 */

import type { Runtime } from '../contract.js';

/** MCP text content block. */
export type ToolTextContent = { type: 'text'; text: string };

/** MCP `tools/call` result payload. */
export type ToolCallResult = {
  content: ToolTextContent[];
  isError?: boolean;
};

export type ToolContext = {
  runtime: Runtime;
  /** Diagnostics sink; the server routes it to stderr, never stdout. */
  log: (message: string) => void;
};

export type JsonSchemaProperty = {
  type: 'string' | 'number' | 'integer' | 'boolean';
  description: string;
  enum?: string[];
};

export type JsonSchema = {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
  additionalProperties: false;
};

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<ToolCallResult>;

export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  handler: ToolHandler;
};
