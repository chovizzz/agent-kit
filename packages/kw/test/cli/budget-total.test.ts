import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAnswerGate } from '../../src/budget/answer-gate.js';
import { createMemoryAnswerLedger } from '../../src/budget/answer-ledger.js';
import { createBudgetGate } from '../../src/budget/gate.js';
import { createMemoryLedger } from '../../src/budget/ledger.js';
import { realBuildId } from '../../src/budget/quota-id.js';
import { totalOf } from '../../src/cli/budget-total.js';
import type { QuotaWorst } from '../../src/cli/budget-total.js';
import { quotaIdentity } from '../../src/realcorpus/budget.js';
import { renderEstimateReport } from '../../src/realcorpus/estimate-report.js';
import { evalPlanOf, planDigest } from '../../src/realcorpus/run-plan.js';
import type { EvalPlanInput } from '../../src/realcorpus/run-plan.js';
import { IDENT } from '../helpers/answer-env.js';
import { BUDGET, ManualClock, ManualScheduler } from '../helpers/budget-env.js';
import { canonicalText, estimated, freezeWorld } from '../helpers/freeze-world.js';
import type { FreezeWorld } from '../helpers/freeze-world.js';
import { holds } from '../helpers/prop.js';
import { CONFIG_PATH, DATA_DIR, isWriteOp, LEDGER_FILE } from '../helpers/real-estimate-env.js';

/**
 * KW5 C8(CONTRACT §26 第 6 条):`kw budget-total`——两个额度身份的剩余最坏量相加,只读,不改限额判定。
 */
afterEach(() => vi.restoreAllMocks());

const BUILD_CAP = 50_000_000;
const EVAL_CAP = 900_000_000;
type W = {
  f: FreezeWorld;
  build: string;
  eval: string;
  grant: string;
  buildId: string;
  evalId: string;
};
async function world(): Promise<W> {
  const f = await freezeWorld();
  const p = await estimated(f);
  const grant = f.w.s.pins.owner_grant;
  const idOf = (plan_sha256: string): string => quotaIdentity({ plan_sha256, grant_sha256: grant });
  f.w.fsLog.length = 0;
  f.w.envLog.gets.length = 0;
  return { f, ...p, grant, buildId: idOf(p.build), evalId: idOf(p.eval) };
}
type Over = Record<string, string | undefined>;
const run = async (w: W, over: Over = {}): Promise<{ code: number; out: string; err: string }> => {
  const flags: Over = {
    '--config': CONFIG_PATH,
    '--build-plan-sha256': w.build,
    '--eval-plan-sha256': w.eval,
    '--owner-grant-sha256': w.grant,
    '--eval-max-tokens': String(EVAL_CAP),
    ...over,
  };
  return w.f.w.run([
    'budget-total',
    ...Object.entries(flags).flatMap(([k, v]) => (v === undefined ? [] : [k, v])),
    '--json',
  ]);
};
type Fields = Record<'build' | 'answer', QuotaWorst> & {
  total_remaining_worst_tokens: number;
  over: boolean;
};
const fieldsOf = (w: W): Fields => w.f.w.fields() as unknown as Fields;
const reasonOf = (r: { err: string }): string => {
  const m = /^error: (\S+) (.*)$/m.exec(r.err);
  const d = JSON.parse(m?.[2] ?? '{}') as Record<string, unknown>;
  return `${m?.[1] ?? 'NONE'}:${String(d['reason'] ?? '')}`;
};

