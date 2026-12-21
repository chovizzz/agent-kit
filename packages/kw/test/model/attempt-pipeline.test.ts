import { EXTRACT_SYSTEM } from '../helpers/extract-system.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { attemptGuardOf } from '../../src/cli/attempt-wire.js';
import { createModelCandidateSource } from '../../src/model/extract.js';
import type { PipelineResult } from '../../src/ports/model.js';
import type { Chunk } from '../../src/ports/types.js';
import { registerAttemptStart } from '../../src/registry/attempt.js';
import type { AttemptStarted } from '../../src/registry/attempt.js';
import type { ProvenanceGate } from '../../src/ports/provenance.js';
import type { Scanner } from '../../src/scan/scanner.js';
import { holds } from '../helpers/prop.js';
import { makeModelEnv, OK_TEXT, scriptOf } from '../helpers/model-env.js';
import { depsOf, startInput, world } from '../registry/env.js';

/**
 * KW5 W4(CONTRACT §19.26-w4):管线的 attempt 前置——顺序最先、每次重试迭代再核、拒而不抛、不落账。
 * 全部合成数据;能力由真登记库签发(内存 fs),伪造 / 跨 run / 未签发都走真的 `attemptGuardOf`。
 */
const BUDGET = { build_max_tokens: 100_000, call_max_tokens: 10_000 };
const RUN = 'run-w4';
const DENIED = { kind: 'denied', layer: 'attempt' } as const;

const counting = (): { scanner: Scanner; n: { scans: number } } => {
  const n = { scans: 0 };
  return { n, scanner: { scan: () => (n.scans++, []) } };
};
const ledgerText = (e: ReturnType<typeof makeModelEnv>): string =>
  e.mem.exists(e.ledgerPath) ? e.mem.readText(e.ledgerPath) : '';
const zeroEffects = (e: ReturnType<typeof makeModelEnv>, scans: { scans: number }): void => {
  expect(e.adapter.calls).toBe(0);
  expect(e.reserves.n).toBe(0);
  expect(e.approvalChecks.n).toBe(0);
  expect(scans.scans).toBe(0);
  expect(ledgerText(e)).toBe('');
};
/**
 * 把 `call` 的结果收成值:resolve -> `{ ok }`,reject -> `{ threw: true }`(不读被抛的值,异常代理不会在断言消息里被求值)。
 * 「拒而不抛」类断言都先收成值再比较,使拒而不抛失效时以断言错误(而非裸异常)变红。
 */
const settle = <T>(p: Promise<T>): Promise<{ ok: T } | { threw: true }> =>
  p.then(
    (v) => ({ ok: v }),
    () => ({ threw: true as const }),
  );
const capOf = (run = RUN): Promise<AttemptStarted> =>
  registerAttemptStart(depsOf(world()), startInput(run));

describe('attempt 前置:未签发 / 伪造 / 跨 run 的能力 -> denied{attempt},零副作用', () => {
  it('对照:真能力 + 同 run -> 放行,适配器被调用一次', async () => {
    const c = counting();
    const cap = await capOf();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: c.scanner,
      attemptGuard: attemptGuardOf({ attempt: cap, run_id: RUN }),
    });
    expect((await e.call('hello')).kind).toBe('ok');
    expect(e.adapter.calls).toBe(1);
    expect(c.n.scans).toBeGreaterThan(0);
  });
  it('伪造(结构相同的字面量)/ 序列化往返 / undefined / null / 原始值 / 跨 run 的能力一律拒', async () => {
    const real = await capOf();
    const other = await capOf('run-other');
    const forged = { run_id: RUN, kind: real.kind, start_sha256: real.start_sha256 };
    const bad: unknown[] = [
      forged,
      JSON.parse(JSON.stringify(real)),
      Object.freeze({ ...forged }),
      undefined,
      null,
      'x',
      7,
      other, // 真签发,但属于另一个 run
    ];
    for (const attempt of bad) {
      const c = counting();
      const e = makeModelEnv({
        script: scriptOf({ ok: { text: OK_TEXT } }),
        budget: BUDGET,
        outbound: c.scanner,
        attemptGuard: attemptGuardOf({ attempt: attempt as AttemptStarted, run_id: RUN }),
      });
      expect(await settle(e.call('hello')), String(attempt)).toEqual({ ok: DENIED });
      zeroEffects(e, c.n);
    }
  });
  it('顺序:attempt 与来源标签同时不过 -> 层必为 attempt,来源闸 / 扫描器 / 预留 / 适配器都未被触碰', async () => {
    const seen = { capture: 0, assemble: 0, verify: 0 };
    const gate: ProvenanceGate = {
      capture: (s) => (seen.capture++, s),
      assemble: () => (seen.assemble++, { ok: true, system: 's', user: 'u', tags: [], exempt: [] }),
      verify: () => (seen.verify++, { ok: true }),
    };
    const c = counting();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: gate,
      outbound: c.scanner,
      attemptGuard: () => {
        throw new Error('no cap');
      },
    });
    // 裸请求在真路径本会因来源标签被拒:attempt 先于它
    expect(await settle(e.call('hello', { system: 'sys' }))).toEqual({ ok: DENIED });
    expect(seen).toEqual({ capture: 0, assemble: 0, verify: 0 });
    zeroEffects(e, c.n);
  });
  it('不给 attemptGuard(夹具路径):行为不变', async () => {
    const e = makeModelEnv({ script: scriptOf({ ok: { text: OK_TEXT } }), budget: BUDGET });
    expect((await e.call('hello')).kind).toBe('ok');
  });
});

