/**
 * W0-53 第 2 条(W10b M1):判定里取版本的时机——条件只写一份(`versionsMatch`),排在形状比较之后,只有两处会取:
 * 第 2a 行遇到未过期的 `probing` 条目;第 4 行走到「准入未过」且条目为 `admitted`。其余情形零次。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decideCanary, type DecideInput } from '../../../src/rsi/canary/canary-decide.js';
import {
  POLICY,
  T0,
  adm,
  admitted,
  canaryDoc,
  fakePort,
  ok,
  probing,
  type PortState,
} from '../canary/w5-fixture.js';

const AFTER = Date.parse('2026-11-16T00:00:00Z'); // = 夹具条目的 probe_expires_at
const failed = probing({
  state: 'failed',
  decided_at: '2026-11-10T00:00:00Z',
  reason: 'probe_expired',
});

function setup(
  s: PortState,
  over: Partial<DecideInput> = {},
  version: string | null = '2.1.0',
): { input: DecideInput; calls: () => number } {
  let n = 0;
  return {
    calls: () => n,
    input: {
      agent: 'claude',
      autoLoopEffective: true,
      phase: 2,
      policyFp: POLICY,
      shapeVersion: 'claude-1',
      agentVersion: async () => {
        n += 1;
        return version;
      },
      nowMs: T0,
      port: fakePort(s),
      ...over,
    },
  };
}
const canary = ok(canaryDoc());

describe('取版本的时机', () => {
  const zero: [string, PortState, Partial<DecideInput>][] = [
    ['自动循环无效', { admission: ok(adm(probing())), canary }, { autoLoopEffective: false }],
    ['相位 1', { admission: ok(adm(probing())), canary }, { phase: 1 }],
    ['codex', { admission: ok(adm(probing())), canary }, { agent: 'codex' }],
    ['AUTO_PAUSE 在场(probing)', { pause: 'present', admission: ok(adm(probing())), canary }, {}],
    ['AUTO_PAUSE 在场(admitted)', { pause: 'present', admission: ok(adm(admitted())), canary }, {}],
    ['准入文件不存在', { canary }, {}],
    ['准入文件读不到', { admission: { kind: 'unreadable' }, canary }, {}],
    ['没有该 agent 的条目', { admission: ok({ schema_version: 1, agents: {} }), canary }, {}],
    ['条目 failed', { admission: ok(adm(failed)), canary }, {}],
    ['探针已过期', { admission: ok(adm(probing())), canary }, { nowMs: AFTER }],
    ['形状版本不符(probing)', { admission: ok(adm(probing())), canary }, { shapeVersion: 'x-2' }],
    ['形状版本不符(admitted)', { admission: ok(adm(admitted())), canary }, { shapeVersion: 'x-2' }],
    ['admitted 但没有合法候选(第 3 行先命中)', { admission: ok(adm(admitted())) }, {}],
  ];
  it.each(zero)('%s → 一次都不取版本', async (_n, s, over) => {
    const t = setup(s, over);
    await decideCanary(t.input);
    expect(t.calls()).toBe(0);
  });

  it('对照:未过期的 probing / 第 4 行的 admitted 各恰取一次', async () => {
    const a = setup({ admission: ok(adm(probing())) });
    expect((await decideCanary(a.input)).kind).toBe('probe');
    expect(a.calls()).toBe(1);
    const b = setup({ admission: ok(adm(admitted())), canary });
    expect((await decideCanary(b.input)).kind).toBe('randomize');
    expect(b.calls()).toBe(1);
  });

  it('取不到(null)→ 不探针、不随机;空串不等于条目里的版本,同样不放行', async () => {
    for (const v of [null, '']) {
      const a = setup({ admission: ok(adm(probing())) }, {}, v);
      expect(await decideCanary(a.input)).toEqual({ kind: 'none', row: 3 });
      const b = setup({ admission: ok(adm(admitted())), canary }, {}, v);
      expect(await decideCanary(b.input)).toMatchObject({
        kind: 'excluded',
        reason: 'not_admitted',
      });
    }
  });
});

describe('属性:取版本次数与放行结果只由登记的条件决定', () => {
  it('任意组合下:次数 = 两处条件之一成立(至多 1);probe / randomize 必有版本一致', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          agent: fc.constantFrom('claude', 'codex') as fc.Arbitrary<'claude' | 'codex'>,
          auto: fc.boolean(),
          phase: fc.constantFrom(0, 1, 2, 3),
          pause: fc.constantFrom('absent', 'present', 'unreadable') as fc.Arbitrary<
            'absent' | 'present' | 'unreadable'
          >,
          entry: fc.constantFrom('probing', 'admitted', 'failed', 'none', 'unreadable'),
          expired: fc.boolean(),
          shapeOk: fc.boolean(),
          hasCanary: fc.boolean(),
          version: fc.constantFrom('2.1.0', '2.2.0', null),
        }),
        async (c) => {
          const entries = { probing: probing(), admitted: admitted(), failed };
          const s: PortState = {
            pause: c.pause,
            admission:
              c.entry === 'unreadable'
                ? { kind: 'unreadable' }
                : c.entry === 'none'
                  ? { kind: 'absent' }
                  : ok(adm(entries[c.entry as keyof typeof entries])),
            ...(c.hasCanary ? { canary } : {}),
          };
          const t = setup(
            s,
            {
              agent: c.agent,
              autoLoopEffective: c.auto,
              phase: c.phase,
              shapeVersion: c.shapeOk ? 'claude-1' : 'claude-2',
              nowMs: c.expired ? AFTER : T0,
            },
            c.version,
          );
          const d = await decideCanary(t.input);
          // 期望值由登记的两处条件手写,不调用被测代码
          const active = c.auto && c.phase >= 2 && c.agent !== 'codex';
          const row2a =
            active && c.pause === 'absent' && c.entry === 'probing' && !c.expired && c.shapeOk;
          const row4 =
            active && c.hasCanary && c.pause !== 'present' && c.entry === 'admitted' && c.shapeOk;
          const same = c.version === '2.1.0';
          const wantCalls = row2a || row4 ? 1 : 0;
          if (t.calls() !== wantCalls) {
            throw new Error(`次数 ${t.calls()} ≠ ${wantCalls}:${JSON.stringify(c)}`);
          }
          if ((d.kind === 'probe') !== (row2a && same)) {
            throw new Error(`probe 判定不符:${JSON.stringify(c)} → ${d.kind}`);
          }
          if ((d.kind === 'randomize') !== (row4 && same && c.pause === 'absent')) {
            throw new Error(`randomize 判定不符:${JSON.stringify(c)} → ${d.kind}`);
          }
        },
      ),
      { numRuns: 600 },
    );
  });
});
