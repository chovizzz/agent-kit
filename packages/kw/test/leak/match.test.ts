import * as fc from 'fast-check';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { CompiledWords, DEFAULT_WORD_LIMITS } from '../../src/leakscan/words.js';
import type { WordClass } from '../../src/leakscan/types.js';
import { chunked, runStream, runWhole, synth, vocabOf } from './env.js';
import { plant, rndOf, VARIANTS, type VariantName } from './gen.js';
import { caught, failOf, failShape } from './util.js';

const WORD = `Qx${synth('mw', 10)}zT`;
const buf = (...parts: Array<string | Buffer>): Buffer =>
  Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : p)));
const ids = (hits: string[]): string[] => [
  ...new Set(hits.map((h) => h.slice(0, h.lastIndexOf('@')))),
];
const hasRule = (hits: string[], rule: string): boolean => ids(hits).includes(rule);
const one = (cls: WordClass, text: string): CompiledWords => vocabOf([{ cls, text }]);

describe('词匹配:语义表(CONTRACT §19.17)', () => {
  it('raw 命中:offset = 命中最后一个字节的位置;前后字节不影响', () => {
    const v = one('secret', WORD);
    const hits = runWhole(v, buf('....', WORD, '....'));
    expect(hits).toContain(`word:secret:raw@${4 + WORD.length - 1}`);
  });

  it('secret 区分大小写(raw / b64 / hex 均不因改大小写而命中);对照:原形命中', () => {
    const v = one('secret', WORD);
    expect(hasRule(runWhole(v, buf(WORD)), 'word:secret:raw')).toBe(true);
    expect(runWhole(v, buf(WORD.toUpperCase()))).toEqual([]);
    expect(runWhole(v, buf(WORD.toLowerCase()))).toEqual([]);
    const b64 = Buffer.from(WORD).toString('base64');
    expect(hasRule(runWhole(v, buf(b64)), 'word:secret:b64')).toBe(true);
    expect(runWhole(v, buf(b64.toLowerCase()))).toEqual([]);
    const hex = Buffer.from(WORD).toString('hex');
    expect(hasRule(runWhole(v, buf(hex.toUpperCase())), 'word:secret:hex')).toBe(true);
  });

  it('样本词与 origin:raw / json / pct 对输入折叠(ASCII);b64 / hex 区分大小写', () => {
    for (const cls of ['sample', 'endpoint_origin'] as const) {
      const text = `Mixed${synth('fold', 6)}Case`;
      const v = one(cls, text);
      expect(hasRule(runWhole(v, buf(text.toUpperCase())), `word:${cls}:raw`)).toBe(true);
      expect(hasRule(runWhole(v, buf(text.toLowerCase())), `word:${cls}:raw`)).toBe(true);
      // b64:原形与小写形各一份
      for (const form of [text, text.toLowerCase()]) {
        const enc = Buffer.from(form).toString('base64');
        expect(hasRule(runWhole(v, buf(enc)), `word:${cls}:b64`)).toBe(true);
      }
      // 折叠不得作用于 base64:大写形的 base64(既非原形也非小写形)不命中
      const upperEnc = Buffer.from(text.toUpperCase()).toString('base64');
      expect(runWhole(v, buf(upperEnc))).toEqual([]);
      // 改变 b64 文本的大小写同样不命中
      const enc = Buffer.from(text).toString('base64');
      expect(runWhole(v, buf(enc.toUpperCase()))).toEqual([]);
    }
  });

  it('域名:源词折叠为小写;b64 / hex 只对小写原形', () => {
    const v = one('endpoint_host', `Host${synth('hh', 6)}.Example.Invalid`);
    const lower = `host${synth('hh', 6)}.example.invalid`;
    expect(hasRule(runWhole(v, buf(lower.toUpperCase())), 'word:endpoint_host:raw')).toBe(true);
    expect(
      hasRule(runWhole(v, buf(Buffer.from(lower).toString('base64'))), 'word:endpoint_host:b64'),
    ).toBe(true);
    // 大写形的 base64 不是小写原形的 base64
    expect(runWhole(v, buf(Buffer.from(lower.toUpperCase()).toString('base64')))).toEqual([]);
    // 源词里的大写形(未折叠)的 base64 也不命中:只对小写原形
    expect(
      runWhole(v, buf(Buffer.from(`Host${synth('hh', 6)}.Example.Invalid`).toString('base64'))),
    ).toEqual([]);
  });

  it('synthetic_marker:只 raw,区分大小写', () => {
    const m = `M${synth('mk', 9)}k`;
    const v = one('synthetic_marker', m);
    expect(runWhole(v, buf(m)).map((h) => h.split('@')[0])).toEqual(['word:synthetic_marker:raw']);
    expect(runWhole(v, buf(m.toLowerCase()))).toEqual([]);
    expect(runWhole(v, buf(Buffer.from(m).toString('base64')))).toEqual([]);
  });

  it('json:引号 / 反斜杠 / 斜杠两写 / 控制符 / 非 ASCII 的 \\uXXXX(十六进制大小写均认)/ 代理对', () => {
    const word = 'a"b\\c/d\ne\u00e9\u4e2d\u{1f600}z';
    const v = one('secret', word);
    const f0 = 'a\\"b\\\\c/d\\ne\\u00e9\\u4e2d\\ud83d\\ude00z';
    const f1 = 'a\\"b\\\\c\\/d\\ne\\u00E9\\u4E2D\\uD83D\\uDE00z';
    const f2 = 'a\\u0022b\\u005cc\\u002fd\\u000ae\u00e9\u4e2d\\ud83d\\ude00z';
    const forms = [f0, f1, f2];
    for (const f of forms)
      expect(hasRule(runWhole(v, buf(Buffer.from(f, 'utf8'))), 'word:secret:json')).toBe(true);
    // 对照:单字符差一位不命中
    expect(runWhole(v, buf(Buffer.from(f0.replace('d83d', 'd83e'), 'utf8')))).toEqual([]);
  });

  it('pct:原样与转义逐字符混用(十六进制大小写均认);空格另认 +;不枚举组合', () => {
    const word = 'a/b:c d?e=f';
    const v = one('secret', word);
    const forms = [
      'a%2Fb%3ac%20d%3Fe%3Df',
      'a/b%3Ac+d?e%3df',
      '%61%2f%62%3a%63%20%64%3f%65%3d%66',
      'a%2fb:c%20d?e=f',
    ];
    for (const f of forms) expect(hasRule(runWhole(v, buf(f)), 'word:secret:pct')).toBe(true);
    expect(runWhole(v, buf('a%2Fb%3Ac%20d%3Fe%3Df'.replace('%2F', '%2E')))).toEqual([]);
  });

  it('折叠类:转义写法也认另一种大小写(%48 与 %68、\\u0048 与 \\u0068 是同一个字母);区分大小写的类不认', () => {
    const word = 'hello-world9';
    const fold = one('endpoint_origin', word);
    expect(hasRule(runWhole(fold, buf('%48ello-%57orld9')), 'word:endpoint_origin:pct')).toBe(true);
    expect(
      hasRule(runWhole(fold, buf('\\u0048ello-\\u0057orld9')), 'word:endpoint_origin:json'),
    ).toBe(true);
    expect(hasRule(runWhole(fold, buf('%68ello-%77orld9')), 'word:endpoint_origin:pct')).toBe(true);
    // 对照:区分大小写的类里,大写字母的转义是另一个字符
    const exact = one('secret', word);
    expect(runWhole(exact, buf('%48ello-%57orld9'))).toEqual([]);
    expect(hasRule(runWhole(exact, buf('%68ello-%77orld9')), 'word:secret:pct')).toBe(true);
  });

  it('pct 没有组合爆炸:20 个保留字符的词编译状态保持线性', () => {
    const word = '/:?#[]@!$&()*+,;='.repeat(2);
    const v = one('secret', word);
    expect(v.counters().states).toBeLessThan(5000);
    const enc = Array.from(word, (c, i) =>
      i % 2 === 0 ? c : '%' + c.charCodeAt(0).toString(16),
    ).join('');
    expect(hasRule(runWhole(v, buf(enc)), 'word:secret:pct')).toBe(true);
  });

  it('base64 / base64url 三种对齐:前后各 0-2 个任意字节都命中;url 写法用 - _', () => {
    const word = '>>>??>>>abc??>>>'; // std 含 + /,url 含 - _
    const v = one('secret', word);
    let sawStd = false;
    let sawUrl = false;
    for (const pre of [0, 1, 2]) {
      for (const post of [0, 1, 2]) {
        const raw = Buffer.concat([
          Buffer.alloc(pre, 0xff),
          Buffer.from(word),
          Buffer.alloc(post, 0xfe),
        ]);
        const std = raw.toString('base64');
        const url = raw.toString('base64url');
        sawStd ||= /[+/]/.test(std);
        sawUrl ||= /[-_]/.test(url);
        expect(hasRule(runWhole(v, buf(std)), 'word:secret:b64'), `std ${pre}/${post}`).toBe(true);
        expect(hasRule(runWhole(v, buf(url)), 'word:secret:b64url'), `url ${pre}/${post}`).toBe(
          true,
        );
      }
    }
    // 对照:这组输入确实产生过 + / 与 - _(否则本用例没有覆盖两种字母表的差异)
    expect(sawStd).toBe(true);
    expect(sawUrl).toBe(true);
  });

  it('内核 < 8 字符不生成并计数:短词的 b64 / b64url 六份全部跳过,长词零跳过', () => {
    const short = one('secret', 'wxyz'); // 4 字节:三种对齐的内核都 < 8
    expect(short.counters().variants_skipped).toBe(6);
    const long = one('secret', WORD);
    expect(long.counters().variants_skipped).toBe(0);
    // 中间值:按独立公式算(len 字节 + k 个前置字节 -> floor(8(k+n)/6) - ceil(8k/6))
    const n = 6;
    const kernel = (k: number): number => Math.floor((8 * (k + n)) / 6) - Math.ceil((8 * k) / 6);
    const expected = 2 * [0, 1, 2].filter((k) => kernel(k) < 8).length;
    expect(one('secret', 'abcdef').counters().variants_skipped).toBe(expected);
    expect(expected).toBe(4);
    // 跳过的变体确实不报:短词的 base64 片段不命中 b64(raw 仍命中)
    const enc = Buffer.from('wxyz').toString('base64');
    expect(runWhole(short, buf(enc))).toEqual([]);
  });

  it('hex:大小写与逐位混合均认', () => {
    const v = one('secret', WORD);
    const h = Buffer.from(WORD).toString('hex');
    const mixed = Array.from(h, (c, i) => (i % 2 === 0 ? c.toUpperCase() : c)).join('');
    for (const f of [h, h.toUpperCase(), mixed])
      expect(hasRule(runWhole(v, buf(f)), 'word:secret:hex')).toBe(true);
  });

  it('不命中:相邻差一字节、被截断', () => {
    const v = one('secret', WORD);
    expect(runWhole(v, buf(WORD.slice(0, -1) + '!'))).toEqual([]);
    expect(runWhole(v, buf(WORD.slice(1)))).toEqual([]);
  });

  it('非法 UTF-8 / 任意字节包围的命中仍被报(不先解码)', () => {
    const v = one('secret', WORD);
    const hits = runWhole(
      v,
      Buffer.concat([
        Buffer.from([0xff, 0xfe, 0xc0, 0x80]),
        Buffer.from(WORD),
        Buffer.from([0xf8]),
      ]),
    );
    expect(hasRule(hits, 'word:secret:raw')).toBe(true);
  });
});

