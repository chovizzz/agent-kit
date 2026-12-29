import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { K3_NOTE, factOf, planK3, runEvalK3, summarizeK3 } from '../../ops/lib/eval-k3.mjs';
import type { K3Exit, K3Fact } from '../../ops/lib/eval-k3.mjs';
import { K_REQUIRED } from '../../src/registry/aggregate.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { holds } from '../helpers/prop.js';
import {
  EXPECTED,
  GOOD_GATES,
  REPORTS,
  SUMMARY,
  argvOf,
  exitOf,
  reportOf,
  setFlag,
  type GateValues,
  type Report,
} from './k3-world.js';

/**
 * KW5 C8:k=3 运行脚本的纯逻辑与驱动(CONTRACT §26 第 5 条)。io 全部注入;真进程见 eval-k3-launch.test.ts。
 */

type Shot = { report?: Report | null; exit?: Partial<K3Exit>; shell?: Record<string, unknown> };
type World = {
  code: number;
  calls: string[][];
  out: string[];
  err: string[];
  written: Map<string, string>;
  summary: () => Record<string, unknown>;
};
const RUNS = ['ev-k1', 'ev-k2', 'ev-k3'] as const;

async function drive(
  shots: readonly Shot[],
  o: { argv?: string[]; existing?: string[]; abortAfter?: number; failWrite?: boolean } = {},
): Promise<World> {
  const calls: string[][] = [];
  const out: string[] = [];
  const err: string[] = [];
  const written = new Map<string, string>();
  const reports = new Map<string, string>();
  const code = await runEvalK3(o.argv ?? argvOf(), {
    exists: (p) => (o.existing ?? []).includes(p),
    readReport: (p) => reports.get(p) ?? null,
    writeSummary: (p, t) => {
      if (o.failWrite === true) throw new Error('disk');
      written.set(p, t);
    },
    run: (_entry, args) => {
      const n = calls.length;
      calls.push(args);
      const shot = shots[n] ?? {};
      const report = shot.report === undefined ? reportOf(RUNS[n] ?? 'extra') : shot.report;
      if (report !== null) reports.set(REPORTS[n] ?? '/x', JSON.stringify(report));
      return Promise.resolve({
        ...exitOf(report ?? reportOf(RUNS[n] ?? 'extra'), shot.shell),
        ...shot.exit,
      });
    },
    aborted: () => o.abortAfter !== undefined && calls.length >= o.abortAfter,
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
  });
  return {
    code,
    calls,
    out,
    err,
    written,
    summary: () => JSON.parse(written.get(SUMMARY) ?? 'null') as Record<string, unknown>,
  };
}
const report = (k: number, over: Record<string, unknown> = {}): Report => ({
  ...reportOf(RUNS[k] ?? ''),
  ...over,
});

