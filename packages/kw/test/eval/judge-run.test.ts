import { describe, expect, it } from 'vitest';
import { buildQualityReport, judgePairs } from '../../src/eval/judge-run.js';
import type { ReportMeta } from '../../src/eval/judge-run.js';
import { parseFreeze, parsePairs, pairRejected } from '../../src/eval/judge-pairs.js';
import type { JudgePair } from '../../src/eval/judge-pairs.js';
import { scorePairs, verifyQualityReport } from '../../src/eval/judge-quality.js';
import { JUDGE_PROMPT_VERSION, JUDGE_SYSTEM } from '../../src/model/judge.js';
import type { JudgeRequest, JudgeResult, SupportJudge } from '../../src/ports/types.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { readExamples } from '../helpers/cli-env.js';

/** S2.5c:判定对集的打分与报告构造(纯函数 + 端口;不碰网络 / 适配器 / 预算)。 */
const ex = readExamples();
const get = (n: string): Uint8Array => ex.get(`judge-quality/${n}`) as Uint8Array;
const freeze = parseFreeze(get('FREEZE.json'));
const pairs = parsePairs(get('pairs.json'), freeze.pairs_sha256);
const counts = {
  n_unsupported: pairs.filter((p) => p.label === 'unsupported').length,
  n_supported: pairs.filter((p) => p.label === 'supported').length,
};
const meta: ReportMeta = {
  adapter: 'gateway',
  model: 'm-v',
  endpoint_kind: 'remote',
  endpoint_origin_sha256: 'a'.repeat(64),
  prompt_version: JUDGE_PROMPT_VERSION,
  wire_version: 'w-1',
  tokens_charged: 1234,
  run_at: '2026-06-01T08:00:00.000Z',
};
const keyOf = (r: { chunk_text: string; quote: string; fields: unknown }): string =>
  canonicalJson([r.chunk_text, r.quote, r.fields]);
const byKey = new Map(pairs.map((p) => [keyOf(p), p]));
const pairOf = (r: JudgeRequest): JudgePair => byKey.get(keyOf(r)) as JudgePair;
const oracle: SupportJudge = {
  judge: (r: JudgeRequest): Promise<JudgeResult> =>
    Promise.resolve({ kind: 'ok', verdicts: pairOf(r).expected }),
};
const constant = (kind: 'supported' | 'unsupported'): SupportJudge => ({
  judge: (r) =>
    Promise.resolve({
      kind: 'ok',
      verdicts: Object.fromEntries(Object.keys(r.fields).map((k) => [k, kind])),
    }),
});
const failing = (cause: 'protocol_error' | 'retryable' | 'policy_refusal'): SupportJudge => ({
  judge: () => Promise.resolve({ kind: 'failed', cause }),
});
const report = async (j: SupportJudge, m: ReportMeta = meta) => {
  const { rejected } = await judgePairs(pairs, j);
  return buildQualityReport(pairs, rejected, freeze, m);
};

