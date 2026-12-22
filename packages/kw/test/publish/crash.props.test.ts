import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FaultFs } from '../helpers/fault-fs.js';
import { holds } from '../helpers/prop.js';
import { STORE, currentText, journalRows, makePubEnv } from '../helpers/pub-env.js';
import type { PubEnv } from '../helpers/pub-env.js';

type Kind = 'next' | 'stale' | 'rebuild';

async function base(kind: Kind): Promise<PubEnv> {
  const e = makePubEnv();
  await e.proc().pub.publish(await e.req(kind === 'stale' ? 2 : 1, 0));
  return e;
}
const attempt = (e: PubEnv, kind: Kind) =>
  kind === 'next'
    ? e.req(2, 0)
    : kind === 'stale'
      ? e.req(1, 3, { id: 'r-stale' })
      : e.req(1, 1, { salt: 'rebuilt' });

function snapshotAll(e: PubEnv): string {
  return e.mem
    .walk(STORE)
    .map((n) => (n.endsWith('/') ? n : `${n}=${e.mem.readText(`${STORE}/${n}`)}`))
    .join('\n');
}

const opCount = new Map<Kind, number>();
async function opsOf(kind: Kind): Promise<number> {
  const hit = opCount.get(kind);
  if (hit !== undefined) return hit;
  const e = await base(kind);
  const f = new FaultFs(e.mem);
  await e.proc({ fs: f, pid: 200 }).pub.publish(await attempt(e, kind));
  opCount.set(kind, f.count);
  return f.count;
}

describe('故障注入属性:任意崩溃点(含撕裂写)之后', () => {
  it.each(['next', 'stale', 'rebuild'] as const)(
    '[%s] repair 幂等;current 只指向完整已提交版本;提交序列严格单调;之后可继续发布',
    async (kind) => {
      const n = await opsOf(kind);
      expect(n).toBeGreaterThan(15);
      await holds(
        fc.asyncProperty(fc.integer({ min: 0, max: n - 1 }), fc.boolean(), async (k, tear) => {
          const e = await base(kind);
          const before = currentText(e.mem);
          const f = new FaultFs(e.mem);
          f.crashAt(k, tear);
          await e.proc({ fs: f, pid: 200 }).pub.publish(await attempt(e, kind));
          // 崩溃点 k < n 必然被命中:进程确实死了(否则属性在空转)
          expect(f.dead).toBe(true);
          // 重启:新进程,旧 pid 已死
          const p2 = e.proc({ pid: 300, alive: (pid) => pid !== 200 });
          await p2.pub.repair();
          const ins = await p2.inspector.inspect();
          expect(ins.status).toBe('ok');
          expect(ins.pending).toBe('none');
          expect(ins.torn_journal).toBe(false);
          // current:要么原样,要么指向新版(线性化点之后)
          const cur = currentText(e.mem);
          if (cur !== before)
            expect(JSON.parse(cur as string).release_id).toBe(
              kind === 'next' ? 'r-g2-v0' : kind === 'stale' ? 'r-stale' : 'r-g1-v1',
            );
          if (kind === 'stale') expect(cur).toBe(before);
          // current 指向的版本完整且已提交(读者能 open 并读页)
          const h = await p2.reader().open();
          await expect(h.readPage('index.md')).resolves.toBeTruthy();
          await h.close();
          // 提交序列严格单调(commit_seq 连续、(generation, revision) 递增)
          const dones = journalRows(e.mem).filter((r) => r.t === 'done') as unknown as Array<{
            commit_seq: number;
            generation: number;
            revision: number;
          }>;
          dones.forEach((d, i) => expect(d.commit_seq).toBe(i + 1));
          for (let i = 1; i < dones.length; i++) {
            const a = dones[i - 1] as { generation: number; revision: number };
            const b = dones[i] as { generation: number; revision: number };
            expect(
              b.generation > a.generation ||
                (b.generation === a.generation && b.revision > a.revision),
            ).toBe(true);
          }
          // repair 幂等:再来一次不改变磁盘任何字节
          const snap = snapshotAll(e);
          const again = await p2.pub.repair();
          expect(again).toEqual({
            torn_journal_moved: false,
            intent_resolved: 'none',
            current_tmp_removed: 0,
            tmp_removed: [],
          });
          expect(snapshotAll(e)).toBe(snap);
          // 之后可继续发布更高版本
          const out = await p2.pub.publish(await e.req(3, 0));
          expect(out.kind).toBe('committed');
        }),
        { numRuns: 120, seed: 20261209 },
      );
    },
  );
});

describe('故障注入属性:I/O 失败(进程继续)', () => {
  it('任意点失败:不返回「指针不变」伪装的失败——要么 current 不变且 aborted,要么 current 已是新版且 committed / unconfirmed', async () => {
    const n = await opsOf('next');
    await holds(
      fc.asyncProperty(fc.integer({ min: 0, max: n - 1 }), async (k) => {
        const e = await base('next');
        const before = currentText(e.mem);
        const f = new FaultFs(e.mem);
        let i = 0;
        f.failWhen(() => i++ === k);
        const out = await e.proc({ fs: f, pid: 200 }).pub.publish(await attempt(e, 'next'));
        const cur = currentText(e.mem);
        if (out.kind === 'aborted' || out.kind === 'rejected_stale') expect(cur).toBe(before);
        else expect(JSON.parse(cur as string).release_id).toBe('r-g2-v0');
      }),
      { numRuns: 60, seed: 20261210 },
    );
  });
});
