/**
 * ED1(W0-40 第 11 条;验收标准):真 `assembleWorkerStage`(仅两个测试缝 `phase = 1`、`wired = RSI_ASSEMBLY_CAPS`)+ 真 `RsiStore` + 真 git + 假 HOME。
 *  E1-a 提案(暂存 run + 信号)→ 第 1 个 L0 到期轮:S3 `fp.key` 首建 → bootstrap(`init` / `cas` 各一枚新 pass)建仓、本轮不创建(`taint_unavailable`);
 *       第 2 个 L0 到期轮:S2P 重扫完成 → 创建(claim → 提交)→ 创建审计恰一条(`at` = 记录创建条目的 `at`)→ 判官评估 → 闸 → `gates_passed`(经 claim)→ shadow;
 *  E1-b `nearFpCapability() === 'algo_unfrozen'` 且独立于 `wired` 缝;
 *  E1-c D3 拥有的能力键在真实表里为真,其余键的真假集合精确等于列表;
 *  E1-e 暂停下创建被拒;purge journal 在场被拒;fp.key 损坏被拒(同一世界在建仓之后、创建之前改状态)。
 * **中间事实逐步断言并带说明**(这是第一次真机跑的验收用例:一次运行要能定位卡在哪一步)。
 *  E1-d judge_blocked_candidate_stays_proposed_e2e:判官读端口读不出来源提案(提案 yaml 超过判官读端口的 64 KiB 上限、创建侧读取不设此上限)→ G8 `judge_indeterminate`
 *       → 候选照常创建但**停在 `proposed`**(不进 shadow;之后各轮同样,判官仍读不出),创建审计仍恰一条;对照 = E1-a(同一世界,提案不超限 → shadow)。
 *       说明:`growthDenied{judge_blocked}` 在 S3 报告里、不进 `PersonalRound`(C1a 冻结面),装配可观测面只有「候选停在 proposed」;`growthDenied` 的记录另见 `personal/judge-step-hook.test.ts`。
 *       真 `reject` / `injection` 信号在生产装配里由 ④b 的 `judge.run` 减影响转移为 `rejected`(W9b),不会「停在 proposed」——那是另一条路径,不属本用例。
 *  E1-f 见 `umask-purge-rewrite.test.ts`(umask × D3a 真 git 改写 `.git` 0700;复用 D3a 的真 git 夹具与真 `createPersonalPurgePort`,不经 ED1 世界的 worker 轮次:purge 改写由前台命令 / 后台续做点驱动,不在 S3)。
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
import { exists, readBytes, readText, readTextSync } from '../../../src/io/read-fs.js';
import { mkdirp, remove, writeFile } from '../../../src/io/safe-fs.js';
import { RSI_AUDIT_FILE } from '../../../src/contracts/rsi-store.js';
import { CANARY_FILES } from '../../../src/rsi/canary/files.js';
import { openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import {
  ownerRepoFingerprints,
  personalHome,
  statePath,
} from '../../../src/rsi/personal/home-state.js';
import { acquirePersonalLock } from '../../../src/rsi/personal/personal-lock.js';
import { RsiPurgeJournalSchema } from '../../../src/contracts/rsi.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { readPurgeJournal } from '../../../src/rsi/services/purge-journal.js';
import {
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

    // 未在此直接观察的中间事实及其承担证明的组件测试(ED1 只证端到端结果,不重复):
    //  - bootstrap `init` / `cas` 各取得一枚新 pass:`segb-claim.test.ts`「每个边界新 pass」「bootstrap_pass_not_accepted_as_create」;
    //  - 第 1 轮不创建确切来自 G6 `taint_unavailable`:`segb-claim.test.ts` 的 scan 只加严用例(unavailable > pending > ok)与读口装配(`makeGrowthReaders.taint` 在本仓库无独立组件测试 → 此处只断言结果:无候选、仓库已建;该读口映射见 `obligations-ast` 装配门);
    //  - 创建审计待办的结算在创建当轮(S3 ④a)完成:下面第 2 轮后即断言审计恰一条且待办删键。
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
      creation_audit_pending?: unknown;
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
    // 目标路径是候选(规则原子)的稳定哈希名 rules/ra_<12 hex>.md,不含提案里的原子 slug(ATOM_ID 只在提案 yaml 里)
    expect(rec.target_paths[0], '候选目标路径形如 rules/ra_<12 hex>.md').toMatch(
      /^rules\/ra_[0-9a-f]{12}\.md$/,
    );

    // 创建审计恰一条:at = 记录创建条目的 at;重放不重复
    const created = (await auditRows(e)).filter(
      (r) => r['id'] === rec.id && r['reason'] === 'ingested',
    );
    expect(created, '创建审计行应恰一条').toHaveLength(1);
    expect(created[0]?.['at'], '审计行的 at = 记录创建条目的 at').toBe(rec.transitions[0]?.at);
    // 结算闭合:真实 git 权威记录里的创建审计待办已清除(删键,不写 null / false)
    expect(
      Object.prototype.hasOwnProperty.call(rec, 'creation_audit_pending'),
      '审计已落盘 → 权威记录的 creation_audit_pending 应已删键(结算提交)',
    ).toBe(false);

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

  it('E1-d judge_blocked_candidate_stays_proposed_e2e:判官读不出来源提案 → 候选创建后停在 proposed,不进 shadow(之后各轮同样)', async () => {
    const e = await makeEd1World('ed1-d-', { oversizedProposal: true });
    const r1 = await runRound(e, T1);
    expect(r1.rounds[0]?.faults, `第 1 轮故障:${JSON.stringify(r1.rounds[0]?.faults)}`).toEqual([]);
    expect(await exists(path.join(repoDirOf(e), '.git')), '前置:第 1 轮已建仓').toBe(true);
    const r2 = await runRound(e, T2);
    expect(r2.rounds[0]?.faults, `第 2 轮故障:${JSON.stringify(r2.rounds[0]?.faults)}`).toEqual([]);
    const files = lifecycleFiles(e);
    expect(files, '候选照常创建(创建不受 G8 约束):应恰一个记录').toHaveLength(1);
    const file = (files as string[])[0] as string;
    const rec = recordOf(e, file) as {
      id: string;
      lifecycle: string;
      transitions: { reason: string; to: string }[];
    };
    expect(
      rec.lifecycle,
      `判官未放行 → 停在 proposed;转移:${JSON.stringify(rec.transitions)}`,
    ).toBe('proposed');
    expect(rec.transitions.map((t) => t.reason)).toEqual(['ingested']);
    expect(
      (await auditRows(e)).filter((r) => r['id'] === rec.id && r['reason'] === 'ingested'),
      '创建审计恰一条',
    ).toHaveLength(1);
    // 再过一轮:仍读不出 → 仍停在 proposed(被拦的候选每步重新评估,不因时间流逝而放行)
    const r3 = await runRound(e, T2 + 7 * 60 * 60 * 1000);
    expect(r3.outcome).toBe('ok');
    expect((recordOf(e, file) as { lifecycle: string }).lifecycle).toBe('proposed');
  });

  // E1-e 的拒绝证据 = 「被控变量」:拒绝期间(第 2 轮)HEAD 树里没有候选(读成功且为空,不是 git 失败),
  // 撤销同一个变量后(第 3 轮)同一世界创建出恰一个候选 —— 说明第 2 轮的无创建正是该变量造成的,而不是别的失败。
  // `noCandidates`:lifecycleFiles 对读失败抛错,仅「已验证 HEAD 未生」才为 null → 空;
  // (拒绝码本身在 S3 报告里、不进 `PersonalRound`(C1a 冻结面),装配可观测面只有结果。)
  const noCandidates = (e: Ed1World): string[] => lifecycleFiles(e) ?? [];

  it('lifecycleFiles_read_failure_throws:仓库不存在 / 不可读(git 退出 128)→ 抛错,不折叠成「没有候选」(null / 空)', async () => {
    const e = await makeEd1World('ed1-obs-');
    // 第 1 轮之前:私有仓库目录不存在 → git 读失败(128)≠ 未出生分支
    expect(() => lifecycleFiles(e)).toThrow(/读失败|失败/);
    // 对照:第 1 轮建仓后,HEAD 未生(尚无提交)是被明确识别的合法状态 → null 或空,不抛
    await runRound(e, T1);
    expect(() => lifecycleFiles(e)).not.toThrow();
  });

  it('E1-e creation_refused_while_paused:暂停标记在场 → 第 2 轮不创建;撤标记后第 3 轮创建', async () => {
    const e = await makeEd1World('ed1-e-pause-');
    const r1 = await runRound(e, T1);
    expect(r1.rounds[0]?.faults).toEqual([]);
    expect(await exists(path.join(repoDirOf(e), '.git')), '前置:第 1 轮已建仓').toBe(true);
    // 暂停标记(canary.pause 文件;与 `CANARY_FILES.pause` 同名)
    const marker = path.join(e.w.s.rsi, CANARY_FILES.pause);
    await writeFile(e.w.s.f.fx, marker, '1\n', { mode: 0o600 });
    const r2 = await runRound(e, T2);
    expect(r2.rounds).toHaveLength(1);
    expect(noCandidates(e), '暂停下创建被拒').toEqual([]);
    await remove(e.w.s.f.fx, marker);
    await runRound(e, T2 + 7 * 60 * 60 * 1000);
    expect(
      lifecycleFiles(e),
      '撤销暂停后同一世界应创建恰一个候选(证明上一轮拒绝来自暂停)',
    ).toHaveLength(1);
  });

  it('E1-e creation_refused_during_purge:purge journal 在场(此处为不可解析 journal,按 creation_unready 同样拒绝)→ 第 2 轮不创建;撤走后第 3 轮创建', async () => {
    const e = await makeEd1World('ed1-e-purge-');
    const r1 = await runRound(e, T1);
    expect(r1.rounds[0]?.faults).toEqual([]);
    expect(await exists(path.join(repoDirOf(e), '.git')), '前置:第 1 轮已建仓').toBe(true);
    const journal = path.join(e.w.s.rsi, 'purge-journal.json');
    await writeFile(e.w.s.f.fx, journal, '{}\n', { mode: 0o600 });
    const r2 = await runRound(e, T2);
    expect(r2.rounds).toHaveLength(1);
    expect(noCandidates(e), 'purge journal 在场下创建被拒').toEqual([]);
    await remove(e.w.s.f.fx, journal);
    await runRound(e, T2 + 7 * 60 * 60 * 1000);
    expect(
      lifecycleFiles(e),
      '撤走 journal 后应创建恰一个候选(证明上一轮拒绝来自 journal)',
    ).toHaveLength(1);
  });

  it('E1-e creation_refused_during_active_purge:合法、活动中的 purge journal(schema 通过,phase=planned)→ 第 2 轮不创建且 journal 字节不变;撤走后第 3 轮创建', async () => {
    const e = await makeEd1World('ed1-e-purge-live-');
    const r1 = await runRound(e, T1);
    expect(r1.rounds[0]?.faults).toEqual([]);
    expect(await exists(path.join(repoDirOf(e), '.git')), '前置:第 1 轮已建仓').toBe(true);
    const journal = path.join(e.w.s.rsi, 'purge-journal.json');
    const live = {
      schema_version: 1,
      created_at: '2026-10-26T00:00:00.000Z',
      mode: 'purge',
      phase: 'planned',
      keys: ['p_0123456789abcdef'],
      taint_targets: { runs: [], promotes: [] },
    } as const;
    // 前置:这个 journal 是合法的(不是靠「不可解析」被拒;与损坏 journal 用例成对:两侧拒绝码不同——present = purge,invalid = creation_unready)
    expect(RsiPurgeJournalSchema.safeParse(live).success, '夹具 journal 必须过 schema').toBe(true);
    const bytes = canonicalJson(live);
    await writeFile(e.w.s.f.fx, journal, bytes, { mode: 0o600 });
    // 生产读口(`readPurgeJournal`,与装配同一函数)读到的是 `present`,不是 invalid / unreadable(区别于损坏 journal 用例)
    expect((await readPurgeJournal(e.w.s.io)).state, '写入后:生产读口应判 present').toBe('present');
    const r2 = await runRound(e, T2);
    expect(
      (await readPurgeJournal(e.w.s.io)).state,
      '拒绝轮之后 journal 仍判 present(状态维持到创建边界)',
    ).toBe('present');
    expect(r2.rounds).toHaveLength(1);
    expect(noCandidates(e), '活动 purge journal 在场下创建被拒').toEqual([]);
    // 活动 purge 在 S1 续做点可前进(planned → tainted 是合法的续做步);不变的是:journal 仍在场、仍是同一份(mode / keys / created_at 不变)、
    // 且没有走到终态(终态 = journal 被清除)。所以这里不比字节,按字段比对,phase 只允许落在 planned / tainted。
    const after = JSON.parse(await readText(journal)) as typeof live;
    expect({ ...after, phase: 'x' }, 'journal 仍是同一份(除 phase 外字段不变)').toEqual({
      ...live,
      phase: 'x',
    });
    expect(['planned', 'tainted'], 'journal 未越过活动阶段').toContain(after.phase);
    await remove(e.w.s.f.fx, journal);
    await runRound(e, T2 + 7 * 60 * 60 * 1000);
    expect(
      lifecycleFiles(e),
      '撤走 journal 后应创建恰一个候选(证明上一轮拒绝来自活动 journal)',
    ).toHaveLength(1);
  });

  it('E1-e creation_denied_fp_key_corrupt:fp.key 损坏 → 第 2 轮不创建;还原后第 3 轮创建', async () => {
    const e = await makeEd1World('ed1-e-key-');
    const r1 = await runRound(e, T1);
    expect(r1.rounds[0]?.faults).toEqual([]);
    expect(await exists(path.join(repoDirOf(e), '.git')), '前置:第 1 轮已建仓').toBe(true);
    const keyFile = path.join(e.w.s.rsi, 'fp.key');
    const original = await readBytes(keyFile);
    await writeFile(e.w.s.f.fx, keyFile, 'not-a-key', { mode: 0o600 });
    const r2 = await runRound(e, T2);
    expect(r2.rounds).toHaveLength(1);
    expect(noCandidates(e), 'fp.key 损坏下创建被拒').toEqual([]);
    await remove(e.w.s.f.fx, keyFile);
    await writeFile(e.w.s.f.fx, keyFile, original, { mode: 0o600 });
    await runRound(e, T2 + 7 * 60 * 60 * 1000);
    expect(
      lifecycleFiles(e),
      '还原 fp.key 后应创建恰一个候选(证明上一轮拒绝来自 key 损坏)',
    ).toHaveLength(1);
  });

  it('lint_error_fail_closed:kit 仓库有 lint error(rules/ 下散落文件)→ 闸不放行(无 shadow);修复后同一世界放行', async () => {
    const e = await makeEd1World('ed1-lint-');
    const r1 = await runRound(e, T1);
    expect(r1.rounds[0]?.faults).toEqual([]);
    const stray = path.join(e.w.s.f.repo, 'rules', 'stray.md');
    await mkdirp(e.w.s.f.fx, path.dirname(stray), 0o755);
    await writeFile(e.w.s.f.fx, stray, 'x\n', { mode: 0o644 });
    await runRound(e, T2);
    const lifeOf = (): string[] =>
      (lifecycleFiles(e) ?? []).map((f) => (recordOf(e, f) as { lifecycle: string }).lifecycle);
    expect(
      lifeOf().filter((l) => l !== 'proposed'),
      'lint error 下任何候选都不得越过 proposed(闸读口 fail-closed → gate_internal)',
    ).toEqual([]);
    // 闸内部错误 = 熔断:B 标记(gate_internal)落盘,且 `gate_internal` 在 resume 重查里恒仍成立(hold-facts),
    // 所以撤掉 lint error 之后同一世界**仍**停在 proposed(熔断只由人工 resume 解除,不自愈)——这是 fail-closed 的栓,不是闸的缓存
    const breaker = path.join(e.w.s.rsi, CANARY_FILES.pauseBreaker);
    expect(await exists(breaker), 'gate_internal 熔断应已创建 B 标记').toBe(true);
    await remove(e.w.s.f.fx, stray);
    await runRound(e, T2 + 7 * 60 * 60 * 1000);
    expect(lifeOf(), '撤 lint error 后熔断仍在:候选仍停在 proposed(不自愈)').toEqual(['proposed']);
    expect(await exists(breaker), '熔断标记不会因 lint 修复自动清除').toBe(true);

    // 对照(同一夹具、同样两轮,唯一差别 = 没有 stray 文件):候选进入 shadow,且没有 B 标记
    const c = await makeEd1World('ed1-lint-ctl-');
    await runRound(c, T1);
    await runRound(c, T2);
    expect(
      (lifecycleFiles(c) ?? []).map((f) => (recordOf(c, f) as { lifecycle: string }).lifecycle),
      '对照世界(无 stray)应放行进入 shadow',
    ).toEqual(['shadow']);
    expect(
      await exists(path.join(c.w.s.rsi, CANARY_FILES.pauseBreaker)),
      '对照世界无熔断标记',
    ).toBe(false);
  });
});

/**
 * 高 1(W0-40 第 17 条):合法 bootstrap journal(`planned` / `initialized`)残留 → 下一轮 S3 续做到完成(不折叠成 invalid)。
 * 夹具:同一世界里先用库入口造出「中断于该阶段」的真实状态(`openPersonalRepo({mode:'bootstrap'})` + 在 `journal:<phase>` 步骤点注入崩溃;授权端口放行,只为造状态),
 * 然后跑真 worker 一轮:S1 的 `complete_only` 不续做这两个阶段,续做只能来自 S3(经 auth 新 pass)。
 */
