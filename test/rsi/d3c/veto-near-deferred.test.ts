/**
 * D3c / D3d 订正:**生产装配的实际行为**——经**未包装**的真装配(`assembleWriteAdapters` → `legacyKeyedEffects`)+ 真命令(`runAutoFamily` + `makeWriteHandlers`)+ 真私有 git 仓库 + 真存储核。
 * D3d(W0-40 第 10 条)起装配文件**传** `near`(`assemble-near.ts` 的 `makeNearSourceFor`,两处装配点共用;生产不传 `algo`;D3-nf(W0-50 占位)起 `NEAR_ALGO.frozen = true`,本文件世界里没有 `fp.key` / HEAD 原子文件 ⇒ 能力 `key_unavailable` 或读 HEAD 不到 ⇒ 含黑名单的批次仍 `deferred`,断言不变)。
 * D3c 当时的缺省(`near` 未注入 = 一律 deferred)由 `legacyKeyedEffects` 自身保证,另见 `d3c/effects-adapter-near.test.ts`;本文件的行为不变,只是原因从「未接线」变成「算法未冻结」。
 * `asm/b-commands-real.test.ts` 在测试侧**替换**适配器的 `near` 为 `READY_EMPTY`(验落账链路);本文件不替换,证明生产装配当前的行为:
 *  - `veto_command_near_deferred_exits_1_unlanded`:终态候选上的用户否决 → 黑名单 deferred → 退 1 + 「否决未落地」信息行,账文件不被创建(零写入),**不升到 3**(层记录不是待对账),
 *    记录与仓库不被它连带改动;
 *  - `veto_command_near_deferred_still_writes_revocation_credential`:需要撤销凭据的候选(canary)被否决 → 账延后,但 `revocations.jsonl` 里照写该候选 ID + 内容哈希的凭据(保护优先,验收评审低 1);
 *  - `veto_command_poisoned_near_rejection_still_writes_revocation_credential`:来源拒绝值带抛错的 `code` getter / 代理陷阱(用 `vi.mock` 仅在该用例里给真装配注入 near)→ 异常分类不抛,仍 deferred,凭据照写;
 *  - 减影响的转移照常提交(shadow 候选:记录 → rejected),只是账效果批次延后(`effects=deferred`)。
 * **生产里用户见不到**:创建需相位 ≥ 1,提相位之前 D3-nf 必合(设计稿 v4 §4.1b);仅测试缝 / 灰度会见到(W0-35与交付说明写明)。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { existsSync, realpath } from '../../../src/io/read-fs.js';
import { assembleWriteAdapters } from '../../../src/rsi/assemble-write.js';
import { runAutoFamily } from '../../../src/rsi/auto/entry.js';
import { makeWriteHandlers } from '../../../src/rsi/auto/write/index.js';
import type { WritePorts } from '../../../src/rsi/auto/write/ports.js';
import { readRevocations } from '../../../src/rsi/personal/home-state.js';
import { personalRepoStore } from '../../../src/rsi/personal/candidate-repo.js';
import { commitPersonal, openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import type { RsiEarlyContext } from '../../../src/rsi/types.js';
import { ID, SHA, rec } from '../personal/transition-fixture.js';
import { poisonGetter, poisonProxy } from './near-fixture.js';
import {
  BOOT_OPTS,
  git,
  makeWorld,
  repoDeps,
  slowTests,
  withLock,
  type World,
} from '../personal/repo-helpers.js';

slowTests();

/** 仅供「有毒拒绝值」用例:给真装配出的适配器注入一个 `near` 来源;缺省(undefined)= 不注入,其余用例走未包装的缺省行为 */
const inject = vi.hoisted(() => ({
  near: undefined as undefined | { forVeto: () => Promise<never> },
}));
vi.mock('../../../src/rsi/personal/effects-adapter.js', async (orig) => {
  const m = await orig<typeof import('../../../src/rsi/personal/effects-adapter.js')>();
  return {
    ...m,
    legacyKeyedEffects: (d: Parameters<typeof m.legacyKeyedEffects>[0]) =>
      m.legacyKeyedEffects(inject.near === undefined ? d : { ...d, near: inject.near }),
  };
});

