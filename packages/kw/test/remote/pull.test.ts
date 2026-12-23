/**
 * KW6 §20.4 本机镜像与 `kw pull`:头只读一次、只取清单列出的文件、回退与换目标拒绝、来源记录、镜像读者核来源、
 * 崩溃残留续做、锁。远端版本由内存目标的公共编排发布。
 */
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { originPath, readOrigin } from '../../src/remote/pull.js';
import { outcome } from '../helpers/outcome.js';
import { baseOf, remoteEnv } from '../helpers/remote-env.js';

async function published(gens: number[]) {
  const r = remoteEnv();
  for (const g of gens) {
    const out = await r.publisher().publish(await r.req(g, 0, baseOf(r.mem)));
    expect(out.kind).toBe('committed');
  }
  return r;
}

describe('kw pull', () => {
  it('从空存储:成功且写来源记录;之后首次发布可拉', async () => {
    const r = remoteEnv();
    expect(await r.pull()).toEqual({ kind: 'empty' });
    expect(await readOrigin(r.fs, r.stateDir)).toMatchObject({
      installed: null,
      remote_commit_seq: 0,
    });
    await r.publisher().publish(await r.req(1, 0, null));
    expect(await r.pull()).toMatchObject({ kind: 'installed', previous: null });
    expect(r.localPointer()).toBe('r-g1-v0');
    expect(await r.pull()).toMatchObject({ kind: 'noop' });
  });

  it('previous = 安装前本机指针实际指向且核验通过的元组', async () => {
    const r = await published([1]);
    await r.pull();
    await r.publisher().publish(await r.req(2, 0, baseOf(r.mem)));
    expect(await r.pull()).toMatchObject({
      kind: 'installed',
      previous: { release_id: 'r-g1-v0' },
    });
    expect(await readOrigin(r.fs, r.stateDir)).toMatchObject({
      installed: { release_id: 'r-g2-v0' },
      previous: { release_id: 'r-g1-v0' },
      remote_commit_seq: 2,
      corpus_class: 'fixture',
    });
  });

  it('M-RS-PULL-LISTED-ONLY:前缀里多出的对象不被取,不落盘', async () => {
    const r = await published([1]);
    r.mem.objects.set('r-g1-v0/private/notes.md', utf8('x'));
    await r.pull();
    expect(r.mem.gets.some((g) => g.includes('private'))).toBe(false);
    expect(r.mem.calls).not.toContain('list');
    expect(r.fs.exists(`${r.root}/releases/r-g1-v0/private`)).toBe(false);
  });

  it('取到的页面被改 -> E_RELEASE_TAMPERED,本机指针不变', async () => {
    const r = await published([1]);
    r.mem.objects.set('r-g1-v0/index.md', utf8('tampered'));
    await expect(r.pull()).rejects.toMatchObject({ code: 'E_RELEASE_TAMPERED' });
    expect(r.localPointer()).toBeNull();
  });

  it('M-RS-MIRROR-FOREIGN:镜像非空而无来源记录 -> mirror_foreign', async () => {
    const r = await published([1]);
    r.fs.mkdirp(`${r.root}/releases/stray`);
    expect(await outcome(r.pull())).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'mirror_foreign',
    });
  });

  it('M-RS-PULL-REGRESS:远端序更小 / 序更大但键变小 / 远端变空 -> remote_regressed', async () => {
    const r = await published([1, 3]);
    await r.pull();
    const doc = r.mem.doc;
    // 序更小:回滚到只剩第一条
    const h = r.mem.view().history as Array<{
      release_id: string;
      generation: number;
      revision: number;
      release_sha256: string;
    }>;
    r.mem.setDoc({ v: 1, pointer: { v: 1, ...h[0], commit_seq: 1 }, history: [h[0]] });
    await expect(r.pull()).rejects.toMatchObject({ detail: { reason: 'remote_regressed' } });
    // 序更大但键变小(历史本身合法递增)
    const bad = [
      h[0],
      { ...h[1], release_id: 'r-mid', generation: 2 },
      { ...h[1], release_id: 'r-x', generation: 2, revision: 1 },
    ];
    r.mem.setDoc({ v: 1, pointer: { v: 1, ...bad[2], commit_seq: 3 }, history: bad });
    await expect(r.pull()).rejects.toMatchObject({ detail: { reason: 'remote_regressed' } });
    // 远端变空
    r.mem.doc = null;
    r.mem.initialized = false;
    await expect(r.pull()).rejects.toMatchObject({ detail: { reason: 'remote_regressed' } });
    r.mem.doc = doc;
    r.mem.initialized = true;
    expect(await r.pull()).toMatchObject({ kind: 'noop' });
    expect(r.localPointer()).toBe('r-g3-v0');
  });

  it('来源记录类别与配置不符 -> corpus_class;记录损坏 -> mirror_origin', async () => {
    const r = await published([1]);
    await r.pull();
    const o = await readOrigin(r.fs, r.stateDir);
    r.fs.overwrite(originPath(r.stateDir), canonicalJson({ ...o, corpus_class: 'real' }));
    await expect(r.pull()).rejects.toMatchObject({ detail: { reason: 'corpus_class' } });
    r.fs.overwrite(originPath(r.stateDir), '{');
    await expect(r.pull()).rejects.toMatchObject({ detail: { reason: 'mirror_origin' } });
  });

  it('崩溃残留:目录已在且完全相同 -> 续做;内容不同 -> 拒且不覆盖', async () => {
    const r = await published([1]);
    await r.pull();
    await r.publisher().publish(await r.req(2, 0, baseOf(r.mem)));
    // 先完整装一遍到另一个镜像,模拟残留:直接把版本目录拷到本镜像(指针未换)
    const files = r.mem.files('r-g2-v0') as Record<string, string>;
    for (const [p, t] of Object.entries(files))
      r.fs.writeFile(`${r.root}/releases/r-g2-v0/${p}`, t);
    expect(await r.pull()).toMatchObject({ kind: 'installed' });
    expect(r.localPointer()).toBe('r-g2-v0');

    await r.publisher().publish(await r.req(3, 0, baseOf(r.mem)));
    const f3 = r.mem.files('r-g3-v0') as Record<string, string>;
    for (const [p, t] of Object.entries(f3))
      r.fs.writeFile(`${r.root}/releases/r-g3-v0/${p}`, p === 'index.md' ? 'other' : t);
    await expect(r.pull()).rejects.toMatchObject({ code: 'E_RELEASE_TAMPERED' });
    expect(r.fs.readText(`${r.root}/releases/r-g3-v0/index.md`)).toBe('other');
    expect(r.localPointer()).toBe('r-g2-v0');
  });

  it('M-RS-MIRROR-ORIGIN:镜像读者核来源记录的目标身份与本机指针元组', async () => {
    const r = await published([1]);
    await expect(r.mirrorReader().open()).rejects.toMatchObject({
      detail: { reason: 'mirror_foreign' },
    });
    await r.pull();
    const h = await r.mirrorReader().open();
    expect(h.release_id).toBe('r-g1-v0');
    await h.close();
    const o = await readOrigin(r.fs, r.stateDir);
    r.fs.overwrite(originPath(r.stateDir), canonicalJson({ ...o, target_id: 'mem:else' }));
    await expect(r.mirrorReader().open()).rejects.toMatchObject({
      detail: { reason: 'mirror_foreign' },
    });
    const other = { ...(o?.installed as object), release_sha256: sha256Hex('x') };
    r.fs.overwrite(
      originPath(r.stateDir),
      canonicalJson({ ...o, installed: other, previous: null }),
    );
    await expect(r.mirrorReader().open()).rejects.toMatchObject({
      detail: { reason: 'mirror_origin' },
    });
  });
});

describe('pull 见到撤销记录时只标记同一目标的镜像', () => {
  // MUTATION-ANCHOR(测试侧): M-RC-REVOKED-PULL
  it('本机来源记录属另一目标 + 远端已撤销 -> E_REMOTE_REVOKED,来源记录字节不变', async () => {
    const r = await published([1]);
    await r.pull();
    const before = r.fs.readText(originPath(r.stateDir));
    r.mem.targetId = 'mem:elsewhere';
    r.mem.revoked = utf8('{"at":"2026-06-01T08:00:00.000Z","project":"demo","v":1}');
    expect(await outcome(r.pull())).toMatchObject({ ok: false, code: 'E_REMOTE_REVOKED' });
    expect(r.fs.readText(originPath(r.stateDir))).toBe(before);
  });
});
