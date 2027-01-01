/** W0-53 第 4.3 / 4.4 条的两个纯判定:安装判据只看目标字节;rearm 的三个条件各破坏一项都不触发。 */
import { describe, expect, it } from 'vitest';
import {
  PRODUCTION_SHAPES,
  sourceOf,
  type FileShape,
  type HooksLedger,
} from '../../../src/contracts/rsi-hooks.js';
import { canaryInstalledIn, rearmEvidence } from '../../../src/rsi/canary/hook-facts.js';
import { T0 } from '../canary/w5-fixture.js';
import { PI, hookTxn, hooksLedger, iso } from './fixture.js';

const bytes = (s: string | null): Uint8Array => Buffer.from(s ?? '', 'utf8');

describe('canaryInstalledIn', () => {
  it('installed_by_target_bytes:恰等于当前 canary 源码才真;plain、多一个字节、空、不存在 → 假', () => {
    const shape = PI as FileShape;
    const src = sourceOf(shape, 'canary');
    expect(src).not.toBeNull();
    expect(canaryInstalledIn(shape, bytes(src))).toBe(true);
    expect(canaryInstalledIn(shape, bytes(`${src}\n`))).toBe(false);
    expect(canaryInstalledIn(shape, bytes(sourceOf(shape, 'plain')))).toBe(false);
    expect(canaryInstalledIn(shape, bytes(''))).toBe(false);
    expect(canaryInstalledIn(shape, null)).toBe(false);
    const none = { ...shape, variants: { ...shape.variants, canary: null } } as FileShape;
    expect(canaryInstalledIn(none, bytes(''))).toBe(false);
  });

  it('claude_merge_shape_never_installed:合并型形状装着 canary 条目也恒假', () => {
    const claude = PRODUCTION_SHAPES.claude;
    expect(claude.kind).toBe('json-merge');
    expect(canaryInstalledIn(claude, bytes(JSON.stringify(claude)))).toBe(false);
  });
});

describe('rearmEvidence', () => {
  const DECIDED = '2026-11-10T05:00:00Z';
  const at = (ledger: HooksLedger, decidedAt: string | null = DECIDED): boolean =>
    rearmEvidence({ shape: PI, ledger, decidedAt, now: new Date(T0) });
  const entry = hookTxn(1).added[0]!;

  it('对照:决定之后的一次 canary 安装 → 触发', () => {
    expect(at(hooksLedger(hookTxn(1)))).toBe(true);
  });

  it('rearm_condition1_last_txn_is_applied_install:最后一条是卸载 / 恢复,或安装已被恢复 / 丢弃 → 不算,也不往前找;aborted 跳过', () => {
    for (const last of [
      hookTxn(2, { op: 'uninstall', added: [] }),
      hookTxn(2, { op: 'restore' }),
      hookTxn(2, { status: 'restored' }),
      hookTxn(2, { status: 'discarded' }),
    ]) {
      expect(at(hooksLedger(hookTxn(1), last)), `${last.op}/${last.status}`).toBe(false);
    }
    expect(at(hooksLedger(hookTxn(1), hookTxn(2, { status: 'aborted', op: 'uninstall' })))).toBe(
      true,
    );
    expect(at(hooksLedger())).toBe(false);
    expect(at(hooksLedger(hookTxn(1, { agent: 'claude' })))).toBe(false);
  });

  it('rearm_condition2_canary_of_current_shape:plain 变体 / 旧形状版本 / 没有新增条目 → 不算', () => {
    const added = (over: object) => hooksLedger(hookTxn(1, { added: [{ ...entry, ...over }] }));
    expect(at(added({ variant: 'plain' }))).toBe(false);
    expect(at(added({ shape_version: 'pi-1' }))).toBe(false);
    expect(at(hooksLedger(hookTxn(1, { added: [] })))).toBe(false);
    // 两个条件必须落在同一条目上
    expect(
      at(
        hooksLedger(
          hookTxn(1, {
            added: [
              { ...entry, variant: 'plain' },
              { ...entry, shape_version: 'pi-1' },
            ],
          }),
        ),
      ),
    ).toBe(false);
  });

  it('rearm_condition3_strictly_after_decision:等于决定时间 / 更早 / 未来 / 决定时间缺失或不可解析 → 不算;恰等于现在 → 算', () => {
    const t = (ms: number) => hooksLedger(hookTxn(1, { at: iso(ms) }));
    const d = Date.parse(DECIDED);
    expect(at(t(d))).toBe(false);
    expect(at(t(d - 1))).toBe(false);
    expect(at(t(d + 1))).toBe(true);
    expect(at(t(T0))).toBe(true);
    expect(at(t(T0 + 1))).toBe(false);
    expect(at(t(d + 1), null)).toBe(false);
    expect(at(t(d + 1), 'x')).toBe(false);
  });

  it('rearm_once_per_install:重开后再失败(决定时间晚于该次安装)→ 同一次安装不再触发', () => {
    const l = hooksLedger(hookTxn(1, { at: '2026-11-10T08:00:00Z' }));
    expect(at(l, '2026-11-10T05:00:00Z')).toBe(true);
    expect(at(l, '2026-11-10T09:00:00Z')).toBe(false);
  });
});
