import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  aggregateAttempts,
  deriveAggregate,
  K_REQUIRED,
  type AttemptFacts,
} from '../../src/registry/aggregate.js';
import {
  hasAttemptStart,
  recordResult,
  recordScan,
  registerAttemptStart,
} from '../../src/registry/attempt.js';
import {
  ATTEMPT_KINDS,
  computeRunVerdict,
  parseResult,
  parseStart,
  renderResult,
  renderStart,
  type AttemptKind,
  type LeakScanSummary,
  type ResultRecord,
  type StartInput,
  type SynthStartInput,
} from '../../src/registry/records.js';
import { canonicalJson, decodeStrict, sha256Canonical, utf8 } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import {
  AT,
  CORPUS_LOCK,
  depsOf,
  ensure,
  EVAL_LOCK,
  expectReg,
  h40,
  h64,
  judgeOk,
  leakPass,
  okOf,
  outcome,
  PAIRS,
  QUERY,
  REG,
  reseal,
  thrown,
  runAttempt,
  settled,
  smokeOk,
  startInput,
  synthStartInput,
  world,
} from './env.js';

/** KW5 真跑接线块 A2(CONTRACT §19.26-wa2 占位):登记库补 judge_quality / smoke 两个 kind。 */

const SYNTH = ['judge_quality', 'smoke'] as const;
const parsedOf = (bytes: Uint8Array): Record<string, unknown> =>
  JSON.parse(decodeStrict(bytes)) as Record<string, unknown>;
const RUN = 'run-w1';
const REC = (reason: string): { code: string; reason: string } => ({
  code: 'E_REGISTRY',
  reason,
});
// 独立于被测常量表的期望值(契约:build 1 / eval 3 / judge_quality 3 / smoke 1)
const EXPECT_K: Record<AttemptKind, number> = { build: 1, eval: 3, judge_quality: 3, smoke: 1 };

const settledAgg = (
  ...a: Parameters<typeof aggregateAttempts>
): ReturnType<typeof aggregateAttempts> => settled(aggregateAttempts(...a));

describe('既有 build / eval 记录字节不变(golden)', () => {
  const seal = (o: Record<string, unknown>): string =>
    `${canonicalJson({ ...o, self_sha256: sha256Canonical(o) })}\n`;
  // 字段全部取字面量:任何对既有键集 / 字段形状的改动都会让字节不等
  const common = {
    kw_attempt_registry: 1,
    row: 'start',
    run_id: RUN,
    run_location: 'local',
    model: 'model-a',
    adapter: 'adapter-a',
    protocol: 'protocol-a',
    wire_version: 'wire-1',
    endpoint_origin_sha256: h64('origin'),
    prompt_versions: { extract: 'p1', verify: 'p2' },
    started_at: AT,
    budget_confirmation_ref: {
      quota_id: h64('quota'),
      plan_sha256: h64('plan'),
      confirmation_sha256: h64('confirm'),
    },
    public_exception_authorized: true,
    gates: { g1: 'passed', g2: 'passed' },
    tool_version: 'kw-test',
    tool_commit_sha: h40('tool'),
  };
  it.each([['build'], ['eval']] as const)('%s:start 字节与手写键集逐字节相等', (kind) => {
    const { bytes } = renderStart(startInput(RUN, {}, kind));
    const facts = {
      retention: 'unconfirmed',
      logs_include_body: 'unconfirmed',
      visibility_scope: 'unconfirmed',
      third_party_forwarding: 'unconfirmed',
    };
    const want = seal({
      ...common,
      endpoint_facts: facts,
      kind,
      corpus_commit_sha: h40('commit'),
      corpus_lock_sha256: CORPUS_LOCK,
      eval_lock_sha256: kind === 'eval' ? EVAL_LOCK : null,
    });
    expect(decodeStrict(bytes)).toBe(want);
  });
});

