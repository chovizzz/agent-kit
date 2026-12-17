import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  createRuleSet,
  LEAK_RULE_IDS,
  LEAK_RULE_TABLE,
  type LeakRuleTable,
} from '../../src/leakscan/rules.js';
import { LEAK_RULES_VERSION } from '../../src/leakscan/types.js';
import { createScanner } from '../../src/scan/scanner.js';
import { chunked, runStream, runWhole, vocabOf } from './env.js';
import { rndOf } from './gen.js';
import { caught, failOf, failShape } from './util.js';

/** 源码里不出现任何完整的前缀 / 头形态(A10):由字符码拼出。 */
const C = (...codes: number[]): string => String.fromCharCode(...codes);
const GH = C(103, 104); // gh
const SLACK = C(120, 111, 120); // xox
const SK = C(115, 107, 45); // sk-
const AKIA = C(65, 75, 73, 65);
const ASIA = C(65, 83, 73, 65);
const AIZA = C(65, 73, 122, 97);
const AUTHW = C(65, 117, 116, 104, 111, 114, 105, 122, 97, 116, 105, 111, 110);
const BEARER = C(66, 101, 97, 114, 101, 114);
const BASIC = C(66, 97, 115, 105, 99);
const TOKEN = C(84, 111, 107, 101, 110);
const DASH5 = '-----';
const PKLABEL = C(80, 82, 73, 86, 65, 84, 69, 32, 75, 69, 89);
const pem = (label: string): string => `${DASH5}${C(66, 69, 71, 73, 78)} ${label}${DASH5}`;

const A_NUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const A_UPPER_NUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const A_URL = A_NUM + '_-';
const body = (set: string, n: number): string =>
  Array.from({ length: n }, (_, i) => set[(i * 7 + 3) % set.length]).join('');

const vocab = vocabOf([]);
const run = (s: string | Buffer, sizes?: readonly number[]): string[] => {
  const b = typeof s === 'string' ? Buffer.from(s, 'utf8') : s;
  return sizes === undefined ? runWhole(vocab, b, true) : runStream(vocab, chunked(b, sizes), true);
};
const ruleSet = (h: string[]): string[] =>
  [...new Set(h.map((x) => x.split('@')[0] as string))].sort();

describe('默认规则表运行时不可变', () => {
  it('改默认表任一规则的 make 或改 id 常量 -> 抛(已冻结);默认匹配器仍命中', () => {
    const sample = `${AKIA}${body(A_UPPER_NUM, 16)}.`;
    const before = run(sample);
    expect(before).toEqual(['rule:aws_key@19']); // 对照:未篡改时命中
    for (const r of LEAK_RULE_TABLE.rules) {
      expect(Object.isFrozen(r), r.id).toBe(true);
      expect(() => Object.assign(r, { make: () => ({ feed() {}, end() {} }) }), r.id).toThrow();
    }
    expect(Object.isFrozen(LEAK_RULE_IDS)).toBe(true);
    expect(() => (LEAK_RULE_IDS as unknown as string[]).pop()).toThrow();
    expect(run(sample)).toEqual(before);
  });
});

