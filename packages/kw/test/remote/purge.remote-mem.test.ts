/**
 * KW6 6r2 RC12 在 `remote-mem` 上:内存假件只替换远端端口与删除端口,清除次序、超期与核验是 `remote/purge.ts` 真代码。
 * 另有本 harness 专属的 fast-check 属性:任意中断序列之后续做到清净,重跑幂等,撤销后任何发布 / 拉取都拒。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { inspectPurge, runPurge } from '../../src/remote/purge.js';
import { utf8 } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import { outcome } from '../helpers/outcome.js';
import { MemCrash, RemoteMem, memPurgePort } from '../helpers/remote-mem.js';
import { baseOf, remoteEnv } from '../helpers/remote-env.js';
import { describePurge } from './purge.suite.js';

const namesOf = (mem: RemoteMem): string[] => [
  ...mem.objects.keys(),
  ...(mem.doc === null ? [] : ['current']),
  ...(mem.initialized ? ['initialized'] : []),
  ...(mem.alloc === null ? [] : ['alloc']),
  ...(mem.ready ? ['ready'] : []),
  ...(mem.owner === null ? [] : ['owner']),
  ...(mem.revoked === null ? [] : ['revoked']),
];

describePurge({
  name: 'remote-mem',
  create: async () => {
    const mem = new RemoteMem();
    mem.tokens = [{ id: 't-live' }, { id: 't-old', revoked_at: '2026-05-01T00:00:00.000Z' }];
    return {
      kind: 'ssh',
      backend: () => mem.backend(),
      port: () => memPurgePort(mem),
      unreachablePort: () => memPurgePort(mem, { unreachable: true }),
      names: async () => namesOf(mem),
      authState: async () => null,
      liveTokensSeeded: 1,
      stray: async () => void mem.objects.set('r-stray/index.md', utf8('# stray\n')),
      keep: ['owner', 'revoked'],
      close: async () => undefined,
    };
  },
});

const STEPS = ['readRecords', 'revokeTokens', 'createRevoked', 'deleteResidue', 'countResidue'];

describe('属性(fast-check):清除可中断续做、重跑幂等,撤销后发布与拉取恒拒', () => {
  it('任意中断序列后续做到清净;再跑零删除、撤销时间不变;之后发布 / 拉取都是 E_REMOTE_REVOKED', async () => {
    await holds(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...STEPS), { maxLength: 6 }),
        fc.integer({ min: 1, max: 3 }),
        async (crashes, versions) => {
          const r = remoteEnv();
          for (let g = 1; g <= versions; g++)
            expect(await r.publisher().publish(await r.req(g, 0, baseOf(r.mem)))).toMatchObject({
              kind: 'committed',
            });
          expect(await r.pull()).toMatchObject({ kind: 'installed' });
          let firstAt: string | null = null;
          for (const c of crashes) {
            const p = memPurgePort(r.mem, { crashAt: c });
            const res = await outcome(
              runPurge({ port: p, want: wantOf(), clock: r.mirror.clock, writersStopped: true }),
            );
            // 中断只可能以 MemCrash 结束,或在中断点之前已经做完
            if (!res.ok) expect(res.code).toBeUndefined();
            if (firstAt === null && r.mem.revoked !== null)
              firstAt = JSON.parse(new TextDecoder().decode(r.mem.revoked)).at as string;
            r.advance(60_000);
          }
          const done = await runPurge({
            port: memPurgePort(r.mem),
            want: wantOf(),
            clock: r.mirror.clock,
            writersStopped: true,
          });
          expect(done.state).toBe('purged');
          if (firstAt !== null) expect(done.revoked_at).toBe(firstAt);
          expect(namesOf(r.mem).sort()).toEqual(['owner', 'revoked']);
          const again = await runPurge({
            port: memPurgePort(r.mem),
            want: wantOf(),
            clock: r.mirror.clock,
            writersStopped: true,
          });
          expect(again).toMatchObject({
            state: 'purged',
            deleted: 0,
            tokens_revoked: 0,
            revoked_at: done.revoked_at,
          });
          // 撤销后任何发布、拉取、镜像读取都拒
          expect(await r.publisher().publish(await r.req(versions + 1, 0, null))).toMatchObject({
            kind: 'aborted',
            code: 'E_REMOTE_REVOKED',
          });
          expect(await outcome(r.pull())).toMatchObject({ code: 'E_REMOTE_REVOKED' });
          expect(await outcome(r.mirrorReader().open())).toMatchObject({
            code: 'E_REMOTE_REVOKED',
          });
          expect(namesOf(r.mem).sort()).toEqual(['owner', 'revoked']);
        },
      ),
      { numRuns: 60, seed: 20261222 },
    );
  });
});

const wantOf = () =>
  ({ project: 'demo', corpusClass: 'fixture', backend: 'ssh', buckets: null }) as const;

describe('清除端口桩自检', () => {
  it('crashAt 之后本实例全部调用抛 MemCrash', async () => {
    const p = memPurgePort(new RemoteMem(), { crashAt: 'readRecords' });
    await expect(p.readRecords()).rejects.toBeInstanceOf(MemCrash);
    await expect(p.countResidue()).rejects.toBeInstanceOf(MemCrash);
  });
});

describe('核验与删除次序的单点负例', () => {
  const clock = { now: () => new Date('2026-06-01T08:00:00Z') };

  // MUTATION-ANCHOR(测试侧): M-RC-PURGE-VERIFY
  it('零残留但还有未撤销令牌 -> 未逾期时 purge_incomplete', async () => {
    const mem = new RemoteMem();
    const r = remoteEnv({ mem });
    expect(await r.publisher().publish(await r.req(1, 0, null))).toMatchObject({
      kind: 'committed',
    });
    const port = memPurgePort(mem);
    await runPurge({ port, want: wantOf(), clock, writersStopped: true });
    mem.tokens.push({ id: 't-late' });
    expect(await inspectPurge(memPurgePort(mem), wantOf(), clock)).toMatchObject({
      state: 'purge_incomplete',
      residue: 0,
      live_tokens: 1,
    });
  });

  // MUTATION-ANCHOR(测试侧): M-RC-PURGE-ORDER
  it('写撤销记录后读回为空 -> E_INTERNAL{purge_order},不调用删除', async () => {
    const mem = new RemoteMem();
    const r = remoteEnv({ mem });
    expect(await r.publisher().publish(await r.req(1, 0, null))).toMatchObject({
      kind: 'committed',
    });
    const real = memPurgePort(mem);
    let deletes = 0;
    // 删除端口本身不核次序:拦住删除的只能是公共编排
    const port = {
      writerStop: 'locked' as const,
      readRecords: () => real.readRecords(),
      revokeTokens: (a: string) => real.revokeTokens(a),
      createRevoked: () => Promise.resolve('created' as const),
      countResidue: () => real.countResidue(),
      deleteResidue: () => {
        deletes++;
        return Promise.resolve(0);
      },
    };
    expect(await outcome(runPurge({ port, want: wantOf(), clock, writersStopped: true }))).toEqual({
      ok: false,
      code: 'E_INTERNAL',
      reason: 'purge_order',
    });
    expect(deletes).toBe(0);
  });
});
