import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { quotaOfBuildId } from '../../src/budget/quota-id.js';
import { buildRegistryOf, buildStartInputOf } from '../../src/cli/attempt-wire.js';
import type { AttemptStarted } from '../../src/cli/attempt-wire.js';
import { buildIdOfRun, buildTerminalOf, runBuildAttempt } from '../../src/cli/build-attempt.js';
import type { WiredBuild } from '../../src/cli/build-attempt.js';
import { KwError } from '../../src/ports/errors.js';
import type { DenyLayer } from '../../src/ports/model.js';
import { parseResult, parseStart } from '../../src/registry/records.js';
import { holds } from '../helpers/prop.js';
import { AT, CORPUS_LOCK, h40, h64, REG, world } from '../registry/env.js';
import type { DurableFs } from '../leak/durable-fs.js';

/**
 * KW5 W9(CONTRACT §19.26-w9):`kw build` 真路径的登记与终态。登记库用真实现(内存 fs),装配 / 构建用桩;全部合成值。
 * 登记之前 / 之后的零副作用、终态映射、`build_id` 与额度身份同源、run_id 复用、写失败不盖原错都在这里。
 */
const RUN = 'run-w9';
const ALL_LAYERS: readonly DenyLayer[] = [
  'approval',
  'call',
  'build',
  'daily',
  'concurrency',
  'ledger',
  'sealed',
  'outbound_scan',
  'provenance',
  'attempt',
];
const BUDGET: readonly DenyLayer[] = ['build', 'daily', 'call'];

const facts = (run_id: string): Parameters<typeof buildStartInputOf>[0] => ({
  run_id,
  model: 'm-e',
  adapter: 'gateway',
  protocol: 'default',
  wire_version: 'wire-1',
  endpoint_origin_sha256: h64('origin'),
  extract_prompt_version: 'kw-extract-1',
  judge_prompt_version: 'kw verify v1',
  started_at: AT,
  quota_id: h64('quota'),
  plan_sha256: h64('plan'),
  confirmation_sha256: h64('confirm'),
  corpus_commit_sha: h40('commit'),
  corpus_lock_sha256: CORPUS_LOCK,
  tool_commit_sha: h40('tool'),
});
const startPath = (run: string): string => `${REG}/${run}/start.json`;
const resultPath = (run: string): string => `${REG}/${run}/result.json`;

type Spy = { wired: number; runs: number; warns: string[] };
type Plan = {
  /** run 的结局:ok = 返回摘要;throw = 抛 KwError(code)。 */
  run?: 'ok' | { throws: string };
  denied?: readonly DenyLayer[];
  charged?: number | 'fail';
  wireThrows?: boolean;
  /** run 内部先做的事(可改 fs 注入失败)。 */
  inRun?: () => void;
  inWire?: () => void;
};
function harness(
  fs: DurableFs,
  plan: Plan,
  o: { signal?: AbortSignal; verifyRoot?: (r: string) => Promise<void> } = {},
): { spy: Spy; go: (run?: string, over?: Partial<ReturnType<typeof facts>>) => Promise<string> } {
  const spy: Spy = { wired: 0, runs: 0, warns: [] };
  const registry = buildRegistryOf({
    fs,
    uid: fs.uid,
    root: REG,
    verifyRoot: o.verifyRoot ?? (() => Promise.resolve()),
  });
  const go = (run = RUN, over: Partial<ReturnType<typeof facts>> = {}): Promise<string> =>
    runBuildAttempt<string>({
      registry,
      start: buildStartInputOf({ ...facts(run), ...over }),
      now: () => new Date(AT),
      warn: (l) => void spy.warns.push(l),
      ...(o.signal !== undefined ? { signal: o.signal } : {}),
      wire: (cap: AttemptStarted): WiredBuild<string> => {
        spy.wired++;
        plan.inWire?.();
        expect(cap.run_id).toBe(run);
        if (plan.wireThrows === true) throw new KwError('E_CONFIG', { path: 'wire' });
        return {
          run: async () => {
            spy.runs++;
            plan.inRun?.();
            const r = plan.run ?? 'ok';
            if (r !== 'ok') throw new KwError(r.throws as 'E_BUILD_INCOMPLETE', {});
            return 'summary';
          },
          denied: () => plan.denied ?? [],
          charged: async () => {
            if (plan.charged === 'fail') throw new Error('usage');
            return plan.charged ?? 7;
          },
        };
      },
    });
  return { spy, go };
}
/** 把一次调用收成数据:成功 -> {ok}、失败 -> {code, reason};不让意外异常成为用例的首行错误。 */
async function settle(
  p: Promise<string>,
): Promise<{ ok: string } | { code: string | undefined; reason: unknown }> {
  const r = await Promise.allSettled([p]);
  const x = r[0];
  if (x.status === 'fulfilled') return { ok: x.value };
  const e = x.reason as { code?: string; detail?: { reason?: unknown } };
  return { code: e?.code, reason: e?.detail?.reason };
}
const resultOf = (fs: DurableFs, run = RUN): ReturnType<typeof parseResult> =>
  parseResult(fs.bytes(resultPath(run)), { kind: 'build', run_id: run });

