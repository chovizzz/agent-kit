import { describe, expect, it } from 'vitest';
import { MAX_CHUNK_CHARS, mdBlocks } from '../../src/chunk/markdown.js';
import { cpLength, sha256Hex } from '../../src/util/hash.js';
import { buildPipe } from '../helpers/pipe.js';

const heads = (t: string, withH = true): string[][] => mdBlocks(t, withH).map((b) => b.headings);

describe('ATX 标题切块(§4.2)', () => {
  it('子标题各自成块;父块只含到第一个子标题前;前言块 headings=[]', () => {
    const t = 'intro line\n# A\na body\n## A1\nchild body\n## A2\nchild2\n# B\nb body\n';
    expect(heads(t)).toEqual([[], ['A'], ['A', 'A1'], ['A', 'A2'], ['B']]);
    const bs = mdBlocks(t, true);
    expect(t.slice(bs[1]?.start, bs[1]?.end)).toBe('# A\na body\n');
    expect(t.slice(bs[2]?.start, bs[2]?.end)).toBe('## A1\nchild body\n');
  });
  it('同级或更高级标题结束上一块;层级跳跃时祖先路径只含实际存在的祖先', () => {
    expect(heads('# A\n### deep\nx\n## mid\ny\n')).toEqual([['A'], ['A', 'deep'], ['A', 'mid']]);
  });
  it('围栏代码块里的 # 不是标题(``` 与 ~~~;长度 >= 开启围栏才闭合;未闭合到文件末尾)', () => {
    const t = '# A\n```\n# fake\n```\n# B\n~~~~\n# fake2\n~~~\n# still fake\n';
    expect(heads(t)).toEqual([['A'], ['B']]);
    const unclosed = '# A\n```\n# fake\nmore\n';
    expect(heads(unclosed)).toEqual([['A']]);
  });
  it('Setext 标题不识别;缩进 >= 4 的 # 不是标题;# 后无空格不是标题', () => {
    expect(heads('Title\n=====\nbody\n')).toEqual([[]]);
    expect(heads('    # code\n#nospace\n')).toEqual([[]]);
    expect(heads('   # ok three spaces\nx\n')).toEqual([['ok three spaces']]);
  });
  it('标题尾随 # 被剥离;空标题允许', () => {
    expect(heads('## Title ##\nx\n')).toEqual([['Title']]);
    expect(heads('#\nx\n')).toEqual([['']]);
  });
  it('text 格式:整个文件一块、无标题识别;空白文件无块', () => {
    expect(mdBlocks('# not a heading\nbody\n', false)).toHaveLength(1);
    expect(heads('# not a heading\nbody\n', false)).toEqual([[]]);
    expect(mdBlocks('  \n\n', false)).toHaveLength(0);
    expect(mdBlocks('', true)).toHaveLength(0);
  });
  it('同标题路径多次出现:occurrence 递增(稳定键可区分)', () => {
    const bs = mdBlocks('# A\n1\n# A\n2\n', true);
    expect(bs.map((b) => b.occurrence)).toEqual([0, 1]);
  });
  it('块首尾相接:全部块拼起来等于去掉空前言后的原文', () => {
    const t = '# A\nx\n## B\ny\n# C\nz\n';
    const bs = mdBlocks(t, true);
    expect(bs.map((b) => t.slice(b.start, b.end)).join('')).toBe(t);
  });
});

describe('超长再切(> 6000 字)', () => {
  const para = (n: number, ch: string): string => ch.repeat(n);
  it('按空行段落贪心打包:每个子块 <= 6000 字且连续覆盖整块', () => {
    const body = [para(2500, 'a'), para(2500, 'b'), para(2500, 'c')].join('\n\n') + '\n';
    const t = `# T\n${body}`;
    const bs = mdBlocks(t, true);
    expect(bs.length).toBeGreaterThanOrEqual(2);
    for (const b of bs)
      expect(cpLength(t.slice(b.start, b.end))).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
    expect(bs.map((b) => t.slice(b.start, b.end)).join('')).toBe(t);
    expect(bs.map((b) => b.sub)).toEqual(bs.map((_, i) => i));
    expect(new Set(bs.map((b) => b.occurrence))).toEqual(new Set([0]));
  });
  it('单段落超长按行;单行超长在 code point 边界硬切且不切坏代理对', () => {
    const line = '😀'.repeat(MAX_CHUNK_CHARS + 10) + '\n';
    const t = `# T\n${line}`;
    const bs = mdBlocks(t, true);
    for (const b of bs) {
      const s = t.slice(b.start, b.end);
      expect(cpLength(s)).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)).toBe(
        false,
      );
    }
    expect(bs.map((b) => t.slice(b.start, b.end)).join('')).toBe(t);
    const lines =
      Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n') + '\n';
    const bl = mdBlocks(`# T\n${lines}`, true);
    expect(bl.length).toBeGreaterThanOrEqual(2);
  });
  it('围栏代码块优先整体保留(未超长时不被拆开)', () => {
    const fence = '```\n' + 'code line\n'.repeat(100) + '```\n';
    const t = `# T\n${para(3500, 'p')}\n\n${fence}\n${para(3500, 'q')}\n`;
    const bs = mdBlocks(t, true);
    const holder = bs.filter((b) => t.slice(b.start, b.end).includes('```'));
    expect(holder).toHaveLength(1);
    expect(t.slice(holder[0]?.start, holder[0]?.end)).toContain(fence);
  });
});

