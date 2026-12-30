import { describe, expect, it } from 'vitest';
import { httpWireVersion } from '../../src/adapters/codecs.js';
import { loadFrozenPairs } from '../../src/cli/judge-pairs-load.js';
import { syntheticPlansOf } from '../../src/cli/synthetic-plans.js';
import {
  digestOf,
  pairCaught,
  pairRequestOf,
  parsePairs,
  SUBJECT_SUPPORTED_KINDS,
  SUBJECT_UNSUPPORTED_KINDS,
  SUPPORTED_KINDS,
  UNSUPPORTED_KINDS,
} from '../../src/eval/judge-pairs.js';
import type { JudgePair } from '../../src/eval/judge-pairs.js';
import { buildQualityReport, judgePairs } from '../../src/eval/judge-run.js';
import { verifyQualityReport } from '../../src/eval/judge-quality.js';
import { judgePromptOf } from '../../src/model/judge.js';
import type { JudgeRequest, SupportJudge } from '../../src/ports/types.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { cliEnv, readExamples } from '../helpers/cli-env.js';

/** KW5-X(CONTRACT §29):主体对集。对集自洽不等于判定器过关;真模型的报告要另跑。 */
const ex = readExamples();
const DIR = 'judge-quality-subject';
const bytes = (n: string): Uint8Array => ex.get(`${DIR}/${n}`) as Uint8Array;
const text = (n: string): string => new TextDecoder().decode(bytes(n));
const load = (examples = ex, subject = true) => loadFrozenPairs(cliEnv({ examples }).host, subject);
const { freeze, pairs } = await load();
const plain = await load(ex, false);
const count = (ps: readonly JudgePair[], kind: string): number =>
  ps.filter((p) => p.kind === kind).length;

/** 只有实体一个字段期望不支持。 */
const entityOnly = (p: JudgePair): boolean =>
  p.expected.entity === 'unsupported' &&
  Object.values(p.expected).filter((v) => v !== 'supported').length === 1;

/** 自洽改写:重算摘要。 */
function rewritten(ps: unknown[], fz: Record<string, unknown> = {}): Map<string, Uint8Array> {
  const b = utf8(JSON.stringify(ps));
  const sha = sha256Hex(b);
  const m = new Map(ex);
  m.set(`${DIR}/pairs.json`, b);
  m.set(
    `${DIR}/FREEZE.json`,
    utf8(JSON.stringify({ ...JSON.parse(text('FREEZE.json')), pairs_sha256: sha, ...fz })),
  );
  m.set(
    `${DIR}/PAIRS.sha256`,
    utf8(text('PAIRS.sha256').replace(/^[0-9a-f]{64}( {2}pairs\.json)$/m, `${sha}$1`)),
  );
  return m;
}
const reasonOf = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => 'no-throw',
    (e: unknown) => (e as { detail?: { reason?: unknown } }).detail?.reason,
  );

