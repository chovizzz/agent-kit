import { describe, expect, it } from 'vitest';
import { createAnswerQuotaChargedView } from '../../src/budget/answer-daily.js';
import type { AnswerLedgerDir } from '../../src/budget/answer-daily.js';
import { createAnswerGate } from '../../src/budget/answer-gate.js';
import { createMemoryAnswerLedger } from '../../src/budget/answer-ledger.js';
import { createBudgetGate } from '../../src/budget/gate.js';
import { createMemoryLedger } from '../../src/budget/ledger.js';
import { realBuildId } from '../../src/budget/quota-id.js';
import { createQuotaChargedView } from '../../src/budget/quota-view.js';
import { createRealPlanRecomputer } from '../../src/cli/real-plan.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import type { BudgetPort, BudgetRequest } from '../../src/realcorpus/budget.js';
import { createQuotaBudgetPort } from '../../src/realcorpus/budget-port.js';
import { isRealCorpusPass } from '../../src/realcorpus/gate.js';
import { CONFIG_PATH, CTL, NOW } from '../real-corpus/env.js';
import { ManualClock, ManualScheduler } from '../helpers/budget-env.js';
import { IDENT } from '../helpers/answer-env.js';
import {
  DATA_DIR,
  estimateWorld,
  isWriteOp,
  realYaml,
  recordFs,
} from '../helpers/real-estimate-env.js';
import type { FsOp, World } from '../helpers/real-estimate-env.js';
import { settled } from '../helpers/settled.js';
import type { Settled } from '../helpers/settled.js';

/**
 * KW5 S5.2c-1b(CONTRACT §19.24b 第 6 条):`createRealPlanRecomputer` 与 `kw build|eval --estimate` 落盘报告**同源**,
 * 经真闸(`assertRealCorpusGate`)+ `createQuotaBudgetPort`(内存账本视图)端到端:重算 = 报告放行;任一输入变化 -> `plan_changed`;额度耗尽 -> `quota_exhausted`。
 * 全部离线、合成值;重算只读文件系统。
 */
const CAP = 50_000_000;
/** eval 的上界含 k = 3 与重试乘数,远大于 build:取一个足够大的安全整数额度(与配置无关,只经确认与旗标传入)。 */
const EVAL_CAP = 1_000_000_000_000;
const EVAL_DIR = `${DATA_DIR}/eval`;
const BUILD_ARGV = ['build', '--estimate', '--write-report', '--config', CONFIG_PATH, '--json'];
const REPORT = /^estimate-(build|eval)-([0-9a-f]{64})\.json$/;
const ANSWER = 'm-x';
const clock = { now: () => NOW };

const yamlOf = (w: World, answer: string | null): string => {
  const a = realYaml(w.s, { build: CAP });
  const b = a.replace('  params:\n', '  retry:\n    max_attempts: 3\n  params:\n');
  expect(b).not.toBe(a);
  if (answer === null) return b;
  const c = b.replace('    curate: m-c\n', `    curate: m-c\n    answer: ${answer}\n`);
  expect(c).not.toBe(b);
  return c;
};
type Report = { plan_sha256: string; plan: unknown };
const reportOf = (w: World, kind: 'build' | 'eval'): Report => {
  const hit = w.mem.list(EVAL_DIR).filter((n) => REPORT.exec(n)?.[1] === kind);
  expect(hit.length, w.mem.list(EVAL_DIR).join(',')).toBe(1);
  return JSON.parse(w.mem.readText(`${EVAL_DIR}/${hit[0] as string}`)) as Report;
};

type W = {
  w: World;
  report: Report;
  cfg: ValidatedConfig;
  fsLog: FsOp[];
  main: ReturnType<typeof createMemoryLedger>;
  seen: BudgetRequest[];
  /** 经真闸 + 真额度端口(内存账本视图)跑一遍;`mut` 可在入口前改配置副本。 */
  gate(mut?: (cfg: ValidatedConfig) => void): Promise<Settled<unknown>>;
  quotaId(): string;
};