describe('合成批 start:按 kind 分键集', () => {
  it.each(SYNTH)('%s:往返;无任何语料键,带 pairs_sha256;冻结', (kind) => {
    const { bytes, record } = ensure(() => renderStart(synthStartInput(RUN, {}, kind)));
    expect(ensure(() => parseStart(bytes))).toEqual(record);
    const o = parsedOf(bytes);
    for (const k of ['corpus_commit_sha', 'corpus_lock_sha256', 'eval_lock_sha256'])
      expect(k in o, k).toBe(false);
    expect(o['pairs_sha256']).toBe(PAIRS);
    expect(o['kind']).toBe(kind);
    expect(Object.isFrozen(record)).toBe(true);
  });

  const synthCases: Array<[string, (i: Record<string, unknown>) => void]> = [
    ['带语料锁', (i) => (i['corpus_lock_sha256'] = CORPUS_LOCK)],
    ['带语料提交', (i) => (i['corpus_commit_sha'] = h40('c'))],
    ['带题集锁', (i) => (i['eval_lock_sha256'] = null)],
    ['缺 pairs_sha256', (i) => delete i['pairs_sha256']],
    ['pairs_sha256 非十六进制', (i) => (i['pairs_sha256'] = 'zz')],
    ['pairs_sha256 过短', (i) => (i['pairs_sha256'] = PAIRS.slice(1))],
    ['多余键', (i) => (i['extra'] = 1)],
  ];
  it.each(synthCases)('合成批输入非法被拒(input):%s', async (_t, mut) => {
    const i = { ...synthStartInput(RUN) } as Record<string, unknown>;
    mut(i);
    const r = await outcome(
      Promise.resolve().then(() => renderStart(i as unknown as SynthStartInput)),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect([r.code, r.reason]).toEqual(['E_REGISTRY', 'input']);
  });
  const corpusCases: Array<[string, (i: Record<string, unknown>) => void]> = [
    [
      'build 带 pairs_sha256',
      (i) => ((i['kind'] = 'build'), (i['eval_lock_sha256'] = null), (i['pairs_sha256'] = PAIRS)),
    ],
    ['eval 缺语料锁', (i) => delete i['corpus_lock_sha256']],
    ['eval 带 pairs_sha256', (i) => (i['pairs_sha256'] = PAIRS)],
    ['合成 kind 配语料键集', (i) => (i['kind'] = 'judge_quality')],
  ];
  it.each(corpusCases)('语料批输入键集错配被拒(input):%s', async (_t, mut) => {
    const i = { ...startInput(RUN) } as Record<string, unknown>;
    mut(i);
    const r = await outcome(Promise.resolve().then(() => renderStart(i as unknown as StartInput)));
    expect(r.ok).toBe(false);
    if (!r.ok) expect([r.code, r.reason]).toEqual(['E_REGISTRY', 'input']);
  });

  it('解析侧同样按 kind 选键集:把合法记录的 kind 换成另一类并重算自摘要 -> record', () => {
    const syn = parsedOf(ensure(() => renderStart(synthStartInput(RUN))).bytes);
    const cor = parsedOf(renderStart(startInput(RUN)).bytes);
    const swaps: Array<[string, Record<string, unknown>]> = [
      ['合成记录改叫 build', { ...syn, kind: 'build' }],
      ['合成记录改叫 eval', { ...syn, kind: 'eval' }],
      ['语料记录改叫 smoke', { ...cor, kind: 'smoke' }],
      ['语料记录改叫 judge_quality', { ...cor, kind: 'judge_quality' }],
      ['合成记录补语料锁', { ...syn, corpus_lock_sha256: CORPUS_LOCK }],
      ['语料记录补 pairs_sha256', { ...cor, pairs_sha256: PAIRS }],
    ];
    for (const [t, o] of swaps)
      expect(
        thrown(() => parseStart(reseal(o))),
        t,
      ).toEqual(REC('record'));
    // 对照:不改任何字段重算自摘要,仍可解析
    expect(ensure(() => parseStart(reseal(syn)))).toBeDefined();
    expect(ensure(() => parseStart(reseal(cor)))).toBeDefined();
  });

  it('pairs_sha256 的每一个字节翻转 -> 自摘要不符被拒', () => {
    const bytes = ensure(() => renderStart(synthStartInput(RUN))).bytes;
    const text = decodeStrict(bytes);
    const at = text.indexOf(PAIRS);
    expect(at).toBeGreaterThan(0);
    for (let n = 0; n < 64; n++) {
      const flipped =
        text.slice(0, at + n) + (text[at + n] === '0' ? '1' : '0') + text.slice(at + n + 1);
      expect(
        thrown(() => parseStart(utf8(flipped))),
        `pos ${n}`,
      ).toEqual(REC('record'));
    }
  });
});

describe('合成批 result:outcome 白名单', () => {
  const ctxOf = (
    kind: AttemptKind,
  ): { kind: AttemptKind; run_id: string; start_sha256: string } => ({
    kind,
    run_id: RUN,
    start_sha256: h64('s'),
  });
  it('judge_quality = {passed, accepted};smoke = {round_trip_ok};往返', () => {
    const j = ensure(() => renderResult(ctxOf('judge_quality'), judgeOk));
    expect(ensure(() => parseResult(j.bytes, ctxOf('judge_quality')))).toEqual(j.record);
    expect(Object.keys(parsedOf(j.bytes)['outcome'] as object).sort()).toEqual([
      'accepted',
      'passed',
    ]);
    const s = ensure(() => renderResult(ctxOf('smoke'), smokeOk));
    expect(ensure(() => parseResult(s.bytes, ctxOf('smoke')))).toEqual(s.record);
    expect(Object.keys(parsedOf(s.bytes)['outcome'] as object)).toEqual(['round_trip_ok']);
  });
  it('别的 kind 的形状放进来即拒(解析与渲染两侧),含非布尔值', () => {
    const rows: Array<[AttemptKind, unknown]> = [
      ['judge_quality', { round_trip_ok: true }],
      ['judge_quality', { passed: true }],
      ['judge_quality', { passed: true, accepted: 'yes' }],
      ['judge_quality', { published: true, failed_ratio_ok: true }],
      ['smoke', { passed: true, accepted: true }],
      ['smoke', { round_trip_ok: 1 }],
      ['smoke', {}],
      ['build', { passed: true, accepted: true }],
      ['eval', { round_trip_ok: true }],
    ];
    for (const [kind, o] of rows) {
      const input = { ...judgeOk, outcome: o } as never;
      expect(
        thrown(() => renderResult(ctxOf(kind), input)),
        JSON.stringify([kind, o]),
      ).toEqual(REC('input'));
      // 解析侧:同一份错配 outcome 重算自摘要后仍被拒(合法记录的 outcome 换成别的形状)
      const base = parsedOf(ensure(() => renderResult(ctxOf(kind), okOf(kind))).bytes);
      expect(
        thrown(() => parseResult(reseal({ ...base, outcome: o }), ctxOf(kind))),
        JSON.stringify(['parse', kind, o]),
      ).toEqual(REC('record'));
    }
  });
});

describe('computeRunVerdict:合成批仍是「唯一 pass 组合」', () => {
  const leaks: LeakScanSummary[] = (['pass', 'hit', 'failed', 'absent'] as const).flatMap((v) =>
    [leakPass.seal_id, null].flatMap((seal) =>
      [leakPass.pass_sha256, null].map(
        (pas) =>
          ({
            verdict: v,
            seal_id: seal,
            pass_sha256: pas,
            surfaces: v === 'pass' ? ['data_dir'] : [],
          }) as unknown as LeakScanSummary,
      ),
    ),
  );
  const resultsOf = (kind: 'judge_quality' | 'smoke'): Array<ResultRecord | null> => {
    const outs =
      kind === 'smoke'
        ? [true, false].map((b) => ({ round_trip_ok: b }))
        : [true, false].flatMap((a) => [true, false].map((b) => ({ passed: a, accepted: b })));
    return [
      null,
      ...(['completed', 'aborted', 'budget_exhausted', 'failed'] as const).flatMap((terminal) =>
        outs.map(
          (outcome) => ({ terminal, tokens_charged: 1, outcome }) as unknown as ResultRecord,
        ),
      ),
    ];
  };
  it.each(SYNTH)('%s:全覆盖(笛卡尔),恰一种组合通过', (kind) => {
    const passing: string[] = [];
    for (const r of resultsOf(kind))
      for (const l of leaks)
        if (computeRunVerdict(kind, r, l) === 'pass')
          passing.push(JSON.stringify({ r: r?.terminal, o: r?.outcome, l: l.verdict }));
    const okOutcome = kind === 'smoke' ? { round_trip_ok: true } : { passed: true, accepted: true };
    expect(passing).toEqual([JSON.stringify({ r: 'completed', o: okOutcome, l: 'pass' })]);
  });
  it('别的 kind 的 outcome 形状不会被当成通过(judge_quality 看 smoke 的形状等)', () => {
    const mk = (outcome: object): ResultRecord =>
      ({ terminal: 'completed', tokens_charged: 1, outcome }) as unknown as ResultRecord;
    expect(computeRunVerdict('judge_quality', mk({ round_trip_ok: true }), leakPass)).toBe('fail');
    expect(computeRunVerdict('smoke', mk({ passed: true, accepted: true }), leakPass)).toBe('fail');
    expect(computeRunVerdict('eval', mk({ passed: true, accepted: true }), leakPass)).toBe('fail');
    expect(computeRunVerdict('build', mk({ round_trip_ok: true }), leakPass)).toBe('fail');
  });
});

describe('k 常量:一处,四个 kind', () => {
  it('K_REQUIRED 与契约一致:build 1 / eval 3 / judge_quality 3 / smoke 1,键集恰为四个 kind', () => {
    expect(K_REQUIRED).toEqual(EXPECT_K);
    expect([...ATTEMPT_KINDS].sort()).toEqual(Object.keys(EXPECT_K).sort());
    expect(Object.isFrozen(K_REQUIRED)).toBe(true);
  });
  it('属性:对四个 kind 任意事实集,pass <=> 完整且未取代的 attempt 数 >= k 且全部未取代者皆 pass(k 取独立的期望表)', async () => {
    const arb = fc.array(
      fc.record({
        state: fc.constantFrom<AttemptFacts['state']>('complete', 'complete', 'incomplete', 'lost'),
        verdict: fc.constantFrom<AttemptFacts['verdict']>('pass', 'pass', 'fail'),
        superseded: fc.boolean(),
      }),
      { maxLength: 7 },
    );
    await holds(
      fc.property(fc.constantFrom(...ATTEMPT_KINDS), arb, (kind, xs) => {
        const facts = xs.map((x, i) => ({ run_id: `r${String(i).padStart(3, '0')}`, ...x }));
        const live = facts.filter((f) => !f.superseded);
        const complete = live.filter((f) => f.state === 'complete');
        const expected =
          complete.length >= EXPECT_K[kind] &&
          live.every((f) => f.state === 'complete' && f.verdict === 'pass');
        const a = deriveAggregate(kind, facts);
        expect(a.k_required).toBe(EXPECT_K[kind]);
        expect(a.worst).toBe(expected ? 'pass' : 'fail');
      }),
      { numRuns: 300 },
    );
  });
  it('属性:恰 k-1 个完整 pass 不过,恰 k 个过(每个 kind;含 smoke = 1 / judge_quality = 3 的边界)', async () => {
    await holds(
      fc.property(fc.constantFrom(...ATTEMPT_KINDS), (kind) => {
        const mk = (n: number): AttemptFacts[] =>
          Array.from({ length: n }, (_, i) => ({
            run_id: `r${i}`,
            state: 'complete' as const,
            verdict: 'pass' as const,
            superseded: false,
          }));
        expect(deriveAggregate(kind, mk(EXPECT_K[kind] - 1)).worst).toBe('fail');
        expect(deriveAggregate(kind, mk(EXPECT_K[kind])).worst).toBe('pass');
      }),
    );
  });
});

describe('合成批 聚合(真登记库)', () => {
  it('smoke:一个完整 pass 即过;judge_quality:需 3 个,2 个不过;两 kind 与语料批互不计入', async () => {
    const fs = world();
    const d = depsOf(fs);
    await runAttempt(d, 'run-s1', 'scan', { kind: 'smoke' });
    expect(await settledAgg(d, QUERY.smoke)).toMatchObject({
      worst: 'pass',
      k_required: 1,
      k_complete: 1,
    });
    expect((await settledAgg(d, QUERY.judge_quality)).attempts).toEqual([]);
    expect((await settledAgg(d, QUERY.eval)).attempts).toEqual([]);
    await runAttempt(d, 'run-j1', 'scan', { kind: 'judge_quality' });
    await runAttempt(d, 'run-j2', 'scan', { kind: 'judge_quality' });
    expect(await settledAgg(d, QUERY.judge_quality)).toMatchObject({
      worst: 'fail',
      k_required: 3,
      k_complete: 2,
    });
    await runAttempt(d, 'run-j3', 'scan', { kind: 'judge_quality' });
    expect((await settledAgg(d, QUERY.judge_quality)).worst).toBe('pass');
    // 语料批的聚合照旧:不计入合成批,也不被合成批干扰
    expect((await settledAgg(d, QUERY.build)).attempts).toEqual([]);
  });

  it('superseded:pairs_sha256 与当前不同即被取代(列出,不计 k、不计最差一次);不写盘', async () => {
    const fs = world();
    const d = depsOf(fs);
    const old = h64('old-pairs');
    await runAttempt(d, 'run-o1', 'start', { kind: 'judge_quality', start: { pairs_sha256: old } });
    await runAttempt(d, 'run-o2', 'scan', { kind: 'judge_quality', start: { pairs_sha256: old } });
    for (const id of ['run-n1', 'run-n2', 'run-n3'])
      await runAttempt(d, id, 'scan', { kind: 'judge_quality' });
    const before = fs.walk(REG);
    const a = await settledAgg(d, QUERY.judge_quality);
    expect(a.superseded).toEqual(['run-o1', 'run-o2']);
    expect(a.k_complete).toBe(3);
    expect(a.worst).toBe('pass');
    expect(fs.walk(REG)).toEqual(before);
    // 当前对集换成另一把:全部被取代 -> k 不足 -> fail
    const b = await settledAgg(d, {
      kind: 'judge_quality',
      current: { pairs_sha256: h64('newer') },
    });
    expect(b).toMatchObject({ worst: 'fail', k_complete: 0 });
    expect(b.superseded).toHaveLength(5);
  });

  it('失联 / 未完成 / 扫描命中:按 fail 计入最差一次', async () => {
    const fs = world();
    const d = depsOf(fs);
    await runAttempt(d, 'run-s1', 'scan', { kind: 'smoke' });
    await runAttempt(d, 'run-s2', 'start', { kind: 'smoke' });
    const lost = await settledAgg(d, QUERY.smoke);
    expect(lost.worst).toBe('fail');
    expect(lost.attempts.find((x) => x.run_id === 'run-s2')).toMatchObject({ state: 'lost' });
    const fs2 = world();
    const d2 = depsOf(fs2);
    await runAttempt(d2, 'run-s1', 'scan', {
      kind: 'smoke',
      leak: { ...leakPass, verdict: 'hit', pass_sha256: null },
    });
    expect((await settledAgg(d2, QUERY.smoke)).worst).toBe('fail');
    const fs3 = world();
    const d3 = depsOf(fs3);
    await runAttempt(d3, 'run-s1', 'scan', {
      kind: 'smoke',
      result: { ...smokeOk, outcome: { round_trip_ok: false } },
    });
    expect((await settledAgg(d3, QUERY.smoke)).worst).toBe('fail');
  });

  it('查询形状:合成批只认 pairs_sha256(混带语料键 / 缺 / 非十六进制 -> current);语料批的既有查询形状不变', async () => {
    const d = depsOf(world());
    const bad = [
      { kind: 'smoke', current: { pairs_sha256: PAIRS, corpus_lock_sha256: CORPUS_LOCK } },
      { kind: 'smoke', current: { corpus_lock_sha256: CORPUS_LOCK, eval_lock_sha256: null } },
      { kind: 'judge_quality', current: { pairs_sha256: 'zz' } },
      { kind: 'judge_quality', current: {} },
      { kind: 'judge_quality', current: undefined },
      { kind: 'bogus', current: { pairs_sha256: PAIRS } },
    ];
    for (const q of bad) await expectReg(aggregateAttempts(d, q as never), 'current');
    const ok = await outcome(aggregateAttempts(d, QUERY.build));
    expect(ok.ok).toBe(true);
  });

  it('不同 kind 的 start 同目录并存:读取时按各自 kind 的键集校验(合成记录被改成语料键集 -> 整体抛 record)', async () => {
    const fs = world();
    const d = depsOf(fs);
    await runAttempt(d, 'run-s1', 'scan', { kind: 'smoke' });
    const p = `${REG}/run-s1/start.json`;
    const o = parsedOf(new Uint8Array(fs.bytes(p)));
    fs.overwrite(p, reseal({ ...o, kind: 'build' }));
    await expectReg(aggregateAttempts(d, QUERY.smoke), 'record');
  });
});

describe('登记幂等与 hasAttemptStart', () => {
  it('属性:对任意 kind 与对集摘要,同一份 input 重复登记 -> 字节不变、签发物摘要相同;不同 input -> run_id_reused,磁盘字节不变', async () => {
    await holds(
      fc.asyncProperty(
        fc.constantFrom(...SYNTH),
        fc.array(fc.constantFrom(...'0123456789abcdef'), { minLength: 64, maxLength: 64 }),
        async (kind, hex) => {
          const fs = world();
          const d = depsOf(fs);
          const input = synthStartInput(RUN, { pairs_sha256: hex.join('') }, kind);
          const a = await settled(registerAttemptStart(d, input));
          const path = `${REG}/${RUN}/start.json`;
          const before = Buffer.from(fs.bytes(path));
          const b = await settled(registerAttemptStart(d, { ...input }));
          expect(b.start_sha256).toBe(a.start_sha256);
          expect(fs.bytes(path).equals(before)).toBe(true);
          const other = await outcome(registerAttemptStart(d, { ...input, model: 'model-b' }));
          expect(other.ok).toBe(false);
          if (!other.ok) expect(other.reason).toBe('run_id_reused');
          expect(fs.bytes(path).equals(before)).toBe(true);
        },
      ),
      { numRuns: 40 },
    );
  });
  it('recordResult / recordScan 对合成 kind:写一次(重放字节不变,不同 -> write_once);run_verdict 由 kind 的判定派生', async () => {
    const fs = world();
    const d = depsOf(fs);
    const cap = await settled(registerAttemptStart(d, synthStartInput(RUN, {}, 'smoke')));
    const r1 = await settled(recordResult(d, cap, smokeOk));
    expect((await settled(recordResult(d, cap, smokeOk))).result_sha256).toBe(r1.result_sha256);
    await expectReg(
      recordResult(d, cap, { ...smokeOk, outcome: { round_trip_ok: false } }),
      'write_once',
    );
    // 形状错(judge 的形状进 smoke)-> input,磁盘不变
    const s = await settled(recordScan(d, { run_id: RUN, leak_scan: leakPass, at: AT }));
    expect(s.run_verdict).toBe('pass');
    await expectReg(
      recordScan(d, { run_id: RUN, leak_scan: { ...leakPass, surfaces: ['x_y'] }, at: AT }),
      'write_once',
    );
    const fs2 = world();
    const d2 = depsOf(fs2);
    const cap2 = await settled(registerAttemptStart(d2, synthStartInput(RUN, {}, 'smoke')));
    await expectReg(recordResult(d2, cap2, judgeOk), 'input');
    expect(fs2.names(`${REG}/${RUN}`)).toEqual(['start.json']);
  });
  it('hasAttemptStart:未登记 false(含 run 目录不存在 / 空目录);登记后 true;run_id 形状错 -> input;核验器拒 -> root', async () => {
    const fs = world();
    const d = depsOf(fs);
    expect(await hasAttemptStart(d, RUN)).toBe(false);
    fs.mkdirp(`${REG}/${RUN}`, 0o700);
    fs.commit();
    expect(await hasAttemptStart(d, RUN)).toBe(false);
    await registerAttemptStart(d, startInput(RUN));
    expect(await hasAttemptStart(d, RUN)).toBe(true);
    await expectReg(hasAttemptStart(d, 'Bad_ID'), 'input');
    await expectReg(
      hasAttemptStart(
        depsOf(fs, {
          verifyRoot: () => Promise.reject(new Error('x')),
        }),
        RUN,
      ),
      'root',
    );
  });
  it('okOf 覆盖每个 kind 的全通过终态(夹具自检:四个 kind 的完整 attempt 都判 pass)', () => {
    for (const kind of ATTEMPT_KINDS) {
      const r = renderResult({ kind, run_id: RUN, start_sha256: h64('s') }, okOf(kind)).record;
      expect(computeRunVerdict(kind, r, leakPass), kind).toBe('pass');
    }
  });
});
