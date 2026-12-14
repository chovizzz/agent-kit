import { MAX_LINE_BYTES } from './limits.js';

export type LineEvent = { kind: 'line'; line: string } | { kind: 'overflow' };

/**
 * 按字节计数的流式分行器:
 * - 只在 0x0A 处切分(多字节字符被 chunk 截断不受影响:切分在字节层,整行再解码);
 * - 一行累计字节超过上限即丢弃已缓存内容并进入「丢弃到下一个换行」状态,该行只产生一次 overflow 事件;
 * - 内存只缓存不超过上限的当前行。
 */
export function createLineSplitter(maxBytes: number = MAX_LINE_BYTES): {
  push(chunk: Uint8Array): LineEvent[];
  end(): LineEvent[];
} {
  const dec = new TextDecoder('utf-8');
  let parts: Uint8Array[] = [];
  let size = 0;
  let dropping = false;

  const flushLine = (out: LineEvent[]): void => {
    if (dropping) {
      dropping = false;
      return;
    }
    const buf = new Uint8Array(size);
    let off = 0;
    for (const p of parts) {
      buf.set(p, off);
      off += p.length;
    }
    parts = [];
    size = 0;
    let line = dec.decode(buf);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line !== '') out.push({ kind: 'line', line });
  };

  return {
    push(chunk) {
      const out: LineEvent[] = [];
      let start = 0;
      for (let i = 0; i <= chunk.length; i++) {
        const atEnd = i === chunk.length;
        if (!atEnd && chunk[i] !== 0x0a) continue;
        const seg = chunk.subarray(start, i);
        start = i + 1;
        if (!dropping) {
          // MUTATION-ANCHOR: M-MCP-LINE-CAP(单行字节上限)
          if (size + seg.length > maxBytes) {
            parts = [];
            size = 0;
            dropping = true;
            out.push({ kind: 'overflow' });
          } else if (seg.length > 0) {
            parts.push(seg.slice());
            size += seg.length;
          }
        }
        if (!atEnd) flushLine(out);
      }
      return out;
    },
    end() {
      const out: LineEvent[] = [];
      if (!dropping && size > 0) flushLine(out);
      parts = [];
      size = 0;
      dropping = false;
      return out;
    },
  };
}

export type StdioIo = {
  input: AsyncIterable<string | Uint8Array>;
  write(text: string): void;
};

/** 串行行循环:一行进、一行出(通知无输出);input 结束即返回。 */
export async function serveStdio(
  server: { handleLine(line: string): Promise<string | null> },
  io: StdioIo,
  o: { maxLineBytes?: number } = {},
): Promise<void> {
  const splitter = createLineSplitter(o.maxLineBytes ?? MAX_LINE_BYTES);
  const enc = new TextEncoder();
  const emit = async (events: LineEvent[]): Promise<void> => {
    for (const ev of events) {
      const out =
        ev.kind === 'overflow'
          ? '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"line_too_long"}}'
          : await server.handleLine(ev.line);
      if (out !== null) io.write(out + '\n');
    }
  };
  for await (const chunk of io.input) {
    await emit(splitter.push(typeof chunk === 'string' ? enc.encode(chunk) : chunk));
  }
  await emit(splitter.end());
}
