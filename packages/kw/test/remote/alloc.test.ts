/** KW6 §20.3 远端代际 / 修订号分配:存放端权威、并发两两不同、不重置、响应丢失与本机回写失败号码作废。 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createRemoteAllocators } from '../../src/alloc/remote.js';
import type { RemoteAllocStore } from '../../src/ports/remote.js';
import { canonicalJson, utf8 } from '../../src/util/hash.js';
import { MemFs } from '../helpers/mem-fs.js';
import { outcome } from '../helpers/outcome.js';
import { holds } from '../helpers/prop.js';
import { baseOf, remoteEnv } from '../helpers/remote-env.js';
import { RemoteMem } from '../helpers/remote-mem.js';

function allocOn(
  mem: RemoteMem,
  o: { fs?: MemFs; store?: RemoteAllocStore; hook?: () => Promise<void> } = {},
) {
  const b = mem.backend();
  let n = 0;
  return createRemoteAllocators({
    store: o.store ?? b.alloc,
    readHead: () => b.source.readHead(),
    fs: o.fs ?? new MemFs(),
    stateDir: '/d/state',
    newNonce: () => `a${n++}`,
    ...(o.hook ? { hook: o.hook } : {}),
  });
}

const setAlloc = (mem: RemoteMem, rec: unknown): void => {
  mem.alloc = utf8(typeof rec === 'string' ? rec : canonicalJson(rec));
  mem.allocVer++;
};

describe('远端分配', () => {
  it('代际 = max(远端记录, 本机记录, 远端历史) + 1,结果写回本机记录', async () => {
    const r = remoteEnv();
    await r.publisher().publish(await r.req(4, 0, null));
    setAlloc(r.mem, { v: 1, generation_last: 4, revisions: { '4': 0 } });
    const fs = new MemFs();
    fs.writeFile('/d/state/generation.json', canonicalJson({ last: 9 }));
    expect(await allocOn(r.mem, { fs }).generations.allocate()).toBe(10);
    expect(JSON.parse(fs.readText('/d/state/generation.json'))).toEqual({ last: 10 });
    expect(JSON.parse(new TextDecoder().decode(r.mem.alloc as Uint8Array))).toMatchObject({
      generation_last: 10,
    });
  });

  it('修订号:记录里没有该代际时从历史最大修订 + 1,都没有从 0 起', async () => {
    const r = remoteEnv();
    await r.publisher().publish(await r.req(2, 0, null));
    await r.publisher().publish(await r.req(2, 1, baseOf(r.mem)));
    setAlloc(r.mem, { v: 1, generation_last: 2, revisions: {} });
    const a = allocOn(r.mem);
    expect(await a.revisions.allocate(2)).toBe(2);
    expect(await a.revisions.allocate(5)).toBe(0);
    expect(await a.revisions.allocate(5)).toBe(1);
  });

  it.each([
    ['记录缺失(ready 已在)', null, 'missing'],
    ['不可解析', '{', 'unparsable'],
    ['形状不符', { v: 1, generation_last: -1, revisions: {} }, 'shape'],
    ['多键', { v: 1, generation_last: 0, revisions: {}, x: 1 }, 'shape'],
  ])('M-RS-ALLOC-MISSING / 损坏:%s -> E_STATE_CORRUPT,不重置', async (_n, rec, reason) => {
    const mem = new RemoteMem();
    if (rec === null) mem.alloc = null;
    else setAlloc(mem, rec);
    await expect(allocOn(mem).generations.allocate()).rejects.toMatchObject({
      code: 'E_STATE_CORRUPT',
      detail: { reason },
    });
    expect(mem.calls).not.toContain('allocWrite');
  });

  it('M-RS-ALLOC-NORESET:记录小于历史高水位 -> E_STATE_CORRUPT', async () => {
    const r = remoteEnv();
    await r.publisher().publish(await r.req(3, 1, null));
    setAlloc(r.mem, { v: 1, generation_last: 2, revisions: {} });
    expect(await outcome(allocOn(r.mem).generations.allocate())).toMatchObject({
      ok: false,
      reason: 'behind_history',
    });
    setAlloc(r.mem, { v: 1, generation_last: 3, revisions: { '3': 0 } });
    expect(await outcome(allocOn(r.mem).revisions.allocate(3))).toMatchObject({
      ok: false,
      reason: 'behind_history',
    });
  });

  it('条件写一直冲突 -> E_CAS_EXHAUSTED(5 次);到达安全整数上限即拒', async () => {
    const mem = new RemoteMem();
    const b = mem.backend();
    let writes = 0;
    const always = allocOn(mem, {
      store: {
        read: () => b.alloc.read(),
        async write() {
          writes++;
          return { fact: 'not_applied' };
        },
      },
    });
    await expect(always.generations.allocate()).rejects.toMatchObject({ code: 'E_CAS_EXHAUSTED' });
    expect(writes).toBe(5);
    setAlloc(mem, { v: 1, generation_last: Number.MAX_SAFE_INTEGER, revisions: {} });
    await expect(allocOn(mem).generations.allocate()).rejects.toMatchObject({
      code: 'E_STATE_CORRUPT',
    });
  });

  it('M-RS-ALLOC-REMOTE:两个 data_dir 任意交错并发分配,号码两两不同(fast-check)', async () => {
    await holds(
      fc.asyncProperty(fc.array(fc.boolean(), { minLength: 2, maxLength: 5 }), async (order) => {
        const mem = new RemoteMem();
        // 每次分配在条件写之前让出一次,按 order 决定哪一方先写
        const gates: Array<() => void> = [];
        const hook = () => new Promise<void>((res) => gates.push(res));
        const A = allocOn(mem, { hook });
        const B = allocOn(mem, { hook });
        const got: number[] = [];
        const runs = order.map((who) =>
          (who ? A : B).generations.allocate().then((n) => void got.push(n)),
        );
        // 逐个放行:每轮放出当前排队的第一个,直到全部完成
        for (let guard = 0; guard < 200 && got.length < order.length; guard++) {
          await new Promise((res) => setTimeout(res, 0));
          gates.shift()?.();
        }
        await Promise.all(runs);
        expect(new Set(got).size).toBe(got.length);
      }),
      { numRuns: 60, seed: 20261222 },
    );
  });
});
