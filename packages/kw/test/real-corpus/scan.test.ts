import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import { realScanner, scanCorpus, scanLabeled } from '../../src/realcorpus/scan.js';
import { createScanner, DEFAULT_SCAN } from '../../src/scan/scanner.js';
import type { Scanner } from '../../src/scan/scanner.js';
import { utf8 } from '../../src/util/hash.js';

/** §19.2 G7:强制 block;路径(逐组件)与内容都扫;命中 / 失败都 fail-closed;报告不带命中内容。 */

const BLOCK = { ...DEFAULT_SCAN, on_hit: 'block' as const };
const gh = (): string => ['gh', 'p_'].join('') + 'b'.repeat(36);
const files = (m: Record<string, string>): Map<string, Uint8Array> =>
  new Map(Object.entries(m).map(([k, v]) => [k, utf8(v)]));
const run = (f: () => unknown): { code: string; detail: Record<string, unknown> } => {
  try {
    f();
  } catch (e) {
    const x = e as { code: string; detail: Record<string, unknown> };
    return { code: x.code, detail: x.detail };
  }
  return { code: 'NO_ERROR', detail: {} };
};

describe('扫描配置闸', () => {
  it('on_hit 必须 block;内置规则与熵检测不得关闭', () => {
    expect(run(() => realScanner({ ...BLOCK, on_hit: 'redact' })).detail['reason']).toBe(
      'scan_on_hit',
    );
    expect(run(() => realScanner({ ...BLOCK, builtin: false })).detail['reason']).toBe(
      'scan_config',
    );
    expect(
      run(() => realScanner({ ...BLOCK, entropy: { ...BLOCK.entropy, enabled: false } })).detail[
        'reason'
      ],
    ).toBe('scan_config');
    expect(run(() => realScanner(BLOCK)).code).toBe('NO_ERROR');
  });
});

describe('熵参数不得弱于默认值(scan_config)', () => {
  const withEntropy = (e: Partial<typeof DEFAULT_SCAN.entropy>): typeof BLOCK => ({
    ...BLOCK,
    entropy: { ...DEFAULT_SCAN.entropy, ...e },
  });
  it.each([
    ['bits_per_char: 8(超过字符表上限,恒不命中)', { bits_per_char: 8 }],
    ['bits_per_char 高于默认', { bits_per_char: 4.5 }],
    ['min_len 高于默认', { min_len: 25 }],
    ['两项同时放宽', { bits_per_char: 7, min_len: 1000 }],
    ['min_len 为 -1(非法数值)', { min_len: -1 }],
    ['min_len 非整数', { min_len: 1.5 }],
    ['bits_per_char 为 NaN', { bits_per_char: Number.NaN }],
    ['bits_per_char 为负', { bits_per_char: -1 }],
  ])('%s -> scan_config', (_n, e) => {
    const o = run(() => realScanner(withEntropy(e)));
    expect(o.code).toBe('E_REAL_CORPUS_GATE');
    expect(o.detail['reason']).toBe('scan_config');
    // scanCorpus 同样先过这道闸:恒不命中的熵配置不能放行高熵内容
    const rnd = ['aZ3kQ9xT7mP2', 'vL8nB5cR1wY6', 'hJ4dF0sG'].join('');
    const o2 = run(() => scanCorpus(withEntropy(e), files({ 'a.md': `t ${rnd}` })));
    expect(o2.detail['reason']).toBe('scan_config');
  });
  it('更严格(更小)的取值允许;默认值本身允许', () => {
    expect(run(() => realScanner(withEntropy({ bits_per_char: 3.5 }))).code).toBe('NO_ERROR');
    expect(run(() => realScanner(withEntropy({ min_len: 20 }))).code).toBe('NO_ERROR');
    expect(run(() => realScanner(withEntropy({}))).code).toBe('NO_ERROR');
  });
});