/** 主账本里给某个 build_id 记一笔未结算预留(全额计入)。 */
async function mainText(rows: Array<[string, number]>): Promise<string> {
  const clock = new ManualClock();
  const ledger = createMemoryLedger(clock);
  const gate = createBudgetGate({
    ledger,
    clock,
    budget: { ...BUDGET, call_max_tokens: 1e9, build_max_tokens: 1e9, daily_max_tokens: 1e9 },
    timeoutMs: 120_000,
    corpus: 'fixture',
    adapterBound: 'enforced',
    scheduler: new ManualScheduler(clock),
  });
  for (const [k, [build_id, n]] of rows.entries()) {
    const r = await gate.reserve({
      build_id,
      call_id: `c${k}`,
      attempt: 1,
      purpose: 'extract',
      input_upper: n - 10,
      output_cap: 10,
    });
    expect(r.kind).toBe('reserved');
  }
  return ledger.text();
}
async function answerText(quota: string, n: number): Promise<string> {
  const clock = new ManualClock();
  const answer = createMemoryAnswerLedger(clock, quota);
  const gate = createAnswerGate({
    main: createMemoryLedger(clock),
    answer,
    clock,
    budget: { ...BUDGET, call_max_tokens: 1e9, daily_max_tokens: 1e9 },
    evalMaxTokens: 1e9,
    ident: IDENT,
    timeoutMs: 120_000,
  });
  const r = await gate.reserve({
    run_id: 'run-1',
    arm: 'wiki',
    call_id: 'c1',
    attempt: 1,
    input_upper: n - 10,
    output_cap: 10,
  });
  expect(r.kind).toBe('reserved');
  return answer.text();
}
const putMain = (w: W, text: string): void => {
  w.f.w.mem.mkdirp(`${DATA_DIR}/ledger`, 0o700);
  w.f.w.mem.writeFile(LEDGER_FILE, text, 0o600);
};
const putAnswer = (w: W, text: string): void => {
  w.f.w.mem.mkdirp(`${DATA_DIR}/eval/answer-ledger`, 0o700);
  w.f.w.mem.writeFile(`${DATA_DIR}/eval/answer-ledger/${w.evalId}.jsonl`, text, 0o600);
};

describe('合计', () => {
  it('两本账都还没建:剩余 = 各自确认额度,合计 = 两者之和;零写入,只读一个环境变量', async () => {
    const w = await world();
    const r = await run(w);
    expect(`${r.code}|${r.err}`).toBe('0|');
    const x = fieldsOf(w);
    expect(x.build).toMatchObject({
      quota_id: w.buildId,
      cap_tokens: BUILD_CAP,
      charged_tokens: 0,
      remaining_worst_tokens: BUILD_CAP,
      over: false,
    });
    expect(x.answer).toMatchObject({
      quota_id: w.evalId,
      cap_tokens: EVAL_CAP,
      charged_tokens: 0,
      remaining_worst_tokens: EVAL_CAP,
      over: false,
    });
    expect(x.total_remaining_worst_tokens).toBe(BUILD_CAP + EVAL_CAP);
    expect(w.f.w.fields()['note']).toBe('not_a_budget_confirmation');
    expect(w.f.w.fsLog.filter(isWriteOp)).toEqual([]);
    expect(w.f.w.envLog.gets).toEqual(['KW_REAL_PIN_LOCK']);
    expect(w.f.w.factories.length + w.f.w.fetchCalls()).toBe(0);
  });

  it('已计额各归各的身份:只扣本身份(含未结算预留),别的身份的账不扣', async () => {
    const w = await world();
    putMain(
      w,
      await mainText([
        [realBuildId(w.buildId, 'n1'), 1_000],
        [realBuildId(w.buildId, 'n2'), 2_000],
        [realBuildId('e'.repeat(64), 'n3'), 50_000],
        ['b1', 70_000],
      ]),
    );
    putAnswer(w, await answerText(w.evalId, 400));
    expect((await run(w)).code).toBe(0);
    const x = fieldsOf(w);
    expect([x.build.charged_tokens, x.answer.charged_tokens]).toEqual([3_000, 400]);
    expect(x.total_remaining_worst_tokens).toBe(BUILD_CAP - 3_000 + EVAL_CAP - 400);
  });

  it('计划最坏大于确认额度 -> over 且退出 4(该确认过不了额度闸)', async () => {
    const w = await world();
    const { plan } = JSON.parse(
      w.f.w.mem.readText(`${DATA_DIR}/eval/estimate-eval-${w.eval}.json`),
    ) as { plan: { tokens: { worst_total: number } } };
    const worst = plan.tokens.worst_total;
    const seen: unknown[] = [];
    // 边界:恰好等于计划最坏不算超
    for (const cap of [worst, worst - 1]) {
      const { code } = await run(w, { '--eval-max-tokens': String(cap) });
      const x = fieldsOf(w);
      seen.push([code, x.answer.plan_worst_tokens, x.build.over, x.answer.over, x.over]);
    }
    expect(seen).toEqual([
      [0, worst, false, false, false],
      [4, worst, false, true, true],
    ]);
  });
  it('over 比的是确认额度,不是剩余:已计额不改变它(与额度闸同一判据)', async () => {
    const w = await world();
    const { plan } = JSON.parse(
      w.f.w.mem.readText(`${DATA_DIR}/eval/estimate-eval-${w.eval}.json`),
    ) as { plan: { tokens: { worst_total: number } } };
    const worst = plan.tokens.worst_total;
    putAnswer(w, await answerText(w.evalId, 400));
    const { code } = await run(w, { '--eval-max-tokens': String(worst) });
    const x = fieldsOf(w);
    expect([code, x.answer.charged_tokens, x.answer.remaining_worst_tokens, x.answer.over]).toEqual(
      [0, 400, worst - 400, false],
    );
  });

  it('已计额超过确认额度的身份按 0 计,不抵掉另一个身份的余量', async () => {
    const w = await world();
    putAnswer(w, await answerText(w.evalId, 400));
    await run(w, { '--eval-max-tokens': '100' });
    const x = fieldsOf(w);
    expect([x.answer.charged_tokens, x.answer.remaining_worst_tokens]).toEqual([400, 0]);
    expect(x.total_remaining_worst_tokens).toBe(BUILD_CAP);
  });

  it('属性:合计恒等于各行剩余之和、不为负;超额的身份不会抵掉别人的余量', async () => {
    const row = fc
      .record({ cap: fc.nat(1_000_000), charged: fc.nat(2_000_000) })
      .map(({ cap, charged }): QuotaWorst => ({
        quota_id: 'q',
        cap_tokens: cap,
        charged_tokens: charged,
        remaining_worst_tokens: Math.max(0, cap - charged),
        plan_worst_tokens: 0,
        over: false,
      }));
    await holds(
      fc.property(row, row, (a, b) => {
        expect(totalOf([a, b])).toBe(totalOf([b, a]));
        expect(totalOf([a, b])).toBe(a.remaining_worst_tokens + b.remaining_worst_tokens);
      }),
    );
  });
  it('超出安全整数 -> 拒,不给近似值', () => {
    const big = { remaining_worst_tokens: Number.MAX_SAFE_INTEGER } as QuotaWorst;
    expect(() => totalOf([big, big])).toThrow('E_CONFIG');
  });
});

