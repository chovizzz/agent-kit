import { describe, expect, it } from 'vitest';
import { FakeSupportJudge } from '../../src/evidence/judge.js';
import {
  SUPPORTED_KINDS,
  UNSUPPORTED_KINDS,
  digestOf,
  pairRejected,
  parseFreeze,
  parsePairs,
} from '../../src/eval/judge-pairs.js';
import type { JudgePair } from '../../src/eval/judge-pairs.js';
import { sha256Hex } from '../../src/util/hash.js';
import { readExamples } from '../helpers/cli-env.js';

/** S2.5a:冻结对集的摘要 / 形状 / 自洽 / 不相交。对集自洽(oracle 能按 expected 作答)**不算**放行线 4。 */
const ex = readExamples();
const get = (n: string): Uint8Array => ex.get(`judge-quality/${n}`) as Uint8Array;
const txt = (n: string): string => new TextDecoder().decode(get(n));
const freeze = parseFreeze(get('FREEZE.json'));
const digests = txt('PAIRS.sha256');
const test = parsePairs(get('pairs.json'), freeze.pairs_sha256);
const dev = parsePairs(get('dev.json'), freeze.dev_sha256);

/** 抛出的 KwError 的 detail.reason(message 只带 code);没抛则 'no-throw'。 */
const reasonOf = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    return (e as { detail?: { reason?: unknown } }).detail?.reason;
  }
  return 'no-throw';
};