const CLOCK = new Date('2026-11-10T12:00:00.000Z');

async function seed(w: World, r: PersonalLifecycleRecord): Promise<void> {
  await withLock(w, async (locks) => {
    const open = await openPersonalRepo(repoDeps(w), locks, BOOT_OPTS);
    if (open.kind !== 'ready') throw new Error(`bootstrap:${JSON.stringify(open)}`);
    const res = await commitPersonal(repoDeps(w), locks, {
      kind: 'transition',
      txnId: '1'.padEnd(16, '0'),
      candidateIds: [r.id],
      upserts: [{ path: `lifecycle/${r.id}.json`, content: canonicalJson(r) }],
    });
    if (res.status !== 'committed') throw new Error(`seed:${JSON.stringify(res)}`);
  });
}

const rsiDirOf = async (w: World): Promise<string> => {
  try {
    return path.join(await realpath(w.io.stateDir), 'rsi');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return path.join(w.io.stateDir, 'rsi');
    throw e;
  }
};

async function recordOf(w: World): Promise<PersonalLifecycleRecord> {
  return withLock(w, async (locks) => {
    const r = await personalRepoStore(repoDeps(w), locks).read(ID);
    if (r.kind !== 'ok') throw new Error(`read:${r.kind}`);
    return r.record;
  });
}

const adaptersOf = (w: World) =>
  assembleWriteAdapters({
    io: w.io,
    home: w.home,
    repoPath: w.rsiRepo,
    env: { KIT_TMP: w.dir },
    now: () => CLOCK,
    phase: 2,
  });

function portsOf(w: World, a: Awaited<ReturnType<typeof adaptersOf>>, wired = false): WritePorts {
  // CAP-LC(W0-49 占位):生产装配现在自带 `consumers`;「未接线」臂显式剥掉它(等价迁移:断言形状与 it 标题不变)
  const { consumers: wiredByAssembly, ...unwiredPorts } = a.ports;
  void wiredByAssembly;
  return {
    ...unwiredPorts,
    config: async () => ({ rsiOn: true }),
    peekRecord: async (id) =>
      withLock(w, async (locks) => personalRepoStore(repoDeps(w), locks).read(id)),
    peekRecords: async () =>
      withLock(w, async (locks) => personalRepoStore(repoDeps(w), locks).readAll()),
    outputForbidden: [],
    ...(wired ? { consumers: { ledgerRead: 'wired' as const } } : {}),
  };
}

async function run(argv: string[], ports: WritePorts) {
  let out = '';
  let err = '';
  const ctx = {
    argv,
    overlayPath: undefined,
    explicitRoot: undefined,
    env: { KIT_REAL_HOME_OVERRIDE: '/nonexistent-home-d3c' },
    cwd: '/',
    stdout: (t: string) => void (out += t),
    stderr: (t: string) => void (err += t),
    isTty: true,
    readLine: async () => undefined,
  } as RsiEarlyContext;
  const code = await runAutoFamily('veto', ctx, {
    phase: 2,
    write: makeWriteHandlers(async () => ports),
  });
  return { code, out, err };
}