describe('拒绝:读不准就不给合计', () => {
  const refusedRun = async (w: W, over: Over = {}): Promise<string> => {
    w.f.w.fsLog.length = 0;
    const r = await run(w, over);
    return `${reasonOf(r)}|${r.out}|${w.f.w.fsLog.filter(isWriteOp).length}`;
  };
  it('授权摘要与授权文件不符 -> owner_grant_mismatch(否则会落到空身份上,已计额显示为 0)', async () => {
    const w = await world();
    expect(await refusedRun(w, { '--owner-grant-sha256': 'a'.repeat(64) })).toBe(
      'E_REFUSED:owner_grant_mismatch||0',
    );
  });
  it('报告缺失 / 种类给反', async () => {
    const w = await world();
    const none = 'f'.repeat(64);
    expect([
      await refusedRun(w, { '--build-plan-sha256': none }),
      await refusedRun(w, { '--eval-plan-sha256': none }),
      await refusedRun(w, { '--build-plan-sha256': w.eval, '--eval-plan-sha256': w.build }),
    ]).toEqual([
      'E_REFUSED:build_report_missing||0',
      'E_REFUSED:eval_report_missing||0',
      'E_REFUSED:build_report_missing||0',
    ]);
  });
  it('报告被改小 -> plan_mismatch', async () => {
    const w = await world();
    const { mem } = w.f.w;
    const seen: string[] = [];
    for (const [kind, sha] of [
      ['eval', w.eval],
      ['build', w.build],
    ] as const) {
      const p = `${DATA_DIR}/eval/estimate-${kind}-${sha}.json`;
      const was = mem.readText(p);
      const j = JSON.parse(was) as { required: Record<string, number> };
      for (const k of Object.keys(j.required)) j.required[k] = 1;
      mem.overwrite(p, canonicalText(j));
      seen.push(await refusedRun(w));
      mem.overwrite(p, was);
    }
    expect(seen).toEqual(['E_REFUSED:eval_plan_mismatch||0', 'E_REFUSED:build_plan_mismatch||0']);
  });
  it('合法报告但摘要不是参数里的 / 绑定的是别的构建计划 -> eval_plan_mismatch', async () => {
    const w = await world();
    const { mem } = w.f.w;
    const at = (sha: string): string => `${DATA_DIR}/eval/estimate-eval-${sha}.json`;
    const good = mem.readText(at(w.eval));
    const none = 'f'.repeat(64);
    mem.writeFile(at(none), good, 0o600);
    const { plan } = JSON.parse(good) as { plan: EvalPlanInput };
    const moved = evalPlanOf({ ...plan, build_plan_sha256: none });
    const text = new TextDecoder().decode(renderEstimateReport(moved));
    mem.writeFile(at(planDigest(moved)), text, 0o600);
    expect([
      await refusedRun(w, { '--eval-plan-sha256': none }),
      await refusedRun(w, { '--eval-plan-sha256': planDigest(moved) }),
    ]).toEqual(['E_REFUSED:eval_plan_mismatch||0', 'E_REFUSED:eval_plan_mismatch||0']);
  });
  it('账本是链接 / 残行 / 损坏 / 目录位置是文件 -> 拒,不当作 0', async () => {
    const good = await mainText([['b1', 100]]);
    const seen: string[] = [];
    const breaks: Array<(w: W) => void> = [
      (w) => {
        const { mem } = w.f.w;
        mem.mkdirp(`${DATA_DIR}/ledger`, 0o700);
        mem.writeFile(`${DATA_DIR}/ledger/real.jsonl`, good, 0o600);
        mem.symlink('real.jsonl', LEDGER_FILE);
      },
      (w) => putMain(w, `${good}{"t":"res`),
      (w) => putMain(w, `${good}not json\n`),
      (w) => w.f.w.mem.writeFile(`${DATA_DIR}/ledger`, 'x', 0o600),
    ];
    for (const b of breaks) {
      const w = await world();
      b(w);
      seen.push(await refusedRun(w));
    }
    expect(seen.map((s) => s.startsWith('E_LEDGER_CORRUPT:') && s.endsWith('||0'))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(seen[0]).toBe('E_LEDGER_CORRUPT:ledger_unreadable||0');
    expect(seen[1]).toBe('E_LEDGER_CORRUPT:torn_tail||0');
  });
  it('答题账本属于别的身份 / 残行 -> 拒', async () => {
    const seen: string[] = [];
    for (const [quota, tail] of [
      ['c'.repeat(64), ''],
      [undefined, '{"t":'],
    ] as const) {
      const w = await world();
      putAnswer(w, `${await answerText(quota ?? w.evalId, 100)}${tail}`);
      const r = await refusedRun(w);
      seen.push(`${r.split(':')[0] ?? ''}${r.slice(r.indexOf('||'))}`);
    }
    expect(seen).toEqual(['E_LEDGER_CORRUPT||0', 'E_LEDGER_CORRUPT||0']);
  });
  it('旗标缺失 / 形状不对:读配置之前就拒', async () => {
    const w = await world();
    const seen: string[] = [];
    const flags = ['--build-plan-sha256', '--eval-plan-sha256', '--owner-grant-sha256'];
    for (const k of [...flags, '--eval-max-tokens']) {
      w.f.w.fsLog.length = 0;
      const a = reasonOf(await run(w, { [k]: undefined }));
      const b = reasonOf(await run(w, { [k]: 'x1' }));
      seen.push(`${a}|${b}|${w.f.w.fsLog.length}`);
    }
    expect(seen).toEqual(seen.map(() => 'E_REFUSED:eval_args_missing|E_CONFIG:bad_value|0'));
  });
});
