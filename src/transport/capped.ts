/**
 * agy-remote core — bounded stream buffer (M4 / D20).
 *
 * A model can make a remote command print gigabytes; buffering all of it in the
 * MCP server would OOM long before the host truncates the reply. This keeps at
 * most `cap` bytes in memory — the first half and the last half — and reports
 * how many bytes were dropped, so the caller can say so honestly instead of
 * returning a silently shortened result.
 */

/** Total bytes retained per stream (head + tail). */
export const STREAM_CAP_BYTES = 8 * 1024 * 1024;

export class CappedStream {
  private readonly half: number;
  private readonly head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer = Buffer.alloc(0);
  private omittedBytes = 0;
  private totalBytes = 0;

  constructor(capBytes: number = STREAM_CAP_BYTES) {
    this.half = Math.max(1, Math.floor(capBytes / 2));
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    let rest = chunk;
    if (this.headBytes < this.half) {
      const take = Math.min(this.half - this.headBytes, rest.length);
      // Copy: a subarray would keep the whole parent chunk alive.
      this.head.push(Buffer.from(rest.subarray(0, take)));
      this.headBytes += take;
      rest = rest.subarray(take);
    }
    if (rest.length === 0) return;
    const combined = this.tail.length === 0 ? rest : Buffer.concat([this.tail, rest]);
    if (combined.length > this.half) {
      const cut = combined.length - this.half;
      this.omittedBytes += cut;
      this.tail = Buffer.from(combined.subarray(cut));
    } else {
      this.tail = Buffer.from(combined);
    }
  }

  get omitted(): number {
    return this.omittedBytes;
  }

  get total(): number {
    return this.totalBytes;
  }

  /** Decoded text; `note` is inserted between head and tail when bytes were dropped. */
  text(note?: (omitted: number, total: number) => string): string {
    const headText = this.head.length > 0 ? Buffer.concat(this.head).toString('utf8') : '';
    const tailText = this.tail.length > 0 ? this.tail.toString('utf8') : '';
    if (this.omittedBytes === 0) return headText + tailText;
    return headText + (note ? note(this.omittedBytes, this.totalBytes) : '') + tailText;
  }
}