describe('参数推导', () => {
  it('三次只差 run_id(外壳与子命令行同值)与报告路径;本脚本的旗标不透传', () => {
    const p = planK3(argvOf());
    expect(p.entry).toBe('/w/kw.mjs');
    expect(p.runs.map((r) => r.run_id)).toEqual([...RUNS]);
    expect(p.runs.map((r) => r.report)).toEqual(REPORTS);
    const blank = p.runs.map((r) =>
      r.args.map((a) => (a === r.run_id ? 'RUN' : a === r.report ? 'OUT' : a)),
    );
    expect(blank[0]?.filter((a) => a === 'RUN')).toHaveLength(2);
    expect(blank[0]?.filter((a) => a === 'OUT')).toHaveLength(1);
    expect(blank[1]).toEqual(blank[0]);
    expect(blank[2]).toEqual(blank[0]);
    expect(blank[0]?.some((a) => a.startsWith('--k3-'))).toBe(false);
    expect(blank[0]).toEqual([
      ...['leak-scan', 'run', '--samples', '/w/samples.txt', '--config', '/w/kw.yaml'],
      ...['--external-out', '/w/out', '--run-id', 'RUN', '--registry-root', '/w/reg', '--'],
      ...['eval', '--release', EXPECTED.release_id, '--run-id', 'RUN'],
      ...['--registry-root', '/w/reg', '--out', 'OUT', '--eval-max-tokens', '100'],
    ]);
    expect(p.expected).toEqual(EXPECTED);
  });
  const bad: Array<[string, string[]]> = [
    ['不是 leak-scan run', ['eval']],
    ['没有分隔符', argvOf().filter((a) => a !== '--')],
    ['子命令不是 eval', argvOf({ child: (a) => ['build', ...a.slice(1)] })],
    ['缺发布版', argvOf({ child: setFlag('--release', null) })],
    ['发布版带 ..', argvOf({ child: setFlag('--release', 'a..b') })],
    ['缺发布版摘要', argvOf({ shell: setFlag('--k3-release-sha256', null) })],
    ['摘要形状不符', argvOf({ shell: setFlag('--k3-lock-sha256', 'AB') })],
    ['缺登记根', argvOf({ shell: setFlag('--registry-root', null) })],
    ['登记根不同源', argvOf({ child: setFlag('--registry-root', '/w/other') })],
    ['run_id 不同源', argvOf({ child: setFlag('--run-id', 'other') })],
    ['重复的 run_id', argvOf({ child: (a) => [...a, '--run-id', 'ev'] })],
    ['等号形式', argvOf({ child: (a) => [...a, '--run-id=ev'] })],
    ['带 --estimate', argvOf({ child: (a) => [...a, '--estimate'] })],
    ['报告不是绝对路径', argvOf({ child: setFlag('--out', 'r.json') })],
    ['汇总与报告同路径', argvOf({ shell: setFlag('--k3-summary', REPORTS[1] ?? '') })],
  ];
  it.each(bad)('%s:退出 2,零启动', async (_name, argv) => {
    const w = await drive([], { argv });
    expect(w.code).toBe(2);
    expect(w.calls).toEqual([]);
    expect(w.written.size).toBe(0);
  });
  it.each([SUMMARY, ...REPORTS])('输出已存在(%s):退出 2,零启动', async (p) => {
    const w = await drive([], { existing: [p] });
    expect(w.code).toBe(2);
    expect(w.calls).toEqual([]);
  });
});

