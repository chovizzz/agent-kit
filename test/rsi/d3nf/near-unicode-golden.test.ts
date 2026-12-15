/**
 * D3-nf(W0-50 占位):Unicode 口径的 golden 向量。冻结方式 = **跨运行时版本的逐值钉住**(契约 W0-50 第 4 条):
 * token 规则依赖运行时的 NFKC / `toLowerCase()` / `\p{L}\p{N}`,这三者随 Node 自带的 ICU / Unicode 版本变化;账里不可逆的是哈希,
 * 所以这里钉住「输入 → token 序列 → 带密钥哈希」整条链,任何一个 Node 版本在这些输入上与冻结时不一致都会红(失败信息带 `process.versions.unicode`)。
 * 输入只取 Unicode ≤ 9 里已赋值且类别稳定的码点(`\u` 转义书写,避免文件规范化 / 编辑器改写);边界码点在 CJK 分支里**与是否已赋值无关**(区间判断先于类别判断)。
 */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  NEAR_ALGO,
  nearHash8,
  nearShingles,
  nearSketch,
  nearTokens,
} from '../../../src/rsi/personal/fp/near-algo.js';
import { TEST_KEY } from '../d1a/d1a-fixture.js';

const ctx = (): string => `unicode ${process.versions.unicode} node ${process.version}`;

/** [名称, 输入, 期望 token 序列(手推,不经被测函数)] */
const TOKEN_GOLDEN: readonly (readonly [string, string, readonly string[]])[] = [
  ['NFKC 全角字母 / 数字 / 连字', 'Ａｂｃ ＤＥＦ １２３ ﬁle', ['abc', 'def', '123', 'file']],
  ['拉丁扩展(预组合)原样保留', 'Straße Ünïcödé', ['straße', 'ünïcödé']],
  ['希腊:词尾 Σ → ς(上下文小写规则)', 'ΟΔΟΣ ΑΘΗΝΑ', ['οδος', 'αθηνα']],
  ['西里尔', 'ПРИВЕТ мир', ['привет', 'мир']],
  ['阿拉伯-印度数字(Nd)与字母数字混合成词', '٣٤٥ x1y2', ['٣٤٥', 'x1y2']],
  [
    'CJK:汉字 / 平假名 / 片假名(含 U+30FC)每字一个 token',
    '漢字かなカー',
    ['漢', '字', 'か', 'な', 'カ', 'ー'],
  ],
  ['区间边界:U+4DBF 在区间内,U+4DC0(易经符号)是分隔符,U+4E00 在区间内', '䶿䷀一', ['䶿', '一']],
  ['区间上沿 U+9FFF 在区间内;U+A000 / U+A001(彝文音节)不在区间,按词', '鿿ꀀꀁ', ['鿿', 'ꀀꀁ']],
  ['区间下沿:U+3041(ぁ)在区间内;U+3105 / U+3106(注音符号)不在区间,按词', 'ぁㄅㄆ', ['ぁ', 'ㄅㄆ']],
  ['增补平面:U+20000 与 U+2A6DF 各一个 token', '\u{20000}\u{2A6DF}', ['\u{20000}', '\u{2A6DF}']],
  ['韩文(预组合音节,不在 CJK 区间)按词', '한국어 문장', ['한국어', '문장']],
  ['下划线 / 连字符 / 句点是分隔符', 'a_b-c.d', ['a', 'b', 'c', 'd']],
  ['组合记号:可预组合的并入(NFKC),不可预组合的成为分隔符', 'café abx́cd', ['café', 'abx', 'cd']],
  ['emoji 是分隔符', 'ok\u{1F600}go', ['ok', 'go']],
  ['NFKC 兼容分解:上标、方块单位、带圈括号', 'x² ㎏ ㈱', ['x2', 'kg', '株']],
  ['土耳其带点 İ:先 NFKC 再小写 → i + U+0307(后者是分隔符)', 'İstanbul', ['i', 'stanbul']],
  ['连字 ﬃ 与大写 ẞ', 'oﬃce STRAẞE', ['office', 'straße']],
  ['全角空格 / 逗号 / 句号', '　a，b。', ['a', 'b']],
];