describe('缺省 near 来源下的 veto 命令(未注入、未包装的真装配)', () => {
  it('veto_command_near_deferred_exits_1_unlanded:终态候选 → 退 1 + 否决未落地;账零写入;不升到 3;记录与 HEAD 不动', async () => {
    const w = await makeWorld('d3c-veto-term-');
    await seed(w, rec('rejected'));
    const head = git(w, ['rev-parse', 'HEAD']);
    const a = await adaptersOf(w);
    const r = await run([ID], portsOf(w, a, true));
    expect(r.code).toBe(1);
    expect(r.out).toContain(`veto: id=${ID} 否决未落地`);
    expect(r.err).not.toContain('RSI_FAIL_CLOSED');
    expect(r.err).not.toContain('RSI_EFFECTS_PENDING');
    expect(existsSync(path.join(await rsiDirOf(w), 'effects.json'))).toBe(false);
    expect(git(w, ['rev-parse', 'HEAD'])).toBe(head);
    expect((await recordOf(w)).lifecycle).toBe('rejected');
    // 记下的是「延后」的层记录,不是待对账:没有 ledger / audit 的 pending
    expect(a.layers.records.some((x) => x.cause?.startsWith('near_fp_deferred:') === true)).toBe(
      true,
    );
    expect(
      a.layers.records.every((x) => x.ledger !== 'not_committed' && x.audit !== 'pending'),
    ).toBe(true);
  });

  it('shadow 候选:减影响的转移照常提交(记录 → rejected),账效果批次延后(effects=deferred),账零写入,不升到 3', async () => {
    const w = await makeWorld('d3c-veto-shadow-');
    await seed(w, rec('shadow'));
    const a = await adaptersOf(w);
    const r = await run([ID], portsOf(w, a, true));
    expect(r.code).not.toBe(3);
    expect(r.out).toContain('effects=deferred');
    expect((await recordOf(w)).lifecycle).toBe('rejected');
    expect(existsSync(path.join(await rsiDirOf(w), 'effects.json'))).toBe(false);
  });
  it('veto_command_near_deferred_still_writes_revocation_credential:canary 候选被否决 → 账零写入(near 延后),但撤销凭据照写(候选 ID + 内容哈希 + by=veto / reason=vetoed);对照:无需凭据的 shadow 否决不写', async () => {
    const w = await makeWorld('d3c-veto-cred-');
    await seed(w, rec('canary', { deploy: { claude: 'none', pi: 'none', codex: 'none' } }));
    const a = await adaptersOf(w);
    const r = await run([ID], portsOf(w, a, true));
    expect(r.code).not.toBe(3);
    expect(existsSync(path.join(await rsiDirOf(w), 'effects.json'))).toBe(false);
    const rv = await readRevocations(w.h);
    if (rv.kind !== 'ok') throw new Error(`revocations:${rv.kind}`);
    expect(
      rv.value.map((l) => ({
        candidate_id: l.candidate_id,
        content_sha256: l.content_sha256,
        by: l.by,
        reason: l.reason,
      })),
    ).toEqual([{ candidate_id: ID, content_sha256: SHA, by: 'veto', reason: 'vetoed' }]);
    expect(a.layers.records.some((x) => x.cause?.startsWith('near_fp_deferred:') === true)).toBe(
      true,
    );

    // 对照:shadow 候选(未发布,不需要撤销凭据)的否决不产生凭据行
    const w2 = await makeWorld('d3c-veto-nocred-');
    await seed(w2, rec('shadow'));
    await run([ID], portsOf(w2, await adaptersOf(w2), true));
    const rv2 = await readRevocations(w2.h);
    expect(rv2.kind === 'ok' ? rv2.value : []).toEqual([]);
  });
  it('veto_command_poisoned_near_rejection_still_writes_revocation_credential:来源拒绝值带抛错的 code getter / 代理陷阱 → 分类不抛,账零写入(deferred),撤销凭据仍照写(候选 ID + 内容哈希 + by=veto / reason=vetoed);不升到 3', async () => {
    try {
      for (const poison of [poisonGetter, poisonProxy]) {
        inject.near = {
          forVeto: async () => {
            throw poison();
          },
        };
        const w = await makeWorld('d3c-veto-poison-');
        await seed(w, rec('canary', { deploy: { claude: 'none', pi: 'none', codex: 'none' } }));
        const a = await adaptersOf(w);
        const r = await run([ID], portsOf(w, a, true));
        expect(r.code).not.toBe(3);
        expect(existsSync(path.join(await rsiDirOf(w), 'effects.json'))).toBe(false);
        expect(a.layers.records.some((x) => x.cause === 'near_fp_deferred:source_threw')).toBe(
          true,
        );
        const rv = await readRevocations(w.h);
        if (rv.kind !== 'ok') throw new Error(`revocations:${rv.kind}`);
        expect(
          rv.value.map((l) => ({
            candidate_id: l.candidate_id,
            content_sha256: l.content_sha256,
            by: l.by,
            reason: l.reason,
          })),
        ).toEqual([{ candidate_id: ID, content_sha256: SHA, by: 'veto', reason: 'vetoed' }]);
      }
    } finally {
      inject.near = undefined;
    }
  });
});