describe('三次运行', () => {
  it('三次都通过:通过;汇总带固定句,次数与登记库口径一致', async () => {
    const w = await drive([]);
    expect(w.code).toBe(0);
    expect(w.calls).toHaveLength(K_REQUIRED.eval);
    expect(w.summary()).toMatchObject({
      note: '门槛在看过首份产物之后改过(可答率 ≥0.50、引用支持率 0.90,其余错误类为 0)',
      verdict: 'pass',
      complete: true,
      reasons: [],
      ...EXPECTED,
    });
    expect(w.out).toEqual([w.written.get(SUMMARY)]);
  });
  it.each([0, 1, 2])('第 %i 次不通过、其余通过:三次都跑完,整体不通过', async (k) => {
    const shots: Shot[] = [{}, {}, {}];
    shots[k] = { report: reportOf(RUNS[k] ?? '', { answer_rate: 0.25 }) };
    const w = await drive(shots);
    expect(w.code).toBe(5);
    expect(w.calls).toHaveLength(3);
    expect(w.summary()).toMatchObject({
      verdict: 'fail',
      complete: true,
      worst_run_id: RUNS[k],
      worst_gates: { answer_rate: { observed: 0.25, passed: false } },
    });
  });

  const stops: Array<[string, string, Shot]> = [
    ['报告缺失', 'report_missing', { report: null }],
    ['外壳退出非零', 'exit', { exit: { code: 3 } }],
    ['被信号结束', 'exit', { exit: { code: null, signal: 'SIGKILL' } }],
    ['外壳结论不是通过', 'shell', { shell: { outcome: 'hit' } }],
    ['没有写进登记库', 'shell', { shell: { registry: 'no_attempt' } }],
    ['外壳的 run_id 不符', 'shell', { shell: { run_id: 'ev-k1' } }],
    ['快照 id 形状不符', 'report_shape', { report: report(1, { snapshot_id: 'a b' }) }],
    ['失败原因不是字符串', 'report_shape', { report: report(1, { model_failures: [{ why: 1 }] }) }],
    ['子进程别的退出码', 'shell', { shell: { child_exit_code: 4 } }],
    ['外壳没有输出', 'shell', { exit: { stdout: '' } }],
    [
      '报告的 run_id 不符',
      'run_mismatch',
      { report: report(1, { run_id: 'ev-k1' }), shell: { run_id: 'ev-k2' } },
    ],
    ['发布版 id 不符', 'release_mismatch', { report: report(1, { release_id: 'rel-2' }) }],
    [
      '发布版摘要不符',
      'release_mismatch',
      { report: report(1, { release_sha256: 'f'.repeat(64) }) },
    ],
    ['题集锁不符', 'release_mismatch', { report: report(1, { lock_sha256: 'f'.repeat(64) }) }],
    ['身份来源不是真', 'identity', { report: report(1, { identity_source: 'fake' }) }],
    ['身份证明不成立', 'identity', { report: report(1, { identity_proof: 'absent' }) }],
    ['终态没有完成', 'terminal', { report: report(1, { terminal: 'budget_exhausted' }) }],
    ['判分口径不是 v2', 'scoring_version', { report: report(1, { scoring_version: 1 }) }],
    ['报告形状不符', 'report_shape', { report: report(1, { model_failures: 3 }) }],
    ['闸不齐', 'gates', { report: report(1, { verdict: { passed: true, gates: [] } }) }],
    ['结论与退出码不一致', 'verdict_mismatch', { shell: { child_exit_code: 5 } }],
    [
      '余额不足',
      'insufficient_balance',
      {
        report: report(1, {
          terminal: 'failed',
          model_failures: [{ arm: 'wiki', id: 'q', why: 'protocol_error:http_402' }],
        }),
      },
    ],
    [
      '余额不足但评测跑完且通过',
      'insufficient_balance',
      {
        report: report(1, {
          model_failures: [{ arm: 'control', id: 'q', why: 'protocol_error:http_402' }],
        }),
      },
    ],
  ];
  it.each(stops)('第 2 次%s:整体不通过,不补跑、不启动第 3 次', async (_n, reason, shot) => {
    const w = await drive([{}, shot]);
    expect(w.code).toBe(6);
    expect(w.calls).toHaveLength(2);
    expect(w.summary()).toMatchObject({
      verdict: 'fail',
      complete: false,
      reasons: ['not_all_run', reason].sort(),
      worst_run_id: 'ev-k2',
    });
  });
  it.each(Object.keys(GOOD_GATES))('%s 的限值被换过:不通过', async (name) => {
    const r = reportOf('ev-k1');
    for (const g of r.verdict.gates) if (g.name === name) g.limit = (g.limit ?? 0) - 0.1;
    const w = await drive([{ report: r }]);
    expect(w.code).toBe(6);
    expect(w.calls).toHaveLength(1);
    expect(w.summary()['reasons']).toContain('thresholds_mismatch');
  });
  it.each(
    Object.entries({
      wrong_current: 1,
      should_refuse_answered: 2,
      conflict_missed: 1,
      kind_mismatch: 3,
      answer_rate: 0.49,
      citation_support: 0.89,
      answered_any: 0,
      sample_complete: 3,
    }),
  )('只有 %s 没过(%d):整体不通过,逐闸最差值取到它', async (name, value) => {
    const w = await drive([{}, { report: reportOf('ev-k2', { [name]: value }) }, {}]);
    expect(w.code).toBe(5);
    expect(w.summary()).toMatchObject({
      verdict: 'fail',
      worst_run_id: 'ev-k2',
      worst_gates: { [name]: { observed: value, passed: false } },
    });
  });
  it.each([
    ['wrong_current', -1],
    ['answer_rate', 1.5],
    ['sample_complete', 4.5],
  ])('%s 的观测值 %d 超出取值范围:不采信', async (name, value) => {
    const w = await drive([{ report: reportOf('ev-k1', { [name]: value }) }]);
    expect(w.code).toBe(6);
    expect(w.summary()['reasons']).toContain('gates');
  });
  it('某次没有分母(null):逐闸最差值就是 null,不取其余两次的', async () => {
    const w = await drive([{}, { report: reportOf('ev-k2', { answer_rate: null }) }, {}]);
    expect(w.code).toBe(5);
    expect(w.summary()).toMatchObject({
      worst_gates: { answer_rate: { observed: null, passed: false } },
    });
  });
  it('单个闸的状态与观测值不符:不采信', async () => {
    const r = reportOf('ev-k1', { wrong_current: 1 });
    r.verdict.passed = true;
    for (const g of r.verdict.gates) g.status = 'pass';
    const w = await drive([{ report: r }]);
    expect(w.code).toBe(6);
    expect(w.summary()['reasons']).toContain('gates');
  });
  it('闸没过而报告写通过:不采信,退出码写对了也一样', async () => {
    const r = reportOf('ev-k1', { wrong_current: 1 });
    r.verdict.passed = true;
    for (const child_exit_code of [0, 5]) {
      const w = await drive([{ report: r, shell: { child_exit_code } }]);
      expect(w.code).toBe(6);
      expect(w.summary()['reasons']).toContain('verdict_mismatch');
    }
  });
  it('错误计数类的闸没有观测值而状态写通过:不采信(没数过不等于 0)', async () => {
    const r = reportOf('ev-k1', { wrong_current: null });
    r.verdict.passed = true;
    for (const g of r.verdict.gates) g.status = 'pass';
    const w = await drive([{ report: r }]);
    expect(w.code).toBe(6);
    expect(w.summary()['reasons']).toContain('gates');
  });
  it('同一个 run_id 算了两次:三条都通过也不判过', () => {
    const one = (k: number): K3Fact => {
      const r = reportOf(RUNS[k] ?? '');
      return factOf({ run_id: RUNS[k] ?? '' }, EXPECTED, {
        ...exitOf(r),
        aborted: false,
        report: JSON.stringify(r),
      });
    };
    expect(summarizeK3([one(0), one(1), one(2)])).toMatchObject({ verdict: 'pass', reasons: [] });
    expect(summarizeK3([one(0), one(1), one(1)])).toMatchObject({
      verdict: 'fail',
      complete: false,
      reasons: ['run_id_reused'],
    });
  });
  it.each(['plan_sha256', 'quota_id', 'prompt_version', 'snapshot_id'])(
    '三次的 %s 不一致:不通过',
    async (k) => {
      const w = await drive([{}, {}, { report: report(2, { [k]: 'f'.repeat(64) }) }]);
      expect(w.code).toBe(6);
      expect(w.summary()).toMatchObject({ verdict: 'fail', reasons: ['runs_differ'] });
    },
  );
  it('第 1 次之后收到停止信号:不再启动', async () => {
    const w = await drive([], { abortAfter: 1 });
    expect(w.code).toBe(6);
    expect(w.calls).toHaveLength(1);
    expect(w.summary()).toMatchObject({
      verdict: 'fail',
      complete: false,
      reasons: ['aborted', 'not_all_run'],
    });
  });
  it('第 1 次之前就收到停止信号:零启动,不通过', async () => {
    const w = await drive([], { abortAfter: 0 });
    expect(w.code).toBe(6);
    expect(w.calls).toEqual([]);
    expect(w.summary()).toMatchObject({ verdict: 'fail', reasons: ['not_all_run'] });
  });
  it('汇总写不进去:即使三次通过也不返回 0', async () => {
    const w = await drive([], { failWrite: true });
    expect(w.code).toBe(6);
    expect(w.out).toEqual([]);
  });
  it('失败短码计数:原型上的名字照样计数,不丢不脏', async () => {
    const model_failures = ['constructor', '__proto__', 'constructor'].map((why) => ({ why }));
    const w = await drive([{ report: report(0, { model_failures }) }]);
    expect(w.code).toBe(0);
    expect(w.written.get(SUMMARY)).toContain('"model_failures":{"constructor":2,"__proto__":1}');
  });
  it('报告里的题目、应答与 kw 的输出不进汇总与屏幕', async () => {
    const mark = 'ZZ-raw-output';
    const r = report(0, {
      wiki: { results: [{ id: mark, text: mark }] },
      model_failures: [{ arm: 'wiki', id: mark, why: `${mark} 正文` }],
    });
    const w = await drive([{ report: r }]);
    expect(w.code).toBe(0);
    expect([...w.out, ...w.err, w.written.get(SUMMARY)].join('\n')).not.toContain(mark);
    const x = await drive([{ report: r, exit: { stdout: `${mark}\n` } }]);
    expect(x.code).toBe(6);
    expect([...x.out, ...x.err, x.written.get(SUMMARY)].join('\n')).not.toContain(mark);
  });
});

