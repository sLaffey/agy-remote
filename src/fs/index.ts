/**
 * agy-remote core — M2 remote file layer public entry point.
 *
 * buildCreateRemoteFs(ctx, transport) binds every file operation to one
 * resolved project context and its Transport. All model text is base64
 * embedded into fixed remote scripts (see script.ts); the file layer never
 * uses transport.shell().
 */
import type { RemoteFs, ResolvedContext, Transport } from '../contract.js';
import { runEdit } from './edit.js';
import { runFsOps } from './fsops.js';
import { runRead } from './read.js';
import { runSearch } from './search.js';
import { runWrite } from './write.js';

export function createRemoteFs(ctx: ResolvedContext, transport: Transport): RemoteFs {
  return {
    read(paths, opts) {
      return runRead(ctx, transport, paths, opts);
    },
    write(path, content, opts) {
      return runWrite(ctx, transport, path, content, opts);
    },
    edit(edits, opts) {
      return runEdit(ctx, transport, edits, opts);
    },
    search(queries, opts) {
      return runSearch(ctx, transport, queries, opts);
    },
    fs(ops) {
      return runFsOps(ctx, transport, ops);
    },
  };
}
