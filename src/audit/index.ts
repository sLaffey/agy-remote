/**
 * agy-remote core — append-only audit log (<stateDir>/audit.jsonl).
 *
 * Entries are JSON lines; writes are serialised so concurrent tool calls
 * cannot interleave a line. The command is redacted + length-capped again
 * here defensively (the caller is expected to have done it already).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AuditEntry, AuditLog } from '../contract.js';
import { redactCommand } from '../util/index.js';

export function createAuditLog(stateDir: string, enabled: boolean): AuditLog {
  const file = path.join(stateDir, 'audit.jsonl');
  let chain: Promise<void> = Promise.resolve();

  return {
    append(entry: AuditEntry): Promise<void> {
      if (!enabled) return Promise.resolve();

      const record: AuditEntry = { ...entry };
      if (typeof record.ts !== 'string' || record.ts === '') {
        record.ts = new Date().toISOString();
      }
      if (typeof record.command === 'string') {
        record.command = redactCommand(record.command);
      }
      const line = `${JSON.stringify(record)}\n`;

      const write = async (): Promise<void> => {
        await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
        await fs.appendFile(file, line, { encoding: 'utf8', mode: 0o600 });
      };
      const result = chain.then(write);
      chain = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}
