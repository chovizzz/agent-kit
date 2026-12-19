import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  aggregateAttempts,
  deriveAggregate,
  K_REQUIRED,
  MAX_ATTEMPTS,
  type AttemptFacts,
} from '../../src/registry/aggregate.js';
import { recordResult, recordScan, registerAttemptStart } from '../../src/registry/attempt.js';
import {
  digestOf,
  renderResult,
  renderStart,
  type LeakScanSummary,
  type ResultInput,
} from '../../src/registry/records.js';
import { decodeStrict } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import {
  AT,
  CORPUS_LOCK,
  depsOf,
  evalOk,
  expectReg,
  h64,
  leakHit,
  leakPass,
  outcome,
  QUERY,
  REG,
  reseal,
  runAttempt,
  startInput,
  world,
} from './env.js';

/** KW5 S5.2b-3(CONTRACT §19.23):聚合语义、摘要链、不丢失、崩溃枚举。 */

const fact = (
  run_id: string,
  state: AttemptFacts['state'],
  verdict: AttemptFacts['verdict'],
  superseded = false,
): AttemptFacts => ({ run_id, state, verdict, superseded });
const pass = (id: string, sup = false): AttemptFacts => fact(id, 'complete', 'pass', sup);

describe('deriveAggregate(纯函数)', () => {
  it('k 完整性:eval 需 3 个完整且全 pass;不足 / 含失联 / 含未完成 / 含 fail 一律 fail', () => {
    expect(K_REQUIRED).toEqual({ build: 1, eval: 3, judge_quality: 3, smoke: 1 });
    const three = [pass('r1'), pass('r2'), pass('r3')];
    const a = deriveAggregate('eval', three);
    expect([a.worst, a.k_required, a.k_complete]).toEqual(['pass', 3, 3]);
    expect(deriveAggregate('eval', three.slice(0, 2)).worst).toBe('fail');
    expect(deriveAggregate('eval', [...three, pass('r4')]).worst).toBe('pass');
    expect(deriveAggregate('eval', [...three, fact('r4', 'lost', 'fail')]).worst).toBe('fail');
    expect(deriveAggregate('eval', [...three, fact('r4', 'incomplete', 'fail')]).worst).toBe(
      'fail',
    );
    expect(deriveAggregate('eval', [...three, fact('r4', 'complete', 'fail')]).worst).toBe('fail');
    expect(deriveAggregate('eval', []).worst).toBe('fail');
  });
  it('失联 / 未完成按 fail 计,不论传入的 verdict 写什么', () => {
    for (const state of ['lost', 'incomplete'] as const) {
      const a = deriveAggregate('eval', [
        pass('r1'),
        pass('r2'),
        pass('r3'),
        fact('r4', state, 'pass'),
      ]);
      expect(a.worst).toBe('fail');
      expect(a.attempts.find((x) => x.run_id === 'r4')?.verdict).toBe('fail');
    }
  });
  it('build:k_required = 1;至少一个完整且全部未取代 attempt 皆 pass;空集 / 含失联 -> fail', () => {
    expect(deriveAggregate('build', [pass('r1')]).worst).toBe('pass');
    expect(deriveAggregate('build', []).worst).toBe('fail');
    expect(deriveAggregate('build', [pass('r1'), fact('r2', 'lost', 'fail')]).worst).toBe('fail');
    expect(deriveAggregate('build', [pass('r1'), pass('r2')]).worst).toBe('pass');
    expect(deriveAggregate('build', [fact('r1', 'complete', 'fail')]).worst).toBe('fail');
  });
  it('superseded:列出但不参与最差一次与 k 计数;全被取代 -> k 不足 -> fail', () => {
    const a = deriveAggregate('eval', [
      pass('r1'),
      pass('r2'),
      pass('r3'),
      fact('r0', 'complete', 'fail', true),
      fact('r9', 'lost', 'fail', true),
    ]);
    expect(a.worst).toBe('pass');
    expect(a.superseded).toEqual(['r0', 'r9']);
    expect(a.attempts.map((x) => x.run_id)).toEqual(['r0', 'r1', 'r2', 'r3', 'r9']);
    expect(
      deriveAggregate('eval', [pass('r1', true), pass('r2', true), pass('r3', true)]).worst,
    ).toBe('fail');
  });

  const arbFacts = fc
    .array(
      fc.record({
        state: fc.constantFrom<AttemptFacts['state']>('complete', 'complete', 'incomplete', 'lost'),
        verdict: fc.constantFrom<AttemptFacts['verdict']>('pass', 'pass', 'fail'),
        superseded: fc.boolean(),
      }),
      { maxLength: 8 },
    )
    .map((xs) => xs.map((x, i) => ({ run_id: `r${String(i).padStart(3, '0')}`, ...x })));
  const arbOne = fc.record({
    state: fc.constantFrom<AttemptFacts['state']>('complete', 'incomplete', 'lost'),
    verdict: fc.constantFrom<AttemptFacts['verdict']>('pass', 'fail'),
    superseded: fc.boolean(),
  });
  const rank = (w: string): number => (w === 'pass' ? 1 : 0);

  it('P8 聚合单调:新增非 pass 的 attempt 永不让结论变好;已满足 k 时新增任何 attempt 都不会变好', async () => {
    await holds(
      fc.property(arbFacts, arbOne, fc.constantFrom('build', 'eval'), (s, x0, kind) => {
        const x = { run_id: 'zzz', ...x0 };
        const before = deriveAggregate(kind, s);
        const after = deriveAggregate(kind, [...s, x]);
        const nonPass = x.superseded || !(x.state === 'complete' && x.verdict === 'pass');
        if (nonPass) expect(rank(after.worst)).toBeLessThanOrEqual(rank(before.worst));
        if (before.k_complete >= before.k_required)
          expect(rank(after.worst)).toBeLessThanOrEqual(rank(before.worst));
      }),
      { numRuns: 300 },
    );
  });
  it('P8 集合顺序置换不变(含整体倒序与按种子的随机置换;置换确实改变了顺序)', async () => {
    // 按种子的 Fisher–Yates(线性同余);同长 run_id 的多项式哈希加同一偏移不改变次序,不能用来置换
    const shuffle = <T>(a: readonly T[], seed: number): T[] => {
      const r = [...a];
      let x = seed | 0 || 1;
      for (let i = r.length - 1; i > 0; i--) {
        x = (Math.imul(x, 1103515245) + 12345) | 0;
        const j = (x >>> 0) % (i + 1);
        [r[i], r[j]] = [r[j] as T, r[i] as T];
      }
      return r;
    };
    let moved = 0;
    await holds(
      fc.property(arbFacts, fc.constantFrom('build', 'eval'), fc.integer(), (s, kind, seed) => {
        const rnd = shuffle(s, seed);
        const rev = [...s].reverse();
        if (rnd.some((x, i) => x.run_id !== s[i]?.run_id)) moved++;
        expect(deriveAggregate(kind, rnd)).toEqual(deriveAggregate(kind, s));
        expect(deriveAggregate(kind, rev)).toEqual(deriveAggregate(kind, s));
      }),
      { numRuns: 200 },
    );
    expect(moved).toBeGreaterThan(20);
  });
  it('P8 备注:字面「加 attempt 永不变好」在 k 不足时不成立(第 3 个 pass 让 fail 变 pass),成立范围见契约', () => {
    const two = [pass('r1'), pass('r2')];
    expect(deriveAggregate('eval', two).worst).toBe('fail');
    expect(deriveAggregate('eval', [...two, pass('r3')]).worst).toBe('pass');
  });
});

