/**
 * agy-remote core — ssh failure classification (internal).
 *
 * ssh exits 255 for its own failures. Auth vs connect is decided from stderr;
 * an unrecognised 255 is treated as the command's own exit status so a command
 * that legitimately exits 255 is not misreported as a connection failure.
 */
import { RemoteError } from '../contract.js';

const AUTH_RE =
  /permission denied \(publickey|permission denied, please try again|authentication failed|no supported authentication methods|agent refused operation|too many authentication failures|no such identity/i;
const CONNECT_RE =
  /connect to host .* port \d+:|connection refused|connection timed out|no route to host|host key verification failed|kex_exchange_identification|connection reset by peer|closed by remote host|network is unreachable|could not resolve hostname|name or service not known/i;
const SSH_OWN_RE = /^ssh: |^OpenSSH_/m;

export function tail(text: string, max = 400): string {
  const trimmed = text.trim();
  return trimmed.length > max ? trimmed.slice(-max) : trimmed;
}

export function classifySshFailure(stderr: string, exitCode: number | null): RemoteError | null {
  if (exitCode !== 255) return null;
  if (AUTH_RE.test(stderr)) {
    return new RemoteError(
      'SSH_AUTH_FAILED',
      `ssh authentication failed: ${tail(stderr)}`,
      'load the key into ssh-agent or point IdentityFile at it; password/interactive auth is disabled (BatchMode=yes)',
    );
  }
  if (CONNECT_RE.test(stderr) || SSH_OWN_RE.test(stderr)) {
    return new RemoteError(
      'SSH_CONNECT_FAILED',
      `ssh connection failed: ${tail(stderr)}`,
      'check host/port, network reachability and the known_hosts entry',
    );
  }
  return null;
}
