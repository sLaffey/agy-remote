/**
 * agy-remote guard hook — stdin JSON to stdout JSON, fail-open.
 *
 * Reads one stdin JSON payload (capped), resolves the workspace's guard state
 * and emits a single-line JSON response for SessionStart / PreToolUse; any
 * error, oversized input, bad JSON or unknown event emits `{}` and exits 0.
 * Never spawns processes and never touches the network.
 */
import { decide, resolveGuardState, sessionMessage } from './index.js';

const MAX_STDIN_BYTES = 1024 * 1024;

function debug(message: string): void {
  if (process.env.AGY_REMOTE_GUARD_DEBUG !== '1') return;
  try {
    process.stderr.write(`[agy-remote guard] ${message}\n`);
  } catch {
    // stderr must never break fail-open behaviour.
  }
}

function emit(payload: Record<string, unknown>): void {
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // Nothing sensible to do if stdout is gone.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readStdin(limitBytes: number): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const settle = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > limitBytes) {
        process.stdin.off('data', onData);
        settle(null);
        try {
          process.stdin.destroy();
        } catch {
          // ignore
        }
        return;
      }
      chunks.push(buf);
    };
    process.stdin.on('data', onData);
    process.stdin.once('end', () => settle(Buffer.concat(chunks).toString('utf8')));
    process.stdin.once('error', () => settle(null));
  });
}

async function run(): Promise<void> {
  if (process.stdin.isTTY) {
    emit({});
    return;
  }

  const raw = await readStdin(MAX_STDIN_BYTES);
  if (raw === null) {
    debug('stdin unreadable or over the size limit');
    emit({});
    return;
  }
  if (raw.trim() === '') {
    emit({});
    return;
  }

  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch (err) {
    debug(`invalid hook input JSON: ${errorText(err)}`);
    emit({});
    return;
  }
  if (!isRecord(input)) {
    emit({});
    return;
  }

  const event = typeof input.hookEventName === 'string' ? input.hookEventName : '';
  if (event !== 'SessionStart' && event !== 'PreToolUse') {
    emit({});
    return;
  }

  const cwd = typeof input.cwd === 'string' ? input.cwd : '';
  const state = resolveGuardState({ cwd, env: process.env });

  if (event === 'SessionStart') {
    emit({ injectSteps: [{ systemMessage: { systemMessage: sessionMessage(state) } }] });
    return;
  }

  const toolCall = isRecord(input.toolCall) ? input.toolCall : {};
  const toolName = typeof toolCall.name === 'string' ? toolCall.name : undefined;
  const toolArgs = isRecord(toolCall.args) ? toolCall.args : undefined;
  const decision = decide(state, {
    ...(toolName !== undefined ? { toolName } : {}),
    ...(toolArgs !== undefined ? { toolArgs } : {}),
  });

  if (decision.kind === 'deny' || decision.kind === 'ask') {
    emit({ decision: decision.kind, reason: decision.reason });
    return;
  }
  emit({});
}

run()
  .catch((err: unknown) => {
    debug(`guard hook failed: ${errorText(err)}`);
    emit({});
  })
  .finally(() => {
    process.exitCode = 0;
  });