describe('aggregateAttempts(落盘)', () => {
  it('eval 三个完整 pass -> pass;各状态:仅 start = lost;start+result = incomplete;三者齐 = complete;失联 / 未完成计 fail', async () => {
    const fs = world();
    const d = depsOf(fs);
    for (const id of ['run-a1', 'run-b2', 'run-c3']) await runAttempt(d, id, 'scan');
    expect(await aggregateAttempts(d, QUERY.eval)).toMatchObject({
      worst: 'pass',
      k_complete: 3,
      k_required: 3,
    });
    await runAttempt(d, 'run-d4', 'start');
    const lost = await aggregateAttempts(d, QUERY.eval);
    expect(lost.worst).toBe('fail');
    expect(lost.attempts.find((x) => x.run_id === 'run-d4')).toEqual({
      run_id: 'run-d4',
      state: 'lost',
      verdict: 'fail',
    });
    const fs2 = world();
    const d2 = depsOf(fs2);
    for (const id of ['run-a1', 'run-b2', 'run-c3']) await runAttempt(d2, id, 'scan');
    await runAttempt(d2, 'run-d4', 'result');
    const inc = await aggregateAttempts(d2, QUERY.eval);
    expect(inc.worst).toBe('fail');
    expect(inc.attempts.find((x) => x.run_id === 'run-d4')?.state).toBe('incomplete');
  });

  it('扫描命中 / 终态非 completed / outcome 不全真 -> 该 attempt fail,最差一次 fail', async () => {
    const variants: Array<{ leak?: LeakScanSummary; result?: ResultInput }> = [
      { leak: leakHit },
      { result: { ...evalOk, terminal: 'aborted' as const } },
      { result: { ...evalOk, outcome: { ...evalOk.outcome, passed: false } } },
      {
        result: {
          ...evalOk,
          outcome: {
            passed: true,
            identity_proof: 'failed' as const,
            thresholds_passed: { a: true },
          },
        },
      },
      {
        result: {
          ...evalOk,
          outcome: {
            passed: true,
            identity_proof: 'ok' as const,
            thresholds_passed: { a: true, b: false },
          },
        },
      },
    ];
    for (const v of variants) {
      const fs = world();
      const d = depsOf(fs);
      await runAttempt(d, 'run-a1', 'scan', v);
      await runAttempt(d, 'run-b2', 'scan');
      await runAttempt(d, 'run-c3', 'scan');
      const a = await aggregateAttempts(d, QUERY.eval);
      expect(a.worst, JSON.stringify(v)).toBe('fail');
      expect(a.attempts[0]).toMatchObject({ run_id: 'run-a1', state: 'complete', verdict: 'fail' });
    }
  });

  it('build:一个完整 pass 即可;种类不同的 attempt 不计入(但仍被校验);eval 与 build 互不干扰', async () => {
    const fs = world();
    const d = depsOf(fs);
    await runAttempt(d, 'run-b1', 'scan', { kind: 'build' });
    expect(await aggregateAttempts(d, QUERY.build)).toMatchObject({
      worst: 'pass',
      k_required: 1,
      k_complete: 1,
    });
    expect((await aggregateAttempts(d, QUERY.eval)).attempts).toEqual([]);
    await runAttempt(d, 'run-b2', 'start', { kind: 'build' });
    expect((await aggregateAttempts(d, QUERY.build)).worst).toBe('fail');
    for (const id of ['run-e1', 'run-e2', 'run-e3']) await runAttempt(d, id, 'scan');
    expect((await aggregateAttempts(d, QUERY.eval)).worst).toBe('pass');
  });

  it('superseded 聚合时派生:build 看语料锁;eval 看题集锁或语料锁;不写盘;被取代的仍列出', async () => {
    const fs = world();
    const d = depsOf(fs);
    const old = h64('old-lock');
    await runAttempt(d, 'run-o1', 'start', { kind: 'build', start: { corpus_lock_sha256: old } });
    await runAttempt(d, 'run-n2', 'scan', { kind: 'build' });
    const before = fs.walk(REG);
    const b = await aggregateAttempts(d, QUERY.build);
    expect(b.worst).toBe('pass');
    expect(b.superseded).toEqual(['run-o1']);
    expect(fs.walk(REG)).toEqual(before);
    // eval:题集锁变 / 语料锁变,任一不符即被取代
    const fs2 = world();
    const d2 = depsOf(fs2);
    await runAttempt(d2, 'run-a1', 'scan', { start: { eval_lock_sha256: h64('old-eval') } });
    await runAttempt(d2, 'run-b2', 'scan', { start: { corpus_lock_sha256: old } });
    for (const id of ['run-c3', 'run-d4', 'run-e5']) await runAttempt(d2, id, 'scan');
    const e = await aggregateAttempts(d2, QUERY.eval);
    expect(e.superseded).toEqual(['run-a1', 'run-b2']);
    expect(e.worst).toBe('pass');
    expect(e.k_complete).toBe(3);
    // 当前锁换成另一把:全部被取代 -> k 不足 -> fail
    const e2 = await aggregateAttempts(d2, {
      kind: 'eval',
      current: { corpus_lock_sha256: CORPUS_LOCK, eval_lock_sha256: h64('newer') },
    });
    expect(e2.worst).toBe('fail');
    expect(e2.k_complete).toBe(0);
  });

  it('查询形状:kind 未知 / 缺锁 / 非十六进制 -> current', async () => {
    const d = depsOf(world());
    const bad = [
      { kind: 'smoke', current: QUERY.eval.current },
      { kind: 'eval', current: { corpus_lock_sha256: CORPUS_LOCK, eval_lock_sha256: null } },
      { kind: 'build', current: { corpus_lock_sha256: 'zz', eval_lock_sha256: null } },
      { kind: 'eval', current: undefined },
    ];
    for (const q of bad) await expectReg(aggregateAttempts(d, q as never), 'current');
  });
});

