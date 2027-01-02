/**
 * W10b M2(W0-53 第 3 条):pi 扩展的 canary 源码在假宿主里跑事件序列。
 * 会话接口(`getSessionFile` / `getEntries`、条目 `type`)是静态阅读得到的假设,**未经真机核对**;这里只证明源码对假设接口的行为。
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PRODUCTION_SHAPES, sourceOf, type FileShape } from '../../../src/contracts/rsi-hooks.js';
import {
  FAULTS,
  runScenarios,
  type Call,
  type Op,
  type Result,
  type Scenario,
  type SessionSpec,
} from './w10b-m2-host.js';

const PI = PRODUCTION_SHAPES.pi as FileShape;
const CANARY = sourceOf(PI, 'canary') as string;
const PLAIN = sourceOf(PI, 'plain') as string;

const HINT = ['rsi', 'hint', '--agent', 'pi'];
const HINT_CANARY = [...HINT, '--canary'];
const POKE = ['rsi', 'poke', '--agent', 'pi'];
const injected = (args: string[]) => ({
  customType: 'agent-kit-rsi',
  content: `out:${args.join(' ')}`,
  display: false,
});

const start: Op = { op: 'start' };
const prompt: Op = { op: 'prompt' };
const to = (n: number, announce = true): Op => ({ op: 'switch', to: n, announce });

/** 取不到会话文件的几种故障 */
const FILE_FAULTS = ['noManager', 'noGetFile', 'throwFile', 'noFile', 'emptyFile'] as const;

const isCanary = (c: Call): boolean => c.args.includes('--canary');
const argsOf = (r: Result): string[][] => r.calls.map((c) => c.args);

async function one(sc: Scenario, source = CANARY): Promise<Result> {
  const [r] = await runScenarios(source, [sc]);
  expect(r?.errors).toEqual([]);
  return r as Result;
}

describe('canary 源码:新会话', () => {
  it('R21-6.2 打开不调用;首次 before_agent_start 调一次 --canary 并注入;第二次 before_agent_start 不再调用;没有普通 hint 与它并存', async () => {
    const r = await one({ sessions: [{}], ops: [start, prompt, prompt, prompt] });
    expect(argsOf(r)).toEqual([HINT_CANARY]);
    expect(r.calls[0]?.cmd).toBe('agent-kit');
    expect(r.injections).toEqual([{ session: 0, message: injected(HINT_CANARY) }]);
  });

  it('打开后没有提问:零调用(不占票)', async () => {
    const r = await one({ sessions: [{}], ops: [start] });
    expect(r.calls).toEqual([]);
  });

  it('只有非消息条目仍是新会话', async () => {
    const entries = [
      'session',
      'session_info',
      'model_change',
      'thinking_level_change',
      'custom',
    ].map((type) => ({ type }));
    const r = await one({ sessions: [{ entries }], ops: [start, prompt] });
    expect(argsOf(r)).toEqual([HINT_CANARY]);
  });

  it('返回空文本:不注入,也不再调用', async () => {
    const r = await one({ sessions: [{}], spawn: 'empty', ops: [start, prompt, prompt] });
    expect(argsOf(r)).toEqual([HINT_CANARY]);
    expect(r.injections).toEqual([]);
  });

  it('调用抛错不外泄且不重试', async () => {
    const r = await one({ sessions: [{}], spawn: 'throw', ops: [start, prompt, prompt] });
    expect(argsOf(r)).toEqual([HINT_CANARY]);
    expect(r.injections).toEqual([]);
  });

  it('先置「已调用」标记再调用:调用进行中重入 before_agent_start 也只有一次 --canary', async () => {
    const r = await one({ sessions: [{}], reenter: true, ops: [start, prompt] });
    expect(argsOf(r)).toEqual([HINT_CANARY]);
  });
});

describe('canary 源码:判不出或不是新会话 → 走 plain', () => {
  const plainOnce = async (spec: SessionSpec): Promise<void> => {
    const r = await one({ sessions: [spec], ops: [start, prompt, prompt] });
    expect(argsOf(r)).toEqual([HINT]);
    expect(r.injections).toEqual([{ session: 0, message: injected(HINT) }]);
  };

  it('无会话文件(undefined / 空串)', async () => {
    await plainOnce({ fault: 'noFile' });
    await plainOnce({ fault: 'emptyFile' });
  });

  it('接口缺失(sessionManager / getSessionFile / getEntries)', async () => {
    await plainOnce({ fault: 'noManager' });
    await plainOnce({ fault: 'noGetFile' });
    await plainOnce({ fault: 'noGetEntries' });
  });

  it('接口抛错', async () => {
    await plainOnce({ fault: 'throwFile' });
    await plainOnce({ fault: 'throwEntries' });
  });

  it('返回值形状不对(entries 不是数组、条目是 null、类型认不出)', async () => {
    await plainOnce({ fault: 'entriesNotArray' });
    await plainOnce({ entries: [null] });
    await plainOnce({ entries: [{ type: 'future_entry' }] });
  });

  it.each([
    ['用户消息', { type: 'message', message: { role: 'user' } }],
    ['助手消息', { type: 'message', message: { role: 'assistant' } }],
    ['自定义消息', { type: 'custom_message' }],
    ['压缩条目', { type: 'compaction' }],
    ['分支摘要', { type: 'branch_summary' }],
  ])('已有消息(%s)', async (_name, entry) => {
    await plainOnce({ entries: [{ type: 'model_change' }, entry] });
  });

  it('session_start 没有触发过:零调用', async () => {
    const r = await one({ sessions: [{}], ops: [prompt, prompt] });
    expect(r.calls).toEqual([]);
    expect(r.injections).toEqual([]);
  });
});