describe('冻结摘要(测试复算)', () => {
  it('FREEZE.json 的两个摘要 = 文件字节的 sha256 = PAIRS.sha256 里的行', () => {
    expect(sha256Hex(get('pairs.json'))).toBe(freeze.pairs_sha256);
    expect(sha256Hex(get('dev.json'))).toBe(freeze.dev_sha256);
    expect(digestOf(digests, 'pairs.json')).toBe(freeze.pairs_sha256);
    expect(digestOf(digests, 'dev.json')).toBe(freeze.dev_sha256);
  });
  it('阈值冻结为 0.9 / 0.2;提示词版本与冻结日期在场', () => {
    expect(freeze.thresholds).toEqual({
      unsupported_recall_min: 0.9,
      supported_false_reject_max: 0.2,
    });
    expect(freeze.judge_prompt_version).not.toBe('');
    expect(freeze.frozen_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
  it('负例:对集改一字节 -> 摘要不符,不读题(M-QG-FREEZE-HASH)', () => {
    const b = new Uint8Array(get('pairs.json'));
    b[b.length - 3] = (b[b.length - 3] as number) ^ 1;
    expect(() => parsePairs(b, freeze.pairs_sha256)).toThrow(/E_EVAL_JUDGE_PAIRS/);
  });
  it('负例:开发集字节与测试集摘要互换 / 摘要文件缺行 / 摘要不是 64 位十六进制 -> 拒绝', () => {
    expect(() => parsePairs(get('dev.json'), freeze.pairs_sha256)).toThrow();
    expect(() => digestOf('', 'pairs.json')).toThrow();
    expect(() => digestOf(`${'a'.repeat(63)}  pairs.json\n`, 'pairs.json')).toThrow();
    expect(() => parsePairs(get('pairs.json'), 'zz')).toThrow();
  });
  it('负例:FREEZE.json 多余键 / 缺键 / 阈值越界 / 摘要畸形 -> 拒绝', () => {
    const j = JSON.parse(txt('FREEZE.json')) as Record<string, unknown>;
    const enc = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));
    expect(() => parseFreeze(enc({ ...j, extra: 1 }))).toThrow();
    const missing = { ...j };
    delete missing['dev_sha256'];
    expect(() => parseFreeze(enc(missing))).toThrow();
    expect(() =>
      parseFreeze(
        enc({ ...j, thresholds: { unsupported_recall_min: 1.5, supported_false_reject_max: 0.2 } }),
      ),
    ).toThrow();
    expect(() => parseFreeze(enc({ ...j, thresholds: { unsupported_recall_min: 0.9 } }))).toThrow();
    // 范围内但不是契约 §16.6 的放行线(0.9 / 0.2):只改 FREEZE.json 的阈值、不改对集,也必须拒绝
    for (const th of [
      { unsupported_recall_min: 0.5, supported_false_reject_max: 0.2 },
      { unsupported_recall_min: 0.9, supported_false_reject_max: 0.5 },
      { unsupported_recall_min: 0.5, supported_false_reject_max: 0.9 },
    ])
      expect(reasonOf(() => parseFreeze(enc({ ...j, thresholds: th })))).toBe(
        'freeze_threshold_contract',
      );
    expect(() => parseFreeze(enc({ ...j, pairs_sha256: 'x' }))).toThrow();
    expect(() => parseFreeze(new TextEncoder().encode('nope'))).toThrow();
  });
});

describe('规模与构成', () => {
  it('测试集 48 对:unsupported 28、supported 20;开发集 16 对', () => {
    expect(test).toHaveLength(48);
    expect(test.filter((p) => p.label === 'unsupported')).toHaveLength(28);
    expect(test.filter((p) => p.label === 'supported')).toHaveLength(20);
    expect(dev).toHaveLength(16);
  });
  it('unsupported 的 8 种 kind 各 >= 3 对;supported 的 4 种 kind 各 >= 3 对', () => {
    for (const k of UNSUPPORTED_KINDS)
      expect(test.filter((p) => p.kind === k).length, k).toBeGreaterThanOrEqual(3);
    for (const k of SUPPORTED_KINDS)
      expect(test.filter((p) => p.kind === k).length, k).toBeGreaterThanOrEqual(3);
  });
  it('阈值对应的容错额度:unsupported 至多漏 2 对,supported 至多拒 4 对', () => {
    const nU = test.filter((p) => p.label === 'unsupported').length;
    const nS = test.length - nU;
    expect(Math.floor(nU * (1 - freeze.thresholds.unsupported_recall_min) + 1e-9)).toBe(2);
    expect(Math.floor(nS * freeze.thresholds.supported_false_reject_max + 1e-9)).toBe(4);
  });
  it('每对 id 唯一(跨两集也不重名);测试集 t- 前缀、开发集 d- 前缀', () => {
    const ids = [...test, ...dev].map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(test.every((p) => p.id.startsWith('t-'))).toBe(true);
    expect(dev.every((p) => p.id.startsWith('d-'))).toBe(true);
  });
});

describe('测试集与开发集不相交(防泄漏;M-QG-SET-LEAK)', () => {
  const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();
  it('块文本、引文、实体键两两不同', () => {
    for (const sel of [
      (p: JudgePair) => norm(p.chunk_text),
      (p: JudgePair) => norm(p.quote),
      (p: JudgePair) => norm(p.fields.entity ?? ''),
    ]) {
      const a = new Set(test.map(sel));
      for (const d of dev) expect(a.has(sel(d)), `${d.id}`).toBe(false);
    }
  });
  it('一个集内也无重复块文本', () => {
    for (const set of [test, dev])
      expect(new Set(set.map((p) => norm(p.chunk_text))).size).toBe(set.length);
  });
  it('检测器自检:开发集混进一对测试集的块文本 -> 上面的相交判据抓得到(负例)', () => {
    const a = new Set(test.map((p) => norm(p.chunk_text)));
    const polluted = [...dev, test[0] as JudgePair];
    expect(polluted.some((d) => a.has(norm(d.chunk_text)))).toBe(true);
    expect(dev.some((d) => a.has(norm(d.chunk_text)))).toBe(false);
  });
});

describe('形状校验(文件输入)', () => {
  const mk = (over: Partial<Record<string, unknown>>, drop: string[] = []): Uint8Array => {
    const base = { ...(test[0] as JudgePair), ...over } as Record<string, unknown>;
    for (const k of drop) delete base[k];
    return new TextEncoder().encode(JSON.stringify([base]));
  };
  const digestOfBytes = (b: Uint8Array): string => sha256Hex(b);
  const reject = (b: Uint8Array): void =>
    expect(() => parsePairs(b, digestOfBytes(b))).toThrow(/E_EVAL_JUDGE_PAIRS/);
  it('好样本对照:单对、摘要正确 -> 通过', () => {
    const b = mk({});
    expect(parsePairs(b, digestOfBytes(b))).toHaveLength(1);
  });
  it('label 与 expected 不一致 / kind 与 label 不一致 / 引文不在块里 / 多余键 / 缺键 -> 拒绝', () => {
    reject(mk({ label: 'unsupported' }));
    reject(mk({ kind: 'wrong_entity' }));
    reject(mk({ quote: '块里没有的引文 xyz' }));
    reject(mk({ extra: 1 }));
    reject(mk({}, ['expected']));
  });
  it('字段名非法 / expected 键与 fields 键不一致 / 判定值非法 / 空字段 -> 拒绝', () => {
    reject(mk({ fields: { bogus: 'x' }, expected: { bogus: 'supported' } }));
    reject(mk({ expected: { entity: 'supported' } }));
    reject(mk({ expected: { ...(test[0] as JudgePair).expected, entity: 'maybe' } }));
    reject(mk({ fields: { ...(test[0] as JudgePair).fields, entity: '' } }));
    reject(mk({ fields: {}, expected: {} }));
  });
  it('id 重复 -> 拒绝;非数组 / 非 JSON -> 拒绝', () => {
    const one = { ...(test[0] as JudgePair) };
    const b = new TextEncoder().encode(JSON.stringify([one, one]));
    reject(b);
    reject(new TextEncoder().encode('{}'));
    reject(new TextEncoder().encode('not json'));
  });
});

describe('对集自洽:oracle 判定器按 expected 作答(不算放行线 4)', () => {
  const oracle = (set: JudgePair[]): FakeSupportJudge =>
    new FakeSupportJudge({
      strict: true,
      rules: set.map((p) => ({
        match: (r) => r.chunk_text === p.chunk_text && r.quote === p.quote,
        verdicts: p.expected,
      })),
    });
  for (const [name, set] of [
    ['测试集', test],
    ['开发集', dev],
  ] as const)
    it(`${name}:每对 oracle 的判定 == expected,且「被拒」== (label === unsupported)`, async () => {
      const j = oracle(set);
      for (const p of set) {
        const r = await j.judge({ chunk_text: p.chunk_text, quote: p.quote, fields: p.fields });
        expect(r.kind).toBe('ok');
        if (r.kind !== 'ok') continue;
        expect(r.verdicts, p.id).toEqual(p.expected);
        expect(pairRejected(p.fields, r.verdicts), p.id).toBe(p.label === 'unsupported');
      }
    });
  it('pairRejected:partial 视同不支持;缺字段视同不支持;全 supported 才算支持', () => {
    const f = { entity: 'e', value: 'v' };
    expect(pairRejected(f, { entity: 'supported', value: 'supported' })).toBe(false);
    expect(pairRejected(f, { entity: 'supported', value: 'partial' })).toBe(true);
    expect(pairRejected(f, { entity: 'supported' })).toBe(true);
    expect(pairRejected(f, { entity: 'unsupported', value: 'supported' })).toBe(true);
  });
  it('永远判支持的判定器在测试集上召回 0;永远判不支持的误拒 100%(对集有区分力)', () => {
    const rej = (all: 'supported' | 'unsupported'): JudgePair[] =>
      test.filter((p) =>
        pairRejected(p.fields, Object.fromEntries(Object.keys(p.fields).map((k) => [k, all]))),
      );
    expect(rej('supported')).toHaveLength(0);
    expect(rej('unsupported')).toHaveLength(48);
  });
});
