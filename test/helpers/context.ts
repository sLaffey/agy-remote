/** Minimal ResolvedContext factory for unit tests. */
import { defaultConfig } from '../../src/config/index.js';
import type { ResolvedContext } from '../../src/contract.js';

export function makeContext(overrides: Partial<ResolvedContext> = {}): ResolvedContext {
  const config = defaultConfig();
  return {
    workspacePath: '/workspace',
    stateDir: '/workspace/.agents/agy-remote',
    config,
    host: { host: 'test-host' },
    project: { host: 'test-host', root: '/remote/project' },
    remoteStateDir: '/remote/state',
    readOnly: false,
    ...overrides,
  };
}