async function setup(kind: 'build' | 'eval'): Promise<W> {
  const w = await estimateWorld({ yaml: { build: CAP } });
  if (kind === 'eval') w.s.sealEval();
  w.mem.overwrite(CONFIG_PATH, yamlOf(w, kind === 'eval' ? ANSWER : null));
  const r = await w.run(BUILD_ARGV);
  expect(r.code, r.err).toBe(0);
  let report = reportOf(w, 'build');
  if (kind === 'eval') {
    const buildSha = report.plan_sha256;
    const e = await w.run([
      'eval',
      '--estimate',
      '--write-report',
      '--config',
      CONFIG_PATH,
      '--questions',
      `${CTL}/eval/questions.json`,
      '--eval-lock',
      `${CTL}/eval/EVAL.lock.json`,
      '--eval-lock-sha256',
      `${CTL}/eval/EVAL.lock.sha256`,
      '--build-plan-sha256',
      buildSha,
      '--json',
    ]);
    expect(e.code, e.err).toBe(0);
    report = reportOf(w, 'eval');
  }
  const loaded = await w.loadCfg();
  // 完整闸需要审批:取 YAML 经真实校验读出的整份配置(估算用的就是它),只把审批换成场景里自洽的那份
  const cfg = {
    ...loaded,
    egress: { ...loaded.egress, approvals: w.s.cfg.egress.approvals },
  } as ValidatedConfig;
  w.s.writeQuality();
  w.s.over.budget = {
    plan_sha256: report.plan_sha256,
    build_max_tokens: CAP,
    ...(kind === 'eval' ? { eval_max_tokens: EVAL_CAP } : {}),
  };
  w.s.seal();
  const main = createMemoryLedger(new ManualClock());
  const seen: BudgetRequest[] = [];
  const fsLog: FsOp[] = [];
  let lastQuota = '';
  const build = (): BudgetPort => {
    // 答题账本尚不存在(空目录)= 该额度已计额 0
    const dir: AnswerLedgerDir = {
      list: () => Promise.resolve([]),
      open: () => {
        throw new Error('no answer ledger');
      },
    };
    const real = createQuotaBudgetPort({
      main: createQuotaChargedView(main),
      answer: createAnswerQuotaChargedView(dir),
    });
    return {
      approve: (req) => {
        seen.push(req);
        lastQuota = req.quotaId;
        return real.approve(req);
      },
    };
  };
  return {
    w,
    report,
    cfg,
    fsLog,
    main,
    seen,
    quotaId: () => lastQuota,
    gate: (mut) => {
      const c = structuredClone(cfg);
      mut?.(c);
      const port = build();
      return settled(
        w.s.run(kind, {
          cfg: c,
          budget: port,
          planOf: createRealPlanRecomputer({ fs: recordFs(w.mem, fsLog), clock }),
          ...(kind === 'eval' ? { evalBudgetTokens: EVAL_CAP } : {}),
        }),
      );
    },
  };
}

