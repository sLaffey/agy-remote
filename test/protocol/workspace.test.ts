import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findWorkspaceRoot, resolveWorkspace } from '../../src/mcp/workspace.js';

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), 'agy-remote-workspace-'));

function scratch(name: string): string {
  const dir = path.join(TMP_ROOT, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('AGY_REMOTE_WORKSPACE wins over everything else', () => {
  const dir = scratch('env');
  const result = resolveWorkspace(
    { AGY_REMOTE_WORKSPACE: dir, PLUGIN_ROOT: path.join(dir, 'nested') },
    '/somewhere/else',
  );
  assert.equal(result, dir);
});

test('an empty AGY_REMOTE_WORKSPACE is ignored', () => {
  const dir = scratch('env-empty');
  mkdirSync(path.join(dir, '.agents'), { recursive: true });
  const result = resolveWorkspace({ AGY_REMOTE_WORKSPACE: '   ' }, dir);
  assert.equal(result, dir);
});

test('walks up from PLUGIN_ROOT to the directory containing .agents', () => {
  const repo = scratch('agents-marker');
  const pluginRoot = path.join(repo, '.agents', 'plugins', 'agy-remote');
  mkdirSync(pluginRoot, { recursive: true });
  const result = resolveWorkspace({ PLUGIN_ROOT: pluginRoot }, '/unrelated/cwd');
  assert.equal(result, repo);
  assert.equal(findWorkspaceRoot(pluginRoot), repo);
});

test('walks up from PLUGIN_ROOT to the directory containing .git', () => {
  const repo = scratch('git-marker');
  const pluginRoot = path.join(repo, 'plugins', 'agy-remote');
  mkdirSync(pluginRoot, { recursive: true });
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const result = resolveWorkspace({ PLUGIN_ROOT: pluginRoot }, '/unrelated/cwd');
  assert.equal(result, repo);
});

test('falls back to cwd when no marker directory exists above it', () => {
  const start = '/agy-remote-no-such-root/a/b/c';
  assert.equal(findWorkspaceRoot(start), null);
  assert.equal(resolveWorkspace({}, start), path.resolve(start));
});

test('walks up from cwd when PLUGIN_ROOT is absent', () => {
  const repo = scratch('cwd-marker');
  const nested = path.join(repo, 'a', 'b');
  mkdirSync(nested, { recursive: true });
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  assert.equal(resolveWorkspace({}, nested), repo);
});

test.after(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});