describe('流式规则:逐条(offset = 命中最后一个字节;边界按 ASCII 词字符)', () => {
  it('aws_key:AKIA|ASIA + 16 个大写字母数字 + 右边界;固定长', () => {
    for (const p of [AKIA, ASIA]) {
      const tok = p + body(A_UPPER_NUM, 16);
      expect(run(` ${tok} `)).toEqual([`rule:aws_key@${tok.length}`]); // 起点 1,末字节 = 1 + 20 - 1 + ... 见下
    }
  });
  it('aws_key:offset、EOF 边界、负例(15 位 / 17 位 / 左侧词字符 / 小写体)', () => {
    const tok = AKIA + body(A_UPPER_NUM, 16);
    expect(run(`x ${tok}`)).toEqual([`rule:aws_key@${2 + 19}`]);
    expect(run(`${tok}.`)).toEqual([`rule:aws_key@19`]);
    expect(run(AKIA + body(A_UPPER_NUM, 15))).toEqual([]);
    expect(run(tok + 'Z')).toEqual([]); // 右侧是词字符:旧规则同样不报
    expect(run('x' + tok)).toEqual([]);
    expect(run(AKIA + body(A_UPPER_NUM, 16).toLowerCase())).toEqual([]);
    expect(run('é' + tok)).toEqual([`rule:aws_key@${2 + 19}`]); // 非 ASCII 字节算非词字符
  });
  it('google_key:AIza + 35 位 + `\\b` 语义(末字符为 - 时右侧须是词字符)', () => {
    const tok = AIZA + body(A_URL, 35);
    expect(tok.endsWith('-')).toBe(false);
    expect(run(`${tok} `)).toEqual(['rule:google_key@38']);
    expect(run(tok)).toEqual(['rule:google_key@38']);
    expect(run(tok + 'a')).toEqual([]);
    const dashEnd = AIZA + body(A_URL, 34) + '-';
    expect(run(`${dashEnd} `)).toEqual([]); // 与旧规则同:`-` 后接空格不是 \b
    expect(run(`${dashEnd}a`)).toEqual(['rule:google_key@38']);
    expect(run(dashEnd)).toEqual([]);
  });
  it('gh_token:前缀 + 至少 36 位即报(不等右边界);右侧接 _ 也报(比旧规则宽)', () => {
    for (const k of 'pousr') {
      const head = `${GH}${k}_`;
      expect(run(` ${head}${body(A_NUM, 36)}`)).toEqual([`rule:gh_token@${1 + 4 + 36 - 1}`]);
    }
    const tok = `${GH}p_` + body(A_NUM, 40);
    expect(run(tok)).toEqual([`rule:gh_token@${4 + 36 - 1}`]); // 只报一次,在第 36 位
    expect(run(`${GH}p_` + body(A_NUM, 35))).toEqual([]);
    expect(run(`${GH}x_` + body(A_NUM, 40))).toEqual([]);
    expect(run('a' + `${GH}p_` + body(A_NUM, 40))).toEqual([]);
    // 旧规则要求结尾 \b:后接 _ 不满足,旧规则不报;新规则报
    const trailing = `${GH}p_${body(A_NUM, 36)}_x`;
    expect(createScanner(OLD).scan(trailing)).toEqual([]);
    expect(run(trailing)).toEqual([`rule:gh_token@${4 + 36 - 1}`]);
  });
  it('slack_token / api_key_sk:最小长度即报;类字符含 - / _', () => {
    expect(run(`${SLACK}b-` + body(A_NUM, 10))).toEqual(['rule:slack_token@14']);
    expect(run(`${SLACK}z-` + body(A_NUM, 10))).toEqual([]);
    expect(run(`${SLACK}b-` + body(A_NUM, 9))).toEqual([]);
    expect(run(`${SLACK}b-` + 'a-b-c-d-e-f')).toEqual(['rule:slack_token@14']);
    expect(run(SK + body(A_URL, 20))).toEqual(['rule:api_key_sk@22']);
    expect(run(SK + body(A_URL, 19))).toEqual([]);
    expect(run('a' + SK + body(A_URL, 20))).toEqual([]);
    expect(run(SK + 'a_b-c_d-e_f-g_h-i_j-k')).toEqual(['rule:api_key_sk@22']);
  });
  it('pem_block:出现起始标记行即报,不要求结尾;标签可带前缀词', () => {
    for (const label of [PKLABEL, `RSA ${PKLABEL}`, `OPENSSH ${PKLABEL}`, `EC 2 ${PKLABEL}`]) {
      const s = pem(label);
      expect(run(`x\n${s}\nAAAA`)).toEqual([`rule:pem_block@${2 + s.length - 1}`]);
    }
    expect(run(pem(C(80, 85, 66, 76, 73, 67, 32, 75, 69, 89)))).toEqual([]); // 公钥标签
    expect(run(`${DASH5}BEGIN ${PKLABEL}----`)).toEqual([]); // 只有 4 个结尾短横
    expect(run(`----BEGIN ${PKLABEL}${DASH5}`)).toEqual([]); // 只有 4 个起始短横
    expect(run(`${DASH5}BEGIN ${PKLABEL.toLowerCase()}${DASH5}`)).toEqual([]);
    expect(run('-' + pem(PKLABEL))).toEqual([`rule:pem_block@${pem(PKLABEL).length}`]); // 6 个短横:从第 2 个起算
  });
  it('auth_header:大小写不分;空白可跨很长一段;值至少一个非空白非引号字节', () => {
    const ok = [
      `${AUTHW}: ${BEARER} abc`,
      `${AUTHW.toLowerCase()}:\t${BASIC.toLowerCase()}   x`,
      `${AUTHW.toUpperCase()}:${TOKEN.toUpperCase()} é`,
      `${AUTHW}:${' '.repeat(300)}${BEARER}${' '.repeat(300)}v`,
    ];
    for (const s of ok) expect(ruleSet(run(s)), s.slice(0, 20)).toEqual(['rule:auth_header']);
    const bad = [
      `${AUTHW}: ${BEARER} `,
      `${AUTHW}: ${BEARER}abc`,
      `${AUTHW}: ${BEARER} "x`,
      `${AUTHW}: ${BEARER} 'x`,
      `${AUTHW}: ${BEARER}\nabc`,
      `x${AUTHW}: ${BEARER} abc`,
      `${AUTHW}: Basik abc`,
      `${AUTHW} ${BEARER} abc`,
    ];
    for (const s of bad) expect(run(s), s.slice(0, 24)).toEqual([]);
    expect(run(`${AUTHW}: ${BEARER} abc`)).toEqual([
      `rule:auth_header@${`${AUTHW}: ${BEARER} a`.length - 1}`,
    ]);
  });
});