describe('同源:重算计划 = `--estimate --write-report` 落盘的计划(build)', () => {
  it('真闸 + 真额度端口:重算摘要等于报告摘要,放行;通过物带确认额度;重算只读', async () => {
    const t = await setup('build');
    const got = await t.gate();
    expect(got.ok, JSON.stringify(got)).toBe(true);
    if (got.ok) {
      expect(isRealCorpusPass(got.value)).toBe(true);
      expect((got.value as { budget: { cap_tokens: number } }).budget.cap_tokens).toBe(CAP);
    }
    expect(t.seen).toHaveLength(1);
    const req = t.seen[0] as BudgetRequest;
    expect(req.plan?.digest).toBe(t.report.plan_sha256);
    expect(req.plan?.value).toEqual(t.report.plan);
    // 重算全程没有写类 fs 调用(只读包装 + 报告落盘不在这条路径)
    expect(t.fsLog.filter(isWriteOp)).toEqual([]);
    // 语料字节来自闸已验证的那一份:重算不再按路径打开任何文件
    expect(t.fsLog.filter((o) => o.op === 'open')).toEqual([]);
  });

  it('任一输入变化 -> plan_changed,凭据检查不到(模型 / 重试 / 输出上限 / 协议)', async () => {
    const t = await setup('build');
    const muts: Array<[string, (c: ValidatedConfig) => void]> = [
      ['extract 模型', (c) => void ((c.model.models as { extract: string }).extract = 'm-other')],
      ['verify 模型', (c) => void ((c.model.models as { verify: string }).verify = 'm-other')],
      ['重试次数', (c) => void (c.model.retry.max_attempts += 1)],
      ['输出上限', (c) => void (c.model.params.max_output_tokens += 1)],
      ['协议', (c) => void ((c.model as { protocol?: string }).protocol = 'responses')],
    ];
    for (const [name, mut] of muts) {
      const got = await t.gate(mut);
      expect(got.ok, name).toBe(false);
      if (!got.ok) {
        expect(got.code, name).toBe('E_REAL_BUDGET_UNCONFIRMED');
        expect(got.detail, name).toMatchObject({ part: 'plan_changed' });
      }
    }
  });

  it('只拨来源的现行口径(§22):计划摘要与额度身份不变,闸照常放行(M-CUR-PLAN-INDEPENDENT)', async () => {
    const t = await setup('build');
    expect((await t.gate()).ok).toBe(true);
    const quota = t.quotaId();
    const got = await t.gate(
      (c) => void Object.assign(c.sources[0] as object, { currency: 'stated' }),
    );
    expect(got.ok, JSON.stringify(got)).toBe(true);
    if (got.ok)
      expect(
        (got.value as { corpus: { source: { currency: string } } }).corpus.source.currency,
      ).toBe('stated');
    expect(t.seen).toHaveLength(2);
    expect(t.seen[1]?.plan?.digest).toBe(t.report.plan_sha256);
    expect(t.quotaId()).toBe(quota);
  });

  it('确认里的摘要是别的计划 -> plan_changed;确认额度小于估算上界 -> estimate_exceeds(经真闸)', async () => {
    const t = await setup('build');
    t.w.s.over.budget = { plan_sha256: 'e'.repeat(64), build_max_tokens: CAP };
    t.w.s.seal();
    const a = await t.gate();
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.detail).toMatchObject({ part: 'plan_changed' });
    const worst = (t.report.plan as { tokens: { worst: number } }).tokens.worst;
    expect(worst).toBeGreaterThan(0);
    // 预算数值要与配置相等才进得了端口:改配置的构建额度为 worst - 1,确认同步
    t.w.s.over.budget = { plan_sha256: t.report.plan_sha256, build_max_tokens: worst - 1 };
    t.w.s.seal();
    const b = await t.gate((c) => void (c.model.budget.build_max_tokens = worst - 1));
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.detail).toMatchObject({ part: 'estimate_exceeds' });
  });

  it('额度已被占用到余量不足一次 attempt -> quota_exhausted(先于凭据检查);余量恰够放行', async () => {
    const t = await setup('build');
    expect((await t.gate()).ok).toBe(true);
    const id = t.quotaId();
    const worst = (t.report.plan as { tokens: { worst: number } }).tokens.worst;
    const clk = new ManualClock();
    const mg = createBudgetGate({
      ledger: t.main,
      clock: clk,
      budget: {
        call_max_tokens: 1e9,
        build_max_tokens: 1e9,
        daily_max_tokens: 1e9,
        max_concurrency: 4,
        timezone: 'UTC',
        unit: 'tokens',
      },
      timeoutMs: 120_000,
      corpus: 'fixture',
      adapterBound: 'enforced',
      scheduler: new ManualScheduler(clk),
      quota: { id, maxTokens: CAP },
    });
    const pre = await mg.reserve({
      build_id: realBuildId(id, 'n0'),
      call_id: 'pre',
      attempt: 1,
      purpose: 'verify',
      input_upper: CAP - worst - 10,
      output_cap: 10,
    });
    expect(pre.kind).toBe('reserved'); // 余量恰为 worst
    expect((await t.gate()).ok).toBe(true);
    const more = await mg.reserve({
      build_id: realBuildId(id, 'n0'),
      call_id: 'more',
      attempt: 1,
      purpose: 'verify',
      input_upper: 0,
      output_cap: 10,
    });
    expect(more.kind).toBe('reserved'); // 余量 worst - 10
    const got = await t.gate();
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.detail).toMatchObject({ part: 'quota_exhausted' });
  });
});

