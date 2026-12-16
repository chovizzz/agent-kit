/**
 * 防回潮:公开仓库的当前文件里不得出现内部验证机的名字(owner 2026-12-15:只清当前文件,不改写 git 历史)。
 *
 * 做法:把每段 ASCII 字母数字词小写后取 sha256,与下面硬编码的摘要集合比对;**集合里没有任何机器名明文**
 * (本文件自己也不会命中)。命中即红,失败信息给「文件:行」。
 *
 * 范围说明(不是漏洞,是取舍):
 *  - `seal` 是封印术语的高频词(seal_stamp / sealOf / seal.open ……),不进集合;「seal 上 / seal 的 cr-q」这类短语形态
 *    没有明文就无法可靠匹配,故不纳入,靠人工评审。
 *  - `husky` 同时是 `husky=0`(src/reflect/validate.ts 的 lint 绕过探测词)里的合法代码术语,也不进集合(不加白名单)。
 *  - 词边界按 `[A-Za-z0-9]+` 切(含下划线两侧),比 `\w+` 更严:`foo_bar` 也会切出 `foo` 与 `bar`。
 */
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runSync } from '../../src/io/exec.js';
import { createIoContext } from '../../src/io/paths.js';
import { readBytes } from '../../src/io/read-fs.js';

/** 禁用词的 sha256(小写词),不含明文 */
const BANNED_WORD_SHA256: ReadonlySet<string> = new Set([
  '63cd6b71b5385b2c539a6605082886def1b5214042bb50b66f48014e4b0dd2d0',
  '532f011ec89ff0e2e1be76953593b588d47e8a454d18f554e4f2ea6d89615a10',
  '06deac5b8d4a128e257bee1443a9ce063604e9ae63620479e7161fb01a668ac1',
  '7aa1dbe6877abe35a7bd892dba40168e99c02f964ca466a920db5cf246bfac46',
  '75117463d25de9722940c44ba307ae0a7a6f66c1ad07f1f08051f0c4665b0217',
]);

/** 正向对照:`localhost` 的摘要(只用于证明扫描器会命中,不是禁用词) */
const CONTROL_SHA256 = '49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d9763';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WORD = /[A-Za-z0-9]+/g;

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

interface Hit {
  line: number;
  digest: string;
}

/** 参照实现(优化前的逐行版,仅供等价性差分用;不要用在全仓扫描上) */
function scanTextReference(
  text: string,
  digests: ReadonlySet<string>,
  memo = new Map<string, string>(),
): Hit[] {
  const hits: Hit[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i]!.matchAll(WORD)) {
      const w = m[0];
      const lower = w.toLowerCase();
      let d = memo.get(lower);
      if (d === undefined) {
        d = sha256(lower);
        memo.set(lower, d);
      }
      if (digests.has(d)) hits.push({ line: i + 1, digest: d });
    }
  }
  return hits;
}

/**
 * 扫文本,返回命中摘要集合的词所在行号(不回传词本身)。
 * 性能:整段文本一次 exec 循环(不逐行 split、不为每行建迭代器);memo 以原词(未小写)为键,
 * 重复词免去 toLowerCase;行号只在命中时按增量数 `\n` 得到(缓存下一个换行位置,整段至多线性扫一遍)。判定语义与 scanTextReference 逐条一致(见差分用例)。
 */
function scanText(
  text: string,
  digests: ReadonlySet<string>,
  memo = new Map<string, string>(),
): Hit[] {
  const hits: Hit[] = [];
  const re = new RegExp(WORD.source, 'g');
  let line = 1;
  // 下一个尚未计入的 `\n` 的位置(-1 = 之后再无换行);只在命中越过它时前进,同一行多次命中不重扫
  let nextNl = text.indexOf('\n');
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const w = m[0];
    let d = memo.get(w);
    if (d === undefined) {
      d = sha256(w.toLowerCase());
      memo.set(w, d);
    }
    if (digests.has(d)) {
      while (nextNl !== -1 && nextNl < m.index) {
        line++;
        nextNl = text.indexOf('\n', nextNl + 1);
      }
      hits.push({ line, digest: d });
    }
  }
  return hits;
}