describe('拒而不抛:任何抛出物 / 非空返回都折成 denied{attempt},不外泄', () => {
  const trap = new Proxy(
    {},
    {
      get() {
        throw new Error('trap-get');
      },
      has() {
        throw new Error('trap-has');
      },
      ownKeys() {
        throw new Error('trap-keys');
      },
    },
  );
  const cases: Array<[string, () => unknown]> = [
    [
      '抛 Error',
      () => {
        throw new Error('boom');
      },
    ],
    [
      '抛异常代理',
      () => {
        throw trap;
      },
    ],
    [
      '抛字符串',
      () => {
        throw 'x';
      },
    ],
    [
      '抛 undefined',
      () => {
        throw undefined;
      },
    ],
    ['返回 Promise(异步守卫不被承认)', () => Promise.resolve()],
    [
      '返回 Promise.reject(不产生未处理拒绝外溢)',
      () => Promise.reject(new Error('late')).catch(() => 1),
    ],
    ['返回 false', () => false],
    ['返回 null', () => null],
  ];
  for (const [name, guard] of cases)
    it(name, async () => {
      const c = counting();
      const e = makeModelEnv({
        script: scriptOf({ ok: { text: OK_TEXT } }),
        budget: BUDGET,
        outbound: c.scanner,
        attemptGuard: guard as () => void,
      });
      expect(await settle(e.call('hello')), name).toEqual({ ok: DENIED });
      zeroEffects(e, c.n);
    });
});

describe('每次重试迭代开头再核(M-WIRE-ATTEMPT-EACH-TRY)', () => {
  it('首笔发出后能力作废 -> 第 2 次迭代零请求:适配器只调 1 次、预留 1 次', async () => {
    let n = 0;
    const e = makeModelEnv({
      script: scriptOf({ retryable: { cause: 'server_error' } }, { ok: { text: OK_TEXT } }),
      budget: BUDGET,
      maxAttempts: 3,
      // 调用序:入口(1)、迭代 1(2)通过;迭代 2(3)起拒
      attemptGuard: () => {
        if (++n >= 3) throw new Error('revoked');
      },
    });
    expect(await settle(e.call('hello'))).toEqual({ ok: DENIED });
    expect(e.adapter.calls).toBe(1);
    expect(e.reserves.n).toBe(1);
    expect(n).toBe(3);
  });
  it('真能力:重试期间换成另一个 run 的绑定 -> 第 2 次零请求', async () => {
    const cap = await capOf();
    let bound = attemptGuardOf({ attempt: cap, run_id: RUN });
    let sent = 0;
    const e = makeModelEnv({
      script: scriptOf({ retryable: { cause: 'server_error' } }, { ok: { text: OK_TEXT } }),
      budget: BUDGET,
      maxAttempts: 3,
      attemptGuard: () => {
        // 第一次真发送之后把绑定换成别的 run
        if (e.adapter.calls > sent) {
          sent = e.adapter.calls;
          bound = attemptGuardOf({ attempt: cap, run_id: 'run-swapped' });
        }
        bound();
      },
    });
    expect(await settle(e.call('hello'))).toEqual({ ok: DENIED });
    expect(e.adapter.calls).toBe(1);
  });
});