const OLD = {
  builtin: true,
  entropy: { enabled: false, min_len: 24, bits_per_char: 4 },
  custom_terms: [],
  custom_regex: [],
};

type Kind = 'aws' | 'gh' | 'slack' | 'sk' | 'google' | 'pem' | 'auth';
const KINDS: readonly Kind[] = ['aws', 'gh', 'slack', 'sk', 'google', 'pem', 'auth'];
function tokenOf(kind: Kind, delta: number, seed: number): string {
  const r = rndOf(seed);
  const pickCh = (set: string): string => set[Math.floor(r() * set.length)] as string;
  const mk = (set: string, n: number): string =>
    Array.from({ length: Math.max(0, n) }, () => pickCh(set)).join('');
  switch (kind) {
    case 'aws':
      return (r() < 0.5 ? AKIA : ASIA) + mk(A_UPPER_NUM, 16 + delta);
    case 'gh':
      return `${GH}${pickCh('pousr')}_` + mk(A_NUM, 36 + delta);
    case 'slack':
      return `${SLACK}${pickCh('baprs')}-` + mk(A_NUM + '-', 10 + delta);
    case 'sk':
      return SK + mk(A_URL, 20 + delta);
    case 'google':
      return AIZA + mk(A_URL, 35 + delta);
    case 'pem':
      return (
        pem(pickCh('abc') === 'a' ? PKLABEL : `RSA ${PKLABEL}`) +
        (delta > 0 ? '\nxx\n' + pem(PKLABEL).replace('BEGIN', 'END') : '')
      );
    case 'auth': {
      const sch = [BEARER, BASIC, TOKEN][Math.floor(r() * 3)] as string;
      return `${AUTHW}:${' '.repeat(Math.max(0, 1 + delta))}${sch}${' '.repeat(Math.max(0, 1 + (delta > 0 ? 0 : 1)))}${mk(A_NUM, 3)}`;
    }
  }
}
const tokenArb = fc
  .tuple(
    fc.constantFrom(...KINDS),
    fc.integer({ min: -3, max: 4 }),
    fc.integer({ min: 1, max: 1 << 30 }),
  )
  .map(([k, d, s]) => tokenOf(k, d, s));
const sepArb = fc.constantFrom(' ', '\n', '"', ',', '=', 'é', '中', '_', '-', ':', '');
const textArb = fc
  .array(
    fc.oneof(
      { weight: 2, arbitrary: tokenArb },
      { weight: 2, arbitrary: fc.string({ maxLength: 12 }) },
    ),
    { minLength: 1, maxLength: 5 },
  )
  .chain((parts) =>
    fc
      .array(sepArb, { minLength: parts.length, maxLength: parts.length })
      .map((seps) => parts.map((p, i) => p + (seps[i] as string)).join('')),
  );