describe('不变量 (b):取最差', () => {
  const gate = fc.record({
    wrong_current: fc.constantFrom(0, 0, 0, 1),
    should_refuse_answered: fc.constant(0),
    conflict_missed: fc.constant(0),
    kind_mismatch: fc.constantFrom(0, 0, 0, 2),
    answer_rate: fc.constantFrom(null, 0.25, 0.5, 0.75, 1),
    citation_support: fc.constantFrom(0.5, 0.9, 1),
    answered_any: fc.constantFrom(1, 3),
    sample_complete: fc.constant(4),
  });
  const shot = fc.record({
    gates: fc.oneof(fc.constant<GateValues>(GOOD_GATES), gate),
    lost: fc.constantFrom(false, false, false, true),
  });
  type S = { gates: GateValues; lost: boolean };
  const fact = (s: S, k: number): K3Fact => {
    const r = reportOf(RUNS[k] ?? '', s.gates);
    return factOf({ run_id: RUNS[k] ?? '' }, EXPECTED, {
      ...exitOf(r),
      aborted: false,
      report: s.lost ? null : JSON.stringify(r),
    });
  };
  const sum = (xs: readonly S[]) => summarizeK3(xs.map(fact));
  const rank = (s: ReturnType<typeof sum>): number =>
    s.verdict === 'pass' ? 2 : s.complete ? 1 : 0;
  const triple = fc.tuple(shot, shot, shot);

  it('任意换序:同一批事实汇总逐字相等;内容换到别的次序上,结论与逐闸最差值不变', async () => {
    await holds(
      fc.property(triple, fc.shuffledSubarray([0, 1, 2], { minLength: 3 }), (xs, order) => {
        const facts = xs.map(fact);
        expect(summarizeK3(order.map((k) => facts[k] as K3Fact))).toEqual(summarizeK3(facts));
        const a = sum(xs);
        const b = sum(order.map((k) => xs[k] as S));
        expect([b.verdict, b.complete, b.reasons, b.worst_gates]).toEqual([
          a.verdict,
          a.complete,
          a.reasons,
          a.worst_gates,
        ]);
      }),
      { numRuns: 300 },
    );
  });
  it('任一次变差(闸值变差 / 没有完成 / 没启动):结论不会变好,原本通过的必变不通过', async () => {
    const worsen = fc.constantFrom<(s: S) => S | null>(
      (s) => ({ ...s, gates: { ...s.gates, wrong_current: (s.gates.wrong_current ?? 0) + 1 } }),
      (s) => ({ ...s, gates: { ...s.gates, answer_rate: null } }),
      (s) => ({ ...s, gates: { ...s.gates, citation_support: 0.1 } }),
      (s) => ({ ...s, lost: true }),
      () => null,
    );
    await holds(
      fc.property(triple, fc.nat(2), worsen, (xs, at, f) => {
        const before = sum(xs);
        const next = xs.flatMap((x, k) => {
          const y = k === at ? f(x) : x;
          return y === null ? [] : [fact(y, k)];
        });
        const after = summarizeK3(next);
        expect(rank(after)).toBeLessThanOrEqual(rank(before));
        expect(after.verdict).toBe('fail');
      }),
      { numRuns: 300 },
    );
  });
});

describe('脚本卫生', () => {
  it('不读环境变量,不透传 kw 的输出;固定句只有一份', () => {
    const entry = readFileSync(join(PKG_ROOT, 'ops', 'kw-eval-k3.mjs'), 'utf8');
    const lib = readFileSync(join(PKG_ROOT, 'ops', 'lib', 'eval-k3.mjs'), 'utf8');
    // MUTATION-ANCHOR: M-EVALK3-NO-ENV(脚本自己读环境变量 / 继承 kw 的输出 -> 红)
    for (const t of [entry, lib]) {
      // `process` 只许这几个成员;其余写法(解构、下标、从 node:process 引)一律红
      expect(t).not.toMatch(
        /(?<!child_)\bprocess\b(?!\.(?:on|argv|pid|execPath|exitCode|stdout|stderr)\b)/,
      );
      expect(t).not.toMatch(/['"]inherit['"]/);
    }
    expect(lib.split(K3_NOTE)).toHaveLength(2);
  });
});
