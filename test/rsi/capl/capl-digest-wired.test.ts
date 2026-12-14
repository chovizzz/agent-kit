/**
 * CAP-LC(契约 W0-49 占位):digest 生产入口的冷却接线(`ledger_consume_ingest` 的组合验收)。
 * 真 `runDigest` + 真 A4 世界 + 真 `.state/rsi/effects.json`(0600),冷却端口取生产装配 `assembleDigestCooldown`(与 `digest-wired.ts` 同一个工厂);
 * 账读次数用对工厂产物的计数包装(委托真实现,不替换行为)。
 *  - 路由闸:`routeRsi('digest')` 必须是 `digest-wired.ts` 的 subcommand(换回裸 digest = 红),且其源码确实把 `assembleDigestCooldown` 经 `cooldownFor` 交给 `runDigest`;
 *  - 窗口内的冷却簇不进摘要、窗口外 / 边界当天的簇照常;账为空 / 缺失 → 与未接线世界的簇集合相同(对照);
 *  - 账损坏 / `cooldownFor` 抛错 → 一个簇也不提(fail-closed),原因进报告、不进输出。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readTextSync } from '../../../src/io/read-fs.js';
import { routeRsi } from '../../../src/commands/rsi.js';
import { subcommand as wired } from '../../../src/rsi/digest-wired.js';
import { assembleDigestCooldown } from '../../../src/rsi/assemble-write.js';
import type { CooldownPort, CooldownReport } from '../../../src/rsi/digest-cooldown.js';
import { clusterIdOf, deriveClusterSignature } from '../../../src/rsi/personal/candidate-source.js';
import { ROOT } from '../closure-util.js';
import {
  DIGEST_ARGS,
  L_FILES,
  L_TEST,
  digestCmd,
  lesson,
  makeA4World,
  parseDigest,
  type A4World,
} from '../a4-fixture.js';
import { put } from '../services-fixture.js';

const clusterIdFor = (w: A4World, text: string): string => {
  const sig = deriveClusterSignature([
    lesson(w.keys.cur, 'q1', 0, text),
    lesson(w.keys.cur, 'q2', 0, text),
  ]);
  if (sig === null) throw new Error('签名不可确定');
  return clusterIdOf(sig);
};

const ledgerText = (cooldowns: unknown[]): string =>
  `${JSON.stringify({ schema_version: 1, gen: 1, blacklist: [], tombstones: [], cooldowns, applied: [] })}\n`;
const seed = (w: A4World, text: string): Promise<void> =>
  put(w.s, path.join(w.s.rsi, 'effects.json'), text, 0o600);

/** 世界时钟固定 2026-10-26;计数包装:每次 `cooldownFor` 与每次账读各计一次 */
async function run(
  w: A4World,
  factory?: (
    io: Parameters<NonNullable<NonNullable<Parameters<typeof digestCmd>[2]>['cooldownFor']>>[0],
  ) => CooldownPort,
) {
  const reports: CooldownReport[] = [];
  const n = { factory: 0, reads: 0 };
  const r = await digestCmd(w, DIGEST_ARGS(), {
    cooldownFor: (io) => {
      n.factory++;
      const port = (factory ?? ((i) => assembleDigestCooldown(i)))(io);
      return {
        ...port,
        source: {
          activeClusterIds: async (d: string) => {
            n.reads++;
            return port.source.activeClusterIds(d);
          },
        },
      };
    },
    onCooldown: (x) => void reports.push(x),
  });
  return { r, reports, n, d: r.code === 0 ? parseDigest(r.out) : null };
}
const evidenceCounts = (d: ReturnType<typeof parseDigest> | null): number[] =>
  d?.clusters.map((c) => c.evidence.length) ?? [];

