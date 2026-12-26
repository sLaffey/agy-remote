#!/usr/bin/env node
/**
 * Bundle agy-remote entry points into single zero-dependency ESM files.
 *
 *   node scripts/build.mjs   ->  dist/mcp-server.mjs      (<= 1 MiB)
 *                                dist/hooks/guard.mjs    (<= 1 MiB)
 *
 * Node builtins stay external automatically (platform: node); no other module
 * is left external, so the artifacts run without node_modules.
 */

import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BYTES = 1024 * 1024;

async function bundle(entry, outfile, bannerLines) {
  const absOutfile = path.join(root, outfile);
  mkdirSync(path.dirname(absOutfile), { recursive: true });

  await build({
    absWorkingDir: root,
    entryPoints: [path.join(root, entry)],
    outfile: absOutfile,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    charset: 'utf8',
    legalComments: 'none',
    logLevel: 'warning',
    banner: {
      js: bannerLines.join('\n'),
    },
  });

  const bytes = statSync(absOutfile).size;
  const kib = (bytes / 1024).toFixed(1);
  const relative = path.relative(root, absOutfile);

  if (bytes > MAX_BYTES) {
    console.error(`${relative} is ${bytes} bytes (${kib} KiB), over the 1 MiB limit`);
    process.exit(1);
  }

  console.log(`built ${relative} — ${bytes} bytes (${kib} KiB, limit 1024 KiB)`);
}

await bundle(path.join('src', 'index.ts'), path.join('dist', 'mcp-server.mjs'), [
  '/**',
  ' * agy-remote MCP server (stdio, NDJSON JSON-RPC 2.0).',
  ' * Bundled from src/ by scripts/build.mjs — do not edit by hand.',
  ' * Zero runtime dependencies; Node >= 20.',
  ' */',
]);

await bundle(path.join('src', 'guard', 'hook.ts'), path.join('dist', 'hooks', 'guard.mjs'), [
  '/**',
  ' * agy-remote guard hook (SessionStart / PreToolUse), fail-open.',
  ' * Bundled from src/guard/hook.ts by scripts/build.mjs — do not edit by hand.',
  ' * Zero runtime dependencies; Node >= 20.',
  ' */',
]);