describe('Unicode golden:token 序列', () => {
  it.each(TOKEN_GOLDEN.map((g) => [g[0], g[1], g[2]] as const))('%s', (_name, input, expected) => {
    expect(nearTokens(input), ctx()).toEqual(expected);
  });

  it('运行时提供 Unicode 版本号(失败信息用;冻结时记录于契约,不在此断言具体版本)', () => {
    expect(typeof process.versions.unicode).toBe('string');
    expect(process.versions.unicode?.length ?? 0).toBeGreaterThan(0);
  });
});

/** 带密钥哈希的 golden(密钥 = 测试密钥字节 1..32);**值由验证机实测回填**,不在本机推算 */
const SHINGLE_GOLDEN: readonly (readonly [string, string])[] = [
  ['abc\u001fdef\u001f123', '6ba09243'],
  ['def\u001f123\u001ffile', '630ca9d6'],
];
const SKETCH_INPUT = TOKEN_GOLDEN.map((g) => g[1]).join(' ');
const SKETCH_GOLDEN: readonly string[] = [
  '03bf0078',
  '0645d31c',
  '128041ea',
  '195e4385',
  '1ab38de7',
  '2472f3bb',
  '25f03da4',
  '26ce8fe3',
  '2b2de90e',
  '2dcb8e24',
  '3126b612',
  '34f35f59',
  '35050fa1',
  '3f64b05c',
  '59a44e54',
  '60ddb158',
  '630ca9d6',
  '6340b85f',
  '6ba09243',
  '6c266464',
  '89f1694f',
  '8f41c0ea',
  '90fb8fac',
  '92eaa47e',
  '953dbba3',
  '9a2a2f69',
  '9c7d50fe',
  '9f4ec373',
  'a869aaed',
  'aa6374b5',
  'b2342d1a',
  'b86bece6',
  'b8e0676d',
  'ce0fd372',
  'ce4b9455',
  'd25da8eb',
  'd2bd91a9',
  'd9acd8d5',
  'dab4b9af',
  'df97ab5c',
  'dfc436bb',
  'e094d25a',
  'e71fa52b',
  'f595b6ba',
];

describe('Unicode golden:shingle / 带密钥哈希 / 草图', () => {
  it('shingle 以 U+001F 连接;前两条 golden 输入的 shingle 与逐个 8 位哈希', () => {
    const sh = nearShingles('Ａｂｃ ＤＥＦ １２３ ﬁle');
    expect(sh).toEqual(['abc\u001fdef\u001f123', 'def\u001f123\u001ffile']);
    expect(
      sh.map((s) => [s, nearHash8(TEST_KEY, s)]),
      ctx(),
    ).toEqual(SHINGLE_GOLDEN);
  });

  it('全部 golden 输入拼成一段文本的草图逐项钉住(≤ 64 项,升序)', () => {
    const sk = nearSketch(TEST_KEY, SKETCH_INPUT);
    expect(sk.length).toBeGreaterThan(0);
    expect(sk, ctx()).toEqual(SKETCH_GOLDEN);
  });

  it('算法标识:哈希域串 = 版本串 ‖ 0x00(独立用 HMAC 重算逐值相等;换域串 → 哈希不同)', () => {
    expect(NEAR_ALGO.version).toBe('rsi-near-v1');
    const sh = 'a\u001fb\u001fc';
    const hmac = (domain: string): string =>
      createHmac('sha256', Buffer.from(TEST_KEY))
        .update(domain, 'utf8')
        .update(sh, 'utf8')
        .digest()
        .subarray(0, 4)
        .toString('hex');
    const base = nearHash8(TEST_KEY, sh);
    expect(base).toMatch(/^[0-9a-f]{8}$/);
    expect(base).toBe(hmac(`${NEAR_ALGO.version}\u0000`));
    expect(hmac('rsi-near-v2\u0000')).not.toBe(base);
    expect(nearHash8(TEST_KEY, 'a\u001fb\u001fd')).not.toBe(base);
  });
});