describe('同源:重算计划 = `--estimate --write-report` 落盘的计划(eval)', () => {
  it('真闸 + 真额度端口:eval 重算摘要等于 eval 报告摘要(含 build 计划摘要),放行;cap_tokens = 评测额度', async () => {
    const t = await setup('eval');
    const got = await t.gate();
    expect(got.ok, JSON.stringify(got)).toBe(true);
    if (got.ok)
      expect((got.value as { budget: { cap_tokens: number } }).budget.cap_tokens).toBe(EVAL_CAP);
    expect(t.seen).toHaveLength(1);
    const req = t.seen[0] as BudgetRequest;
    expect(req.kind).toBe('eval');
    expect(req.plan?.digest).toBe(t.report.plan_sha256);
    expect(req.plan?.value).toEqual(t.report.plan);
    expect(t.fsLog.filter(isWriteOp)).toEqual([]);
  });

  it('任一输入变化(答题模型 / 重试 / 输出上限 / 锁里的臂预算经配置不可改:配置侧三项)-> plan_changed', async () => {
    const t = await setup('eval');
    const muts: Array<[string, (c: ValidatedConfig) => void]> = [
      [
        '答题模型(与锁不等)',
        (c) => void ((c.model as { answer_model?: string }).answer_model = 'm-other'),
      ],
      ['重试次数', (c) => void (c.model.retry.max_attempts += 1)],
      ['输出上限', (c) => void (c.model.params.max_output_tokens += 1)],
      [
        'extract 模型(build 计划摘要随之变)',
        (c) => void ((c.model.models as { extract: string }).extract = 'm-z'),
      ],
    ];
    for (const [name, mut] of muts) {
      const got = await t.gate(mut);
      expect(got.ok, name).toBe(false);
      if (!got.ok) {
        // 答题模型与锁不等是更早的拒绝(E_EVAL_ARMS),不属于 plan_changed;其余三项都是确认失效
        if (name.startsWith('答题模型')) expect(got.code).toBe('E_EVAL_ARMS');
        else expect(got.detail, name).toMatchObject({ part: 'plan_changed' });
      }
    }
  });

  it('答题账本里该额度已被占到不足一个 attempt -> quota_exhausted;只看答题账本,不看主账本', async () => {
    const t = await setup('eval');
    expect((await t.gate()).ok).toBe(true);
    const id = t.quotaId();
    const clk = new ManualClock();
    const ans = createMemoryAnswerLedger(clk, id);
    const need = (t.report.plan as { tokens: { worst_per_attempt: number } }).tokens
      .worst_per_attempt;
    const gate = createAnswerGate({
      main: createMemoryLedger(clk),
      answer: ans,
      clock: clk,
      budget: {
        call_max_tokens: 1e13,
        build_max_tokens: 1e13,
        daily_max_tokens: 1e13,
        max_concurrency: 4,
        timezone: 'UTC',
        unit: 'tokens',
      },
      evalMaxTokens: EVAL_CAP,
      ident: IDENT,
      timeoutMs: 120_000,
      capScope: 'quota',
    });
    // 占到余量 = need - 1:不足一个 attempt
    const r = await gate.reserve({
      run_id: 'run-1',
      arm: 'wiki',
      call_id: 'c1',
      attempt: 1,
      input_upper: EVAL_CAP - need + 1 - 10,
      output_cap: 10,
    });
    expect(r.kind).toBe('reserved');
    // 把这本账本接成该额度身份的答题账本
    const dir: AnswerLedgerDir = { list: () => Promise.resolve([id]), open: () => ans };
    const port: BudgetPort = createQuotaBudgetPort({
      main: { charged: () => Promise.reject(new Error('main consulted')) },
      answer: createAnswerQuotaChargedView(dir),
    });
    const got = await settled(
      t.w.s.run('eval', {
        cfg: structuredClone(t.cfg),
        budget: port,
        planOf: createRealPlanRecomputer({ fs: t.w.mem, clock }),
        evalBudgetTokens: EVAL_CAP,
      }),
    );
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.detail).toMatchObject({ part: 'quota_exhausted' });
  });
});

describe('重算器自身的拒绝', () => {
  it('eval 缺冻结物 / 冻结物不是品牌物 -> plan_unwired;kind 非法 -> kind;只读包装对写类调用抛', async () => {
    const t = await setup('build');
    let corpus: unknown;
    const probe = createRealPlanRecomputer({ fs: t.w.mem, clock });
    const got = await settled(
      t.w.s.run('build', {
        cfg: structuredClone(t.cfg),
        planOf: (ctx) => {
          corpus = ctx.corpus;
          return probe(ctx);
        },
      }),
    );
    expect(got.ok, JSON.stringify(got)).toBe(true);
    const base = {
      cfg: Object.freeze(structuredClone(t.cfg)),
      corpus: corpus as Parameters<typeof probe>[0]['corpus'],
    };
    const noFrozen = await settled(probe({ kind: 'eval', ...base }));
    expect(noFrozen.ok).toBe(false);
    if (!noFrozen.ok) expect(noFrozen.detail).toMatchObject({ part: 'plan_unwired' });
    const fake = await settled(
      probe({
        kind: 'eval',
        ...base,
        frozen: { lock: {}, lock_sha256: 'x', questions: [] } as never,
      }),
    );
    expect(fake.ok).toBe(false);
    if (!fake.ok) expect(fake.detail).toMatchObject({ part: 'plan_unwired' });
    const badKind = await settled(probe({ kind: 'x' as never, ...base }));
    expect(badKind.ok).toBe(false);
    if (!badKind.ok) expect(badKind.detail).toMatchObject({ part: 'kind' });
    // 重算的 fs 是只读包装:即便给它带写方法的完整 fs,写类调用也到不了底层
    const log: FsOp[] = [];
    const recomputer = createRealPlanRecomputer({ fs: recordFs(t.w.mem, log), clock });
    await recomputer({ kind: 'build', ...base });
    expect(log.filter(isWriteOp)).toEqual([]);
  });
});