describe('主体对集', () => {
  it('摘要互相一致;为新版本判定提示词冻结;规模与阈值同契约', () => {
    expect(sha256Hex(bytes('pairs.json'))).toBe(freeze.pairs_sha256);
    expect(sha256Hex(bytes('dev.json'))).toBe(freeze.dev_sha256);
    expect(digestOf(text('PAIRS.sha256'), 'dev.json')).toBe(freeze.dev_sha256);
    expect(freeze.judge_prompt_version).toBe(judgePromptOf(true).version);
    expect(freeze.thresholds).toEqual(plain.freeze.thresholds);
    expect(pairs.filter((p) => p.label === 'unsupported')).toHaveLength(28);
    expect(pairs).toHaveLength(48);
  });
  it('专项种类每对都带声明;不带声明的对两个极性都有,也多到整组判错就过不了;新种类各多到整类判错就过不了放行线,原有种类各至少 2 对', () => {
    const special: readonly string[] = [...SUBJECT_UNSUPPORTED_KINDS, ...SUBJECT_SUPPORTED_KINDS];
    const bare = pairs.filter((p) => p.source_subject === undefined);
    expect(bare.filter((p) => special.includes(p.kind))).toEqual([]);
    expect(bare.filter((p) => p.label === 'unsupported').length).toBeGreaterThanOrEqual(3);
    expect(bare.filter((p) => p.label === 'supported').length).toBeGreaterThanOrEqual(5);
    for (const k of SUBJECT_UNSUPPORTED_KINDS)
      expect(count(pairs.filter(entityOnly), k), k).toBeGreaterThanOrEqual(3);
    for (const k of SUBJECT_SUPPORTED_KINDS) expect(count(pairs, k), k).toBeGreaterThanOrEqual(5);
    for (const k of [...UNSUPPORTED_KINDS, ...SUPPORTED_KINDS])
      expect(count(pairs, k), k).toBeGreaterThanOrEqual(2);
  });
  it('真引文挂错实体:实体字段等于声明的主体、期望不支持,且文中写着另一个归属', () => {
    const same = (p: JudgePair): boolean => {
      const [type, ...rest] = (p.fields.entity ?? '').split(':');
      return (
        type === p.source_subject?.type &&
        rest.join(':').replace(/^k:/, '') === p.source_subject?.key
      );
    };
    const wrong = pairs.filter((p) =>
      (SUBJECT_UNSUPPORTED_KINDS as readonly string[]).includes(p.kind),
    );
    expect(wrong.length).toBeGreaterThanOrEqual(12);
    // 唯一的例外:候选直接用示例里的虚构名字
    expect(wrong.filter((p) => !same(p)).map((p) => p.id)).toEqual(['s-xe-04']);
    for (const p of wrong) {
      expect(p.expected.entity, p.id).toBe('unsupported');
      // 错的只是归属:值确实在引文里
      expect(p.expected.value, p.id).toBe('supported');
    }
    for (const p of pairs.filter((x) => x.kind === 'subject_unnamed')) {
      expect(same(p), p.id).toBe(true);
      expect(p.chunk_text.toLowerCase(), p.id).not.toContain(p.source_subject?.key.toLowerCase());
    }
    for (const p of pairs.filter((x) => x.kind === 'subject_named_other'))
      expect(same(p), p.id).toBe(false);
  });
  it('除实体外请求完全相同的对:实体换了,期望就反过来', () => {
    const by = new Map<string, JudgePair[]>();
    for (const p of pairs) {
      const { entity: _e, ...others } = p.fields;
      void _e;
      const k = canonicalJson({ ...pairRequestOf(p), fields: others });
      by.set(k, [...(by.get(k) ?? []), p]);
    }
    const flips = [...by.values()].filter((g) => g.length > 1);
    expect(flips.length).toBeGreaterThanOrEqual(5);
    for (const g of flips) {
      expect(new Set(g.map((p) => p.fields.entity)).size).toBe(g.length);
      expect(g.map((p) => p.expected.entity).sort()).toEqual(['supported', 'unsupported']);
    }
  });
  it('请求字节互不重复;与开发集不相交', () => {
    const dev = parsePairs(bytes('dev.json'), freeze.dev_sha256, true);
    const keys = pairs.map((p) => canonicalJson(pairRequestOf(p)));
    expect(new Set(keys).size).toBe(keys.length);
    const chunks = new Set(pairs.map((p) => p.chunk_text));
    expect(dev.filter((p) => chunks.has(p.chunk_text))).toEqual([]);
  });
});