describe('条目形状 / 摘要链(整体抛 E_REGISTRY,不是忽略)', () => {
  const two = async (): Promise<ReturnType<typeof world>> => {
    const fs = world();
    const d = depsOf(fs);
    await runAttempt(d, 'run-a1', 'scan');
    await runAttempt(d, 'run-b2', 'scan');
    return fs;
  };
  it.each([
    ['根下有普通文件', (fs: ReturnType<typeof world>) => fs.writeFile(`${REG}/notes.txt`, 'x')],
    [
      '根下目录名不是 run_id',
      (fs: ReturnType<typeof world>) => fs.mkdirp(`${REG}/Bad_Name`, 0o700),
    ],
    [
      '根下 run_id 形状的符号链接',
      (fs: ReturnType<typeof world>) => fs.symlink(`${REG}/run-s9`, '/x'),
    ],
    [
      'run 目录里有多余文件',
      (fs: ReturnType<typeof world>) => fs.writeFile(`${REG}/run-a1/extra.json`, 'x'),
    ],
    [
      'run 目录里 .tmp- 是目录',
      (fs: ReturnType<typeof world>) => fs.mkdirp(`${REG}/run-a1/.tmp-x`, 0o700),
    ],
    [
      'start.json 是符号链接',
      (fs: ReturnType<typeof world>) => {
        fs.remove(`${REG}/run-a1/start.json`);
        fs.symlink(`${REG}/run-a1/start.json`, `${REG}/run-b2/start.json`);
      },
    ],
  ])('%s -> entry', async (_t, mutate) => {
    const fs = await two();
    mutate(fs);
    await expectReg(aggregateAttempts(depsOf(fs), QUERY.eval), 'entry');
  });

  it('崩溃残留(.tmp- 普通文件)与空 run 目录:不是错误;空目录不算 attempt(start 从未发布 = 没有请求)', async () => {
    const fs = await two();
    fs.writeFile(`${REG}/run-a1/.tmp-n77`, 'half');
    fs.mkdirp(`${REG}/run-e0`, 0o700);
    fs.mkdirp(`${REG}/run-t7`, 0o700);
    fs.writeFile(`${REG}/run-t7/.tmp-n78`, 'half');
    const a = await aggregateAttempts(depsOf(fs), QUERY.eval);
    expect(a.attempts.map((x) => x.run_id)).toEqual(['run-a1', 'run-b2']);
  });

  it('没有 start 的 result / scan -> chain;记录里的 run_id 与目录名不符 -> chain', async () => {
    const fs = await two();
    fs.remove(`${REG}/run-a1/start.json`);
    await expectReg(aggregateAttempts(depsOf(fs), QUERY.eval), 'chain');
    const fs2 = await two();
    fs2.writeFile(`${REG}/run-b2/start.json`, fs2.bytes(`${REG}/run-a1/start.json`));
    await expectReg(aggregateAttempts(depsOf(fs2), QUERY.eval), 'chain');
  });

  it('result.start_sha256 与 start 摘要不符(start 被换成另一份合法 start)-> chain', async () => {
    const fs = await two();
    fs.overwrite(
      `${REG}/run-a1/start.json`,
      renderStart(startInput('run-a1', { started_at: '2027-01-01T00:00:00.000Z' })).bytes,
    );
    await expectReg(aggregateAttempts(depsOf(fs), QUERY.eval), 'chain');
  });

  it('只有 start + result(无 scan):result.start_sha256 被错接成别的摘要(自摘要合法)-> chain', async () => {
    const fs = world();
    const d = depsOf(fs);
    await runAttempt(d, 'run-a1', 'result');
    expect(fs.names(`${REG}/run-a1`)).toEqual(['result.json', 'start.json']);
    fs.overwrite(
      `${REG}/run-a1/result.json`,
      renderResult({ kind: 'eval', run_id: 'run-a1', start_sha256: h64('other-start') }, evalOk)
        .bytes,
    );
    await expectReg(aggregateAttempts(d, QUERY.eval), 'chain');
  });

  it('scan.result_sha256 与 result 摘要不符 / result 被删 / scan 先于 result 写而 result 后出现 -> chain', async () => {
    const fs = await two();
    const sha = digestOf(fs.bytes(`${REG}/run-a1/start.json`));
    fs.overwrite(
      `${REG}/run-a1/result.json`,
      renderResult(
        { kind: 'eval', run_id: 'run-a1', start_sha256: sha },
        { ...evalOk, tokens_charged: 99 },
      ).bytes,
    );
    await expectReg(aggregateAttempts(depsOf(fs), QUERY.eval), 'chain');
    const fs2 = await two();
    fs2.remove(`${REG}/run-a1/result.json`);
    await expectReg(aggregateAttempts(depsOf(fs2), QUERY.eval), 'chain');
    const fs3 = world();
    const d3 = depsOf(fs3);
    await runAttempt(d3, 'run-a1', 'start');
    await recordScan(d3, { run_id: 'run-a1', leak_scan: leakPass, at: AT });
    const sha3 = digestOf(fs3.bytes(`${REG}/run-a1/start.json`));
    fs3.writeFile(
      `${REG}/run-a1/result.json`,
      renderResult({ kind: 'eval', run_id: 'run-a1', start_sha256: sha3 }, evalOk).bytes,
    );
    await expectReg(aggregateAttempts(d3, QUERY.eval), 'chain');
  });

  it('存盘的 run_verdict 只是缓存:被篡改成 pass(自摘要重算)而按 result 重算为 fail -> chain', async () => {
    const fs = world();
    const d = depsOf(fs);
    await runAttempt(d, 'run-a1', 'scan', { leak: leakHit });
    const path = `${REG}/run-a1/scan.json`;
    const o = JSON.parse(decodeStrict(fs.bytes(path))) as Record<string, unknown>;
    fs.overwrite(path, reseal({ ...o, run_verdict: 'pass' }));
    await expectReg(aggregateAttempts(d, QUERY.eval), 'chain');
  });

  it('无法解析的条目不被跳过:一份坏 start 让整个聚合抛 record(另一个 run 完好也一样)', async () => {
    const fs = await two();
    fs.overwrite(`${REG}/run-b2/start.json`, 'not json');
    await expectReg(aggregateAttempts(depsOf(fs), QUERY.eval), 'record');
  });

  it('条目数超过上限 -> entry', async () => {
    const fs = world();
    for (let i = 0; i <= MAX_ATTEMPTS; i++) fs.mkdirp(`${REG}/r${i}`, 0o700);
    await expectReg(aggregateAttempts(depsOf(fs), QUERY.eval), 'entry');
  });
});

