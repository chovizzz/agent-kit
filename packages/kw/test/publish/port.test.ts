/** KW6 6a1:发布端口的形状、提交事实分层,以及发布编排不引具体后端的依赖闸。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PublishTarget } from '../../src/ports/remote.js';
import { createLocalPublishTarget } from '../../src/publish/local-target.js';
import { createTargetPublisher } from '../../src/publish/orchestrate.js';
import type { RepairReport } from '../../src/publish/types.js';
import { SRC_ROOT, importsOf, violationsOf } from '../helpers/deps.js';
import { STORE, currentText, makePubEnv } from '../helpers/pub-env.js';

const setup = () => {
  const e = makePubEnv();
  const deps = e.proc().deps;
  return { e, deps, target: createLocalPublishTarget(deps) };
};

describe('PublishTarget(local)', () => {
  it('方法白名单:目标与条件指针只暴露端口声明的成员', () => {
    const { target } = setup();
    expect(Object.keys(target).sort()).toEqual(['pointer', 'repair', 'verify', 'writePrefix']);
    expect(Object.keys(target.pointer).sort()).toEqual(['commit', 'highWater', 'read']);
  });

  it('写前缀 -> 核验 -> 读头 -> 条件写;同一令牌第二次写 = not_applied', async () => {
    const { e, target } = setup();
    const { rendered } = await e.req(1, 0);
    const rel = rendered.release;
    await target.repair();
    await target.writePrefix(rendered);
    expect(currentText(e.mem)).toBeNull();
    const proof = await target.verify(rel.release_id, rel);
    const head = await target.pointer.read();
    expect(head.pointer).toBeNull();
    expect(await target.pointer.highWater()).toBeNull();
    const next = {
      v: 1 as const,
      release_id: rel.release_id,
      generation: rel.generation,
      revision: rel.revision,
      release_sha256: rel.release_sha256,
      commit_seq: 1,
    };
    expect(await target.pointer.commit(head, next, proof)).toEqual({ fact: 'applied' });
    const bytes = currentText(e.mem);
    expect(await target.pointer.commit(head, next, proof)).toEqual({ fact: 'not_applied' });
    expect(currentText(e.mem)).toBe(bytes);
    expect((await target.pointer.read()).pointer).toEqual(next);
    expect((await target.repair()).diagnostics).toEqual({
      torn_journal_moved: false,
      intent_resolved: 'none',
      current_tmp_removed: 0,
      tmp_removed: [],
    });
  });

  it('verify 只认本实例刚写的版本:对已提交版本误调不隔离、不改指针', async () => {
    const { e, deps, target } = setup();
    const pub = createTargetPublisher({ fs: deps.fs, budget: e.budget, target });
    const req = await e.req(1, 0);
    expect((await pub.publish(req)).kind).toBe('committed');
    const rel = req.rendered.release;
    const wrong = { ...rel, release_sha256: '0'.repeat(64) };
    for (const t of [target, createLocalPublishTarget(deps)]) {
      const err = await t.verify(rel.release_id, wrong).then(
        () => undefined,
        (e: unknown) => e as { code?: string },
      );
      expect(err?.code).toBe('E_INTERNAL');
    }
    expect(e.mem.list(`${STORE}/releases`)).toEqual([rel.release_id]);
    const h = await e.proc().reader().open();
    await expect(h.readPage('index.md')).resolves.toMatchObject({ release_id: rel.release_id });
    await h.close();
  });

  it('条件写结果不确定:committed_unconfirmed,不重试、不收尾为失败', async () => {
    const { e, deps, target } = setup();
    let commits = 0;
    const uncertain: PublishTarget<RepairReport> = {
      ...target,
      pointer: {
        read: () => target.pointer.read(),
        highWater: () => target.pointer.highWater(),
        async commit() {
          commits++;
          return { fact: 'unknown' };
        },
      },
    };
    const pub = createTargetPublisher({ fs: deps.fs, budget: e.budget, target: uncertain });
    const out = await pub.publish(await e.req(1, 0));
    expect(out).toEqual({ kind: 'committed_unconfirmed', release_id: 'r-g1-v0' });
    expect(commits).toBe(1);
    expect(e.budget.closed).toEqual([]);
    expect(e.mem.exists(`${STORE}/releases/r-g1-v0`)).toBe(true);
  });

  it('非 local 请求在任何目标方法之前拒,不看注入的是什么目标', async () => {
    const { e, deps } = setup();
    const calls: string[] = [];
    const spy = new Proxy({} as PublishTarget<RepairReport>, {
      get(_t, k) {
        calls.push(String(k));
        return undefined;
      },
    });
    const pub = createTargetPublisher({ fs: deps.fs, budget: e.budget, target: spy });
    const out = await pub.publish({ ...(await e.req(1, 0)), backend: 'cloudflare' });
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_BACKEND_UNAVAILABLE' });
    expect(calls).toEqual([]);
  });
});

describe('依赖闸:发布编排只依赖端口', () => {
  const specs = (f: string): string[] => importsOf(readFileSync(join(SRC_ROOT, f), 'utf8'));
  const IMPL = /\/(local-target|store|recover|tmp|samefs|state|journal|verify|reader)\.js$/;

  it('orchestrate / commit / checks 不引 local 实现模块', () => {
    expect(specs('publish/orchestrate.ts').filter((s) => IMPL.test(s))).toEqual([]);
    expect(specs('publish/commit.ts').filter((s) => IMPL.test(s))).toEqual([]);
    expect(specs('publish/checks.ts').filter((s) => IMPL.test(s))).toEqual([]);
    expect(specs('publish/checks.ts').filter((s) => /\/fs(\/|\.js)/.test(s))).toEqual([]);
  });

  it('负例:publish/ 引远端后端实现即红', () => {
    for (const s of ['../remote/orchestrate.js', '../object/publish-target.js'])
      expect(violationsOf('publish/x.ts', [s]), s).toHaveLength(1);
    expect(violationsOf('publish/x.ts', ['../ports/remote.js'])).toEqual([]);
  });
});