describe('judgePairs / buildQualityReport', () => {
  it('oracle:召回 1、误拒 0 -> 报告 PASS,且 verifyQualityReport 通过(远端来源)', async () => {
    const r = await report(oracle);
    expect(r).toMatchObject({
      missed: 0,
      false_rejected: 0,
      recall: 1,
      false_reject: 0,
      verdict: 'PASS',
    });
    expect(verifyQualityReport(r, freeze, counts)).toEqual({ ok: true });
  });
  it('报告恰好 17 个键,值来自 meta / 冻结(不手写)', async () => {
    const r = await report(oracle);
    expect(Object.keys(r).sort()).toEqual(
      [
        'adapter',
        'model',
        'endpoint_kind',
        'endpoint_origin_sha256',
        'prompt_version',
        'wire_version',
        'pairs_sha256',
        'n_unsupported',
        'n_supported',
        'missed',
        'false_rejected',
        'recall',
        'false_reject',
        'thresholds',
        'tokens_charged',
        'run_at',
        'verdict',
      ].sort(),
    );
    expect(r.pairs_sha256).toBe(freeze.pairs_sha256);
    expect(r.thresholds).toEqual(freeze.thresholds);
    expect(r).toMatchObject({ ...counts, ...meta });
  });
  it('永远判支持:召回 0 -> FAIL;永远判不支持:误拒 1 -> FAIL(报告 verdict 只按阈值,与 verify 同口径)', async () => {
    const a = await report(constant('supported'));
    expect(a).toMatchObject({ missed: counts.n_unsupported, recall: 0, verdict: 'FAIL' });
    const b = await report(constant('unsupported'));
    expect(b).toMatchObject({
      false_rejected: counts.n_supported,
      false_reject: 1,
      verdict: 'FAIL',
    });
    for (const r of [a, b]) {
      const v = verifyQualityReport(r, freeze, counts);
      expect(v.ok).toBe(false);
      expect(v.ok === false && v.reasons).not.toContain('verdict_mismatch');
    }
  });
  it.each(['protocol_error', 'retryable', 'policy_refusal'] as const)(
    '失败 != 被拒:判定器全部 %s -> 一对都不记入 rejected;unsupported 全记漏、supported 全记误拒(fail-closed)',
    async (cause) => {
      const { rejected, failed } = await judgePairs(pairs, failing(cause));
      expect(rejected.size).toBe(0);
      expect(failed).toBe(pairs.length);
      const r = buildQualityReport(pairs, rejected, freeze, meta);
      expect(r).toMatchObject({
        missed: counts.n_unsupported,
        false_rejected: counts.n_supported,
        verdict: 'FAIL',
      });
    },
  );
  it('判定器抛错也只算该对失败(不崩整批、不记被拒)', async () => {
    const j: SupportJudge = {
      judge: () => {
        throw new Error('boom');
      },
    };
    const { rejected, failed } = await judgePairs(pairs, j);
    expect(rejected.size).toBe(0);
    expect(failed).toBe(pairs.length);
  });
  it('partial 视同不支持:oracle 把一个 supported 对的字段改 partial -> 该对被拒(误拒 +1)', async () => {
    const sup = pairs.find((p) => p.label === 'supported') as JudgePair;
    const j: SupportJudge = {
      judge: async (r) => {
        const base = await oracle.judge(r);
        if (pairOf(r) !== sup || base.kind !== 'ok') return base;
        const first = Object.keys(r.fields)[0] as keyof typeof base.verdicts;
        return { kind: 'ok', verdicts: { ...base.verdicts, [first]: 'partial' } };
      },
    };
    const { rejected } = await judgePairs(pairs, j);
    expect(rejected.get(sup.id)).toBe(true);
    expect(buildQualityReport(pairs, rejected, freeze, meta).false_rejected).toBe(1);
  });
  it('逐对判定与 pairRejected / scorePairs 同口径(报告的 missed 等于独立重算)', async () => {
    const { rejected } = await judgePairs(pairs, oracle);
    const again = new Map(pairs.map((p) => [p.id, pairRejected(p.fields, p.expected)]));
    expect(rejected).toEqual(again);
    const s = scorePairs(pairs, rejected);
    expect(s).toEqual({ missed: 0, false_rejected: 0 });
  });
  it('回环来源:报告照常生成但 verifyQualityReport 判 FAIL(回放桩来源不算放行线 4)', async () => {
    const r = await report(oracle, { ...meta, endpoint_kind: 'loopback' });
    expect(r.verdict).toBe('PASS');
    const v = verifyQualityReport(r, freeze, counts);
    expect(v.ok === false && v.reasons).toContain('endpoint_kind_not_remote');
  });
});

describe('判定提示词版本(单一来源 + 文本钉死)', () => {
  it('JUDGE_SYSTEM 以版本号开头;FREEZE 记录的是冻结时在用的版本', () => {
    expect(JUDGE_SYSTEM.startsWith(`${JUDGE_PROMPT_VERSION}.`)).toBe(true);
    expect(freeze.judge_prompt_version).toBe('kw verify v1');
  });
  it('M-JUDGE-PROMPT-PIN:提示词文本变了而版本号没变 -> 红(改提示词必须同时起新版本并更新本钉)', () => {
    const PINS: Record<string, string> = {
      'kw verify v1': '3048a59c327dea056e93b228a3800cc0aaeb8552ea16a512c3c2dceee28cfed8',
    };
    expect(PINS[JUDGE_PROMPT_VERSION]).toBe(sha256Hex(JUDGE_SYSTEM));
  });
  it('提示词不含对集的任何文本(防泄漏:测试集块文本 / 引文都不出现在提示词里)', () => {
    for (const p of pairs) {
      expect(JUDGE_SYSTEM.includes(p.chunk_text)).toBe(false);
      expect(JUDGE_SYSTEM.includes(p.quote)).toBe(false);
    }
  });
});