describe('P11 落盘摘要链:任一记录任一字节翻转 -> 聚合抛 E_REGISTRY', () => {
  it('属性:随机文件 / 位置 / 位掩码', async () => {
    const fs = world();
    const d = depsOf(fs);
    await runAttempt(d, 'run-a1', 'scan');
    await runAttempt(d, 'run-b2', 'result');
    await runAttempt(d, 'run-c3', 'start');
    const files = [
      'run-a1/start.json',
      'run-a1/result.json',
      'run-a1/scan.json',
      'run-b2/result.json',
      'run-c3/start.json',
    ].map((f) => `${REG}/${f}`);
    const orig = files.map((f) => fs.bytes(f));
    expect((await aggregateAttempts(d, QUERY.eval)).attempts.length).toBe(3);
    await holds(
      fc.asyncProperty(
        fc.nat(files.length - 1),
        fc.nat(100_000),
        fc.integer({ min: 1, max: 255 }),
        async (fi, pos, mask) => {
          const path = files[fi] as string;
          const bytes = new Uint8Array(orig[fi] as Buffer);
          const i = pos % bytes.length;
          bytes[i] = (bytes[i] as number) ^ mask;
          fs.overwrite(path, bytes);
          try {
            const r = await Promise.allSettled([aggregateAttempts(d, QUERY.eval)]);
            expect(r[0]?.status).toBe('rejected');
            const e = (r[0] as PromiseRejectedResult).reason as { code?: string };
            expect(e.code).toBe('E_REGISTRY');
          } finally {
            fs.overwrite(path, orig[fi] as Buffer);
          }
        },
      ),
      { numRuns: 400 },
    );
    expect((await aggregateAttempts(d, QUERY.eval)).attempts.length).toBe(3);
  });
});

