import { afterEach, describe, expect, it, vi } from 'vitest';
import { sealedReaderFromVerified } from '../../src/cli/real-estimate-reader.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { KwError } from '../../src/ports/errors.js';
import { assertRealEstimateGate } from '../../src/realcorpus/estimate-gate.js';
import type { RealEstimatePass } from '../../src/realcorpus/estimate-gate.js';
import { TOOL_REPO } from '../corpus/env.js';
import { BODY_CANARY, CONFIG_PATH, estimateWorld } from '../helpers/real-estimate-env.js';

/**
 * S5.3b-1:估算用的封存读取器 `sealedReaderFromVerified`(CONTRACT §19.16)的直接测试。
 * 端到端用例里读取器收到的配置恒是通过物自己的快照,调用方的 `c` 与通过物不一致的情形只能在这里直接构造:
 * 入口只认估算闸签发的通过物;源列表由通过物的源构造;冻结结果必须与锁精确相等。
 */
afterEach(() => vi.restoreAllMocks());

type Loose = {
  sources: Array<Record<string, unknown>>;
  egress: { allow_categories: string[]; scan: Record<string, unknown> };
};

async function setup(): Promise<{
  pass: RealEstimatePass;
  io: Parameters<typeof sealedReaderFromVerified>[0];
  fresh: () => ValidatedConfig;
  loose: (c: ValidatedConfig) => Loose;
}> {
  const w = await estimateWorld();
  const cfg = await w.loadCfg();
  const pass = await assertRealEstimateGate({
    cfg,
    configPath: CONFIG_PATH,
    fs: w.mem,
    uid: 1000,
    toolRepoRoot: TOOL_REPO,
    lockPin: w.s.pins.lock,
  });
  return {
    pass,
    io: { fs: w.mem, clock: w.host.clock },
    // 通过物里的配置是冻结的:每个用例取一份可改的深拷贝
    fresh: () => structuredClone(pass.cfg),
    loose: (c) => c as unknown as Loose,
  };
}

/** 把 KwError 归一成 `码:reason`;成功 -> NO_ERROR;其它类型的错误原样上抛(不被当成「已拒」)。 */
async function outcomeOf(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    if (e instanceof KwError) return `${e.code}:${String(e.detail['reason'])}`;
    throw e;
  }
  return 'NO_ERROR';
}

describe('sealedReaderFromVerified:入口只认估算闸通过物', () => {
  it('对照:真通过物 + 与通过物一致的配置 -> 冻结出 13 个文件,清单里恰一个源', async () => {
    const { pass, io, fresh } = await setup();
    const snap = await sealedReaderFromVerified(io, pass).freeze(fresh(), 1);
    expect(snap.manifest.files).toHaveLength(13);
    expect(snap.manifest.sources).toHaveLength(1);
  });
  it('同形的展开拷贝 / 空对象 / null 都不被承认 -> E_REAL_CORPUS_GATE{pass}(品牌检查在读取器构造时就拒;M-S53B-READER-PASS-BRAND)', async () => {
    const { pass, io } = await setup();
    for (const [n, bad] of [
      ['展开拷贝', { ...pass }],
      ['空对象', {}],
      ['null', null],
    ] as const)
      expect(
        await outcomeOf(() => sealedReaderFromVerified(io, bad as unknown as RealEstimatePass)),
        n,
      ).toBe('E_REAL_CORPUS_GATE:pass');
  });
});

describe('sealedReaderFromVerified:源的身份核对(freeze 入口)', () => {
  it.each([
    ['rootIdentity 不同(M-S53B-READER-SOURCE-IDENTITY)', { rootIdentity: 'other-dev:99999' }],
    ['root 不同', { root: '/elsewhere/corpus' }],
    ['id 不同', { id: 'other-source' }],
  ])('调用方配置里的源 %s -> snapshot_mismatch', async (_n, patch) => {
    const { pass, io, fresh, loose } = await setup();
    const c = fresh();
    Object.assign(loose(c).sources[0] as Record<string, unknown>, patch);
    expect(await outcomeOf(sealedReaderFromVerified(io, pass).freeze(c, 1))).toBe(
      'E_REAL_CORPUS_GATE:snapshot_mismatch',
    );
  });
  it.each([
    [
      '零个源',
      (l: Loose): void => {
        l.sources = [];
      },
    ],
    [
      '两个源',
      (l: Loose): void => {
        l.sources.push(structuredClone(l.sources[0]) as Record<string, unknown>);
      },
    ],
  ])('调用方配置里是%s -> snapshot_mismatch', async (_n, patch) => {
    const { pass, io, fresh, loose } = await setup();
    const c = fresh();
    patch(loose(c));
    expect(await outcomeOf(sealedReaderFromVerified(io, pass).freeze(c, 1))).toBe(
      'E_REAL_CORPUS_GATE:snapshot_mismatch',
    );
  });
  it('读取的源由通过物的源构造:调用方配置里同身份的源带别的 include / exclude,也照读通过物锁定的全部 13 个文件(M-S53B-EST-SRC-PINNED)', async () => {
    const { pass, io, fresh, loose } = await setup();
    const c = fresh();
    Object.assign(loose(c).sources[0] as Record<string, unknown>, {
      include: ['nothing-matches/**'],
      exclude: ['**'],
    });
    const snap = await sealedReaderFromVerified(io, pass).freeze(c, 1);
    expect(snap.manifest.files).toHaveLength(13);
  });
});

describe('sealedReaderFromVerified:冻结结果与锁精确相等', () => {
  it('源被静默整源跳过(配置的 allow_categories 不含该源类别:估算闸不核 G6)-> 冻结出零文件,不是「估算 0」而是 snapshot_mismatch(M-S53B-EST-SNAP-EXACT)', async () => {
    const { pass, io, fresh, loose } = await setup();
    const c = fresh();
    loose(c).egress.allow_categories = ['other'];
    expect(await outcomeOf(sealedReaderFromVerified(io, pass).freeze(c, 1))).toBe(
      'E_REAL_CORPUS_GATE:snapshot_mismatch',
    );
  });
  it('冻结字节与锁里的摘要不同(on_hit=redact 把正文里的内容金丝雀脱敏了)-> snapshot_mismatch,不放行被改写的字节(M-S53B-EST-SNAP-EXACT)', async () => {
    const { pass, io, fresh, loose } = await setup();
    const c = fresh();
    loose(c).egress.scan = {
      ...loose(c).egress.scan,
      on_hit: 'redact',
      custom_terms: [BODY_CANARY],
    };
    expect(await outcomeOf(sealedReaderFromVerified(io, pass).freeze(c, 1))).toBe(
      'E_REAL_CORPUS_GATE:snapshot_mismatch',
    );
  });
  it('有文件被拒收(on_hit=block 命中)-> snapshot_mismatch:冻结出的文件数少于锁', async () => {
    // `rejected` 为空的显式判断被「文件数与锁相等」覆盖:封存层只暴露锁里的文件,拒收的文件必然使冻结出的数目少于锁
    const { pass, io, fresh, loose } = await setup();
    const c = fresh();
    loose(c).egress.scan = {
      ...loose(c).egress.scan,
      on_hit: 'block',
      custom_terms: [BODY_CANARY],
    };
    expect(await outcomeOf(sealedReaderFromVerified(io, pass).freeze(c, 1))).toBe(
      'E_REAL_CORPUS_GATE:snapshot_mismatch',
    );
  });
});
