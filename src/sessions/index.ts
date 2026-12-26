/**
 * agy-remote core — tmux session management.
 *
 * Only sessions in this plugin's namespace (prefix `agy-remote-`) are ever
 * listed or killed; anything else is refused locally before touching tmux.
 */
import { RemoteError } from '../contract.js';
import type { ResolvedContext, SessionInfo, SessionManager, Transport } from '../contract.js';
import { toBase64 } from '../util/index.js';

export const SESSION_PREFIX = 'agy-remote-';
const SESSION_NAME_RE = /^agy-remote-[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const NO_TMUX = '__AGY_NO_TMUX__';
const NOT_FOUND = '__AGY_SESSION_NOT_FOUND__';
const KILLED = '__AGY_KILLED__';

function tailText(text: string, max = 300): string {
  const trimmed = text.trim();
  return trimmed.length > max ? trimmed.slice(-max) : trimmed;
}

export function createSessionManager(ctx: ResolvedContext, transport: Transport): SessionManager {
  const run = async (script: string, what: string): Promise<string> => {
    const result = await transport.exec(script);
    if (result.timedOut) {
      throw new RemoteError('TIMEOUT', `${what} timed out`, 'the remote host did not answer in time');
    }
    if (result.stderr.includes(NO_TMUX)) {
      throw new RemoteError(
        'REMOTE_MISSING_TOOL',
        'tmux is not installed on the remote host',
        'sessions require tmux; jobs can still run with runner "nohup"',
      );
    }
    if (result.exitCode !== 0) {
      throw new RemoteError(
        'INTERNAL',
        `${what} failed (exit ${result.exitCode ?? 'null'}): ${tailText(result.stderr)}`,
      );
    }
    return result.stdout;
  };

  return {
    async list(): Promise<SessionInfo[]> {
      const script = [
        'if ! command -v tmux >/dev/null 2>&1; then',
        `  echo '${NO_TMUX}' >&2; exit 127`,
        'fi',
        "tmux list-sessions -F '#{session_name} #{session_windows} #{session_created} #{session_attached}' 2>/dev/null || true",
        '',
      ].join('\n');

      const stdout = await run(script, 'session list');
      const sessions: SessionInfo[] = [];
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (trimmed === '') continue;
        const parts = trimmed.split(/\s+/);
        const name = parts[0] ?? '';
        if (!name.startsWith(SESSION_PREFIX)) continue;
        const windows = Number.parseInt(parts[1] ?? '', 10);
        const created = Number.parseInt(parts[2] ?? '', 10);
        const attached = Number.parseInt(parts[3] ?? '', 10);
        sessions.push({
          name,
          windows: Number.isFinite(windows) ? windows : 0,
          createdAt: Number.isFinite(created) ? new Date(created * 1000).toISOString() : '',
          attached: Number.isFinite(attached) && attached > 0,
        });
      }
      sessions.sort((a, b) => a.name.localeCompare(b.name));
      return sessions;
    },

    async kill(name: string): Promise<{ name: string; killed: boolean; detail: string }> {
      if (typeof name !== 'string' || !SESSION_NAME_RE.test(name)) {
        throw new RemoteError(
          'INVALID_ARGUMENT',
          `refusing to kill "${String(name)}": only ${SESSION_PREFIX}* sessions are managed here`,
          `names must match ${SESSION_NAME_RE.source}`,
        );
      }
      const script = [
        'if ! command -v tmux >/dev/null 2>&1; then',
        `  echo '${NO_TMUX}' >&2; exit 127`,
        'fi',
        `S="$(printf '%s' '${toBase64(name)}' | base64 -d)"`,
        'if tmux has-session -t "$S" 2>/dev/null; then',
        '  tmux kill-session -t "$S" && printf ' + `'${KILLED}\\n'` + '',
        'else',
        `  printf '${NOT_FOUND}\\n'`,
        'fi',
        '',
      ].join('\n');

      const stdout = await run(script, `session kill ${name}`);
      if (stdout.includes(NOT_FOUND)) {
        throw new RemoteError(
          'SESSION_NOT_FOUND',
          `tmux session ${name} does not exist on ${ctx.host.host}`,
          'run remote_session_list to see the managed sessions',
        );
      }
      return { name, killed: stdout.includes(KILLED), detail: 'tmux session killed' };
    },
  };
}