describe('canary 源码:切换会话', () => {
  it('切到另一个会话时两个标记重新判定:旧会话走 plain,随后的新会话照调 --canary', async () => {
    const old = { entries: [{ type: 'message', message: { role: 'user' } }] };
    const r = await one({
      sessions: [{}, old, {}],
      ops: [start, prompt, to(1), prompt, to(2), prompt],
    });
    expect(r.calls.map((c) => [c.session, c.args])).toEqual([
      [0, HINT_CANARY],
      [1, HINT],
      [2, HINT_CANARY],
    ]);
  });

  it('同一会话(仍无消息)再次 session_start:不再调 --canary', async () => {
    const r = await one({
      sessions: [{}],
      ops: [start, { op: 'prompt', persist: false }, start, prompt],
    });
    expect(r.calls.filter(isCanary)).toHaveLength(1);
  });

  it('切走再切回(仍无消息):该会话不再调 --canary', async () => {
    const r = await one({
      sessions: [{}, {}],
      ops: [start, { op: 'prompt', persist: false }, to(1), prompt, to(0), prompt],
    });
    expect(r.calls.filter(isCanary).map((c) => c.session)).toEqual([0, 1]);
  });

  it('切换而没有 session_start:判定不作数,改走一次 plain,不调 --canary', async () => {
    const r = await one({ sessions: [{}, {}], ops: [start, to(1, false), prompt, prompt] });
    expect(argsOf(r)).toEqual([HINT]);
    expect(r.injections).toEqual([{ session: 1, message: injected(HINT) }]);
  });

  it.each(FILE_FAULTS)(
    '判定时完好、提问时取不到会话文件(%s):改走一次 plain,不调 --canary',
    async (fault) => {
      const r = await one({
        sessions: [{}],
        ops: [start, { op: 'break', fault }, prompt, prompt],
      });
      expect(argsOf(r)).toEqual([HINT]);
      expect(r.injections).toEqual([{ session: 0, message: injected(HINT) }]);
    },
  );

  it('重载:提过问的会话走 plain', async () => {
    const r = await one({ sessions: [{}], ops: [start, prompt, { op: 'reload' }, prompt] });
    expect(argsOf(r)).toEqual([HINT_CANARY, HINT]);
  });
});

describe('session_shutdown 的 poke 与 plain 相同', () => {
  it('reload 不 poke,其它原因 poke;两个变体一致', async () => {
    const ops: Op[] = [
      { op: 'shutdown', reason: 'reload' },
      { op: 'shutdown', reason: 'quit' },
      { op: 'shutdown' },
    ];
    for (const source of [PLAIN, CANARY]) {
      expect(argsOf(await one({ sessions: [{}], ops }, source))).toEqual([POKE, POKE]);
    }
  });

  it('plain 源码:任何会话都不带 --canary', async () => {
    const r = await one({ sessions: [{}], ops: [start, prompt, prompt] }, PLAIN);
    expect(argsOf(r)).toEqual([HINT]);
  });
});

const entryArb = fc.constantFrom<unknown>(
  { type: 'model_change' },
  { type: 'custom' },
  { type: 'message', message: { role: 'user' } },
  { type: 'custom_message' },
  { type: 'future_entry' },
);
const sessionArb: fc.Arbitrary<SessionSpec> = fc.oneof(
  { weight: 4, arbitrary: fc.constant({}) },
  { weight: 1, arbitrary: fc.record({ entries: fc.array(entryArb, { maxLength: 2 }) }) },
  { weight: 1, arbitrary: fc.record({ fault: fc.constantFrom(...FAULTS) }) },
);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.constant<Op>(start) },
  {
    weight: 4,
    arbitrary: fc.record({ op: fc.constant('prompt' as const), persist: fc.boolean() }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant('switch' as const),
      to: fc.nat({ max: 2 }),
      announce: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.constant<Op>({ op: 'reload' }) },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant('break' as const),
      fault: fc.constantFrom(...FILE_FAULTS),
    }),
  },
  { weight: 1, arbitrary: fc.constant<Op>({ op: 'shutdown', reason: 'quit' }) },
);
const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  sessions: fc.tuple(sessionArb, sessionArb, sessionArb),
  ops: fc.array(opArb, { maxLength: 14 }),
  spawn: fc.constantFrom('ok' as const, 'empty' as const, 'throw' as const),
  reenter: fc.boolean(),
});

describe('属性:任意 session_start / before_agent_start / 切换会话的序列', () => {
  it('每个会话至多一次 --canary,且只发给接口完好、还没有消息的会话;处理器不抛错', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(scenarioArb, { minLength: 30, maxLength: 30 }),
        async (scenarios) => {
          for (const r of await runScenarios(CANARY, scenarios)) {
            expect(r.errors).toEqual([]);
            const canary = r.calls.filter(isCanary);
            expect(canary.every((c) => c.pristine)).toBe(true);
            expect(new Set(canary.map((c) => c.session)).size).toBe(canary.length);
          }
        },
      ),
      { numRuns: 8 },
    );
  });
});