describe('经快照切块:字节区间与块 id', () => {
  const files = (w: Parameters<Parameters<typeof buildPipe>[0]>[0]): void => {
    w.addSource('docs', '/c/docs');
    w.mem.writeFile('/c/docs/a.md', '前言\n# 标题一\n正文 alpha\n## 子\n子文 beta\n');
    w.mem.writeFile('/c/docs/copy.md', '前言\n# 标题一\n正文 alpha\n## 子\n子文 beta\n');
  };
  it('chunk.span 是冻结文件字节区间(含多字节字符),切出的字节解码 == chunk.text', async () => {
    const p = await buildPipe(files);
    const bytes = await p.snap.readVerified('docs/a.md');
    const cs = p.chunks.filter((c) => c.file === 'docs/a.md');
    expect(cs.map((c) => c.context.headings)).toEqual([[], ['标题一'], ['标题一', '子']]);
    for (const c of cs) {
      expect(new TextDecoder().decode(bytes.subarray(c.span.start, c.span.end))).toBe(c.text);
    }
  });
  it('相同内容的两个文件:块 id 与 source_block_id 各自不同(路径参与)', async () => {
    const p = await buildPipe(files);
    const a = p.chunkOf('docs/a.md', 1);
    const b = p.chunkOf('docs/copy.md', 1);
    expect(a.text).toBe(b.text);
    expect(a.file_sha256).toBe(b.file_sha256);
    expect(a.chunk_id).not.toBe(b.chunk_id);
    expect(a.source_block_id).not.toBe(b.source_block_id);
  });
  it('source_block_id = sha256(路径 NUL 稳定键)[0:32];稳定键 = 标题路径(\\x1f 连接)#出现序号;跨构建稳定', async () => {
    const p1 = await buildPipe(files);
    const c = p1.chunkOf('docs/a.md', 2);
    const stable = '标题一\x1f子#0';
    expect(c.blocks[0]?.stable_key).toBe(stable);
    expect(c.source_block_id).toBe(sha256Hex(`docs/a.md\0${stable}`).slice(0, 32));
    expect(c.blocks[0]?.text_sha256).toBe(sha256Hex(c.text));
    // 另一次独立构建:source_block_id 不含快照 id,必须相同
    const p2 = await buildPipe(files);
    expect(p2.chunkOf('docs/a.md', 2).source_block_id).toBe(c.source_block_id);
  });
  it('CRLF 文件:块文本保留 CRLF,span 仍对齐', async () => {
    const p = await buildPipe((w) => {
      w.addSource('docs', '/c/docs');
      w.mem.writeFile('/c/docs/a.md', '# A\r\nline one\r\n# B\r\nline two\r\n');
    });
    const bytes = await p.snap.readVerified('docs/a.md');
    for (const c of p.chunks)
      expect(new TextDecoder().decode(bytes.subarray(c.span.start, c.span.end))).toBe(c.text);
    expect(p.chunks[0]?.text).toBe('# A\r\nline one\r\n');
  });
  it('非 UTF-8 文件在快照阶段被拒收,不会到切块(读取层已验证)', async () => {
    const p = await buildPipe((w) => {
      w.addSource('docs', '/c/docs');
      w.mem.writeFile('/c/docs/ok.md', '# ok\nbody\n');
      w.mem.writeFile('/c/docs/bad.md', new Uint8Array([0x23, 0x20, 0xff, 0xfe, 0x0a]));
    });
    expect(p.snap.manifest.rejected.map((r) => r.path)).toEqual(['docs/bad.md']);
    expect(p.chunks.every((c) => c.file === 'docs/ok.md')).toBe(true);
  });
});