describe('start 写路径的每个 fs 失败点:拿不到能力 -> 端到端零请求、零预留行', () => {
  it('枚举', async () => {
    const dry = world();
    await registerAttemptStart(depsOf(dry), startInput(RUN));
    expect(dry.n).toBeGreaterThan(0);
    for (const mode of ['fail', 'crash'] as const)
      for (let k = 1; k <= dry.n; k++) {
        const fs = world();
        if (mode === 'fail') fs.failAt = k;
        else fs.crashAt = k;
        let cap: AttemptStarted | undefined;
        try {
          cap = await registerAttemptStart(depsOf(fs), startInput(RUN));
        } catch {
          cap = undefined;
        }
        const c = counting();
        const e = makeModelEnv({
          script: scriptOf({ ok: { text: OK_TEXT } }),
          budget: BUDGET,
          outbound: c.scanner,
          attemptGuard: attemptGuardOf({ attempt: cap as AttemptStarted, run_id: RUN }),
        });
        const r = await settle(e.call('hello'));
        if (cap === undefined) {
          expect(r, `${mode}@${k}`).toEqual({ ok: DENIED });
          zeroEffects(e, c.n);
        } else {
          // 拿到能力时 start 已持久化
          expect(r, `${mode}@${k}`).toMatchObject({ ok: { kind: 'ok' } });
          expect(fs.exists(`/regroot/${RUN}/start.json`)).toBe(true);
        }
      }
  });
});

describe('不变量(P-W4):任意 attemptGuard 结果序列下,被拒迭代的适配器 / 账本 / 扫描器调用数恒 0,拒而不抛', () => {
  const outcomeArb = fc.constantFrom('ok', 'throw', 'throw_proxy', 'ret_value', 'ret_promise');
  it('model:第 i 次守卫调用的结果决定该迭代是否触碰下游;总触碰数 = 通过的迭代数', async () => {
    await holds(
      fc.asyncProperty(
        fc.array(outcomeArb, { maxLength: 8 }),
        fc.integer({ min: 1, max: 4 }),
        async (seq, maxAttempts) => {
          let i = 0;
          const c = counting();
          const e = makeModelEnv({
            script: scriptOf(
              { retryable: { cause: 'server_error' } },
              { retryable: { cause: 'server_error' } },
              { retryable: { cause: 'server_error' } },
              { retryable: { cause: 'server_error' } },
            ),
            budget: BUDGET,
            maxAttempts,
            outbound: c.scanner,
            attemptGuard: () => {
              const o = seq[i++] ?? 'ok';
              if (o === 'throw') throw new Error('x');
              if (o === 'throw_proxy')
                throw new Proxy(
                  {},
                  {
                    get: () => {
                      throw new Error('t');
                    },
                  },
                );
              if (o === 'ret_value') return 1 as never;
              if (o === 'ret_promise') return Promise.resolve() as never;
              return undefined;
            },
          });
          // 模型:入口一次,随后每次迭代一次;遇首个拒绝即停
          let guards = 0;
          let sends = 0;
          let denied = false;
          const bad = (k: number): boolean => (seq[k] ?? 'ok') !== 'ok';
          if (bad(guards++)) denied = true;
          for (let a = 1; !denied && a <= maxAttempts; a++) {
            if (bad(guards++)) {
              denied = true;
              break;
            }
            sends++;
          }
          const r = await settle(e.call('hello')); // 不得 reject
          if (denied) expect(r).toEqual({ ok: DENIED });
          else expect(r).toMatchObject({ ok: { kind: 'retryable' } });
          expect(e.adapter.calls).toBe(sends);
          expect(e.reserves.n).toBe(sends);
          // 每次发送前出站扫描恰好扫三段(system / user / 二者拼接,§19.15);被拒迭代一段都不扫
          expect(c.n.scans).toBe(sends * 3);
          expect(e.approvalChecks.n).toBe(sends);
          expect(i).toBe(guards);
          if (sends === 0) expect(ledgerText(e)).toBe('');
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe('抽取阶段的 attempt 拒绝:该块失败(cause attempt),不计入 denied 停机(M-WIRE-ATTEMPT-EXTRACT-MAP)', () => {
  const chunk = {
    chunk_id: 'c-1',
    file: 'docs/a.md',
    format: 'md',
    text: 'Alpha status: in-progress.',
  } as unknown as Chunk;
  const sourceOf = (r: PipelineResult) =>
    createModelCandidateSource({
      system: EXTRACT_SYSTEM,
      pipeline: { call: () => Promise.resolve(r) },
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 10,
    });
  it('denied{attempt} -> failed{attempt};stats.denied 不记层', async () => {
    const src = sourceOf({ kind: 'denied', layer: 'attempt' });
    expect(await src.extract(chunk)).toEqual({ kind: 'failed', cause: 'attempt' });
    expect(src.stats.denied).toEqual([]);
  });
  it('对照:预算层拒绝仍记层并映射为 budget_denied(停机信号只来自这一支)', async () => {
    const src = sourceOf({ kind: 'denied', layer: 'daily' });
    expect(await src.extract(chunk)).toEqual({ kind: 'failed', cause: 'budget_denied' });
    expect(src.stats.denied).toEqual(['daily']);
  });
});