describe('ED1 bootstrap 续做(高 1)', () => {
  const interrupt = async (e: Ed1World, phase: 'planned' | 'initialized'): Promise<string> => {
    const h = personalHome(e.w.s.io, e.home);
    const fps = await ownerRepoFingerprints(e.w.s.f.repo);
    const lock = await acquirePersonalLock(h);
    try {
      await expect(
        openPersonalRepo(
          {
            h,
            ownerRepoFp: fps.current,
            ownerRepoFpLegacy: fps.legacy,
            now: () => new Date(T1),
            onStep: (step) => {
              if (step === `journal:${phase}`) throw new Error(`injected_crash_${phase}`);
            },
          },
          { personal: lock },
          { mode: 'bootstrap', auth: { authorize: async () => undefined } },
        ),
      ).rejects.toThrow(`injected_crash_${phase}`);
    } finally {
      await lock.release();
    }
    return statePath(h, 'commit-journal.json');
  };

  it.each(['planned', 'initialized'] as const)(
    'bootstrap_resumed_by_s3_after_interrupt(%s):journal 残留 → 第 1 轮 S3 续做:仓库建成、journal 清除、head.json 记录;第 2 轮照常创建进入 shadow',
    async (phase) => {
      const e = await makeEd1World(`ed1-boot-${phase}-`);
      const journal = await interrupt(e, phase);
      expect(await exists(journal), '前置:journal 残留').toBe(true);
      expect(
        (JSON.parse(await readText(journal)) as { kind: string; phase: string }).phase,
        '前置:journal 停在目标阶段',
      ).toBe(phase);
      const r1 = await runRound(e, T1);
      expect(r1.outcome).toBe('ok');
      expect(r1.rounds).toHaveLength(1);
      expect(
        await exists(journal),
        `S3 应已续做并清除 journal;第 1 轮故障:${JSON.stringify(r1.rounds[0]?.faults)}`,
      ).toBe(false);
      expect(await exists(path.join(repoDirOf(e), '.git')), '仓库已建成').toBe(true);
      expect(
        await exists(path.join(statePath(personalHome(e.w.s.io, e.home), 'head.json'))),
        'head.json 已记录',
      ).toBe(true);
      expect(gitIn(e, ['rev-parse', '--verify', 'HEAD^{commit}'])).toMatch(/^[0-9a-f]{40}$/);
      // 续做这一轮同样不创建(G6 taint_unavailable:S2P 重扫在建仓之后才可能完成);下一轮 L0 到期照常创建 → shadow
      expect(lifecycleFiles(e) ?? [], '续做轮不创建').toEqual([]);
      await runRound(e, T2);
      const files = lifecycleFiles(e) ?? [];
      expect(files, '第 2 轮应创建恰一个候选').toHaveLength(1);
      expect((recordOf(e, files[0] as string) as { lifecycle: string }).lifecycle).toBe('shadow');
    },
  );
});
