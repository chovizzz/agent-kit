/**
 * KW6 6a2 远端提交策略 `base_bound` 的编排级用例:历史必填(§20.14 第 2 条)、unknown 不收尾且不被后续错误覆盖
 * (§20.14 第 3 条 / §20.7)、基版缺省 fail-closed、stale_key 与 base_moved 的 reason 带到结果。
 */
import { describe, expect, it } from 'vitest';
import type { RemoteBackend, RemoteHead } from '../../src/ports/remote.js';
import { baseOf, remoteEnv } from '../helpers/remote-env.js';
import type { MemDiag } from '../helpers/remote-mem.js';

type Patch = Partial<RemoteBackend<MemDiag>['target']['pointer']>;

function patched(b: RemoteBackend<MemDiag>, p: Patch): RemoteBackend<MemDiag> {
  return { ...b, target: { ...b.target, pointer: { ...b.target.pointer, ...p } } };
}

describe('base_bound 提交', () => {
  it('首次与第二次发布带基版提交;回读通过才收尾 published', async () => {
    const r = remoteEnv();
    expect((await r.publisher().publish(await r.req(1, 0, null))).kind).toBe('committed');
    const out = await r.publisher().publish(await r.req(2, 0, baseOf(r.mem)));
    expect(out.kind).toBe('committed');
    expect(r.mem.view().history.map((a) => a.release_id)).toEqual(['r-g1-v0', 'r-g2-v0']);
    expect(r.e.budget.closed.map((c) => c.outcome)).toEqual(['published', 'published']);
  });

  it('基版相符而不够新 -> rejected_stale{stale_key};基版已移动 -> {base_moved};都不发条件写', async () => {
    const r = remoteEnv();
    await r.publisher().publish(await r.req(3, 0, null));
    const before = r.mem.calls.length;
    const stale = await r.publisher().publish(await r.req(2, 0, baseOf(r.mem)));
    expect(stale).toMatchObject({ kind: 'rejected_stale', reason: 'stale_key' });
    const moved = await r.publisher().publish(await r.req(4, 0, null));
    expect(moved).toMatchObject({ kind: 'rejected_stale', reason: 'base_moved' });
    expect(r.mem.calls.slice(before).filter((c) => c === 'commit')).toEqual([]);
  });

  it('基版缺省(调用方漏传)-> E_INTERNAL,在任何远端调用之前', async () => {
    const r = remoteEnv();
    const out = await r.publisher().publish(await r.req(1, 0, undefined));
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_INTERNAL' });
    expect(r.mem.calls).toEqual([]);
  });

  it('M-RS-HEAD-SHAPE:端口返回的读头不带 history -> E_STORE_CORRUPT,零条件写', async () => {
    const r = remoteEnv();
    const b = r.mem.backend();
    const noHistory = patched(b, {
      async read() {
        const h = await b.target.pointer.read();
        return { pointer: h.pointer, cond: h.cond } as unknown as RemoteHead;
      },
    });
    const out = await r.publisher(noHistory).publish(await r.req(1, 0, null));
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_STORE_CORRUPT' });
    expect(r.mem.calls).not.toContain('commit');
    expect(r.mem.doc).toBeNull();
  });
});

describe('提交结果不确定(§20.7 / §20.14 第 3 条)', () => {
  const unknownThen = (
    b: RemoteBackend<MemDiag>,
    after: 'read_fails' | 'resend_throws' | 'stays',
  ) => {
    let commits = 0;
    return patched(b, {
      async read() {
        if (after === 'read_fails' && commits > 0) throw new Error('connection reset');
        return b.target.pointer.read();
      },
      async commit() {
        commits++;
        if (commits === 1) return { fact: 'unknown' };
        if (after === 'resend_throws') throw new Error('connection reset');
        return { fact: 'unknown' };
      },
    });
  };

  it.each(['read_fails', 'resend_throws', 'stays'] as const)(
    '%s:结果仍是 committed_unconfirmed,且不调用 closeBuild',
    async (after) => {
      const r = remoteEnv();
      const out = await r
        .publisher(unknownThen(r.mem.backend(), after))
        .publish(await r.req(1, 0, null));
      expect(out).toEqual({ kind: 'committed_unconfirmed', release_id: 'r-g1-v0' });
      expect(r.e.budget.closed).toEqual([]);
    },
  );

  it('M-RS-UNKNOWN-STICKY-CODE:进入不确定后审批过期,不重发、不改报审批错误', async () => {
    const r = remoteEnv();
    const b = r.mem.backend();
    let commits = 0;
    const out = await r
      .publisher(
        patched(b, {
          async commit() {
            commits++;
            r.setNow('2026-08-01T00:00:00Z');
            return { fact: 'unknown' };
          },
        }),
      )
      .publish(await r.req(1, 0, null));
    expect(out.kind).toBe('committed_unconfirmed');
    expect(commits).toBe(1);
    expect(r.e.budget.closed).toEqual([]);
  });

  it('至多重发 2 次', async () => {
    const r = remoteEnv();
    const b = r.mem.backend();
    let commits = 0;
    const out = await r
      .publisher(
        patched(b, {
          async commit() {
            commits++;
            return { fact: 'unknown' };
          },
        }),
      )
      .publish(await r.req(1, 0, null));
    expect(out.kind).toBe('committed_unconfirmed');
    expect(commits).toBe(3);
  });
});
