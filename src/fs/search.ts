/** remote_search core implementation (rg --json with grep -rn fallback). */
import { RemoteError } from '../contract.js';
import type {
  ResolvedContext,
  SearchHit,
  SearchQuery,
  SearchQueryResult,
  Transport,
} from '../contract.js';
import { normalizeRemotePath } from './paths.js';
import { splitSearchEnvelope, parseSearchStderr, parseSearchHits } from './search-parse.js';
import {
  buildFsRootGuard,
  decodeLine,
  DEFAULT_SEARCH_MAX_RESULTS,
  HARD_SEARCH_MAX_RESULTS,
  LF,
  NL,
  p,
  runFsExec,
  SEARCH_OUTPUT_MAX_BYTES,
} from './script.js';

const QUERY_TYPES = new Set(['text', 'regex', 'glob', 'files_with_matches', 'count']);

const SEARCH_AWK_PROGRAM =
  'BEGIN{total=0} { if (NR > maxlines || total + length($0) + 1 > maxbytes) { print "__AGY_SEARCH_CUT__ 1"; exit } total += length($0) + 1; print }';

/**
 * NOTE on contextLines: rg --context / grep -C only widen the remote retrieval
 * window. SearchHit has no context field, so parsed hits contain matching lines
 * only; context lines are discarded by the parsers.
 */

function rgCommand(query: SearchQuery, hasGlob: boolean): string {
  const args: string[] = ['rg'];
  if (query.type === 'glob') {
    const globFlag = query.caseSensitive === false ? '--iglob' : '--glob';
    args.push('--files', globFlag, '"$PAT"');
    if (hasGlob) args.push('--glob', '"$GLOB"');
    args.push('--', '"$SEARCH_PATH"');
    return args.join(' ');
  }
  if (query.type === 'text' || query.type === 'regex') {
    args.push('--json');
  } else if (query.type === 'files_with_matches') {
    args.push('--files-with-matches');
  } else {
    args.push('--count');
  }
  if (query.type !== 'regex') args.push('--fixed-strings');
  if (query.caseSensitive === true) args.push('--case-sensitive');
  else if (query.caseSensitive === false) args.push('--ignore-case');
  if (
    (query.type === 'text' || query.type === 'regex') &&
    query.contextLines !== undefined &&
    query.contextLines > 0
  ) {
    args.push('--context', String(query.contextLines));
  }
  if (hasGlob) args.push('--glob', '"$GLOB"');
  args.push('--regexp', '"$PAT"', '--', '"$SEARCH_PATH"');
  return args.join(' ');
}

function grepCommand(query: SearchQuery, hasGlob: boolean): string {
  if (query.type === 'glob') {
    return 'find "$SEARCH_PATH" -name ".git" -prune -o -type f -name "$PAT" -print';
  }
  const args: string[] = ['grep', '-r'];
  if (query.type === 'files_with_matches') args.push('-l');
  else if (query.type === 'count') args.push('-c');
  else args.push('-n');
  args.push('-I');
  if (query.caseSensitive === false) args.push('-i');
  if (query.type !== 'regex') args.push('-F');
  if (
    (query.type === 'text' || query.type === 'regex') &&
    query.contextLines !== undefined &&
    query.contextLines > 0
  ) {
    args.push('-C', String(query.contextLines));
  }
  if (hasGlob) args.push('--include', '"$GLOB"');
  args.push('--', '"$PAT"', '"$SEARCH_PATH"');
  return args.join(' ');
}

/**
 * Wrap a search command so the remote side caps both line count and byte count
 * (well below the transport's 8 MiB buffer), emitting a cut sentinel when the
 * cap is hit. The producer's exit code is reported on stderr as a sentinel
 * because the pipeline's own status is awk's.
 */
function searchPipeline(command: string, maxLines: number): string {
  const awkLine =
    'awk -v maxlines=' +
    String(maxLines) +
    ' -v maxbytes=' +
    String(SEARCH_OUTPUT_MAX_BYTES) +
    ' "$AWKPROG"';
  return (
    '{ ' +
    command +
    '; printf "__AGY_SEARCH_SRC_RC__ %s' +
    NL +
    '" "$?" >&2; } | ' +
    awkLine
  );
}

export function buildSearchScript(
  root: string,
  query: SearchQuery,
  searchPath: string,
  maxResults: number = DEFAULT_SEARCH_MAX_RESULTS,
): string {
  const hasGlob = query.glob !== undefined && query.glob !== '';
  const maxLines = maxResults * (2 * (query.contextLines ?? 0) + 4) + 64;
  const lines: string[] = [];
  lines.push(...buildFsRootGuard(root));
  lines.push(decodeLine('SEARCH_PATH', searchPath));
  lines.push('resolve_inside "$SEARCH_PATH"');
  lines.push(decodeLine('PAT', query.pattern));
  if (hasGlob) lines.push(decodeLine('GLOB', query.glob ?? ''));
  lines.push(decodeLine('AWKPROG', SEARCH_AWK_PROGRAM));
  lines.push('if command -v rg >/dev/null 2>&1; then');
  lines.push('  ' + p('__AGY_SEARCH_ENGINE__ rg'));
  lines.push('  ' + searchPipeline(rgCommand(query, hasGlob), maxLines));
  lines.push('else');
  lines.push('  ' + p('__AGY_SEARCH_ENGINE__ grep'));
  lines.push('  ' + searchPipeline(grepCommand(query, hasGlob), maxLines));
  lines.push('fi');
  lines.push('exit 0');
  return lines.join(LF) + LF;
}

function describeError(err: unknown): string {
  if (err instanceof RemoteError) return '[' + err.code + '] ' + err.message;
  if (err instanceof Error) return '[INTERNAL] ' + err.message;
  return '[INTERNAL] ' + String(err);
}

