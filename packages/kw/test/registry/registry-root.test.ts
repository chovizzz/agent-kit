import { describe, expect, it } from 'vitest';
import { makeRegistryRootVerifier } from '../../src/leakscan/registry-root.js';
import { LOCAL_ROOTS } from '../leak/env.js';
import { guardOf, makeWorld, TOOL_REPO } from '../leak/seal-env.js';
import { settled } from '../helpers/settled.js';
import type { ChannelId } from '../../src/leakscan/types.js';

/** KW5 S5.2b-3(CONTRACT §19.23):登记根与扫描面 / 控制根 / 捕获根互不包含,且是 0700 的真实目录。 */
const surfaces = (Object.entries(LOCAL_ROOTS) as Array<[ChannelId, string]>).map(
  ([channel_id, root]) => ({
    channel_id,
    root,
  }),
);
const mk = (over: { guard?: unknown } = {}) => {
  const fs = makeWorld();
  fs.mkdirp('/regr', 0o700);
  fs.mkdirp('/capr', 0o700);
  fs.commit();
  const verify = makeRegistryRootVerifier({
    fs,
    guard: (over.guard ?? guardOf(fs)) as never,
    uid: fs.uid,
    tool_repo_root: TOOL_REPO,
    control_root: '/ctrl',
    capture_root: '/capr',
    surface_roots: surfaces,
  });
  return { fs, verify };
};
const reasonOf = (r: Awaited<ReturnType<typeof settled>>): string =>
  r.ok ? 'OK' : `${r.code}:${(r.detail as { reason?: string } | undefined)?.reason}`;

describe('makeRegistryRootVerifier', () => {
  it('合格的登记根通过', async () => {
    const { verify } = mk();
    expect(reasonOf(await settled(verify('/regr')))).toBe('OK');
  });
  it('在工具仓库内 / 在扫描面内 / 就是控制根或捕获根 / 权限过宽 / 不存在 / 相对路径 / 根 -> E_REGISTRY:root', async () => {
    const { fs, verify } = mk();
    fs.mkdirp('/repo/in', 0o700);
    fs.mkdirp('/w/data/in', 0o700);
    fs.mkdirp('/wide', 0o755);
    for (const root of ['/repo/in', '/w/data/in', '/ctrl', '/capr', '/wide', '/nope', 'regr', '/'])
      expect(reasonOf(await settled(verify(root))), root).toBe('E_REGISTRY:root');
  });
  it('登记根包含扫描面 / 包含控制根 -> 拒(双向互不包含)', async () => {
    const fs = makeWorld();
    fs.mkdirp('/regr', 0o700);
    fs.mkdirp('/regr/sub', 0o700);
    fs.mkdirp('/capr', 0o700);
    fs.commit();
    const make = (control_root: string, root: string) =>
      makeRegistryRootVerifier({
        fs,
        guard: guardOf(fs),
        uid: fs.uid,
        tool_repo_root: TOOL_REPO,
        control_root,
        capture_root: '/capr',
        surface_roots: [{ channel_id: 'data_dir', root }],
      });
    expect(reasonOf(await settled(make('/ctrl', '/regr/sub')('/regr')))).toBe('E_REGISTRY:root');
    expect(reasonOf(await settled(make('/regr/sub', '/w/data')('/regr')))).toBe('E_REGISTRY:root');
    expect(reasonOf(await settled(make('/ctrl', '/w/data')('/regr')))).toBe('OK');
  });
  it('符号链接别名的登记根 -> 拒', async () => {
    const { fs, verify } = mk();
    fs.symlink('/alias', '/regr');
    expect(reasonOf(await settled(verify('/alias')))).toBe('E_REGISTRY:root');
  });
  it('守卫抛出的值(带标记)不外传:只有 E_REGISTRY:root', async () => {
    const MARK = 'mk-registry-marker';
    const guard = {
      checkOutput: async (): Promise<string> => {
        throw new Error(MARK);
      },
      checkDirPerms: async (): Promise<void> => undefined,
    };
    const { verify } = mk({ guard });
    const r = await settled(verify('/regr'));
    expect(reasonOf(r)).toBe('E_REGISTRY:root');
    if (!r.ok) expect(JSON.stringify({ d: r.detail, m: r.message })).not.toContain(MARK);
  });
});
