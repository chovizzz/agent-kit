/**
 * B1b:能力门禁(`RSI_PHASE_REQUIRES`)、`near_fp` 空数组合法、以及合并后的**生产惰性**:
 *  - B1b 合并时相位常量为 0、生产装配没有注入任何能力;现状见各用例(相位 1 缺口为空;V1b 各项的闸见 `w10b-phase-caps.test.ts`)——提相位的 PR 在能力齐全之前必红;
 *  - 读命令(`rsi report` 经 `auto/entry.ts`)的运行时闭包含 `contracts/rsi-compaction.ts`(读压缩文件的 schema),但**不含**存储核任何模块与 `contracts/rsi-store.ts`;
 *  - `contracts/rsi-compaction.ts` 只 import `zod` 与同目录 `common.js`(无 I/O)——这是闭包放行它的前提。
 * 每条带正向对照。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { RSI_AUTO_PHASE, RSI_AUTO_PHASE_ORDER, phaseIndex } from '../../../src/contracts/rsi.js';
import {
  PhaseCapsMissingError,
  RSI_ASSEMBLY_CAPS,
  RSI_PHASE_REQUIRES,
  RSI_PRODUCTION_WIRED_CAPS,
  RSI_V1A_CAPS,
  assertPhaseCaps,
  missingPhaseCaps,
} from '../../../src/contracts/rsi-phase-caps.js';
import { RsiBlacklistItemSchema } from '../../../src/contracts/rsi-store.js';
import { readTextSync } from '../../../src/io/read-fs.js';
import { planLedgerBatch } from '../../../src/rsi/store/ledger-plan.js';
import { ROOT, closureOf } from '../closure-util.js';
import { emptyLedger } from './b1b-fixture.js';
import { ID, SHA, meta, veto } from './store-fixture.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS });

const V1A = phaseIndex('V1a');

describe('RSI_PHASE_REQUIRES(相位 → 必备能力)', () => {
  it('表覆盖每个相位名;V0 无要求、V1a 起要求全部能力;能力名都在 RSI_ASSEMBLY_CAPS', () => {
    expect(Object.keys(RSI_PHASE_REQUIRES).sort()).toEqual([...RSI_AUTO_PHASE_ORDER].sort());
    expect(RSI_PHASE_REQUIRES.V0).toEqual([]);
    // W0-44(Q2):V1a 必备能力是显式列表 RSI_V1A_CAPS(当前与全集相同;之后追加的 V1b 能力不牵连它)
    expect([...RSI_PHASE_REQUIRES.V1a].sort()).toEqual([...RSI_V1A_CAPS].sort());
    for (const caps of Object.values(RSI_PHASE_REQUIRES)) {
      for (const c of caps) expect(RSI_ASSEMBLY_CAPS).toContain(c);
    }
  });

  it('相位常量 1(V1a 提相位 PR)、生产装配只注入已交付的 worker_safety_skeleton / taint_scan / gitdir_tight / gitpath_wired(D3b)等能力;当前相位无缺口(提相位后同样成立)', () => {
    expect(RSI_AUTO_PHASE).toBe(V1A);
    expect([...RSI_PRODUCTION_WIRED_CAPS].sort()).toEqual([
      // W10b M3(W0-53 占位):准入子步真调用 `stepAdmission`
      'admission_wired',
      'audit_appender',
      'audit_compaction',
      'audit_sweep',
      // W10b M4c(W0-53 占位):暂停解除后重授
      'canary_grant_durable',
      'creation_ready_real',
      // W10b M4b(W0-53 占位):常驻占用
      'deployed_residents',
      'effects_ledger_write',
      'facts_provider_complete',
      'fp_key',
      'gitdir_tight',
      'gitpath_wired',
      // W10b M4(W0-53 占位):授予来源、提交前复核、判官读端
      'grant_input_source',
      'growth_guard',
      'growth_storage_guard',
      'judge_source',
      'ledger_consume_g4',
      'ledger_consume_ingest',
      'near_fp_producer',
      'purge_personal_rewrite',
      'recovery_scan',
      'seal_stamp_all_producers',
      // W10b M4b(W0-53 占位):shadow 计数来源
      'shadow_counts_source',
      'taint_scan',
      'worker_safety_skeleton',
    ]);
    expect(missingPhaseCaps(RSI_AUTO_PHASE)).toEqual([]);
    expect(() => assertPhaseCaps(RSI_AUTO_PHASE)).not.toThrow();
    // 提相位的 PR 必须同时让生产装配带齐能力:当前相位(钉具体值 V1a)下缺口必须为空(V1a 提相位 PR 起触发;下一次提相位要改这里)
    expect(RSI_AUTO_PHASE).toBe(V1A);
    expect(missingPhaseCaps(RSI_AUTO_PHASE)).toEqual([]);
  });

  it('phase_raise_blocked_without_near_fp_producer:相位提到 V1a 而生产装配未注入能力 → 缺 near_fp_producer 等,assertPhaseCaps 抛 PhaseCapsMissingError', () => {
    // D3-nf(W0-50 占位):生产集合已含 `near_fp_producer`(能力缺口为空,见下一条);本用例改以「剥离该键的生产集合」演练同一阻断(断言形状不变,缺口恰为被剥离的键)
    const stripped = new Set<string>(RSI_PRODUCTION_WIRED_CAPS);
    stripped.delete('near_fp_producer');
    const missing = missingPhaseCaps(V1A, stripped);
    expect(missing).toContain('near_fp_producer');
    // CAP-B:`effects_ledger_write` 等三键已真接线、不再缺;CAP-AS:`audit_sweep` / `recovery_scan` 同样已真接线;CAP-GS(W0-48 占位):`growth_storage_guard` / `seal_stamp_all_producers` 同样已真接线(缺口集合的精确相等断言保留在下方,不放宽)
    for (const k of [
      'growth_storage_guard',
      'seal_stamp_all_producers',
      'effects_ledger_write',
      'audit_appender',
      'audit_compaction',
      'audit_sweep',
      'recovery_scan',
    ] as const) {
      expect(missing).not.toContain(k);
    }
    // 已交付的两项(worker_safety_skeleton / taint_scan)不再缺;其余全缺
    expect(missing).toEqual(RSI_V1A_CAPS.filter((c) => !stripped.has(c)));
    expect(missing).toEqual(['near_fp_producer']);
    try {
      assertPhaseCaps(V1A, stripped);
      throw new Error('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(PhaseCapsMissingError);
      expect((e as PhaseCapsMissingError).code).toBe('RSI_PHASE_CAPS_MISSING');
      expect((e as PhaseCapsMissingError).missing).toContain('near_fp_producer');
    }
  });

  it('phase_gap_empty_after_near_fp_producer:生产集合下相位提到 V1a 的能力缺口为空、assertPhaseCaps 不抛;相位常量已为 1(提相位的门不在能力闸)', () => {
    expect(RSI_AUTO_PHASE).toBe(V1A);
    expect(missingPhaseCaps(V1A)).toEqual([]);
    expect(() => assertPhaseCaps(V1A)).not.toThrow();
    expect(RSI_PRODUCTION_WIRED_CAPS.has('near_fp_producer')).toBe(true);
  });

  it('能力齐全才放行;只缺 near_fp_producer 时缺口恰为它(正向对照);更高相位累计同一要求', () => {
    const all = new Set<string>(RSI_ASSEMBLY_CAPS);
    expect(missingPhaseCaps(V1A, all)).toEqual([]);
    expect(() => assertPhaseCaps(V1A, all)).not.toThrow();
    const almost = new Set(all);
    almost.delete('near_fp_producer');
    expect(missingPhaseCaps(V1A, almost)).toEqual(['near_fp_producer']);
    expect(missingPhaseCaps(phaseIndex('V2'), almost)).toEqual(['near_fp_producer']);
  });

  it('非整数 / 越界相位 = 默认拒绝(要求全部能力)', () => {
    for (const bad of [-1, 1.5, 99, Number.NaN]) {
      expect(missingPhaseCaps(bad)).toEqual(
        RSI_ASSEMBLY_CAPS.filter((c) => !RSI_PRODUCTION_WIRED_CAPS.has(c)),
      );
      // 生产集合只缺少数键(W10b M0 起为 V1b 的各项),上面的比较不足以说明「越界 = 要求全部」:显式用空集合再钉一次(不放宽)
      expect(missingPhaseCaps(bad, new Set())).toEqual([...RSI_ASSEMBLY_CAPS]);
    }
  });
});

describe('near_fp_empty_valid_until_producer_wired', () => {
  it('黑名单项 near_fp = [] 合法(schema ≤ 64 项);B 的写入一律写 [](没有 meta.near_fp 时)', () => {
    const item = {
      candidate_id: ID,
      content_sha256: SHA,
      fp_hmac: '0123456789abcdef',
      near_fp: [],
      at: '2026-10-02T08:00:00.000Z',
      vetoed_gen: 1,
    };
    expect(RsiBlacklistItemSchema.safeParse(item).success).toBe(true);
    expect(
      RsiBlacklistItemSchema.safeParse({ ...item, near_fp: Array(65).fill('0123abcd') }).success,
    ).toBe(false);
    const plan = planLedgerBatch(
      emptyLedger(),
      'k',
      [veto(ID, SHA)],
      meta('2026-10-02T08:00:00.000Z'),
    );
    expect(plan.kind === 'commit' ? plan.next.blacklist[0]?.near_fp : null).toEqual([]);
  });
});

describe('B1b 合并后的生产惰性', () => {
  const READ_ENTRY = 'src/rsi/auto/entry.ts';
  const storeFiles = (files: Iterable<string>): string[] =>
    [...files].filter((f) => f.startsWith('src/rsi/store/') || f === 'src/contracts/rsi-store.ts');

  it('读命令入口的运行时闭包含读压缩文件的 schema(rsi-compaction.ts)与双读模块,不含存储核任何模块', () => {
    const c = closureOf([READ_ENTRY], { includeTypes: false });
    expect(c.files.has('src/rsi/auto/read/compaction-snapshot.ts')).toBe(true);
    expect(c.files.has('src/contracts/rsi-compaction.ts')).toBe(true);
    expect(storeFiles(c.files)).toEqual([]);
    expect(c.unresolved).toEqual([]);
  });

  it('正向对照:读入口若 import 存储核(或 rsi-store.ts)闭包检查必须变红', () => {
    const c = closureOf(['src/rsi/inert-probe.ts'], {
      virtual: {
        'src/rsi/inert-probe.ts':
          "import { assembleRsiStore } from './store/store.js';\nimport { compactorOf } from './store/compactor.js';\nimport '../contracts/rsi-store.js';\nexport const x = [assembleRsiStore, compactorOf];",
      },
    });
    expect(storeFiles(c.files)).toEqual(
      expect.arrayContaining([
        'src/rsi/store/store.ts',
        'src/contracts/rsi-store.ts',
        'src/rsi/store/compactor.ts',
        'src/rsi/store/compaction-port.ts',
      ]),
    );
  });

  it('rsi-compaction.ts 只 import zod 与 ./common.js(无 I/O);扫描器对 node:fs 的虚拟文件会报出', () => {
    const specs = (src: string): string[] =>
      [...src.matchAll(/(?:^|\n)\s*(?:import|export)[^'"\n]*from\s+['"]([^'"]+)['"]/g)].map(
        (m) => m[1] as string,
      );
    const src = readTextSync(path.join(ROOT, 'src/contracts/rsi-compaction.ts'));
    expect(specs(src).sort()).toEqual(['./common.js', 'zod']);
    expect(specs("import * as fs from 'node:fs';\nimport { z } from 'zod';")).toEqual([
      'node:fs',
      'zod',
    ]);
  });
});