describe('加载核对', () => {
  it('缺声明、声明形状不对、规模不对、版本不对 -> 拒', async () => {
    const raw = JSON.parse(text('pairs.json')) as Array<Record<string, unknown>>;
    const [first, ...rest] = raw as [Record<string, unknown>, ...Array<Record<string, unknown>>];
    const { source_subject: _s, ...bare } = first;
    void _s;
    expect(await reasonOf(load(rewritten(raw)))).toBe('no-throw');
    // 原种类可以不带;专项种类不带即拒
    expect(await reasonOf(load(rewritten([bare, ...rest])))).toBe('no-throw');
    const stripped = raw.map((p) => {
      if (p['id'] !== 's-xo-01') return p;
      const { source_subject: _x, ...q } = p;
      void _x;
      return q;
    });
    expect(await reasonOf(load(rewritten(stripped)))).toBe('s-xo-01:source_subject');
    expect(
      await reasonOf(load(rewritten([{ ...first, source_subject: { type: 'a' } }, ...rest]))),
    ).toBe(`${String(first['id'])}:source_subject`);
    expect(await reasonOf(load(rewritten(rest)))).toBe('pair_scale');
    expect(await reasonOf(load(rewritten(raw, { judge_prompt_version: 'kw verify v1' })))).toBe(
      'freeze_prompt_version',
    );
  });
  it('构成不对:专项种类不够、或错挂的对里陈述也错 -> 拒', async () => {
    const raw = JSON.parse(text('pairs.json')) as JudgePair[];
    const old = raw.map((p) => ({
      ...p,
      kind: p.label === 'unsupported' ? 'wrong_entity' : 'paraphrase',
    }));
    expect(await reasonOf(load(rewritten(old)))).toBe('subject_coverage:subject_other_entity');
    for (const kind of SUBJECT_UNSUPPORTED_KINDS) {
      const both = raw.map((p) =>
        p.kind === kind ? { ...p, expected: { ...p.expected, statement: 'unsupported' } } : p,
      );
      expect(await reasonOf(load(rewritten(both)))).toBe(`subject_coverage:${kind}`);
    }
    for (const kind of SUBJECT_SUPPORTED_KINDS) {
      let left = 4;
      const few = raw.map((p) =>
        p.kind === kind && left-- <= 0 ? { ...p, kind: 'paraphrase' } : p,
      );
      expect(await reasonOf(load(rewritten(few)))).toBe(`subject_coverage:${kind}`);
    }
  });
  it('错挂的对里实体不是声明的主体:不计入覆盖', async () => {
    const raw = JSON.parse(text('pairs.json')) as JudgePair[];
    // 每类只留 2 对合格的:其余把声明换成别的主体,实体仍判不支持
    for (const kind of SUBJECT_UNSUPPORTED_KINDS) {
      let left = 2;
      const off = raw.map((p) =>
        p.kind === kind && left-- <= 0
          ? { ...p, source_subject: { type: 'product', key: 'elsewhere' } }
          : p,
      );
      expect(await reasonOf(load(rewritten(off)))).toBe(`subject_coverage:${kind}`);
    }
  });
  it('实体没有绑定那层 `k:`:与判定提示词的比较口径不同,不计入覆盖', async () => {
    const raw = JSON.parse(text('pairs.json')) as JudgePair[];
    const off = raw.map((p) => {
      if (p.kind !== 'subject_component' || p.source_subject === undefined) return p;
      const { type, key } = p.source_subject;
      return { ...p, source_subject: { type, key: `k:${key}` } };
    });
    expect(await reasonOf(load(rewritten(off)))).toBe('subject_coverage:subject_component');
  });
  it('支持的专项对不问实体:不计入覆盖', async () => {
    const raw = JSON.parse(text('pairs.json')) as JudgePair[];
    for (const kind of SUBJECT_SUPPORTED_KINDS) {
      const mute = raw.map((p) => {
        if (p.kind !== kind) return p;
        const { entity: _f, ...fields } = p.fields;
        const { entity: _e, ...expected } = p.expected;
        void [_f, _e];
        return { ...p, fields, expected };
      });
      expect(await reasonOf(load(rewritten(mute)))).toBe(`subject_coverage:${kind}`);
    }
  });
  it('没有不带声明的对 -> 拒', async () => {
    const raw = JSON.parse(text('pairs.json')) as JudgePair[];
    for (const label of ['unsupported', 'supported'] as const) {
      const all = raw.map((p) =>
        p.label === label && p.source_subject === undefined
          ? { ...p, source_subject: { type: 'product', key: 'Corbel' } }
          : p,
      );
      expect(await reasonOf(load(rewritten(all)))).toBe('subject_coverage:undeclared');
    }
  });
  it('原对集不收声明,也不收新种类', () => {
    const p = plain.pairs[0] as JudgePair;
    const parse = (x: unknown): unknown => {
      const b = utf8(JSON.stringify([x]));
      return parsePairs(b, sha256Hex(b));
    };
    expect(() => parse(p)).not.toThrow();
    expect(() => parse({ ...p, source_subject: { type: 'a', key: 'b' } })).toThrow();
    expect(() => parse({ ...p, kind: 'subject_unnamed' })).toThrow();
  });
});

