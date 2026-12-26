import test from 'node:test';
import assert from 'node:assert/strict';
import { assertInsideRoot } from '../../src/util/index.js';
import { RemoteError } from '../../src/contract.js';

function expectOutsideRoot(root: string, candidate: string): void {
  try {
    assertInsideRoot(root, candidate);
    assert.fail(`expected PATH_OUTSIDE_ROOT for ${root} / ${candidate}`);
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected RemoteError, got ${String(err)}`);
    assert.equal(err.code, 'PATH_OUTSIDE_ROOT');
  }
}

test('assertInsideRoot accepts the root itself and paths below it', () => {
  assert.equal(assertInsideRoot('/remote/project', '/remote/project'), '/remote/project');
  assert.equal(assertInsideRoot('/remote/project', '/remote/project/'), '/remote/project');
  assert.equal(assertInsideRoot('/remote/project', '/remote/project/src/a.ts'), '/remote/project/src/a.ts');
  assert.equal(assertInsideRoot('/remote/project', 'src/a.ts'), '/remote/project/src/a.ts');
  assert.equal(assertInsideRoot('/remote/project', './src/../lib'), '/remote/project/lib');
});

test('assertInsideRoot rejects .. escapes, foreign paths and NUL bytes', () => {
  expectOutsideRoot('/remote/project', '../etc/passwd');
  expectOutsideRoot('/remote/project', '/remote/project/../../etc/passwd');
  expectOutsideRoot('/remote/project', '/etc/passwd');
  expectOutsideRoot('/remote/project', '/remote/projectile');
  expectOutsideRoot('/remote/project', '/remote');
  expectOutsideRoot('/remote/project', 'a\u0000b');
  expectOutsideRoot('/remote/project', '');
  expectOutsideRoot('relative/root', '/remote/project');
});

test('assertInsideRoot treats "/" as covering the whole filesystem', () => {
  assert.equal(assertInsideRoot('/', '/etc/passwd'), '/etc/passwd');
  assert.equal(assertInsideRoot('/', 'tmp/x'), '/tmp/x');
});
