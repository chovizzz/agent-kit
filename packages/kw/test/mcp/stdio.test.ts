import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createLineSplitter, serveStdio } from '../../src/mcp/stdio.js';
import type { LineEvent } from '../../src/mcp/stdio.js';

const enc = new TextEncoder();
const bytes = (s: string): Uint8Array => enc.encode(s);

function feed(maxBytes: number, chunks: Uint8Array[]): LineEvent[] {
  const sp = createLineSplitter(maxBytes);
  const out: LineEvent[] = [];
  for (const c of chunks) out.push(...sp.push(c));
  out.push(...sp.end());
  return out;
}

async function* gen(chunks: Array<string | Uint8Array>): AsyncGenerator<string | Uint8Array> {
  for (const c of chunks) {
    await Promise.resolve();
    yield c;
  }
}

describe('KW3 stdio 分行器(字节层、有界内存)', () => {
  it('正:多字节字符被任意切片(含 2 字节一片)仍整行解码', () => {
    const line = '{"t":"a😀b字"}';
    const all = bytes(line + '\n');
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < all.length; i += 2) chunks.push(all.slice(i, i + 2));
    expect(feed(1024, chunks)).toEqual([{ kind: 'line', line }]);
  });

  it('正:CRLF、空行跳过、末行无换行在 end 时冲出', () => {
    expect(feed(64, [bytes('a\r\n\n\nb\nc')])).toEqual([
      { kind: 'line', line: 'a' },
      { kind: 'line', line: 'b' },
      { kind: 'line', line: 'c' },
    ]);
  });

  it('负:超长行只产生一次 overflow,丢弃到下一个换行,其后的行正常(跨 chunk)', () => {
    const big = 'x'.repeat(200);
    const ev = feed(64, [bytes(big.slice(0, 100)), bytes(big.slice(100) + '\nok\n')]);
    expect(ev).toEqual([{ kind: 'overflow' }, { kind: 'line', line: 'ok' }]);
  });

  it('负:超长行后直接 EOF(无换行)只一次 overflow;恰好等于上限的行不算超长', () => {
    expect(feed(8, [bytes('x'.repeat(50))])).toEqual([{ kind: 'overflow' }]);
    expect(feed(8, [bytes('12345678\n')])).toEqual([{ kind: 'line', line: '12345678' }]);
    expect(feed(8, [bytes('123456789\n')])).toEqual([{ kind: 'overflow' }]);
  });

  it('内存有界:2 MiB 无换行流(上限 1 MiB)不累积;之后的 ping 行正常', () => {
    const sp = createLineSplitter(1_048_576);
    const chunk = new Uint8Array(65_536).fill(0x61);
    let events: LineEvent[] = [];
    for (let i = 0; i < 32; i++) events = events.concat(sp.push(chunk));
    expect(events).toEqual([{ kind: 'overflow' }]);
    expect(sp.push(bytes('\n{"ping":1}\n'))).toEqual([{ kind: 'line', line: '{"ping":1}' }]);
  });

  it('属性:任意切片方式下,拼接结果与一次性喂入相同', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ unit: 'grapheme' }), { maxLength: 8 }),
        fc.array(fc.integer({ min: 1, max: 7 }), { minLength: 1, maxLength: 20 }),
        (lines, cuts) => {
          const text = lines.filter((l) => !/[\r\n]/.test(l) && l !== '').join('\n') + '\n';
          const all = bytes(text);
          const whole = feed(1 << 20, [all]);
          const chunks: Uint8Array[] = [];
          let i = 0;
          for (let k = 0; i < all.length; k++) {
            const n = cuts[k % cuts.length] as number;
            chunks.push(all.slice(i, i + n));
            i += n;
          }
          return JSON.stringify(feed(1 << 20, chunks)) === JSON.stringify(whole);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('KW3 serveStdio(串行行循环)', () => {
  it('一行进一行出,通知无输出,输出以换行结尾;input 结束即返回', async () => {
    const written: string[] = [];
    const seen: string[] = [];
    const server = {
      async handleLine(l: string): Promise<string | null> {
        seen.push(l);
        return l === 'notify' ? null : `out:${l}`;
      },
    };
    await serveStdio(server, {
      input: gen(['a\nnoti', 'fy\nb', bytes('\nlast')]),
      write: (t) => void written.push(t),
    });
    expect(seen).toEqual(['a', 'notify', 'b', 'last']);
    expect(written).toEqual(['out:a\n', 'out:b\n', 'out:last\n']);
  });

  it('超长行:回一条 -32600 line_too_long(id:null),不进入 handleLine;之后的行正常', async () => {
    const written: string[] = [];
    const seen: string[] = [];
    const server = {
      async handleLine(l: string): Promise<string | null> {
        seen.push(l);
        return 'ok';
      },
    };
    await serveStdio(
      server,
      { input: gen(['y'.repeat(100) + '\n', 'z\n']), write: (t) => void written.push(t) },
      { maxLineBytes: 32 },
    );
    expect(seen).toEqual(['z']);
    expect(written).toHaveLength(2);
    expect(JSON.parse(written[0] as string)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'line_too_long' },
    });
    expect(written[1]).toBe('ok\n');
  });
});
