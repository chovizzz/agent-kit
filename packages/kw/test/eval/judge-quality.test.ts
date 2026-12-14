import { describe, expect, it } from 'vitest';
import { parseFreeze, parsePairs } from '../../src/eval/judge-pairs.js';
import type { JudgePair } from '../../src/eval/judge-pairs.js';
import { scorePairs, verifyQualityReport } from '../../src/eval/judge-quality.js';
import type { QualityReport } from '../../src/eval/judge-quality.js';
import { readExamples } from '../helpers/cli-env.js';

/** S2.5b:阈值判定 / 来源判定 / 重算(CONTRACT §16.6)。判 PASS 的报告才是放行线 4 的证据;fake / 回放桩来源一律 FAIL。 */
const ex = readExamples();
const bytes = (n: string): Uint8Array => ex.get(`judge-quality/${n}`) as Uint8Array;
const freeze = parseFreeze(bytes('FREEZE.json'));
const pairs = parsePairs(bytes('pairs.json'), freeze.pairs_sha256);
const counts = {
  n_unsupported: pairs.filter((p) => p.label === 'unsupported').length,
  n_supported: pairs.filter((p) => p.label === 'supported').length,
};
const HEX = 'a'.repeat(64);

function report(over: Partial<QualityReport> = {}, missed = 0, falseRejected = 0): QualityReport {
  const recall = (counts.n_unsupported - missed) / counts.n_unsupported;
  const fr = falseRejected / counts.n_supported;
  const pass =
    recall >= freeze.thresholds.unsupported_recall_min &&
    fr <= freeze.thresholds.supported_false_reject_max;
  return {
    adapter: 'gateway',
    model: 'm-judge',
    endpoint_kind: 'remote',
    endpoint_origin_sha256: HEX,
    prompt_version: 'kw verify v1',
    wire_version: 'w-1',
    pairs_sha256: freeze.pairs_sha256,
    n_unsupported: counts.n_unsupported,
    n_supported: counts.n_supported,
    missed,
    false_rejected: falseRejected,
    recall,
    false_reject: fr,
    thresholds: freeze.thresholds,
    tokens_charged: 12345,
    run_at: '2026-12-13T08:00:00Z',
    verdict: pass ? 'PASS' : 'FAIL',
    ...over,
  };
}
const verify = (r: unknown) => verifyQualityReport(r, freeze, counts);
const failsWith = (r: unknown, reason: string): void => {
  const v = verify(r);
  expect(v.ok, JSON.stringify(v)).toBe(false);
  if (!v.ok) expect(v.reasons.join('|')).toContain(reason);
};

describe('阈值边界(M-QG-THRESHOLD)', () => {
  it('漏 2 对 / 误拒 4 对:恰在线上 -> PASS(单独与同时)', () => {
    expect(verify(report({}, 2, 0)).ok).toBe(true);
    expect(verify(report({}, 0, 4)).ok).toBe(true);
    expect(verify(report({}, 2, 4)).ok).toBe(true);
  });
  it('漏 3 对 -> FAIL(召回 25/28 < 0.9)', () => {
    failsWith(report({ verdict: 'FAIL' }, 3, 0), 'recall');
  });
  it('误拒 5 对 -> FAIL(5/20 > 0.2)', () => {
    failsWith(report({ verdict: 'FAIL' }, 0, 5), 'false_reject');
  });
  it('报告自称 PASS 但重算不过线 -> FAIL(不信自报 verdict)', () => {
    failsWith(report({ verdict: 'PASS' }, 3, 0), 'recall');
    failsWith(report({ verdict: 'PASS' }, 0, 5), 'false_reject');
  });
  it('重算过线但报告自称 FAIL -> 也不放行(自报与重算必须一致)', () => {
    failsWith(report({ verdict: 'FAIL' }, 0, 0), 'verdict');
  });
});

describe('永远同一答案的判定器(对集有区分力)', () => {
  const rejectAll = new Map(pairs.map((p) => [p.id, true]));
  const rejectNone = new Map(pairs.map((p) => [p.id, false]));
  it('永远判支持:漏 28、召回 0 -> FAIL', () => {
    const s = scorePairs(pairs, rejectNone);
    expect(s).toMatchObject({ missed: 28, false_rejected: 0 });
    failsWith(report({ verdict: 'FAIL' }, s.missed, s.false_rejected), 'recall');
  });
  it('永远判不支持:误拒 20 -> FAIL', () => {
    const s = scorePairs(pairs, rejectAll);
    expect(s).toMatchObject({ missed: 0, false_rejected: 20 });
    failsWith(report({ verdict: 'FAIL' }, s.missed, s.false_rejected), 'false_reject');
  });
  it('完美判定器 -> 0 / 0 -> PASS', () => {
    const perfect = new Map(pairs.map((p) => [p.id, p.label === 'unsupported']));
    const s = scorePairs(pairs, perfect);
    expect(s).toEqual({ missed: 0, false_rejected: 0 });
    expect(verify(report({}, 0, 0)).ok).toBe(true);
  });
  it('某对判定失败(缺结果):不得算作「抓到」或「放行」——unsupported 记漏、supported 记误拒(fail-closed)', () => {
    const partial = new Map(pairs.map((p) => [p.id, p.label === 'unsupported']));
    const u = pairs.find((p) => p.label === 'unsupported') as JudgePair;
    const s = pairs.find((p) => p.label === 'supported') as JudgePair;
    partial.delete(u.id);
    partial.delete(s.id);
    expect(scorePairs(pairs, partial)).toEqual({ missed: 1, false_rejected: 1 });
  });
  it('结果里有对集之外的 id -> 抛错(不静默忽略)', () => {
    expect(() => scorePairs(pairs, new Map([['ghost', true]]))).toThrow();
  });
});

