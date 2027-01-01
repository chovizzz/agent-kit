/**
 * W10b M3 的属性测试(fast-check;真文件系统上的整个准入子步,见 `fixture.ts` 的 `makeRig`)。
 * 每条性质在别的文件里另有普通断言用例;这里只覆盖组合。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AdmissionReadPorts } from '../../../src/rsi/canary/admission-inputs.js';
import { revokeAdmission, type AdmissionInputs } from '../../../src/rsi/canary/admission-write.js';
import type { AdmissionEntry } from '../../../src/rsi/canary/canary-decide.js';
import { T0 } from '../canary/w5-fixture.js';
import {
  PI,
  PI_VERSION,
  hookTxn,
  hooksLedger,
  makeRig,
  marker,
  piAdmitted,
  piFailed,
  piProbing,
  probeLine,
  ref,
} from './fixture.js';

const boom = async (): Promise<never> => {
  throw new Error('EIO');
};
/** 任一项读失败就不得有任何增影响变更 */
const BLOCKING: readonly (keyof AdmissionReadPorts)[] = [
  'auto',
  'confirmed',
  'paused',
  'admission',
  'ledger',
  'stats',
  'cursor',
  'maxUsedGeneration',
  'canaryInstalled',
  'agentVersions',
];
/** 读失败只挡住一个方向:会话枚举 → 不 admitted;钩子账本 → 不重开 */
const PARTIAL: readonly (keyof AdmissionReadPorts)[] = ['sessions', 'hooksLedger'];

const STARTS: Readonly<Record<string, () => AdmissionEntry | null>> = {
  none: () => null,
  probing: () => piProbing(),
  admitted_old_version: () => piAdmitted({ agent_version: '1.4.9' }),
  failed: () => piFailed(),
};
const startArb = fc.constantFrom(...Object.keys(STARTS));
const rigWith = async (start: string, broken: readonly string[]) => {
  const reads: Record<string, unknown> = { hooksLedger: async () => hooksLedger(hookTxn(1)) };
  for (const k of broken) reads[k] = k === 'auto' || k === 'agentVersions' ? () => boom() : boom;
  return makeRig({ entry: STARTS[start]!(), reads: reads as Partial<AdmissionReadPorts> });
};

describe('任意读失败组合', () => {
  it('对照:没有读失败时四个起点都会有增影响变更', async () => {
    for (const s of Object.keys(STARTS)) {
      const r = await rigWith(s, []);
      const before = await r.text();
      expect(await r.run(), s).toEqual([]);
      expect(await r.text(), s).not.toBe(before);
    }
  });

  it('至少一项阻断类读失败 + 任意其它读失败 → 准入文件不出现 probing / admitted 方向的变更', async () => {
    await fc.assert(
      fc.asyncProperty(
        startArb,
        fc.subarray([...BLOCKING], { minLength: 1 }),
        fc.subarray([...PARTIAL]),
        async (start, a, b) => {
          const r = await rigWith(start, [...a, ...b]);
          const before = await r.text();
          await r.run();
          const after = await r.text();
          expect(after === before || (await r.entry())?.state === 'failed').toBe(true);
        },
      ),
      { numRuns: 120 },
    );
  });

  it('只有会话枚举 / 钩子账本读失败 → 分别不 admitted、不重开', async () => {
    await fc.assert(
      fc.asyncProperty(startArb, fc.subarray([...PARTIAL], { minLength: 1 }), async (start, b) => {
        const r = await rigWith(start, b);
        const before = (await r.entry())?.state;
        await r.run();
        const after = (await r.entry())?.state;
        if (b.includes('sessions'))
          expect(before !== 'admitted' && after === 'admitted').toBe(false);
        if (b.includes('hooksLedger') && before === 'failed') expect(after).toBe('failed');
      }),
      { numRuns: 30 },
    );
  });
});

describe('任意 revokeAdmission 序列', () => {
  const inputsArb = fc
    .record({
      hours: fc.integer({ min: 0, max: 24 * 20 }),
      loop: fc.boolean(),
      phase: fc.constantFrom(0, 1, 2, 3),
      paused: fc.boolean(),
      version: fc.constantFrom(PI_VERSION, '1.6.0', null),
      installed: fc.boolean(),
      facts: fc.boolean(),
      used: fc.integer({ min: 0, max: 5 }),
      lines: fc.subarray([1, 2, 3]),
      dup: fc.boolean(),
      quiet: fc.constantFrom(null, 0, 59, 60, 600),
      distinct: fc.constantFrom(1, 2),
      retrieved: fc.subarray([1, 2, 3]),
      multi: fc.boolean(),
      rearm: fc.boolean(),
    })
    .map((g): AdmissionInputs => ({
      now: new Date(T0 + g.hours * 3_600_000),
      autoLoopEffective: g.loop,
      phase: g.phase,
      autoPaused: g.paused,
      agents: {
        claude: undefined,
        pi: g.facts
          ? {
              hookCanaryInstalled: g.installed,
              shapeVersion: PI.shape_version,
              agentVersion: g.version,
              maxUsedGeneration: g.used,
            }
          : undefined,
      },
      ledger: [...g.lines, ...(g.dup ? g.lines.slice(0, 1) : [])].map((n) => probeLine(n)),
      markers: (m) =>
        g.retrieved
          .filter((n) => marker(n) === m)
          .map((n) => ({
            session_ref: ref(n),
            distinct_markers: g.distinct,
            quiet_minutes: g.quiet,
          })),
      postAdmissionMultiMarker: { claude: false, pi: g.multi },
      rearm: g.rearm ? ['pi'] : [],
    }));

  it('每一步要么逐字节不变,要么该条目变成 failed 且其余字段只有 decided_at / reason 改动', async () => {
    let wrote = 0;
    await fc.assert(
      fc.asyncProperty(
        startArb,
        fc.array(inputsArb, { minLength: 1, maxLength: 5 }),
        async (start, seq) => {
          const r = await makeRig({ entry: STARTS[start]!() });
          const d = {
            io: r.w.io,
            rsiDir: r.w.rsi,
            locks: { rsi: r.both.rsi, personal: r.both.personal },
          };
          for (const i of seq) {
            const before = await r.text();
            const prev = await r.entry();
            const out = await revokeAdmission(d, i);
            const next = await r.entry();
            if (out.kind !== 'written') {
              expect(await r.text()).toBe(before);
              continue;
            }
            wrote++;
            expect(prev?.state).not.toBe('failed');
            expect(next).toEqual({
              ...prev,
              state: 'failed',
              decided_at: i.now.toISOString(),
              reason: next?.reason,
            });
            expect(next?.reason).not.toBeNull();
          }
        },
      ),
      { numRuns: 120 },
    );
    expect(wrote, '生成器确实覆盖到会写的情形').toBeGreaterThan(0);
  });
});