describe('终态映射 buildTerminalOf(与合成批同口径)', () => {
  const cases: Array<
    [string, { failed: boolean; aborted: boolean; denied: DenyLayer[] }, string, boolean]
  > = [
    ['正常结束', { failed: false, aborted: false, denied: [] }, 'completed', true],
    [
      '正常结束且曾有非预算层拒绝(失败块在阈值内)',
      { failed: false, aborted: false, denied: ['outbound_scan'] },
      'completed',
      true,
    ],
    ['出错、无拒绝层', { failed: true, aborted: false, denied: [] }, 'failed', false],
    [
      '出错、非预算层拒绝',
      { failed: true, aborted: false, denied: ['approval', 'attempt'] },
      'failed',
      false,
    ],
    [
      '出错、build 层拒绝',
      { failed: true, aborted: false, denied: ['build'] },
      'budget_exhausted',
      false,
    ],
    [
      '出错、daily 层拒绝',
      { failed: true, aborted: false, denied: ['approval', 'daily'] },
      'budget_exhausted',
      false,
    ],
    [
      '出错、call 层拒绝',
      { failed: true, aborted: false, denied: ['call'] },
      'budget_exhausted',
      false,
    ],
    ['中止优先于出错与预算', { failed: true, aborted: true, denied: ['build'] }, 'aborted', false],
    ['中止但无错', { failed: false, aborted: true, denied: [] }, 'aborted', false],
  ];
  it.each(cases)('%s', (_n, i, terminal, published) => {
    const r = buildTerminalOf(i);
    expect(r.terminal).toBe(terminal);
    expect(r.outcome).toEqual({ published, failed_ratio_ok: published });
  });
  it('属性:对任意(出错 / 中止 / 被拒层集合),终态与独立判定一致;outcome 两键都只在 completed 时为真', async () => {
    await holds(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.subarray([...ALL_LAYERS]),
        (failed, aborted, denied) => {
          const r = buildTerminalOf({ failed, aborted, denied });
          const budgetHit = denied.some((l) => l === 'build' || l === 'daily' || l === 'call');
          const want = aborted
            ? 'aborted'
            : !failed
              ? 'completed'
              : budgetHit
                ? 'budget_exhausted'
                : 'failed';
          expect(r.terminal).toBe(want);
          expect(r.outcome.published).toBe(want === 'completed');
          expect(r.outcome.failed_ratio_ok).toBe(want === 'completed');
        },
      ),
    );
  });
});