describe('流式规则:属性', () => {
  it('整段 / 单字节切块 / 随机切块的结果(规则 id + 字节偏移)相等', () => {
    const r = fc.check(
      fc.property(
        textArb,
        fc.array(fc.integer({ min: 1, max: 23 }), { minLength: 1, maxLength: 6 }),
        (text, sizes) => {
          const b = Buffer.from(text, 'utf8');
          const whole = run(b);
          return (
            JSON.stringify(whole) === JSON.stringify(run(b, [1])) &&
            JSON.stringify(whole) === JSON.stringify(run(b, sizes))
          );
        },
      ),
      { numRuns: 300 },
    );
    expect(r.failed, JSON.stringify(r.counterexample)).toBe(false);
  });

  it('合法 UTF-8 文本上:旧扫描器(关熵)每条命中的规则,新规则表同名规则也命中', () => {
    const old = createScanner(OLD);
    const r = fc.check(
      fc.property(textArb, (text) => {
        const have = new Set(ruleSet(run(text)));
        return old.scan(text).every((h) => have.has(`rule:${h.rule}`));
      }),
      { numRuns: 400 },
    );
    expect(r.failed, JSON.stringify(r.counterexample)).toBe(false);
  });

  it('对照:上面的属性不是恒真——生成的文本里确有旧规则命中,也有只有新规则命中的', () => {
    const old = createScanner(OLD);
    let oldHit = 0;
    let wider = 0;
    const r = fc.check(
      fc.property(textArb, (text) => {
        const o = old.scan(text).length;
        const n = run(text).length;
        if (o > 0) oldHit++;
        if (o === 0 && n > 0) wider++;
        return true;
      }),
      { numRuns: 400 },
    );
    expect(r.failed).toBe(false);
    expect(oldHit).toBeGreaterThan(20);
    expect(wider).toBeGreaterThan(5);
  });
});

describe('同一规则多次出现:每次命中都保留(含跨块),偏移精确', () => {
  const pemTok = pem(PKLABEL);
  const authPre = `${AUTHW}: ${BEARER} `;
  const table: Array<[string, string, number]> = [
    ['aws_key', AKIA + body(A_UPPER_NUM, 16), 19],
    ['gh_token', `${GH}p_` + body(A_NUM, 36), 4 + 36 - 1],
    ['slack_token', `${SLACK}b-` + body(A_NUM, 10), 5 + 10 - 1],
    ['api_key_sk', SK + body(A_URL, 20), 3 + 20 - 1],
    ['google_key', AIZA + body(A_URL, 35), 4 + 35 - 1],
    ['pem_block', pemTok, pemTok.length - 1],
    ['auth_header', `${authPre}abc`, authPre.length],
  ];
  it.each(table)('%s:两次出现在整段 / 单字节 / 第二次中间切开时偏移一致', (id, tok, h) => {
    const lead = 'lead ';
    const mid = ' --- mid ';
    const s1 = lead.length;
    const s2 = s1 + tok.length + mid.length;
    const text = `${lead}${tok}${mid}${tok} tail`;
    const want = [`rule:${id}@${s1 + h}`, `rule:${id}@${s2 + h}`].sort();
    for (const sizes of [undefined, [1], [7], [s2 + 5], [s1 + h]]) {
      const got = run(text, sizes).filter((x) => x.startsWith(`rule:${id}@`));
      expect(got, `${id} ${JSON.stringify(sizes)}`).toEqual(want);
    }
  });
});

describe('规则表载入核对', () => {
  const rules = LEAK_RULE_TABLE.rules;
  const bad = (t: Partial<LeakRuleTable>): LeakRuleTable => ({ ...LEAK_RULE_TABLE, ...t });
  it('版本与 id 集合等于常量 -> 载入;其余一律 rules_not_loaded', () => {
    expect(rules.map((r) => r.id).sort()).toEqual([...LEAK_RULE_IDS].sort());
    expect(LEAK_RULE_TABLE.version).toBe(LEAK_RULES_VERSION);
    expect(caught(() => createRuleSet())).toBeUndefined();
    const cases: Array<[string, LeakRuleTable]> = [
      ['少一条', bad({ rules: rules.slice(1) })],
      ['多一条', bad({ rules: [...rules, { id: 'extra', make: rules[0]!.make }] })],
      ['重复 id', bad({ rules: [...rules.slice(0, -1), rules[0]!] })],
      ['换 id', bad({ rules: [...rules.slice(1), { id: 'other', make: rules[0]!.make }] })],
      ['版本不符', bad({ version: LEAK_RULES_VERSION + 1 })],
      ['空表', bad({ rules: [] })],
    ];
    for (const [name, t] of cases)
      expect(failShape(caught(() => createRuleSet(t))), name).toEqual(failOf('rules_not_loaded'));
  });
  it('词表构造时同样核对(坏规则表进不了匹配器)', () => {
    expect(failShape(caught(() => vocabOf([], bad({ rules: rules.slice(1) }))))).toEqual(
      failOf('rules_not_loaded'),
    );
  });
});
