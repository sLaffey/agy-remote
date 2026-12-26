#!/usr/bin/env node
/**
 * Fake `ssh` binary for unit tests (never used by integration tests).
 *
 * Two modes, chosen from argv exactly like the real transport invokes ssh:
 *   exec : [..., <host>, 'sh', '-s']   -> reads the script on stdin
 *   shell: [..., <host>, <shell>]      -> answers each marker-wrapped command
 *
 * Everything is driven by env vars and appended to FAKE_SSH_RECORD (JSONL):
 *   FAKE_SSH_RECORD, FAKE_SSH_STDOUT, FAKE_SSH_STDERR, FAKE_SSH_EXIT,
 *   FAKE_SSH_DELAY_MS, FAKE_SSH_HANG, FAKE_SSH_PWD,
 *   FAKE_SSH_SHELL_SCRIPT = JSON [{match, output, exit, delayMs, hang}]
 */
import fs from 'node:fs';

const argv = process.argv.slice(2);
const isExec = argv[argv.length - 1] === '-s' && argv[argv.length - 2] === 'sh';
const recordPath = process.env.FAKE_SSH_RECORD ?? '';

const record = (entry) => {
  if (!recordPath) return;
  fs.appendFileSync(recordPath, `${JSON.stringify(entry)}\n`);
};

record({ kind: 'spawn', mode: isExec ? 'exec' : 'shell', argv, pid: process.pid });

if (isExec) {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    stdin += chunk;
  });
  process.stdin.on('end', () => {
    record({ kind: 'exec-stdin', stdin });
    if (process.env.FAKE_SSH_HANG === '1') {
      setInterval(() => {}, 1 << 30);
      return;
    }
    const delayMs = Number(process.env.FAKE_SSH_DELAY_MS ?? '0');
    const finish = () => {
      process.stdout.write(process.env.FAKE_SSH_STDOUT ?? '');
      process.stderr.write(process.env.FAKE_SSH_STDERR ?? '');
      process.exit(Number(process.env.FAKE_SSH_EXIT ?? '0'));
    };
    if (delayMs > 0) setTimeout(finish, delayMs);
    else finish();
  });
} else {
  const responses = JSON.parse(process.env.FAKE_SSH_SHELL_SCRIPT ?? '[]');
  let buf = '';
  const answered = new Set();

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    const markerRe = /__AGY_REMOTE_END_[0-9a-f]{32}__/g;
    let match;
    while ((match = markerRe.exec(buf)) !== null) {
      const marker = match[0];
      if (answered.has(marker)) continue;
      answered.add(marker);

      const before = buf.slice(0, match.index);
      const b64Re = /printf '%s' '([A-Za-z0-9+/=]*)' \| base64 -d/g;
      let last = null;
      let b64Match;
      while ((b64Match = b64Re.exec(before)) !== null) last = b64Match[1];
      const command = last ? Buffer.from(last, 'base64').toString('utf8') : '';
      record({ kind: 'shell-command', command, marker });

      const spec = responses.find((r) => r.match === undefined || command.includes(r.match)) ?? {};
      const respond = () => {
        if (spec.hang) return; // never answer: exercises the timeout path
        const output =
          spec.output ?? (command.startsWith('pwd') ? (process.env.FAKE_SSH_PWD ?? '/remote/home') : '');
        const code = spec.exit ?? 0;
        // Same shape as the real wrapper: output, one injected newline, marker line.
        process.stdout.write(`${output}\n${marker} ${code}\n`);
      };
      if (spec.delayMs) setTimeout(respond, spec.delayMs);
      else respond();
    }
  });

  setInterval(() => {}, 1 << 30);
}
