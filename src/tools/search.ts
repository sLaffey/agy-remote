/**
 * remote_search: batch search on the remote host (rg --json, or grep -rn
 * fallback in core). Read-only tool: never audited.
 */

import {
  HARD_MAX_OUTPUT_CHARS,
  currentHost,
  defineTool,
  finalizeOutput,
  optionalBoolean,
  optionalNumber,
  optionalString,
  outputBudget,
  requireArray,
  requireEnum,
  requireObject,
  requireRemoteFs,
  requireString,
  structuredObjectSchema,
  textResult,
} from './common.js';
import type { SearchHit, SearchQuery, SearchQueryResult } from '../contract.js';
import type { ToolDefinition } from './types.js';

const QUERY_TYPES = ['text', 'regex', 'glob', 'files_with_matches', 'count'] as const;

function parseQuery(value: unknown, index: number): SearchQuery {
  const label = `queries[${index}]`;
  const obj = requireObject(value, label);
  const type = requireEnum(obj, 'type', QUERY_TYPES);
  const pattern = requireString(obj, 'pattern', 'Pass a non-empty search pattern.');
  const path = optionalString(obj, 'path');
  const glob = optionalString(obj, 'glob');
  const caseSensitive = optionalBoolean(obj, 'caseSensitive');
  const contextLines = optionalNumber(obj, 'contextLines', { min: 0, integer: true });
  const maxResults = optionalNumber(obj, 'maxResults', { min: 1, max: 1000, integer: true });
  const query: SearchQuery = { type, pattern };
  if (path !== undefined) query.path = path;
  if (glob !== undefined) query.glob = glob;
  if (caseSensitive !== undefined) query.caseSensitive = caseSensitive;
  if (contextLines !== undefined) query.contextLines = contextLines;
  if (maxResults !== undefined) query.maxResults = maxResults;
  return query;
}

function formatHit(hit: SearchHit): string {
  if (hit.count !== undefined) return `${hit.path}: ${hit.count}`;
  if (hit.line !== undefined) return `${hit.path}:${hit.line}: ${hit.text ?? ''}`;
  if (hit.text !== undefined && hit.text !== '') return `${hit.path}: ${hit.text}`;
  return hit.path;
}

function formatSearchBody(results: SearchQueryResult[], host: string): string {
  const lines = [`remote_search — host=${host} queries=${results.length}`];
  results.forEach((result, index) => {
    const query = result.query;
    const parts = [`type=${query.type}`, `pattern=${JSON.stringify(query.pattern)}`];
    if (query.path !== undefined) parts.push(`path=${query.path}`);
    if (query.glob !== undefined) parts.push(`glob=${query.glob}`);
    lines.push(`=== query ${index + 1}: ${parts.join(' ')} ===`);
    lines.push(`engine=${result.engine} hits=${result.hits.length} truncated=${result.truncated}`);
    if (result.error !== undefined && result.error !== '') lines.push(`error: ${result.error}`);
    if (result.hits.length === 0 && (result.error === undefined || result.error === '')) {
      lines.push('(no matches)');
    }
    for (const hit of result.hits) lines.push(formatHit(hit));
    if (result.truncated) {
      lines.push(
        `note: hits truncated by maxResults${query.maxResults !== undefined ? ` (${query.maxResults})` : ''}; narrow the pattern/path/glob or raise maxResults (max 1000).`,
      );
    }
  });
  return lines.join('\n');
}

export const searchTool: ToolDefinition = defineTool({
  name: 'remote_search',
  description:
    'Search remote files in one batch (1-20 queries: text, regex, glob, files_with_matches or count). Uses rg when available (engine field says rg or grep); respects project defaults. Read-only.',
  inputSchema: structuredObjectSchema(
    {
      queries: {
        type: 'array',
        description:
          'Search queries: {type: text|regex|glob|files_with_matches|count, pattern, path?, glob?, caseSensitive?, contextLines?, maxResults?}.',
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: [...QUERY_TYPES] },
            pattern: { type: 'string' },
            path: { type: 'string' },
            glob: { type: 'string' },
            caseSensitive: { type: 'boolean' },
            contextLines: { type: 'integer' },
            maxResults: { type: 'integer' },
          },
          required: ['type', 'pattern'],
          additionalProperties: false,
        },
      },
      maxChars: { type: 'integer', description: 'Payload cap for this reply (100-9000).' },
    },
    ['queries'],
  ),
  handler: async (args, ctx) => {
    const rawQueries = requireArray(args, 'queries', 1, 20);
    const queries = rawQueries.map((item, index) => parseQuery(item, index));
    const requestedMax = optionalNumber(args, 'maxChars', { min: 100, integer: true });
    const configMax = await outputBudget(ctx.runtime);
    const cap =
      requestedMax === undefined ? configMax : Math.min(requestedMax, HARD_MAX_OUTPUT_CHARS, configMax);

    const fs = await requireRemoteFs(ctx.runtime);
    const results = await fs.search(queries, { maxChars: cap });
    const host = await currentHost(ctx);
    const body = formatSearchBody(results, host);
    const how =
      'Re-call remote_search with fewer queries, a narrower path/glob/pattern, or lower maxResults; pass maxChars to lower the reply cap.';
    const { text } = finalizeOutput(ctx.runtime, body, cap, how);
    return textResult(text);
  },
});