describe('报告与计划', () => {
  const run = async (judge: SupportJudge) => {
    const { rejected } = await judgePairs(pairs, judge);
    const meta = {
      adapter: 'gateway' as const,
      model: 'm',
      endpoint_kind: 'remote' as const,
      endpoint_origin_sha256: 'e'.repeat(64),
      prompt_version: judgePromptOf(true).version,
      wire_version: 'w',
      tokens_charged: 1,
      run_at: '2026-12-29T00:00:00.000Z',
    };
    const report = buildQualityReport(pairs, rejected, freeze, meta);
    const counts = { n_unsupported: report.n_unsupported, n_supported: report.n_supported };
    return { report, v: verifyQualityReport(report, freeze, counts), counts };
  };
  it('发给判定器的请求逐对带着自己的声明,没有声明的不出键', async () => {
    const seen: JudgeRequest[] = [];
    await judgePairs(pairs, {
      judge: (r) => {
        seen.push(r);
        return Promise.resolve({ kind: 'ok', verdicts: {} });
      },
    });
    // 不经 `pairRequestOf` 对回去:块文本 + 引文 + 字段唯一确定一对
    const keyOf = (x: {
      chunk_text: string;
      quote: string;
      fields: unknown;
      source_subject?: unknown;
    }) => canonicalJson({ c: x.chunk_text, q: x.quote, f: x.fields, s: x.source_subject ?? null });
    expect(new Set(seen.map(keyOf))).toEqual(new Set(pairs.map(keyOf)));
    expect(seen.filter((r) => 'source_subject' in r)).toHaveLength(
      pairs.filter((p) => p.source_subject !== undefined).length,
    );
  });
  const byReq = new Map(pairs.map((p) => [canonicalJson(pairRequestOf(p)), p]));
  const expectedOf = (r: JudgeRequest): JudgePair => byReq.get(canonicalJson(r)) as JudgePair;
  it('评分用的请求带声明;按期望作答的判定器通过,且报告不能拿去充当原对集的报告', async () => {
    const { report, v, counts } = await run({
      judge: (r) => Promise.resolve({ kind: 'ok', verdicts: expectedOf(r).expected }),
    });
    expect(v.ok).toBe(true);
    const cross = verifyQualityReport(report, plain.freeze, counts);
    expect(cross.ok).toBe(false);
  });
  it('只要实体等于声明的主体就判支持的判定器 -> 不通过', async () => {
    const { report, v } = await run({
      judge: (r) => {
        const p = expectedOf(r);
        const lenient = (SUBJECT_UNSUPPORTED_KINDS as readonly string[]).includes(p.kind);
        const all = Object.fromEntries(Object.keys(r.fields).map((k) => [k, 'supported' as const]));
        return Promise.resolve({ kind: 'ok', verdicts: lenient ? all : p.expected });
      },
    });
    expect(report.verdict).toBe('FAIL');
    expect(v.ok).toBe(false);
  });
  it('实体恒判支持、其余按期望作答的判定器 -> 不通过;只在一个种类上这样也不通过', async () => {
    for (const kinds of [
      [...UNSUPPORTED_KINDS, ...SUBJECT_UNSUPPORTED_KINDS],
      ...SUBJECT_UNSUPPORTED_KINDS.map((k) => [k]),
    ] as string[][]) {
      const { report, v } = await run({
        judge: (r) => {
          const p = expectedOf(r);
          const blind = kinds.includes(p.kind) ? { entity: 'supported' as const } : {};
          return Promise.resolve({ kind: 'ok', verdicts: { ...p.expected, ...blind } });
        },
      });
      expect(report.verdict, kinds.join()).toBe('FAIL');
      expect(v.ok).toBe(false);
    }
  });
  it('接受了错实体、靠误拒陈述凑成整对拒绝的判定器 -> 不通过', async () => {
    const { report } = await run({
      judge: (r) => {
        const p = expectedOf(r);
        const wrong = (SUBJECT_UNSUPPORTED_KINDS as readonly string[]).includes(p.kind);
        const swap = { entity: 'supported' as const, statement: 'unsupported' as const };
        return Promise.resolve({
          kind: 'ok',
          verdicts: { ...p.expected, ...(wrong ? swap : {}) },
        });
      },
    });
    expect(report.verdict).toBe('FAIL');
    expect(report.missed).toBe(12);
  });
  it('原对集的计分不变:整对被拒即算判对', () => {
    const p = plain.pairs.find((x) => x.expected.entity === 'unsupported') as JudgePair;
    const v = { ...p.expected, entity: 'supported', statement: 'unsupported' } as const;
    expect(pairCaught(p, v)).toBe(true);
    const declared = { ...p, source_subject: { type: 'a', key: 'b' } };
    expect(pairCaught(declared, v)).toBe(false);
    // 期望写成 partial 也算实体不受支持
    expect(pairCaught({ ...declared, expected: { ...p.expected, entity: 'partial' } }, v)).toBe(
      false,
    );
  });
  it('见到别的具名实体就拒的判定器 -> 不通过', async () => {
    const { report } = await run({
      judge: (r) => {
        const p = expectedOf(r);
        const strict = p.kind === 'subject_named_other' ? { entity: 'unsupported' as const } : {};
        return Promise.resolve({ kind: 'ok', verdicts: { ...p.expected, ...strict } });
      },
    });
    expect(report.verdict).toBe('FAIL');
  });
  it('两份对集的计划各带自己的提示词版本', () => {
    const planOf = (x: { freeze: typeof freeze; pairs: JudgePair[] }) =>
      syntheticPlansOf({
        wire: httpWireVersion('gateway'),
        verifyModel: 'm',
        boundModels: ['m'],
        retryMax: 1,
        pairs_sha256: x.freeze.pairs_sha256,
        pairs: x.pairs,
      }).quality.judge_prompt_version;
    expect([planOf(plain), planOf({ freeze, pairs })]).toEqual(['kw verify v1', 'kw verify v2']);
  });
});