describe('自定义规则对完整相对路径生效', () => {
  it('自定义词跨 `/`(组件各自不含)-> 命中 custom_term', () => {
    const cfg = { ...BLOCK, custom_terms: ['rules/org'] };
    const o = run(() => scanCorpus(cfg, files({ 'rules/org/a.md': 'ok\n' })));
    expect(o.code).toBe('E_REAL_CORPUS_SCAN_HIT');
    expect(o.detail['rule']).toBe('custom_term');
    // 对照:路径没有该串 -> 不命中
    expect(run(() => scanCorpus(cfg, files({ 'rules/a.md': 'ok\n' }))).code).toBe('NO_ERROR');
  });
  it('自定义正则跨 `/` -> 命中 custom_regex', () => {
    const cfg = { ...BLOCK, custom_regex: ['org/qual'] };
    const o = run(() => scanCorpus(cfg, files({ 'rules/org/quality.md': 'ok\n' })));
    expect(o.code).toBe('E_REAL_CORPUS_SCAN_HIT');
    expect(o.detail['rule']).toBe('custom_regex');
  });
  it('整串路径不跑熵:真白名单里 39 字符的路径仍不误报', () => {
    const cfg = { ...BLOCK, custom_terms: ['zzz-never'] };
    const m: Record<string, string> = {};
    for (const p of KW5_WHITELIST_V1) m[p] = '普通正文\n';
    expect(run(() => scanCorpus(cfg, files(m))).code).toBe('NO_ERROR');
  });
});

describe('scanCorpus', () => {
  it('真白名单的 13 个路径本身不命中(逐组件扫);对照:整串扫描默认熵检测会误报其中一条', () => {
    const m: Record<string, string> = {};
    for (const p of KW5_WHITELIST_V1) m[p] = '普通正文\n';
    expect(run(() => scanCorpus(BLOCK, files(m))).code).toBe('NO_ERROR');
    // 这条对照钉住「为什么逐组件」:整串扫该路径,默认熵规则命中
    const whole = createScanner(BLOCK).scan('rules/org/quality-gates-on-changed-code.md');
    expect(whole.map((h) => h.rule)).toContain('high_entropy');
  });
  it('内容含凭据形态 -> E_REAL_CORPUS_SCAN_HIT;路径某组件含凭据形态 -> 同样命中;报告不含命中内容与路径', () => {
    const secret = gh();
    const a = run(() => scanCorpus(BLOCK, files({ 'a.md': `x ${secret} y` })));
    expect(a.code).toBe('E_REAL_CORPUS_SCAN_HIT');
    expect(a.detail['rule']).toBe('gh_token');
    expect(JSON.stringify(a.detail)).not.toContain(secret);
    expect(String(a.detail['label_sha256_16'])).toMatch(/^[0-9a-f]{16}$/);
    const b = run(() => scanCorpus(BLOCK, files({ [`docs/${secret}.md`]: 'ok' })));
    expect(b.code).toBe('E_REAL_CORPUS_SCAN_HIT');
    expect(JSON.stringify(b.detail)).not.toContain(secret);
  });
  it('高熵长串(内容)命中;低熵长串不命中', () => {
    const rnd = ['aZ3kQ9xT7mP2', 'vL8nB5cR1wY6', 'hJ4dF0sG'].join('');
    expect(run(() => scanCorpus(BLOCK, files({ 'a.md': `t ${rnd}` }))).code).toBe(
      'E_REAL_CORPUS_SCAN_HIT',
    );
    expect(run(() => scanCorpus(BLOCK, files({ 'a.md': `t ${'ab'.repeat(20)}` }))).code).toBe(
      'NO_ERROR',
    );
  });
  it('内容不是严格 UTF-8 -> content(不当作无命中)', () => {
    const m = new Map([['a.md', Uint8Array.from([0xff, 0xfe, 0x41])]]);
    expect(run(() => scanCorpus(BLOCK, m)).detail['reason']).toBe('content');
  });
  it('属性:任意位置插入凭据形态(内容)必命中', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), fc.string({ maxLength: 40 }), (pre, post) => {
        const text = `${pre.replace(/[A-Za-z0-9+/=_-]{24,}/g, '')} ${gh()} ${post}`;
        expect(run(() => scanCorpus(BLOCK, files({ 'a.md': text }))).code).toBe(
          'E_REAL_CORPUS_SCAN_HIT',
        );
      }),
      { numRuns: 60 },
    );
  });
});

describe('扫描器抛错 -> E_SCAN_FAILED(绝不当作无命中)', () => {
  it('scanLabeled 里扫描器抛错', () => {
    const boom: Scanner = {
      scan: () => {
        throw new Error('boom');
      },
    };
    expect(run(() => scanLabeled(boom, [{ label: 'x', text: 'y' }])).code).toBe('E_SCAN_FAILED');
  });
});