describe('build_id 与额度身份同源(P-W9a)', () => {
  const hex = fc
    .array(fc.constantFrom(...'0123456789abcdef'), { minLength: 64, maxLength: 64 })
    .map((a) => a.join(''));
  const runIdArb = fc
    .array(fc.constantFrom(...'abcdefghij0123456789-'), { minLength: 1, maxLength: 40 })
    .map((a) => a.join(''))
    .filter((s) => /^[a-z0-9]/.test(s));
  // 先显式断言「应成功」:换参 / 形状拒绝时以断言失败呈现(而不是抛出的 KwError)
  const idOf = (q: string, r: string): string => {
    try {
      return buildIdOfRun(q, r);
    } catch {
      return 'THREW';
    }
  };
  it('固定样例:build_id = q<额度身份>-<run_id>(额度身份在前,run_id 作 nonce 在后)', () => {
    expect(idOf(h64('q'), RUN)).toBe(`q${h64('q')}-${RUN}`);
    expect(quotaOfBuildId(idOf(h64('q'), RUN))).toBe(h64('q'));
  });
  it('属性:buildIdOfRun 由 quota_id 与 run_id 唯一确定;quotaOfBuildId 取回同一个额度身份;任一变则 build_id 变', async () => {
    await holds(
      fc.property(hex, hex, runIdArb, runIdArb, (q1, q2, r1, r2) => {
        const id = idOf(q1, r1);
        expect(quotaOfBuildId(id)).toBe(q1);
        expect(id.endsWith(`-${r1}`)).toBe(true);
        expect(idOf(q2, r2) === id).toBe(q1 === q2 && r1 === r2);
      }),
    );
  });
  it('负:额度身份 / run_id 形状不对 -> 抛(不拼出不归属任何额度的 id)', () => {
    for (const q of ['', 'A'.repeat(64), 'a'.repeat(63)])
      expect(() => buildIdOfRun(q, RUN), q).toThrow(KwError);
    for (const r of ['', 'Bad_ID', '-x', 'x'.repeat(65)])
      expect(() => buildIdOfRun(h64('q'), r), r).toThrow(KwError);
  });
});