describe('词匹配:上限与不可序列化', () => {
  it('编译状态超上限 -> limit(失败,不截断)', () => {
    const e = caught(
      () =>
        new CompiledWords([{ cls: 'secret', text: WORD }], {
          ...DEFAULT_WORD_LIMITS,
          compiledStates: 40,
        }),
    );
    expect(failShape(e)).toEqual(failOf('limit'));
  });
  it('词表 / 匹配器的 JSON 与 inspect 只给占位,不含任何词', () => {
    const v = one('secret', WORD);
    const dump = [
      JSON.stringify(v),
      inspect(v, { showHidden: true, depth: 8 }),
      String(v),
      JSON.stringify(v.matcher()),
      inspect(v.matcher(), { showHidden: true, depth: 8 }),
    ].join('|');
    expect(dump).not.toContain(WORD);
    expect(dump).toContain('[LeakVocabulary]');
    expect(dump).toContain('[LeakMatcher]');
  });
  it('dispose 后再用即抛(internal);counters 同样', () => {
    const v = one('secret', WORD);
    v.dispose();
    expect(failShape(caught(() => v.matcher()))).toEqual(failOf('internal'));
    expect(failShape(caught(() => v.counters()))).toEqual(failOf('internal'));
  });
  it('多词一次扫描:300 个词共享一个自动机,各自可命中', () => {
    const words = Array.from({ length: 300 }, (_, i) => ({
      cls: 'sample' as const,
      text: `wd${i}-${synth('many' + i, 8)}`,
    }));
    const v = vocabOf(words);
    const target = words[217] as { text: string };
    const hits = runWhole(
      v,
      buf('zz', target.text, 'zz', (words[3] as { text: string }).text.toUpperCase()),
    );
    // 两处各自按偏移断言:同一处会以多个规则 id 报出,只数条数分不清漏了哪个词
    const firstEnd = 2 + buf(target.text).length - 1;
    const secondEnd = firstEnd + 2 + buf((words[3] as { text: string }).text).length;
    expect(hits).toContain(`word:sample:raw@${firstEnd}`);
    expect(hits).toContain(`word:sample:raw@${secondEnd}`);
    expect(runWhole(v, buf('nothing here'))).toEqual([]);
  });
});

