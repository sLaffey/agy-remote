/**
 * Test-only temp dirs. Everything stays inside the repo under
 * `.research/m1/tmp` (gitignored) so tests never write outside the workspace.
 */
import fs from 'node:fs';
import path from 'node:path';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

export function makeTempDir(prefix: string): string {
  const base = path.join(REPO_ROOT, '.research', 'm1', 'tmp');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, `${prefix}-`));
}

export function rmDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}