describe('runBuildAttempt:登记先于装配与发送,终态一定登记', () => {
  it('正常结束:start 先落盘(装配与运行时已存在)、result 在运行之后;completed + 两键为真;返回摘要', async () => {
    const fs = world();
    const seen = { startAtWire: false, startAtRun: false, resultAtRun: true };
    const h = harness(fs, {
      inWire: () => void (seen.startAtWire = fs.exists(startPath(RUN))),
      inRun: () => {
        seen.startAtRun = fs.exists(startPath(RUN));
        seen.resultAtRun = fs.exists(resultPath(RUN));
      },
      charged: 42,
    });
    expect(await settle(h.go())).toEqual({ ok: 'summary' });
    expect(seen).toEqual({ startAtWire: true, startAtRun: true, resultAtRun: false });
    expect(h.spy).toMatchObject({ wired: 1, runs: 1, warns: [] });
    const r = resultOf(fs);
    expect(r.terminal).toBe('completed');
    expect(r.tokens_charged).toBe(42);
    expect(r.outcome).toEqual({ published: true, failed_ratio_ok: true });
    // start 是 build 键集,链接一致
    const s = parseStart(fs.bytes(startPath(RUN)));
    expect(s.kind).toBe('build');
    expect(s.budget_confirmation_ref.quota_id).toBe(h64('quota'));
    expect(r.start_sha256).toHaveLength(64);
  });
  it('出错:原错误原样上抛;终态 failed / budget_exhausted(预算层被拒过)/ aborted(信号);outcome 两键为假', async () => {
    const rows: Array<[string, Plan, { signal?: AbortSignal }, string]> = [
      ['failed', { run: { throws: 'E_BUILD_INCOMPLETE' } }, {}, 'failed'],
      [
        'budget',
        { run: { throws: 'E_BUDGET_VETO' }, denied: ['approval', 'daily'] },
        {},
        'budget_exhausted',
      ],
      [
        'aborted',
        { run: { throws: 'E_BUDGET_VETO' }, denied: ['build'] },
        { signal: AbortSignal.abort() },
        'aborted',
      ],
    ];
    for (const [n, plan, o, terminal] of rows) {
      const fs = world();
      const h = harness(fs, plan, o);
      const r = await settle(h.go());
      expect(r, n).toMatchObject({ code: (plan.run as { throws: string }).throws });
      expect(fs.exists(resultPath(RUN)), n).toBe(true);
      const res = resultOf(fs);
      expect(res.terminal, n).toBe(terminal);
      expect(res.outcome, n).toEqual({ published: false, failed_ratio_ok: false });
    }
  });
  it('装配抛错:终态 failed、tokens 0、零运行,原错误上抛', async () => {
    const fs = world();
    const h = harness(fs, { wireThrows: true });
    expect(await settle(h.go())).toMatchObject({ code: 'E_CONFIG' });
    expect(h.spy).toMatchObject({ wired: 1, runs: 0 });
    const res = resultOf(fs);
    expect([res.terminal, res.tokens_charged]).toEqual(['failed', 0]);
  });
  it('用量读不到:正常结束也不记 completed(failed);运行仍只一次', async () => {
    const fs = world();
    const h = harness(fs, { charged: 'fail' });
    expect(await settle(h.go())).toEqual({ ok: 'summary' });
    const res = resultOf(fs);
    expect(res.terminal).toBe('failed');
    expect(res.outcome).toEqual({ published: false, failed_ratio_ok: false });
  });
  it('同 run_id 已有 start(含与本次字节全等的幂等情形)-> run_id_reused,先于登记:零装配、零运行、盘上字节不变', async () => {
    const fs = world();
    const first = harness(fs, {});
    expect(await settle(first.go())).toEqual({ ok: 'summary' });
    const before = Buffer.from(fs.bytes(startPath(RUN)));
    const second = harness(fs, {});
    expect(await settle(second.go())).toMatchObject({
      code: 'E_REGISTRY',
      reason: 'run_id_reused',
    });
    expect(second.spy).toMatchObject({ wired: 0, runs: 0 });
    expect(fs.bytes(startPath(RUN)).equals(before)).toBe(true);
    // 字节不同的 start 同样被拒
    const third = harness(fs, {});
    expect(await settle(third.go(RUN, { model: 'm-other' }))).toMatchObject({
      reason: 'run_id_reused',
    });
    expect(third.spy).toMatchObject({ wired: 0, runs: 0 });
  });
  it('登记根核验器拒 -> E_REGISTRY{root}:零装配、零运行、盘上无 run 目录', async () => {
    const fs = world();
    const h = harness(fs, {}, { verifyRoot: () => Promise.reject(new Error('no')) });
    expect(await settle(h.go())).toMatchObject({ code: 'E_REGISTRY', reason: 'root' });
    expect(h.spy).toMatchObject({ wired: 0, runs: 0 });
    expect(fs.names(REG)).toEqual([]);
  });
  it('start 写路径的每个 fs 失败 / 崩溃点:持久化点(link 后的目录同步)及之前拿不到能力就零装配、零运行;之后(仅尽力清临时名)start 必已完整落盘', async () => {
    const dry = world();
    let nAtWire = 0;
    const dryRun = harness(dry, { inWire: () => void (nAtWire = dry.n) });
    expect(await settle(dryRun.go())).toEqual({ ok: 'summary' });
    expect(nAtWire).toBeGreaterThan(0);
    // 持久化点:发布 start.json 的 link 之后的第一次目录同步(此后 start 已落盘,register 才可返回能力)
    const link = dry.trace.find((t) => t.op === 'link' && t.path === startPath(RUN));
    expect(link).toBeDefined();
    const sync = dry.trace.find((t) => t.op === 'fsyncDir' && t.n > (link?.n ?? Infinity));
    expect(sync).toBeDefined();
    const durableAt = sync?.n ?? 0;
    expect(durableAt).toBeLessThanOrEqual(nAtWire);
    // 持久化点之后到装配时刻只剩尽力清理临时名(失败 / 崩溃被吞,不得改变能力)
    for (const t of dry.trace.filter((x) => x.n > durableAt && x.n <= nAtWire))
      expect(t.op, `n=${t.n}`).toBe('unlink');
    for (const mode of ['fail', 'crash'] as const)
      for (let k = 1; k <= nAtWire; k++) {
        const fs = world();
        if (mode === 'fail') fs.failAt = k;
        else fs.crashAt = k;
        const h = harness(fs, {});
        const r = await settle(h.go());
        const label = `${mode}@${k}`;
        if (k <= durableAt) {
          // 持久化未完成:不得拿到能力
          expect('ok' in r, label).toBe(false);
          expect(h.spy, label).toMatchObject({ wired: 0, runs: 0 });
        } else {
          // 持久化已完成:能力可发,且断电重启后 start 必已完整在盘
          expect(fs.crash().exists(startPath(RUN)), label).toBe(true);
          expect(h.spy.wired, label).toBe(1);
        }
      }
  });
  it('终态写失败:有原错时原错上抛(不被盖)并记固定码;无原错时 E_REGISTRY{io};两种都没有 result.json', async () => {
    const withPrimary = world();
    const a = harness(withPrimary, {
      run: { throws: 'E_BUILD_INCOMPLETE' },
      inRun: () => void (withPrimary.failAt = withPrimary.n + 1),
    });
    expect(await settle(a.go())).toMatchObject({ code: 'E_BUILD_INCOMPLETE' });
    expect(a.spy.warns).toEqual(['error: E_REGISTRY {"reason":"result_io"}\n']);
    expect(withPrimary.exists(resultPath(RUN))).toBe(false);
    const noPrimary = world();
    const b = harness(noPrimary, { inRun: () => void (noPrimary.failAt = noPrimary.n + 1) });
    expect(await settle(b.go())).toMatchObject({ code: 'E_REGISTRY', reason: 'io' });
    expect(b.spy.warns).toEqual(['error: E_REGISTRY {"reason":"result_io"}\n']);
    expect(noPrimary.exists(resultPath(RUN))).toBe(false);
  });
});

