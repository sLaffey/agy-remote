/** Scripted Transport stub: captures every exec script, returns canned results. */
import type { ExecResult, Shell, Transport } from '../../src/contract.js';

export type FakeExecResult = {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  timedOut?: boolean;
};

export type FakeTransport = Transport & { scripts: string[] };

export function createFakeTransport(
  handler: (script: string) => FakeExecResult | Promise<FakeExecResult>,
): FakeTransport {
  const scripts: string[] = [];
  return {
    kind: 'ssh',
    scripts,
    async exec(command: string): Promise<ExecResult> {
      scripts.push(command);
      const result = await handler(command);
      const timedOut = result.timedOut ?? false;
      return {
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        exitCode: result.exitCode ?? 0,
        durationMs: 1,
        timedOut,
        remoteMayStillRun: timedOut,
      };
    },
    async shell(): Promise<Shell> {
      throw new Error('fake transport: shell() not used in this test');
    },
    async capabilities() {
      return {
        hostname: 'fake-host',
        user: 'fake-user',
        shell: '/bin/sh',
        tmux: true,
        rg: true,
        rsync: true,
        base64: true,
      };
    },
    async close(): Promise<void> {
      /* nothing to close */
    },
  };
}
