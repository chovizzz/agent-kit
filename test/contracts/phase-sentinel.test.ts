/**
 * M13-8 相位哨兵与运行期交叉比对(W0-44):哨兵与 `RSI_AUTO_PHASE` 同源;缺省相位经校验值;V1a 显式必备能力表。
 * 本文件不断言 `RSI_AUTO_PHASE === 0`(会误拦合法的 0→1 PR);本段不动相位由 check-phase-step 与真 pack 用例作证。
 */
import * as path from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RSI_ASSEMBLY_CAPS,
  RSI_PHASE_REQUIRES,
  RSI_V1A_CAPS,
} from '../../src/contracts/rsi-phase-caps.js';
import {
  BUILT_PHASE,
  RSI_AUTO_PHASE,
  RSI_AUTO_PHASE_ORDER,
  RSI_AUTO_PHASE_SENTINEL,
  builtPhaseOf,
  capabilityAvailable,
  parsePhaseSentinelTail,
  phaseAtLeast,
  type RsiAutoPhaseName,
} from '../../src/contracts/rsi.js';
import { readDir, readText } from '../../src/io/read-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';

const PREFIX = '@@RSI_AUTO_PHASE=';

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  for (const e of await readDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory) await walk(p, out);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('M13-8 哨兵与 RSI_AUTO_PHASE 同源', () => {
  it('哨兵字符串 = 前缀 + RSI_AUTO_PHASE + 结尾标记;BUILT_PHASE 在健康构建里等于常量', () => {
    expect(RSI_AUTO_PHASE_SENTINEL).toBe(`${PREFIX}${RSI_AUTO_PHASE}@@`);
    expect(BUILT_PHASE).toBe(RSI_AUTO_PHASE);
  });

  it('源码里哨兵前缀全仓 src/ 只出现一次(注释 / 解析器 / 别的字符串里复写都会被发版闸多计一次),且那一处引用 RSI_AUTO_PHASE 标识符', async () => {
    const hits: string[] = [];
    const files = await walk(path.join(REPO_ROOT, 'src'));
    const texts = await Promise.all(files.map((f) => readText(f)));
    files.forEach((f, fi) => {
      const text = texts[fi] as string;
      text.split('\n').forEach((line, i) => {
        // 按出现次数计(同一行出现两次也算两处)
        const count = line.split(PREFIX).length - 1;
        for (let k = 0; k < count; k++) {
          hits.push(`${path.relative(REPO_ROOT, f)}:${i + 1}:${line.trim()}`);
        }
      });
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(/^src\/contracts\/rsi\.ts:\d+:/);
    expect(hits[0]).toContain('${RSI_AUTO_PHASE}');
  });

  it('缺省相位经校验值:phaseAtLeast / capabilityAvailable 的缺省实参是 BUILT_PHASE(不是裸常量),BUILT_PHASE 由哨兵与常量比对得出', async () => {
    const src = await readText(path.join(REPO_ROOT, 'src/contracts/rsi.ts'));
    expect(src).toContain(
      'export function phaseAtLeast(name: RsiAutoPhaseName, phase: number = BUILT_PHASE): boolean',
    );
    expect(src).toContain(
      'export function capabilityAvailable(key: string, phase: number = BUILT_PHASE): boolean',
    );
    expect(src).toContain(
      'export const BUILT_PHASE: number = builtPhaseOf(RSI_AUTO_PHASE_SENTINEL, RSI_AUTO_PHASE);',
    );
    // G5 读真 CLI 的 status 相位:该入口(rsi auto *)的生产缺省也经校验值,不是裸常量
    const entry = await readText(path.join(REPO_ROOT, 'src/rsi/auto/entry.ts'));
    expect(entry).toContain('const phase = deps.phase ?? BUILT_PHASE;');
    expect(entry).not.toContain('deps.phase ?? RSI_AUTO_PHASE');
  });
});

describe('M13-8 builtPhaseOf / parsePhaseSentinelTail', () => {
  it('属性:规范数字的尾部解析出该数;一致才返回常量,不一致(漂移 / 被改包)= -1', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 999_999_999 }),
        fc.integer({ min: 0, max: 20 }),
        (n, c) => {
          const s = `${PREFIX}${n}@@`;
          expect(parsePhaseSentinelTail(s)).toBe(n);
          expect(builtPhaseOf(s, c)).toBe(n === c ? c : -1);
        },
      ),
    );
  });
  it('属性的两个分支都显式覆盖:相等 → 返回常量(不是 -1);不相等 → -1(不是任一侧的值);随机生成命中两个分支的次数各自非零', () => {
    expect(builtPhaseOf(`${PREFIX}0@@`, 0)).toBe(0);
    expect(builtPhaseOf(`${PREFIX}7@@`, 7)).toBe(7);
    expect(builtPhaseOf(`${PREFIX}0@@`, 1)).toBe(-1);
    expect(builtPhaseOf(`${PREFIX}1@@`, 0)).toBe(-1);
    let equal = 0;
    let unequal = 0;
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 }), (n, c) => {
        if (n === c) equal++;
        else unequal++;
        expect(builtPhaseOf(`${PREFIX}${n}@@`, c)).toBe(n === c ? c : -1);
      }),
      { numRuns: 200 },
    );
    expect(equal).toBeGreaterThan(0);
    expect(unequal).toBeGreaterThan(0);
  });
  it('尾部形态不对(前导零 / 负号 / 小数 / 空 / 无结尾 / 多余尾巴)→ undefined,builtPhaseOf = -1', () => {
    for (const bad of [
      '=01@@',
      '=-1@@',
      '=1.5@@',
      '=@@',
      '=1',
      '=1@@x',
      `=${'9'.repeat(10)}@@`,
      '',
    ]) {
      expect(parsePhaseSentinelTail(bad), bad).toBeUndefined();
      expect(builtPhaseOf(bad, 0), bad).toBe(-1);
    }
  });
  it('漂移后的缺省判断全假:phaseAtLeast 在失效相位(-1)下连 V0 都不成立;能力闸同样拒绝', () => {
    const drifted = builtPhaseOf(`${PREFIX}1@@`, 0);
    expect(drifted).toBe(-1);
    for (const name of RSI_AUTO_PHASE_ORDER) expect(phaseAtLeast(name, drifted), name).toBe(false);
    expect(capabilityAvailable('cmd_auto_status', drifted)).toBe(false);
  });
  it('未知相位名(下标 -1)与失效相位 -1 不碰撞成真', () => {
    expect(phaseAtLeast('nope' as RsiAutoPhaseName, -1)).toBe(false);
    expect(phaseAtLeast('nope' as RsiAutoPhaseName, 99)).toBe(false);
  });
});