describe('不变量(P-W9b):任一失败点之后,登记 / 装配 / 运行计数恒与阶段一致', () => {
  const planArb = fc.record({
    reused: fc.boolean(),
    rootBad: fc.boolean(),
    wireThrows: fc.boolean(),
    runThrows: fc.constantFrom('none', 'E_BUILD_INCOMPLETE', 'E_BUDGET_VETO'),
    denied: fc.subarray([...ALL_LAYERS]),
    tokensFail: fc.boolean(),
    aborted: fc.boolean(),
  });
  it('属性:run_id 复用 / 根核验失败 -> 装配 0、运行 0、result 0;否则装配 1、运行(装配未抛时)1、result 恰一份且终态符合独立判定', async () => {
    await holds(
      fc.asyncProperty(planArb, async (p) => {
        const fs = world();
        if (p.reused) {
          // 崩溃后留下的失联 attempt:只有 start,没有 result
          const reg = buildRegistryOf({
            fs,
            uid: fs.uid,
            root: REG,
            verifyRoot: () => Promise.resolve(),
          });
          await reg.register(buildStartInputOf(facts(RUN)));
        }
        const h = harness(
          fs,
          {
            wireThrows: p.wireThrows,
            run: p.runThrows === 'none' ? 'ok' : { throws: p.runThrows },
            denied: p.denied,
            charged: p.tokensFail ? 'fail' : 3,
          },
          {
            ...(p.aborted ? { signal: AbortSignal.abort() } : {}),
            ...(p.rootBad ? { verifyRoot: () => Promise.reject(new Error('no')) } : {}),
          },
        );
        const r = await settle(h.go());
        const gated = p.reused || p.rootBad;
        if (gated) {
          expect(h.spy).toMatchObject({ wired: 0, runs: 0 });
          expect(fs.exists(resultPath(RUN))).toBe(false);
          expect('ok' in r).toBe(false);
          return;
        }
        expect(h.spy.wired).toBe(1);
        expect(h.spy.runs).toBe(p.wireThrows ? 0 : 1);
        expect(fs.exists(resultPath(RUN))).toBe(true);
        const failed = p.wireThrows || p.runThrows !== 'none';
        const budgetHit = p.denied.some((l) => BUDGET.includes(l));
        let want: string = p.aborted
          ? 'aborted'
          : !failed
            ? 'completed'
            : budgetHit && !p.wireThrows
              ? 'budget_exhausted'
              : 'failed';
        // 装配抛错不看被拒层、不看信号;用量读不到只把 completed 降为 failed
        if (p.wireThrows) want = 'failed';
        else if (p.tokensFail && want === 'completed') want = 'failed';
        expect(resultOf(fs).terminal).toBe(want);
        expect('ok' in r).toBe(!failed);
      }),
      { numRuns: 60 },
    );
  });
});
