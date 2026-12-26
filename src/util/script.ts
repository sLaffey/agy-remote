/**
 * agy-remote core — remote script skeletons.
 *
 * Every model/user supplied string (command, cwd, root, job name, session
 * name) is embedded as base64 and decoded remotely with `base64 -d`. The local
 * side only ever concatenates a fixed skeleton plus base64 payloads, so no
 * quote, newline, `$()`, backtick, `;` or `&&` from the payload can ever reach
 * the remote shell as syntax.
 */
import { toBase64 } from './index.js';

/** Printed on stderr when the remote cwd/root does not exist or is not enterable. */
export const CWD_MISSING_SENTINEL = '__AGY_REMOTE_CWD_MISSING__';
/** Printed on stderr by the exec skeleton when `pwd -P` leaves the root. */
export const OUTSIDE_ROOT_SENTINEL = '__AGY_REMOTE_OUTSIDE_ROOT__';
/** Printed on stderr when a job explicitly asked for tmux but tmux is absent. */
export const NO_TMUX_SENTINEL = '__AGY_REMOTE_NO_TMUX__';

/**
 * Root sandbox guard shared by one-shot exec and job start.
 *
 * The root itself is canonicalised remotely (`cd` + `pwd -P`) before the
 * comparison, so a project root that is (or lives behind) a symlink is
 * accepted, while a symlink *inside* the root that escapes it is still
 * rejected. A missing/unenterable cwd or root prints CWD_MISSING_SENTINEL and
 * exits 126; an escape prints OUTSIDE_ROOT_SENTINEL and exits 127.
 */
export function buildRootGuard(root: string, cwd: string): string[] {
  const rootB64 = toBase64(root);
  const cwdB64 = toBase64(cwd);
  return [
    `cd -- "$(printf '%s' '${cwdB64}' | base64 -d)" 2>/dev/null || { echo '${CWD_MISSING_SENTINEL}' >&2; exit 126; }`,
    `R="$(printf '%s' '${rootB64}' | base64 -d)"`,
    `RP="$(cd -- "$R" 2>/dev/null && pwd -P)" || { echo '${CWD_MISSING_SENTINEL}' >&2; exit 126; }`,
    'if [ "$RP" = / ]; then RP=""; fi',
    'case "$(pwd -P)" in',
    '  "$RP"/*|"$RP") ;;',
    `  *) echo '${OUTSIDE_ROOT_SENTINEL}' >&2; exit 127 ;;`,
    'esac',
  ];
}

export type ExecScriptInput = {
  /** Absolute remote project root. */
  root: string;
  /** Absolute remote cwd (already checked with assertInsideRoot). */
  cwd: string;
  /** Command text, executed by `sh` after decoding. */
  command: string;
};

/**
 * One-shot exec skeleton (M1-CONTRACT.md §6, with the root canonicalisation
 * required by the architect's review): cd -> canonicalise root -> re-check
 * `pwd -P` -> decode + run the command.
 */
export function buildExecScript(input: ExecScriptInput): string {
  const cmd = toBase64(input.command);
  return [
    ...buildRootGuard(input.root, input.cwd),
    `printf '%s' '${cmd}' | base64 -d | sh`,
    '',
  ].join('\n');
}

/**
 * Persistent-shell wrapper (M1-CONTRACT.md §4).
 *
 * `eval` keeps the command in the *current* shell so cwd/env survive between
 * calls. Exactly one newline is injected before the marker line (in the printf
 * format, never in front of the command), which is what the parser strips
 * again — that keeps output byte-exact whether or not it ends with a newline,
 * and guarantees the marker always starts a line.
 */
export function buildShellWrapper(command: string, marker: string): string {
  const cmd = toBase64(command);
  return [
    `{ eval "$(printf '%s' '${cmd}' | base64 -d)"`,
    '} 2>&1',
    `printf '\\n%s %s\\n' "${marker}" "$?"`,
    '',
  ].join('\n');
}

/**
 * Initial command for a freshly spawned persistent shell: enter the project
 * root, so the first caller command does not run in the login shell's `$HOME`.
 * The path is base64-embedded like every other payload, so a root containing
 * quotes, `$`, backticks, `;` or newlines can never become shell syntax.
 */
export function buildShellInitCommand(root: string): string {
  return `cd -- "$(printf '%s' '${toBase64(root)}' | base64 -d)"`;
}

/** Fixed capability probe; no model text involved. */
export function buildCapabilitiesScript(): string {
  return [
    "printf 'hostname=%s\\n' \"$(hostname 2>/dev/null || echo unknown)\"",
    "printf 'user=%s\\n' \"$(id -un 2>/dev/null || echo unknown)\"",
    "printf 'shell=%s\\n' \"${SHELL:-}\"",
    "printf 'home=%s\\n' \"${HOME:-}\"",
    'for t in tmux rg rsync base64 bash; do',
    '  if command -v "$t" >/dev/null 2>&1; then printf \'has_%s=1\\n\' "$t"; else printf \'has_%s=0\\n\' "$t"; fi',
    'done',
    '',
  ].join('\n');
}
