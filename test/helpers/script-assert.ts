/**
 * Shared assertion for "no model text ever reaches a remote script".
 *
 * A script is clean when (a) the payload appears nowhere verbatim and (b) every
 * single-quoted segment is either base64, a `key=<base64>` meta line, a printf
 * format, or one of the fixed sentinels of the skeleton.
 */
import assert from 'node:assert/strict';

const SENTINELS = new Set([
  '__AGY_REMOTE_OUTSIDE_ROOT__',
  '__AGY_REMOTE_NO_TMUX__',
  '__AGY_REMOTE_CWD_MISSING__',
]);
const FORMAT_RE = /^(\\n)?%s( %s)?(\\n)?$/;
/** Session names this plugin generates itself (never model text). */
const SESSION_RE = /^agy-remote-[A-Za-z0-9_-]+$/;
const B64_RE = /^[A-Za-z0-9+/=]*$/;
/** `key=<base64>` meta lines, plus the fixed `runner=tmux\n` style literals. */
const META_RE = /^[A-Za-z0-9_.-]+=[A-Za-z0-9+/=]*(\\n)?$/;

export function quotedSegments(script: string): string[] {
  return [...script.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? '');
}

export function assertScriptIsPayloadFree(script: string, payload: string, what: string): void {
  assert.ok(
    !script.includes(payload),
    `${what}: raw payload leaked into the script: ${JSON.stringify(payload)}`,
  );
  for (const segment of quotedSegments(script)) {
    const ok =
      B64_RE.test(segment) ||
      META_RE.test(segment) ||
      FORMAT_RE.test(segment) ||
      SESSION_RE.test(segment) ||
      SENTINELS.has(segment);
    assert.ok(ok, `${what}: unexpected quoted literal in script: ${JSON.stringify(segment)}`);
  }
}
