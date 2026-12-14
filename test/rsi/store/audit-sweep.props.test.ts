/**
 * CAP-AS 审计派生扫描的属性测试(fast-check;契约 W0-47 占位):
 *  - P1 幂等:任意权威记录集 × 任意「已落行子集」,扫描后再扫描 = 零写入(字节不变);
 *  - P2 完备且恰一行:扫描后每个 > W 的派生键在文件里恰一行,内容 == 派生行(`derivedThrough`),文件内无重复键;
 *  - P3 去重(与创建待办 / 回滚补做 / 即时追加同键空间):任意排列的 {扫描、按键重放落行任意子集}(重复、乱序),每个键恒至多一行,最终扫描后恰一行;
 *  - P4 增量精确:扫描前文件里已有的键不被改动,本次 `landed` = 缺键数。
 * 真存储(内存 StoreFs)+ 真对账源;期望行取自 `derivedThrough`(与压缩器同一派生点),额外与手写 `auditOf` 逐条交叉核对,避免「派生函数自证」。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { PersonalLifecycleRecord, RsiAuditLine } from '../../../src/contracts/rsi-personal.js';
import { auditOf } from '../../../src/rsi/personal/transition.js';
import { sweepDerivedAudits } from '../../../src/rsi/store/audit-sweep.js';
import { createReconcileSource } from '../../../src/rsi/store/reconcile-source.js';
import { rec } from '../personal/transition-fixture.js';
import { FILES, expectSameBytes, hex16, makeWorld } from './store-fixture.js';

type Entry = PersonalLifecycleRecord['transitions'][number];
const IDS = ['ra_0123456789ab', 'ra_ba9876543210', 'ra_00000000000f'] as const;
const STEPS: readonly [string, string][] = [
  ['proposed', 'shadow'],
  ['shadow', 'canary'],
  ['canary', 'stable'],
  ['stable', 'retiring'],
  ['proposed', 'rejected'],
];

/** 一个世界的规格:每个候选 0..4 个条目(键全局唯一、日期递增) */
const specArb = fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 1, maxLength: 3 });
type Action = { kind: 'sweep' } | { kind: 'land'; mask: number };
const actionArb: fc.Arbitrary<Action> = fc.oneof(
  fc.constant<Action>({ kind: 'sweep' }),
  fc.integer({ min: 0, max: 0xfff }).map((mask): Action => ({ kind: 'land', mask })),
);

function build(counts: number[]): { records: PersonalLifecycleRecord[]; expected: RsiAuditLine[] } {
  let n = 0;
  const records: PersonalLifecycleRecord[] = [];
  const expected: RsiAuditLine[] = [];
  counts.forEach((c, i) => {
    const id = IDS[i] as string;
    const entries: Entry[] = [];
    for (let j = 0; j < c; j++) {
      n += 1;
      const [from, to] = STEPS[n % STEPS.length] as [string, string];
      const e: Entry = {
        dim: 'lifecycle',
        from,
        to,
        at: `2026-11-${String((n % 27) + 1).padStart(2, '0')}T08:00:00.000Z`,
        reason: 'gates_passed',
        idem_key: hex16(n),
      };
      entries.push(e);
      expected.push({ ...auditOf(e, id), idem_key: e.idem_key });
    }
    records.push(rec('shadow', { id, transitions: entries }));
  });
  return { records, expected };
}

async function rowsOf(w: Awaited<ReturnType<typeof makeWorld>>): Promise<RsiAuditLine[]> {
  const b = await w.bytes(FILES.audit);
  if (b === null) return [];
  return b
    .toString('utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as RsiAuditLine);
}

describe('CAP-AS audit sweep 属性', () => {
  it('sweep_props_idempotent_complete_exactly_once_under_any_interleaving:任意记录集 × 任意重放落行 / 扫描排列 → 每键恒至多一行,最终恰一行且 == 派生行;再扫零写入;已有键不被改', async () => {
    await fc.assert(
      fc.asyncProperty(specArb, fc.array(actionArb, { maxLength: 6 }), async (counts, actions) => {
        const { records, expected } = build(counts);
        const w = await makeWorld('mem');
        const source = createReconcileSource({
          records: { readAll: async () => ({ kind: 'ok', value: records }) },
        });
        const deps = { held: w.store.held, appender: w.store.appender, source };
        // 手写期望与对账源派生行逐条一致(不让「派生函数」自证)
        const derived = (await source.derivedThrough('9999-12-31')).map((d) => d.row);
        expect(derived.map((r) => r.idem_key).sort()).toEqual(
          expected.map((r) => r.idem_key).sort(),
        );
        for (const row of derived) {
          expect(expected.find((e) => e.idem_key === row.idem_key)).toEqual(row);
        }
        for (const a of actions) {
          const before = new Map((await rowsOf(w)).map((r) => [r.idem_key, r]));
          if (a.kind === 'sweep') {
            const rep = await sweepDerivedAudits(deps);
            expect(rep.failed).toEqual([]);
            // P4:本次 landed = 缺键数;已有键内容不变
            expect(rep.landed).toBe(expected.filter((e) => !before.has(e.idem_key)).length);
          } else {
            // 其它落行路径(创建待办结算 / 回滚补做 / 即时追加)的共同形状:同键 replay 追加派生行子集
            const subset = expected.filter((_, i) => (a.mask >> i) % 2 === 1);
            if (subset.length > 0) {
              await w.store.appender.appendKeyed(subset, {
                kind: 'replay',
                source: { kind: 'entry', ref: `${subset[0]?.id}:x` },
              });
            }
          }
          const after = await rowsOf(w);
          const keys = after.map((r) => r.idem_key);
          expect(new Set(keys).size, '每键至多一行').toBe(keys.length);
          for (const [k, row] of before) {
            expect(
              after.find((r) => r.idem_key === k),
              '已有行不被改',
            ).toEqual(row);
          }
        }
        // 最终一次扫描:恰一行且等于派生行
        await sweepDerivedAudits(deps);
        const fin = await rowsOf(w);
        expect(fin.map((r) => r.idem_key).sort()).toEqual(expected.map((r) => r.idem_key).sort());
        for (const row of expected) {
          expect(fin.find((r) => r.idem_key === row.idem_key)).toEqual(row);
        }
        // P1:再扫零写入
        const bytes = await w.bytes(FILES.audit);
        const rep = await sweepDerivedAudits(deps);
        expect(rep.landed).toBe(0);
        expectSameBytes(await w.bytes(FILES.audit), bytes);
      }),
      { numRuns: 60 },
    );
  }, 120_000);
});
