import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CWD_MISSING_SENTINEL,
  OUTSIDE_ROOT_SENTINEL,
  buildExecScript,
  buildRootGuard,
  buildShellInitCommand,
  buildShellWrapper,
} from '../../src/util/script.js';
import { toBase64 } from '../../src/util/index.js';
import { INJECTION_PAYLOADS } from '../helpers/payloads.js';
import { assertScriptIsPayloadFree } from '../helpers/script-assert.js';

test('exec script embeds cwd, root and command as base64 only', () => {
  for (const payload of INJECTION_PAYLOADS) {
    const script = buildExecScript({
      root: `/remote/${payload}/root`,
      cwd: `/remote/${payload}/root/sub`,
      command: `echo ${payload}`,
    });
    assertScriptIsPayloadFree(script, payload, 'buildExecScript');

    // The skeleton itself is fixed and the payloads round-trip through base64.
    assert.ok(script.startsWith('cd -- "$(printf \'%s\' \''));
    assert.ok(script.includes('| base64 -d | sh'));
    assert.ok(script.includes(OUTSIDE_ROOT_SENTINEL));
    assert.ok(script.includes(CWD_MISSING_SENTINEL));
    assert.ok(script.includes(toBase64(`echo ${payload}`)));
    assert.ok(script.includes(toBase64(`/remote/${payload}/root`)));
  }
});

test('the root guard canonicalises the root remotely before comparing', () => {
  const guard = buildRootGuard('/remote/root', '/remote/root/sub');
  const text = guard.join('\n');
  assert.ok(text.includes('RP="$(cd -- "$R" 2>/dev/null && pwd -P)"'));
  assert.ok(text.includes('case "$(pwd -P)" in'));
  assert.ok(text.includes('"$RP"/*|"$RP") ;;'));
  assert.ok(text.includes(`echo '${CWD_MISSING_SENTINEL}' >&2; exit 126`));
  assert.ok(text.includes(`echo '${OUTSIDE_ROOT_SENTINEL}' >&2; exit 127`));
  // The un-canonicalised root string must never be compared against `pwd -P`.
  assert.ok(!text.includes('/remote/root"/*'));
});

test('a glob payload cannot widen the root case pattern', () => {
  const script = buildExecScript({ root: '/remote/root', cwd: '/remote/root', command: '*' });
  // The skeleton has exactly two literal `*`: the root pattern and the default branch.
  assert.equal(script.split('*').length - 1, 2, 'a glob payload must not add a literal *');
  assert.ok(script.includes(toBase64('*')));
  assert.ok(!script.includes("'*'"), "the payload must not appear as a quoted glob");
});

test('shell wrapper embeds the command as base64 only', () => {
  for (const payload of INJECTION_PAYLOADS) {
    const marker = `__AGY_REMOTE_END_${'a'.repeat(32)}__`;
    const wrapper = buildShellWrapper(payload, marker);
    assertScriptIsPayloadFree(wrapper, payload, 'buildShellWrapper');
    assert.ok(wrapper.includes(`printf '\\n%s %s\\n' "${marker}" "$?"`));
    assert.ok(wrapper.includes(toBase64(payload)));
    // No leading newline in front of the command (it would corrupt the output).
    assert.ok(wrapper.startsWith('{ eval "$(printf \'%s\' \''));
  }
});

test('the shell init command embeds the root as base64 only', () => {
  for (const payload of INJECTION_PAYLOADS) {
    const root = `/remote/${payload}/root`;
    const init = buildShellInitCommand(root);
    assertScriptIsPayloadFree(init, payload, 'buildShellInitCommand');
    assert.ok(init.startsWith('cd -- "$(printf \'%s\' \''));
    assert.ok(init.includes(toBase64(root)));

    // The init command is itself sent through the marker wrapper, so the
    // payload must not survive that second layer either.
    const wrapper = buildShellWrapper(init, `__AGY_REMOTE_END_${'b'.repeat(32)}__`);
    assertScriptIsPayloadFree(wrapper, payload, 'wrapped init command');
  }
});

test('base64 payloads decode back to the exact original text', () => {
  for (const payload of INJECTION_PAYLOADS) {
    assert.equal(Buffer.from(toBase64(payload), 'base64').toString('utf8'), payload);
  }
});
