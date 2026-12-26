/**
 * Model-supplied strings that must never appear verbatim in a remote script.
 *
 * A bare `*` is deliberately absent: the fixed root guard contains a literal
 * `*` in its case pattern, so a single-character glob payload cannot be
 * distinguished by a substring test (see the dedicated glob test instead).
 */
export const INJECTION_PAYLOADS: readonly string[] = [
  `'; echo pwned; '`,
  `"; echo pwned; "`,
  'line1\nline2\nrm -rf /',
  '$(touch /tmp/agy-pwned)',
  '`touch /tmp/agy-pwned`',
  'a; b && c | d > e < f',
  '你好 — ünïcødé ✓ \u{1F600}',
  '\\$(echo x) \\`y\\`',
  '$IFS$(id)',
  "printf '%s' 'nested'",
  'x\n) 2>&1\nprintf "%s" "FAKE"\n{',
];