const wordArb = fc
  .array(
    fc.oneof(
      { weight: 6, arbitrary: fc.constantFrom(...'abcXYZ019-_.'.split('')) },
      { weight: 2, arbitrary: fc.constantFrom(...'/:?#"\\ +=&'.split('')) },
      { weight: 1, arbitrary: fc.constantFrom('é', '中', '\u{1f600}', 'ß') },
    ),
    { minLength: 8, maxLength: 14 },
  )
  .map((cs) => cs.join(''));
const junkArb = fc.uint8Array({ minLength: 0, maxLength: 40 });
/** 域名词源折叠为小写:b64 / hex 只对小写原形(独立写的 ASCII 折叠)。 */
const baseOf = (cls: WordClass, w: string): string =>
  cls === 'endpoint_host'
    ? w.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32))
    : w;
const classArb = fc.constantFrom<WordClass>('secret', 'sample', 'endpoint_host', 'endpoint_origin');

describe('词匹配:属性', () => {
  it('任意切块方式结果相同(含逐字节、随机块、空块混入)', () => {
    const r = fc.check(
      fc.property(
        wordArb,
        classArb,
        fc.constantFrom(...VARIANTS),
        fc.integer({ min: 1, max: 1 << 30 }),
        junkArb,
        junkArb,
        fc.array(fc.integer({ min: 1, max: 17 }), { minLength: 1, maxLength: 8 }),
        (word, cls, variant, seed, pre, post, sizes) => {
          const v = one(cls, word);
          const data = Buffer.concat([
            Buffer.from(pre),
            plant(baseOf(cls, word), variant, rndOf(seed), cls !== 'secret'),
            Buffer.from(post),
          ]);
          const whole = runWhole(v, data);
          const bytewise = runStream(v, chunked(data, [1]));
          const rand = runStream(v, [new Uint8Array(0), ...chunked(data, sizes)]);
          return (
            JSON.stringify(whole) === JSON.stringify(bytewise) &&
            JSON.stringify(whole) === JSON.stringify(rand)
          );
        },
      ),
      { numRuns: 120 },
    );
    expect(r.failed, JSON.stringify(r.counterexample)).toBe(false);
  });

  it('任意字节串里植入任一支持的变体必被报出(独立变体生成器)', () => {
    const r = fc.check(
      fc.property(
        wordArb,
        classArb,
        fc.constantFrom(...VARIANTS),
        fc.integer({ min: 1, max: 1 << 30 }),
        junkArb,
        junkArb,
        (word, cls, variant, seed, pre, post) => {
          const v = one(cls, word);
          const planted = plant(baseOf(cls, word), variant, rndOf(seed), cls !== 'secret');
          const data = Buffer.concat([Buffer.from(pre), planted, Buffer.from(post)]);
          const hits = runWhole(v, data);
          const want: VariantName = variant;
          return hits.some((h) => h.startsWith(`word:${cls}:${want}@`));
        },
      ),
      { numRuns: 300 },
    );
    expect(r.failed, JSON.stringify(r.counterexample)).toBe(false);
  });

  it('植入对照:同样的字节串里没有植入时不命中(属性不是恒真)', () => {
    const r = fc.check(
      fc.property(wordArb, fc.uint8Array({ minLength: 0, maxLength: 60 }), (word, junk) => {
        const v = one('secret', word);
        const data = Buffer.from(junk);
        // 随机字节里恰好含该词任一编码的概率可忽略;若含则本例不计
        const hits = runWhole(v, data);
        return hits.length === 0 || Buffer.from(data).includes(Buffer.from(word));
      }),
      { numRuns: 100 },
    );
    expect(r.failed, JSON.stringify(r.counterexample)).toBe(false);
  });
});
