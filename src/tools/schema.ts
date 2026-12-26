/**
 * Input-schema construction.
 *
 * Every schema declares the host-injected `toolSummary` property as an
 * optional string (M0 measured that the host injects it into eager tool
 * calls) and stays small enough to keep `tools/list` cheap.
 */

import type { JsonSchema, JsonSchemaProperty } from './types.js';

export const TOOL_SUMMARY_PROPERTY: JsonSchemaProperty = {
  type: 'string',
  description: 'Host-injected one-line summary of this call. Ignored by the server.',
};

export function objectSchema(
  properties: Record<string, JsonSchemaProperty>,
  required: string[] = [],
): JsonSchema {
  const schema: JsonSchema = {
    type: 'object',
    properties: { ...properties, toolSummary: TOOL_SUMMARY_PROPERTY },
    additionalProperties: false,
  };
  if (required.length > 0) schema.required = [...required];
  return schema;
}
