import { describe, expect, it } from 'vitest';
import { buildRegistryOf, evalStartInputOf } from '../../src/cli/attempt-wire.js';
import {
  EVAL_THRESHOLDS,
  evalFailedOf,
  evalSettledOf,
  runEvalAttempt,
} from '../../src/cli/eval-attempt.js';
import type { EvalSettled } from '../../src/cli/eval-attempt.js';
import { judgeGatesV2 } from '../../src/eval/scoring-v2.js';
import { KwError } from '../../src/ports/errors.js';
import type { DenyLayer } from '../../src/ports/model.js';
import { parseResult } from '../../src/registry/records.js';
import { settled } from '../helpers/settled.js';
import { AT, CORPUS_LOCK, EVAL_LOCK, h40, h64, REG, world } from '../registry/env.js';

/** KW5 C7(CONTRACT §25):eval 的终态口径与登记(登记库用真实现,内存 fs)。 */
const gates = (bad?: string) =>
  EVAL_THRESHOLDS.map((name) => ({
    name,
    status: name === bad ? ('fail' as const) : ('pass' as const),
  }));
const base = {
  aborted: false,
  denied: [] as readonly DenyLayer[],
  verdict: { passed: true, gates: gates() },
  identity_proof: 'ok' as const,
};
const brief = (s: EvalSettled): string =>
  `${s.terminal}|${s.outcome.passed}|${s.outcome.identity_proof}|${
    Object.values(s.outcome.thresholds_passed).filter((v) => v).length
  }`;

describe('终态映射', () => {
  it('门槛名表与口径 v2 的产出逐项相同', () => {
    const score = { n: 0, counts: {}, cite_rate: null, v2: {} } as unknown;
    const got = judgeGatesV2({}, score as Parameters<typeof judgeGatesV2>[1], 1).gates;
    expect(got.map((g) => g.name)).toEqual([...EVAL_THRESHOLDS]);
  });
  it.each<[string, Partial<Parameters<typeof evalSettledOf>[0]>, string]>([
    ['全过', {}, 'completed|true|ok|8'],
    [
      '一个门槛不过',
      { verdict: { passed: false, gates: gates('answer_rate') } },
      'completed|false|ok|7',
    ],
    [
      '判分说过、门槛缺一项',
      { verdict: { passed: true, gates: gates().slice(1) } },
      'completed|false|ok|7',
    ],
    ['没有同模型证明', { identity_proof: 'absent' }, 'completed|false|absent|8'],
    ['被预算层拒过', { denied: ['daily'] }, 'budget_exhausted|false|ok|8'],
    ['账本忙', { denied: ['ledger'] }, 'failed|false|ok|8'],
    ['审批拒', { denied: ['approval'] }, 'failed|false|ok|8'],
    ['预算层与别的层都有', { denied: ['ledger', 'call'] }, 'budget_exhausted|false|ok|8'],
    ['出站扫描命中:按题计错,不改终态', { denied: ['outbound_scan'] }, 'completed|true|ok|8'],
    ['中止优先', { aborted: true, denied: ['daily'] }, 'aborted|false|ok|8'],
  ])('%s', (_n, over, want) => {
    expect(brief(evalSettledOf({ ...base, ...over }))).toBe(want);
  });
  it.each<[string, Parameters<typeof evalFailedOf>[0], string]>([
    ['抛错', { error: new Error('x'), aborted: false, denied: [] }, 'failed|false|absent|0'],
    [
      '同模型证明不成立',
      {
        error: new KwError('E_EVAL_ARMS', { reason: 'model', part: 'identity' }),
        aborted: false,
        denied: [],
      },
      'failed|false|failed|0',
    ],
    [
      '抛错且被预算层拒过',
      { error: new Error('x'), aborted: false, denied: ['build'] },
      'budget_exhausted|false|absent|0',
    ],
    [
      '抛错且已中止',
      { error: new Error('x'), aborted: true, denied: ['build'] },
      'aborted|false|absent|0',
    ],
  ])('运行%s', (_n, i, want) => {
    expect(brief(evalFailedOf(i))).toBe(want);
  });
});

describe('登记写回', () => {
  const start = evalStartInputOf({
    run_id: 'run-e',
    model: 'm-a',
    adapter: 'gateway',
    protocol: 'default',
    wire_version: 'wire-1',
    endpoint_origin_sha256: h64('origin'),
    answer_prompt_version: 'kw-answer-prompt:1',
    started_at: AT,
    quota_id: h64('quota'),
    plan_sha256: h64('plan'),
    confirmation_sha256: h64('confirm'),
    corpus_commit_sha: h40('commit'),
    corpus_lock_sha256: CORPUS_LOCK,
    eval_lock_sha256: EVAL_LOCK,
    release_sha256: h64('release'),
    tool_commit_sha: h40('tool'),
  });
  const go = async (o: { throws?: Error; charged?: 'fail' }): Promise<string> => {
    const fs = world();
    const registry = buildRegistryOf({
      fs,
      uid: fs.uid,
      root: REG,
      verifyRoot: () => Promise.resolve(),
    });
    const r = await settled(
      runEvalAttempt({
        registry,
        start,
        now: () => new Date(AT),
        warn: () => undefined,
        wire: () => ({
          run: () =>
            o.throws !== undefined
              ? Promise.reject(o.throws)
              : Promise.resolve({ settled: evalSettledOf(base) }),
          denied: () => [],
          charged: () =>
            o.charged === 'fail' ? Promise.reject(new Error('unreadable')) : Promise.resolve(7),
        }),
      }),
    );
    const res = parseResult(fs.bytes(`${REG}/run-e/result.json`), {
      kind: 'eval',
      run_id: 'run-e',
    });
    return `${r.ok}|${res.terminal}|${(res.outcome as { passed: boolean }).passed}|${res.tokens_charged}`;
  };
  it('完成 / 抛错 / 用量读不到', async () => {
    expect([
      await go({}),
      await go({ throws: new Error('x') }),
      // 用量读不到:不得记 completed;登记的用量按既有口径写 0(额度以账本为准)
      await go({ charged: 'fail' }),
    ]).toEqual(['true|completed|true|7', 'false|failed|false|7', 'true|failed|false|0']);
  });
});