function trackedFiles(): string[] {
  const ctx = createIoContext({ cwd: REPO_ROOT, env: { PATH: '/usr/bin:/bin' } });
  const r = runSync(ctx, 'git', ['ls-files', '-z'], { maxBufferBytes: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ls-files 失败: status=${String(r.status)}`);
  return r.stdout
    .split('\0')
    .filter((x) => x.length > 0)
    .map((x) => resolve(REPO_ROOT, x));
}

describe('hygiene:不得出现内部验证机名', () => {
  it('摘要集合形状:全是 64 位小写十六进制,不含对照项', () => {
    expect(BANNED_WORD_SHA256.size).toBe(5);
    for (const d of BANNED_WORD_SHA256) expect(d).toMatch(/^[0-9a-f]{64}$/);
    expect(BANNED_WORD_SHA256.has(CONTROL_SHA256)).toBe(false);
  });

  it('正向对照:含 localhost 的假文本被对照摘要命中(给出行号),不含的不命中', () => {
    const control = new Set([CONTROL_SHA256]);
    expect(scanText('a\nfetch("http://LocalHost:3000/x")\nc', control)).toEqual([
      { line: 2, digest: CONTROL_SHA256 },
    ]);
    expect(scanText('a\nlocal host\nc', control)).toEqual([]);
    // 对照摘要不在真实集合里:同一文本在真实集合下不报
    expect(scanText('http://localhost:3000', BANNED_WORD_SHA256)).toEqual([]);
  });

  it('负向用例:扫描器对任意摘要集合都按词命中(用虚构词自检)', () => {
    // 把虚构词 "zz9" 的摘要放进临时集合,应在对应行命中(大小写不敏感)
    const probe = new Set([sha256('zz9')]);
    expect(scanText('x\nfoo ZZ9 bar', probe)).toEqual([{ line: 2, digest: sha256('zz9') }]);
  });

  it('差分:新旧扫描实现在夹具(多行/CRLF/下划线/数字/非 ASCII/空行/尾部无换行)上命中完全一致', () => {
    const fixtures = [
      '',
      '\n\n',
      'zz9',
      'x\nfoo ZZ9 bar\nzz9_zz9\r\nZz9-9zz9 zz9\n\nzz9',
      'é zz9 中文zz9\n\u0000zz9\nzz9\n',
      'a'.repeat(5000) + ' zz9\n' + 'zz9 '.repeat(50) + '\nlast zz9',
    ];
    const probes = [
      new Set([sha256('zz9')]),
      new Set([sha256('foo'), sha256('bar'), sha256('zz9')]),
    ];
    for (const t of fixtures) {
      for (const p of probes) {
        expect(scanText(t, p)).toEqual(scanTextReference(t, p));
        // latin1 解码与 utf8 解码对 ASCII 词/换行等价(全仓扫描用 latin1)
        expect(scanText(Buffer.from(t, 'utf8').toString('latin1'), p)).toEqual(
          scanTextReference(t, p),
        );
      }
    }
  });

  it('当前所有受版本控制的文本文件里没有命中', async () => {
    const memo = new Map<string, string>();
    const files = trackedFiles();
    const found: string[] = [];
    const BATCH = 64; // 有界并发读:避免逐文件串行等线程池往返
    for (let i = 0; i < files.length; i += BATCH) {
      const slice = files.slice(i, i + BATCH);
      const bufs = await Promise.all(
        slice.map(async (f) => {
          try {
            return Buffer.from(await readBytes(f));
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; // 工作树里已删除但尚未提交
            throw e;
          }
        }),
      );
      for (let j = 0; j < slice.length; j++) {
        const buf = bufs[j];
        if (buf === null || buf === undefined || buf.includes(0)) continue; // 缺失 / 二进制
        // latin1:ASCII 词与换行与 utf8 解码一致(多字节序列的字节都 >= 0x80),且更快
        for (const h of scanText(buf.toString('latin1'), BANNED_WORD_SHA256, memo)) {
          found.push(`${slice[j]!.slice(REPO_ROOT.length + 1)}:${h.line}`);
        }
      }
    }
    expect(found, `出现内部验证机名(只给位置):\n${found.join('\n')}`).toEqual([]);
  });
});