describe('来源判定(M-QG-FAKE-OK)', () => {
  it('对照:好报告 -> PASS', () => {
    expect(verify(report()).ok).toBe(true);
  });
  it('fake / claude-cli / 未知适配器 -> FAIL', () => {
    for (const adapter of ['fake', 'claude-cli', 'whatever'])
      failsWith(report({ adapter }), 'adapter');
  });
  it('回放桩 / 回环来源(endpoint_kind=loopback 或任何非 remote)-> FAIL', () => {
    failsWith(report({ endpoint_kind: 'loopback' }), 'endpoint_kind');
    failsWith({ ...report(), endpoint_kind: 'file' }, 'endpoint_kind');
  });
});

describe('冻结一致性(M-QG-FREEZE-HASH / 计数 / 阈值)', () => {
  it('pairs_sha256 与冻结不符 -> FAIL', () => {
    failsWith(report({ pairs_sha256: 'b'.repeat(64) }), 'pairs_sha256');
  });
  it('n_unsupported / n_supported 与对集计数不符(被改)-> FAIL', () => {
    failsWith(report({ n_unsupported: 20 }), 'n_unsupported');
    failsWith(report({ n_supported: 30 }), 'n_supported');
  });
  it('thresholds 与冻结值不符(放宽)-> FAIL', () => {
    failsWith(
      report({ thresholds: { unsupported_recall_min: 0.5, supported_false_reject_max: 0.9 } }),
      'thresholds',
    );
    // 只放宽一项也必须被拦下(两项各一例;精确原因,不靠另一项兜底)
    const only = (th: QualityReport['thresholds']): unknown => {
      const v = verify(report({ thresholds: th }));
      return v.ok ? 'ok' : v.reasons;
    };
    const t = freeze.thresholds;
    expect(only({ ...t, unsupported_recall_min: 0.5 })).toEqual(['thresholds_mismatch']);
    expect(only({ ...t, supported_false_reject_max: 0.9 })).toEqual(['thresholds_mismatch']);
  });
  it('missed / false_rejected 越界或非整数 -> FAIL', () => {
    failsWith(report({ missed: -1 }), 'missed');
    failsWith(report({ missed: 29 }), 'missed');
    failsWith(report({ missed: 1.5 }), 'missed');
    failsWith(report({ false_rejected: 21 }), 'false_rejected');
  });
});

describe('重算(M-QG-RECOMPUTE):不信自报比率', () => {
  it('自报 recall / false_reject 与由 missed / false_rejected 重算的不符 -> FAIL', () => {
    failsWith(report({ recall: 1 }, 3, 0), 'recall');
    failsWith(report({ false_reject: 0 }, 0, 5), 'false_reject');
    failsWith(report({ recall: 0.95 }, 0, 0), 'recall');
    // 计数在线内、只有自报比率被改:各自只得到自己的 mismatch(不被越线原因掩盖)
    const why = (r: unknown): unknown => {
      const v = verify(r);
      return v.ok ? 'ok' : v.reasons;
    };
    expect(why(report({ false_reject: 0.01 }, 0, 1))).toEqual(['false_reject_mismatch']);
    expect(why(report({ recall: 0.99 }, 1, 0))).toEqual(['recall_mismatch']);
  });
  it('自报比率 NaN / 字符串 -> FAIL', () => {
    failsWith({ ...report(), recall: Number.NaN }, 'recall');
    failsWith({ ...report(), false_reject: '0' }, 'false_reject');
  });
});

describe('形状(报告是文件输入)', () => {
  it('非对象 / 缺键 / 多余键 / 类型错 -> FAIL,不抛', () => {
    for (const bad of [null, 1, 'x', [], {}]) expect(verify(bad).ok).toBe(false);
    const noModel: Record<string, unknown> = { ...report() };
    delete noModel['model'];
    expect(verify(noModel).ok).toBe(false);
    expect(verify({ ...report(), extra: 1 }).ok).toBe(false);
    expect(verify({ ...report(), tokens_charged: -1 }).ok).toBe(false);
    expect(verify({ ...report(), endpoint_origin_sha256: 'x' }).ok).toBe(false);
    expect(verify({ ...report(), prompt_version: '' }).ok).toBe(false);
    expect(verify({ ...report(), run_at: 'yesterday' }).ok).toBe(false);
  });
  it('提示词版本与冻结登记不一致 -> FAIL(旧版本报告不得复用)', () => {
    failsWith(report({ prompt_version: 'kw verify v0' }), 'prompt_version_mismatch');
  });
  it.each([
    '2026-99-99T00:00:00Z',
    '2026-02-31T00:00:00Z',
    '2026-12-13T:Z',
    '2026-12-13T25:00:00Z',
    '2026-12-13T08:00:00',
  ])('非法 run_at %s -> FAIL', (t) => {
    failsWith(report({ run_at: t }), 'run_at_shape');
  });
});
