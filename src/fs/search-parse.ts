/** Pure parsers for remote_search output (rg --json and grep fallbacks). */
import path from 'node:path';
import type { SearchHit, SearchQuery } from '../contract.js';
import { CR, LF, MAX_HIT_TEXT_CHARS } from './script.js';

export type SearchEngine = 'rg' | 'grep';

export type SearchEnvelope = {
  engine: SearchEngine;
  rc: number;
  cut: boolean;
  body: string[];
};

export function splitSearchEnvelope(stdout: string): SearchEnvelope {
  const enginePrefix = '__AGY_SEARCH_ENGINE__ ';
  const rcPrefix = '__AGY_SEARCH_RC__ ';
  const cutMarker = '__AGY_SEARCH_CUT__ 1';
  let engine: SearchEngine = 'rg';
  let rc = 0;
  let cut = false;
  const body: string[] = [];
  for (const raw of stdout.split(LF)) {
    if (raw.startsWith(enginePrefix)) {
      const value = raw.slice(enginePrefix.length).trim();
      engine = value === 'grep' ? 'grep' : 'rg';
      continue;
    }
    if (raw.startsWith(rcPrefix)) {
      const parsed = Number.parseInt(raw.slice(rcPrefix.length).trim(), 10);
      if (Number.isFinite(parsed)) rc = parsed;
      continue;
    }
    const noCr = raw.endsWith(CR) ? raw.slice(0, -1) : raw;
    if (noCr === cutMarker) {
      cut = true;
      continue;
    }
    body.push(raw);
  }
  return { engine, rc, cut, body };
}

/**
 * Extract the search producer exit code from our stderr sentinel, and return
 * the remaining stderr text with the sentinel line removed.
 */
export function parseSearchStderr(stderr: string): { rc: number | undefined; text: string } {
  const srcPrefix = '__AGY_SEARCH_SRC_RC__ ';
  let rc: number | undefined;
  const kept: string[] = [];
  for (const raw of stderr.split(LF)) {
    if (raw.startsWith(srcPrefix)) {
      const parsed = Number.parseInt(raw.slice(srcPrefix.length).trim(), 10);
      if (Number.isFinite(parsed)) rc = parsed;
      continue;
    }
    kept.push(raw);
  }
  return { rc, text: kept.join(LF).trim() };
}

/** Strip one trailing line ending and cap a hit line at 500 chars with an ellipsis. */
export function truncateHitText(text: string): string {
  let cleaned = text;
  if (cleaned.endsWith(LF)) cleaned = cleaned.slice(0, -1);
  if (cleaned.endsWith(CR)) cleaned = cleaned.slice(0, -1);
  const chars = Array.from(cleaned);
  if (chars.length <= MAX_HIT_TEXT_CHARS) return cleaned;
  return chars.slice(0, MAX_HIT_TEXT_CHARS - 1).join('') + '…';
}

export function normalizeHitPath(root: string, raw: string): string {
  if (raw === '') return '';
  const joined = raw.startsWith('/') ? raw : path.posix.join(root, raw);
  return path.posix.normalize(joined);
}

function fieldText(field: unknown): string | null {
  if (field === null || typeof field !== 'object') return null;
  const obj = field as { text?: unknown; bytes?: unknown };
  if (typeof obj.text === 'string') return obj.text;
  if (typeof obj.bytes === 'string') {
    try {
      return Buffer.from(obj.bytes, 'base64').toString('utf8');
    } catch {
      return null;
    }
  }
  return null;
}

/** Parse rg --json events; only "match" events become hits. */
export function parseRgJsonHits(root: string, bodyLines: string[]): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const raw of bodyLines) {
    const trimmed = raw.trim();
    if (trimmed === '' || !trimmed.startsWith('{')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== 'object') continue;
    const event = parsed as Record<string, unknown>;
    if (event.type !== 'match') continue;
    const data = event.data;
    if (data === null || typeof data !== 'object') continue;
    const fields = data as Record<string, unknown>;
    const rawPath = fieldText(fields.path);
    if (rawPath === null) continue;
    const hit: SearchHit = { path: normalizeHitPath(root, rawPath) };
    if (typeof fields.line_number === 'number' && Number.isFinite(fields.line_number)) {
      hit.line = fields.line_number;
    }
    const text = fieldText(fields.lines);
    if (text !== null) hit.text = truncateHitText(text);
    hits.push(hit);
  }
  return hits;
}

/** Parse grep -rn output of the form path:line:text (context lines are skipped). */
export function parseGrepLineHits(root: string, bodyLines: string[]): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const raw of bodyLines) {
    if (raw === '') continue;
    const first = raw.indexOf(':');
    if (first <= 0) continue;
    const second = raw.indexOf(':', first + 1);
    if (second < 0) continue;
    const lineText = raw.slice(first + 1, second);
    if (!/^[0-9]+$/.test(lineText)) continue;
    const lineNumber = Number.parseInt(lineText, 10);
    if (!Number.isFinite(lineNumber) || lineNumber < 1) continue;
    const rawPath = raw.slice(0, first);
    const content = raw.slice(second + 1);
    hits.push({
      path: normalizeHitPath(root, rawPath),
      line: lineNumber,
      text: truncateHitText(content),
    });
  }
  return hits;
}

/** Parse plain path lists (glob / files_with_matches). */
export function parsePathHits(root: string, bodyLines: string[]): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const raw of bodyLines) {
    const trimmed = raw.endsWith(CR) ? raw.slice(0, -1) : raw;
    if (trimmed === '') continue;
    hits.push({ path: normalizeHitPath(root, trimmed) });
  }
  return hits;
}

/** Parse "path:count" lines; zero counts are dropped. */
export function parseCountHits(root: string, bodyLines: string[]): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const raw of bodyLines) {
    const trimmed = raw.endsWith(CR) ? raw.slice(0, -1) : raw;
    if (trimmed === '') continue;
    const idx = trimmed.lastIndexOf(':');
    if (idx <= 0) continue;
    const countText = trimmed.slice(idx + 1).trim();
    if (!/^[0-9]+$/.test(countText)) continue;
    const count = Number.parseInt(countText, 10);
    if (!Number.isFinite(count) || count <= 0) continue;
    hits.push({ path: normalizeHitPath(root, trimmed.slice(0, idx)), count });
  }
  return hits;
}

export function parseSearchHits(
  type: SearchQuery['type'],
  engine: SearchEngine,
  root: string,
  bodyLines: string[],
): SearchHit[] {
  if (type === 'glob' || type === 'files_with_matches') {
    return parsePathHits(root, bodyLines);
  }
  if (type === 'count') {
    return parseCountHits(root, bodyLines);
  }
  if (engine === 'rg') {
    return parseRgJsonHits(root, bodyLines);
  }
  return parseGrepLineHits(root, bodyLines);
}