/**
 * P9 不丢失:对 start / result / scan 全序列的每个 fs 变更点崩溃(枚举,而非随机)——
 * (a) 进程被杀(可见状态保留):凡 start.json 可见的 run,聚合必列出;
 * (b) 断电重启(只留已持久化):凡 `registerAttemptStart` 已返回过的 run,聚合必列出。
 */
describe('P9 不丢失:崩溃点枚举 + 随机操作序列', () => {
  const ids = ['run-a1', 'run-b2'];
  const script = async (fs: ReturnType<typeof world>, started: string[]): Promise<void> => {
    const d = depsOf(fs);
    for (const id of ids) {
      const cap = await registerAttemptStart(d, startInput(id));
      started.push(id);
      await recordResult(d, cap, evalOk);
      await recordScan(d, { run_id: id, leak_scan: leakPass, at: AT });
    }
  };
  // 先断言「聚合不抛」(状态),再取列表:聚合抛 E_REGISTRY 只表现为断言失败
  const listed = async (fs: ReturnType<typeof world>): Promise<string[]> => {
    const r = await outcome(aggregateAttempts(depsOf(fs), QUERY.eval));
    expect(r.ok, '聚合不应抛').toBe(true);
    return r.ok ? r.value.attempts.map((a) => a.run_id) : [];
  };

  it('每个崩溃点:(a) 可见 start 必被列出,聚合不抛;(b) 断电后已返回能力的 run 必被列出', async () => {
    const dry = world();
    await script(dry, []);
    const N = dry.n;
    expect(N).toBeGreaterThan(30);
    const completeAll = await listed(dry);
    expect(completeAll).toEqual(ids);
    for (let n = 1; n <= N; n++) {
      const fs = world();
      const started: string[] = [];
      fs.crashAt = n;
      // 末尾的 unlink(清理临时名)崩溃被吞掉:该点脚本可能跑完;其余点必中断
      const r = await Promise.allSettled([script(fs, started)]);
      if (n < N) expect(r[0]?.status, `崩溃点 ${n} 应使脚本中断`).toBe('rejected');
      // (b) 先取断电后的状态(不改 fs 本身)
      const after = fs.crash();
      const durable = await listed(after);
      for (const id of started) expect(durable, `断电 @${n}`).toContain(id);
      // (a) 进程被杀:可见状态原样,复活后聚合
      fs.dead = false;
      fs.crashAt = null;
      const visible = await listed(fs);
      for (const id of ids)
        if (fs.exists(`${REG}/${id}/start.json`)) expect(visible, `可见 @${n}`).toContain(id);
    }
  });

  it('属性:随机操作序列 + 随机崩溃点,两种口径下 start 都不丢', async () => {
    const op = fc.record({
      run: fc.integer({ min: 0, max: 2 }),
      kind: fc.constantFrom('start', 'result', 'scan', 'restart'),
    });
    await holds(
      fc.asyncProperty(
        fc.array(op, { minLength: 1, maxLength: 12 }),
        fc.option(fc.integer({ min: 1, max: 60 })),
        async (ops, crash) => {
          const fs = world();
          const d = depsOf(fs);
          if (crash !== null) fs.crashAt = crash;
          const caps = new Map<string, Awaited<ReturnType<typeof registerAttemptStart>>>();
          const started = new Set<string>();
          const idOf = (i: number, g: number): string => `run-${'abc'[i]}${g}`;
          const cur = [0, 0, 0];
          for (const o of ops) {
            const id = idOf(o.run, cur[o.run] as number);
            try {
              if (o.kind === 'start') {
                caps.set(id, await registerAttemptStart(d, startInput(id)));
                started.add(id);
              } else if (o.kind === 'result') {
                const c = caps.get(id);
                if (c !== undefined) await recordResult(d, c, evalOk);
              } else if (o.kind === 'scan') {
                if (started.has(id))
                  await recordScan(d, { run_id: id, leak_scan: leakPass, at: AT });
              } else {
                // 崩溃重启 = 新 run_id,旧的留作失联
                cur[o.run] = (cur[o.run] as number) + 1;
              }
            } catch {
              // 失败 / 崩溃后的后续操作照常尝试(崩溃后全部失败)
            }
          }
          const after = fs.crash();
          const durable = await listed(after);
          for (const id of started) expect(durable).toContain(id);
          fs.dead = false;
          fs.crashAt = null;
          const visible = await listed(fs);
          for (const i of [0, 1, 2])
            for (let g = 0; g <= (cur[i] as number); g++) {
              const id = idOf(i, g);
              if (fs.exists(`${REG}/${id}/start.json`)) expect(visible).toContain(id);
            }
          // 聚合从不「变好」:完整 attempt 数 <= 已发 start 数
          expect(durable.length).toBeLessThanOrEqual(started.size);
        },
      ),
      { numRuns: 60 },
    );
  });
});
