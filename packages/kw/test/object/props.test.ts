/** 属性测试:条件写的并发唯一与续传幂等。调度由 fast-check 决定原语的完成次序。 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { KEYS } from '../../src/object/port.js';
import type { ObjectStore } from '../../src/object/port.js';
import { buildRelease } from '../helpers/pub-env.js';
import { holds } from '../helpers/prop.js';
import { objectEnv } from './env.js';

const scheduled = (s: fc.Scheduler, inner: ObjectStore): ObjectStore => {
  const at = (label: string): Promise<unknown> => s.schedule(Promise.resolve(), label);
  return {
    get: async (k) => (await at(`get ${k}`), inner.get(k)),
    list: async (p) => (await at(`list ${p}`), inner.list(p)),
    createIfAbsent: async (k, b) => (await at(`create ${k}`), inner.createIfAbsent(k, b)),
    replaceIfMatch: async (k, t, b) => (await at(`replace ${k}`), inner.replaceIfMatch(k, t, b)),
  };
};

describe('并发唯一', () => {
  it('任意交错下,同一基版的多个发布恰一个提交,其余 base_moved,不丢不增', async () => {
    await holds(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), fc.scheduler(), async (n, s) => {
        const r = objectEnv({ wrap: (x) => scheduled(s, x) });
        const reqs = [];
        for (let g = 1; g <= n; g++) reqs.push(await r.req(g, 0, null));
        const all = Promise.all(reqs.map((q) => r.publisher().publish(q)));
        const outs = await s.waitFor(all);
        const won = outs.filter((o) => o.kind === 'committed');
        expect(won).toHaveLength(1);
        for (const o of outs.filter((x) => x.kind !== 'committed'))
          expect(o).toMatchObject({ kind: 'rejected_stale', reason: 'base_moved' });
        const doc = JSON.parse(
          new TextDecoder().decode(r.objects.objects.get(KEYS.current)!.bytes),
        ) as { history: Array<{ release_id: string }> };
        expect(doc.history.map((h) => h.release_id)).toEqual([won[0]!.release_id]);
      }),
      { numRuns: 60, seed: 20261222 },
    );
  });
  it('上传在任意第 k 个对象处中断后,同一清单重跑收敛且通过读回核验', async () => {
    await holds(
      fc.asyncProperty(fc.integer({ min: 1, max: 7 }), async (k) => {
        let left = k;
        const r = objectEnv({
          wrap: (x) => ({
            ...x,
            createIfAbsent: async (key, b) => {
              if (!key.startsWith(KEYS.probePrefix) && --left === 0) throw new Error('cut');
              return x.createIfAbsent(key, b);
            },
          }),
        });
        const s = await r.e.snap(1);
        const rel = buildRelease({ generation: 1, revision: 0, manifest: s.manifest });
        await r
          .backend()
          .target.writePrefix(rel)
          .catch(() => undefined);
        left = 0;
        const t = r.backend().target;
        await t.writePrefix(rel);
        await t.verify('r-g1-v0', rel.release);
      }),
      { numRuns: 20, seed: 20261222 },
    );
  });
});