function firstLine(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') return '';
  const line = trimmed.split(LF)[0] ?? trimmed;
  return line.length > 500 ? line.slice(0, 500) : line;
}

function hitCost(hit: SearchHit): number {
  const lineCost = hit.line !== undefined ? String(hit.line).length + 1 : 0;
  const countCost = hit.count !== undefined ? String(hit.count).length + 1 : 0;
  return hit.path.length + (hit.text?.length ?? 0) + lineCost + countCost + 6;
}

type QueryPlan = {
  query: SearchQuery;
  searchPath: string;
  maxResults: number;
  script: string;
};

export async function runSearch(
  ctx: ResolvedContext,
  transport: Transport,
  queries: SearchQuery[],
  opts?: { maxChars?: number },
): Promise<SearchQueryResult[]> {
  if (!Array.isArray(queries)) {
    throw new RemoteError('INVALID_ARGUMENT', '"queries" must be an array');
  }
  let budget: number | undefined;
  if (opts?.maxChars !== undefined) {
    if (!Number.isFinite(opts.maxChars) || opts.maxChars <= 0) {
      throw new RemoteError('INVALID_ARGUMENT', '"maxChars" must be a positive number');
    }
    budget = Math.floor(opts.maxChars);
  }
  const plans: QueryPlan[] = [];
  for (let i = 0; i < queries.length; i += 1) {
    const query = queries[i] as SearchQuery;
    const label = 'queries[' + i + ']';
    if (query === null || typeof query !== 'object') {
      throw new RemoteError('INVALID_ARGUMENT', label + ' must be an object');
    }
    if (!QUERY_TYPES.has(query.type)) {
      throw new RemoteError('INVALID_ARGUMENT', label + ': unsupported type ' + JSON.stringify(query.type));
    }
    if (typeof query.pattern !== 'string' || query.pattern === '') {
      throw new RemoteError('INVALID_ARGUMENT', label + ': "pattern" must be a non-empty string');
    }
    if (query.glob !== undefined && (typeof query.glob !== 'string' || query.glob === '')) {
      throw new RemoteError('INVALID_ARGUMENT', label + ': "glob" must be a non-empty string');
    }
    if (query.caseSensitive !== undefined && typeof query.caseSensitive !== 'boolean') {
      throw new RemoteError('INVALID_ARGUMENT', label + ': "caseSensitive" must be a boolean');
    }
    if (
      query.contextLines !== undefined &&
      (!Number.isInteger(query.contextLines) || query.contextLines < 0)
    ) {
      throw new RemoteError('INVALID_ARGUMENT', label + ': "contextLines" must be an integer >= 0');
    }
    let maxResults = DEFAULT_SEARCH_MAX_RESULTS;
    if (query.maxResults !== undefined) {
      if (!Number.isInteger(query.maxResults) || query.maxResults < 1) {
        throw new RemoteError('INVALID_ARGUMENT', label + ': "maxResults" must be an integer >= 1');
      }
      if (query.maxResults > HARD_SEARCH_MAX_RESULTS) {
        throw new RemoteError(
          'INVALID_ARGUMENT',
          label + ': "maxResults" ' + query.maxResults + ' exceeds the hard limit of ' + HARD_SEARCH_MAX_RESULTS,
        );
      }
      maxResults = query.maxResults;
    }
    const searchPath = normalizeRemotePath(ctx.project.root, query.path ?? ctx.project.root, label + '.path');
    plans.push({
      query,
      searchPath,
      maxResults,
      script: buildSearchScript(ctx.project.root, query, searchPath, maxResults),
    });
  }
  const results: SearchQueryResult[] = [];
  let remaining = budget;
  for (const plan of plans) {
    const base: SearchQueryResult = {
      query: plan.query,
      hits: [],
      truncated: false,
      engine: 'rg',
    };
    try {
      const run = await runFsExec(ctx, transport, plan.script, 'search ' + plan.query.type);
      const envelope = splitSearchEnvelope(run.stdout);
      base.engine = envelope.engine;
      const stderrInfo = parseSearchStderr(run.stderr);
      const rc = stderrInfo.rc !== undefined ? stderrInfo.rc : envelope.rc;
      const stderrText = stderrInfo.text;
      const cutSigpipe = envelope.cut && rc === 141;
      if (!cutSigpipe && rc !== 0 && rc !== 1) {
        const detail = firstLine(stderrText) || 'search command exited with ' + String(rc);
        base.error = '[INVALID_ARGUMENT] ' + detail;
        results.push(base);
        continue;
      }
      if (!cutSigpipe && rc !== 0 && stderrText !== '') {
        base.error = '[INVALID_ARGUMENT] ' + firstLine(stderrText);
        results.push(base);
        continue;
      }
      if (envelope.cut) base.truncated = true;
      let parsed = parseSearchHits(plan.query.type, envelope.engine, ctx.project.root, envelope.body);
      if (parsed.length > plan.maxResults) {
        parsed = parsed.slice(0, plan.maxResults);
        base.truncated = true;
      }
      let cutByBudget = false;
      for (const hit of parsed) {
        if (remaining !== undefined) {
          const cost = hitCost(hit);
          if (cost > remaining) {
            cutByBudget = true;
            remaining = 0;
            break;
          }
          remaining -= cost;
        }
        base.hits.push(hit);
      }
      if (cutByBudget) base.truncated = true;
    } catch (err) {
      if (err instanceof RemoteError && err.code === 'PATH_OUTSIDE_ROOT') throw err;
      base.error = describeError(err);
      base.hits = [];
      base.truncated = false;
    }
    results.push(base);
  }
  return results;
}