describe('I3 digest 生产入口读账过滤冷却簇', () => {
  it('路由闸:routeRsi(digest) 是 digest-wired 的 subcommand;源码把 assembleDigestCooldown 经 cooldownFor 交给 runDigest', () => {
    expect(routeRsi('digest', [])).toBe(wired);
    const src = readTextSync(path.join(ROOT, 'src/rsi/digest-wired.ts'));
    expect(src).toMatch(
      /runDigest\(ctx,\s*\{\s*cooldownFor:\s*\(io\)\s*=>\s*assembleDigestCooldown\(io\)/,
    );
  });

  it('窗口内的冷却簇不进摘要(文本不出现、计入 clusters_dropped);另一簇照常;账读恰一次', async () => {
    const w = await makeA4World('capl-dg-hit-');
    await seed(
      w,
      ledgerText([
        {
          cluster_id: clusterIdFor(w, L_TEST),
          kind: 'rejected_streak',
          days: 7,
          at: '2026-10-24T00:00:00.000Z',
        },
      ]),
    );
    const { r, reports, n, d } = await run(w);
    expect(r.code).toBe(0);
    expect(evidenceCounts(d)).toEqual([2]);
    expect(d?.truncated).toEqual({ clusters_dropped: 1, evidence_dropped: 0 });
    expect(r.out).not.toContain(L_TEST);
    expect(r.out).toContain(L_FILES);
    expect(reports).toEqual([{ state: 'ok', dropped: 1 }]);
    expect(n).toEqual({ factory: 1, reads: 1 });
  });

  it('对照:同一冷却已到期(at+days 恰为今天 / 更早)→ 两个簇都照常(窗口外放行)', async () => {
    for (const at of ['2026-10-19T08:00:00.000Z', '2026-09-01T00:00:00.000Z']) {
      const w = await makeA4World('capl-dg-expired-');
      await seed(
        w,
        ledgerText([{ cluster_id: clusterIdFor(w, L_TEST), kind: 'rejected_streak', days: 7, at }]),
      );
      const { d, reports } = await run(w);
      expect(evidenceCounts(d), at).toEqual([3, 2]);
      expect(reports, at).toEqual([{ state: 'ok', dropped: 0 }]);
    }
  });

  it('对照:账文件缺失(相位 0 生产现状)→ 与未接线世界的簇集合相同,过滤器 ok 空', async () => {
    const w = await makeA4World('capl-dg-none-');
    const base = parseDigest((await digestCmd(w, DIGEST_ARGS())).out);
    const { d, reports } = await run(w);
    expect(evidenceCounts(d)).toEqual(evidenceCounts(base));
    expect(evidenceCounts(d)).toEqual([3, 2]);
    expect(reports).toEqual([{ state: 'ok', dropped: 0 }]);
  });
});

describe('I2 读不到 = 一个簇也不提(fail-closed)', () => {
  it('账损坏 → 空摘要 no_clusters,两簇都计入丢弃;退出码 0;原因只进报告', async () => {
    const w = await makeA4World('capl-dg-bad-');
    await seed(w, '{not json');
    const { r, reports, d } = await run(w);
    expect(r.code).toBe(0);
    expect(d?.reason).toBe('no_clusters');
    expect(d?.clusters).toEqual([]);
    expect(d?.truncated).toEqual({ clusters_dropped: 2, evidence_dropped: 0 });
    expect(reports).toEqual([{ state: 'unavailable', why: 'ledger_unreadable', dropped: 2 }]);
    expect(r.out + r.err).not.toContain(w.s.rsi);
  });

  it('cooldownFor 抛错 → 视为已接线但读不到(source_threw),不退回「未注入 = 放行」', async () => {
    const w = await makeA4World('capl-dg-throw-');
    const reports: CooldownReport[] = [];
    const r = await digestCmd(w, DIGEST_ARGS(), {
      cooldownFor: () => {
        throw new Error('boom /very/secret/path');
      },
      onCooldown: (x) => void reports.push(x),
    });
    expect(r.code).toBe(0);
    expect(parseDigest(r.out).clusters).toEqual([]);
    expect(reports).toEqual([{ state: 'unavailable', why: 'source_threw', dropped: 2 }]);
    expect(r.out + r.err).not.toContain('secret');
  });

  it('对照:已给 deps.cooldown 时 cooldownFor 不被调用(以显式端口为准)', async () => {
    const w = await makeA4World('capl-dg-prio-');
    let called = 0;
    const r = await digestCmd(w, DIGEST_ARGS(), {
      cooldown: {
        source: { activeClusterIds: async () => ({ kind: 'ok', active: new Set() }) },
        clusterId: () => null,
      },
      cooldownFor: () => {
        called++;
        throw new Error('不应被调用');
      },
    });
    expect(r.code).toBe(0);
    expect(called).toBe(0);
    expect(evidenceCounts(parseDigest(r.out))).toEqual([3, 2]);
  });
});