describe('M13-8 V1a 必备能力改显式列表(W0-44 订正 W0-26 第 7 条)', () => {
  const EXPECTED = [
    'effects_ledger_write',
    'audit_appender',
    'audit_compaction',
    'worker_safety_skeleton',
    'audit_sweep',
    'recovery_scan',
    'taint_scan',
    'growth_storage_guard',
    'seal_stamp_all_producers',
    'ledger_consume_ingest',
    'ledger_consume_g4',
    'near_fp_producer',
    'gitdir_tight',
    'gitpath_wired',
    'purge_personal_rewrite',
    'facts_provider_complete',
    'fp_key',
    'creation_ready_real',
  ];
  it('恰是这 18 个键、无重复、全部在 RSI_ASSEMBLY_CAPS 内(子集,不要求相等)', () => {
    expect([...RSI_V1A_CAPS].sort()).toEqual([...EXPECTED].sort());
    expect(new Set(RSI_V1A_CAPS).size).toBe(RSI_V1A_CAPS.length);
    for (const k of RSI_V1A_CAPS) expect(RSI_ASSEMBLY_CAPS).toContain(k);
    // 不得是全集的别名(内容恰好相同时也要独立成表:之后追加到全集的能力不自动成为 V1a 必备)
    expect(RSI_V1A_CAPS).not.toBe(RSI_ASSEMBLY_CAPS);
  });
  it('RSI_PHASE_REQUIRES.V1a 引用该清单;冻结', () => {
    expect(RSI_PHASE_REQUIRES.V1a).toBe(RSI_V1A_CAPS);
    expect(Object.isFrozen(RSI_V1A_CAPS)).toBe(true);
  });
});
