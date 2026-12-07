/**
 * ED1(W0-40 第 11 条;验收标准):真 `assembleWorkerStage`(仅两个测试缝 `phase = 1`、`wired = RSI_ASSEMBLY_CAPS`)+ 真 `RsiStore` + 真 git + 假 HOME。
 *  E1-a 提案(暂存 run + 信号)→ 第 1 个 L0 到期轮:S3 `fp.key` 首建 → bootstrap(`init` / `cas` 各一枚新 pass)建仓、本轮不创建(`taint_unavailable`);
 *       第 2 个 L0 到期轮:S2P 重扫完成 → 创建(claim → 提交)→ 创建审计恰一条(`at` = 记录创建条目的 `at`)→ 判官评估 → 闸 → `gates_passed`(经 claim)→ shadow;
 *  E1-b `nearFpCapability() === 'algo_unfrozen'` 且独立于 `wired` 缝;
 *  E1-c D3 拥有的能力键在真实表里为真,其余键的真假集合精确等于列表;
 *  E1-e 暂停下创建被拒;purge journal 在场被拒;fp.key 损坏被拒(同一世界在建仓之后、创建之前改状态)。
 * **中间事实逐步断言并带说明**(这是第一次真机跑的验收用例:一次运行要能定位卡在哪一步)。
 * 未覆盖(列「问题」):E1-d(判官信号 → `growthDenied{judge_blocked}`,S3 报告不进 `PersonalRound`,经装配可观测面只能断言「候选停在 proposed」;另见 `personal/judge-step-hook.test.ts` 的纯编排用例)、
 *  E1-f(umask × purge 改写 `.git` 0700;D3a 的真 git 改写夹具另有用例 `purge-personal/`,本块未接入 ED1 世界)。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  RSI_ASSEMBLY_CAPS,
  RSI_PRODUCTION_WIRED_CAPS,
} from '../../../src/contracts/rsi-phase-caps.js';
import { PRODUCTION_CAPABILITY_TABLE } from '../../../src/rsi/assemble-worker.js';
import type { FpKeyPort } from '../../../src/rsi/personal/fp/fp-ports.js';
import { NEAR_ALGO, makeNearFpProducer } from '../../../src/rsi/personal/fp/near-algo.js';
import { makeNearFpCapabilitySource } from '../../../src/rsi/personal/fp/near-capability.js';
import { ROOT } from '../closure-util.js';
import { TEST_KEY } from '../d1a/d1a-fixture.js';
import { exists, readText, readTextSync } from '../../../src/io/read-fs.js';
import { writeFile } from '../../../src/io/safe-fs.js';
import { RSI_AUDIT_FILE } from '../../../src/contracts/rsi-store.js';
import {
  ATOM_ID,
  T1,
  T2,
  gitIn,
  lifecycleFiles,
  makeEd1World,
  recordOf,
  repoDirOf,
  runRound,
  type Ed1World,
} from './ed1-fixture.js';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const D3_OWNED_TRUE_KEYS = ['creation_ready_real', 'facts_provider_complete', 'fp_key'] as const;

async function auditRows(e: Ed1World): Promise<Record<string, unknown>[]> {
  const file = path.join(e.w.s.rsi, RSI_AUDIT_FILE);
  if (!(await exists(file))) return [];
  return (await readText(file))
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('ED1 能力面(E1-b / E1-c)', () => {
  it('E1-b near_capability_independent_of_wired_seam:生产算法未冻结 → 能力快照恒 algo_unfrozen(key / producer 都在场也一样);能力来源不接收 wired / phase 缝', async () => {
    expect(NEAR_ALGO.frozen).toBe(false);
    const fpKey: FpKeyPort = {
      read: async () => ({ kind: 'ok', key: Uint8Array.from(TEST_KEY) }),
      ensure: async () => 'exists',
    };
    const snap = await makeNearFpCapabilitySource({
      producer: makeNearFpProducer(TEST_KEY),
      fpKey,
    }).snapshot();
    expect(snap.state).toBe('algo_unfrozen');
    // 生产装配里,能力来源的构造实参不含 wired / phase(能力与 wired 缝无关):读真源码,不是手写字面量
    for (const f of ['src/rsi/assemble-near.ts', 'src/rsi/assemble-growth.ts']) {
      const text = readTextSync(path.join(ROOT, f));
      const m = /makeNearFpCapabilitySource\(\{([^}]*)\}\)/.exec(text);
      expect(m, `${f} 应有 makeNearFpCapabilitySource({...}) 调用`).not.toBeNull();
      expect(m?.[1] ?? '', f).not.toMatch(/wired|phase|algo/);
    }
  });

  it('E1-c:D3 拥有的键在真实表里为真;其余键真假集合精确等于列表', () => {
    const trueKeys = Object.entries(PRODUCTION_CAPABILITY_TABLE)
      .filter(([, v]) => v)
      .map(([k]) => k)
      .sort();
    expect(trueKeys).toEqual(
      [
        'creation_ready_real',
        'facts_provider_complete',
        'fp_key',
        'gitdir_tight',
        'gitpath_wired',
        'purge_personal_rewrite',
        'taint_scan',
        'worker_safety_skeleton',
      ].sort(),
    );
    for (const k of D3_OWNED_TRUE_KEYS) {
      expect(PRODUCTION_CAPABILITY_TABLE[k], k).toBe(true);
      expect(RSI_PRODUCTION_WIRED_CAPS.has(k), k).toBe(true);
      expect(RSI_ASSEMBLY_CAPS).toContain(k);
    }
    const falseKeys = RSI_ASSEMBLY_CAPS.filter((k) => !PRODUCTION_CAPABILITY_TABLE[k]).sort();
    // 其余键(D3 未拥有的)仍假:growth_storage_guard 等;精确集合由 c1b-assemble 的 pin 列表钉住,这里只钉「不含 D3 键」
    expect(falseKeys.filter((k) => (D3_OWNED_TRUE_KEYS as readonly string[]).includes(k))).toEqual(
      [],
    );
  });
});

describe('ED1 端到端(真 git)', () => {
  it('E1-a:两个 L0 到期轮 → 建仓(bootstrap)→ 创建 → 审计恰一条 → 判官 → 闸 → shadow', async () => {
    const e = await makeEd1World('ed1-a-');

    // ---- 第 1 轮:L0 到期,repo absent ----
    const r1 = await runRound(e, T1);
    expect(r1.outcome, '第 1 轮 worker 应正常结束').toBe('ok');
    expect(r1.rounds, '第 1 轮应恰有 1 个个人轮').toHaveLength(1);
    expect(r1.rounds[0]?.faults, `第 1 轮故障:${JSON.stringify(r1.rounds[0]?.faults)}`).toEqual([]);
    expect(r1.rounds[0]?.growth.kind, '第 1 轮 growth 应为 open').toBe('open');
    expect(
      await exists(path.join(e.w.s.rsi, 'fp.key')),
      'S3 步首应已首建 fp.key(.state/rsi/fp.key)',
    ).toBe(true);
    expect(
      await exists(path.join(repoDirOf(e), '.git')),
      '有暂存提案 + 仓库不存在 → bootstrap 应已建仓',
    ).toBe(true);
    expect(
      lifecycleFiles(e) ?? [],
      '第 1 轮不应创建候选(repo 刚建,S2P 未扫描 → G6 taint_unavailable)',
    ).toEqual([]);

    // ---- 第 2 轮:推进 7 小时(L0 再次到期)----
    const r2 = await runRound(e, T2);
    expect(r2.outcome, '第 2 轮 worker 应正常结束').toBe('ok');
    expect(r2.rounds[0]?.faults, `第 2 轮故障:${JSON.stringify(r2.rounds[0]?.faults)}`).toEqual([]);
    const files = lifecycleFiles(e);
    expect(files, '第 2 轮应创建恰一个候选记录').toHaveLength(1);
    const file = (files as string[])[0] as string;
    const rec = recordOf(e, file) as {
      id: string;
      lifecycle: string;
      transitions: { at: string; reason: string; to: string }[];
      target_paths: string[];
    };
    expect(
      rec.lifecycle,
      `候选应经 闸 → gates_passed 进入 shadow;转移:${JSON.stringify(rec.transitions)}`,
    ).toBe('shadow');
    expect(rec.transitions[0]?.reason, '首条转移 = 创建(ingested)').toBe('ingested');
    expect(
      rec.transitions.some((t) => t.reason === 'gates_passed' && t.to === 'shadow'),
      `应含经 claim 写入的 gates_passed → shadow 转移:${JSON.stringify(rec.transitions)}`,
    ).toBe(true);
    expect(file).toBe(`lifecycle/${rec.id}.json`);
    expect(rec.target_paths[0], '候选目标路径含原子 id').toContain(ATOM_ID);

    // 创建审计恰一条:at = 记录创建条目的 at;重放不重复
    const created = (await auditRows(e)).filter(
      (r) => r['id'] === rec.id && r['reason'] === 'ingested',
    );
    expect(created, '创建审计行应恰一条').toHaveLength(1);
    expect(created[0]?.['at'], '审计行的 at = 记录创建条目的 at').toBe(rec.transitions[0]?.at);

    // 第 3 轮(同一世界再来一次):不重复创建、不重复审计
    const r3 = await runRound(e, T2 + 7 * 60 * 60 * 1000);
    expect(r3.outcome).toBe('ok');
    expect(lifecycleFiles(e), '再跑一轮不得产生第二个候选').toHaveLength(1);
    expect(
      (await auditRows(e)).filter((r) => r['id'] === rec.id && r['reason'] === 'ingested'),
      '再跑一轮创建审计仍恰一条',
    ).toHaveLength(1);
    // git 历史单调:HEAD 可解析
    expect(gitIn(e, ['rev-parse', '--verify', 'HEAD'])).toMatch(/^[0-9a-f]{40}$/);
  });

  it('E1-e creation_refused_while_paused:暂停标记在场 → 第 2 轮不创建(建仓照常的轮次之后加标记)', async () => {
    const e = await makeEd1World('ed1-e-pause-');
    const r1 = await runRound(e, T1);
    expect(r1.rounds[0]?.faults).toEqual([]);
    expect(await exists(path.join(repoDirOf(e), '.git')), '前置:第 1 轮已建仓').toBe(true);
    // 暂停标记(canary.pause 文件;与 `CANARY_FILES.pause` 同名)
    const { CANARY_FILES } = await import('../../../src/rsi/canary/files.js');
    await writeFile(e.w.s.f.fx, path.join(e.w.s.rsi, CANARY_FILES.pause), '1\n', { mode: 0o600 });
    const r2 = await runRound(e, T2);
    expect(r2.rounds).toHaveLength(1);
    expect(lifecycleFiles(e) ?? [], '暂停下创建被拒').toEqual([]);
  });

  it('E1-e creation_refused_during_purge:purge journal 在场(此处为不可解析 journal,按 creation_unready 同样拒绝)→ 第 2 轮不创建', async () => {
    const e = await makeEd1World('ed1-e-purge-');
    await runRound(e, T1);
    await writeFile(e.w.s.f.fx, path.join(e.w.s.rsi, 'purge-journal.json'), '{}\n', {
      mode: 0o600,
    });
    const r2 = await runRound(e, T2);
    expect(r2.rounds).toHaveLength(1);
    expect(lifecycleFiles(e) ?? [], 'purge journal 在场下创建被拒').toEqual([]);
  });

  it('E1-e creation_denied_fp_key_corrupt:fp.key 损坏 → 第 2 轮不创建', async () => {
    const e = await makeEd1World('ed1-e-key-');
    await runRound(e, T1);
    await writeFile(e.w.s.f.fx, path.join(e.w.s.rsi, 'fp.key'), 'not-a-key', {
      mode: 0o600,
    });
    const r2 = await runRound(e, T2);
    expect(r2.rounds).toHaveLength(1);
    expect(lifecycleFiles(e) ?? [], 'fp.key 损坏下创建被拒').toEqual([]);
  });
});
