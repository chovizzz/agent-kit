import { identityOf, type StatLite } from '../ports/fs.js';
import { overlaps } from '../paths/guard.js';
import { enumerateIndependent } from './enumerate.js';
import { EntryQuota, isLosslessPath } from './entries.js';
import { isFsNotFound } from './errid.js';
import type { SealFs } from './fsio.js';
import { DEFAULT_SCAN_LIMITS } from './scan.js';
import { leakFail, mapIo, type ChannelId } from './types.js';

/** 控制目录用的路径守卫(窄端口;`PathGuard` 满足它)。守卫内部的 `instanceof` 属可信端口边界;它抛出的任何值一律 `control_unsafe`,不看类型。 */
export interface ControlGuard {
  checkOutput(target: string): Promise<string>;
  checkDirPerms(dir: string): Promise<void>;
}

export type ControlDeps = {
  readonly fs: SealFs;
  readonly guard: ControlGuard;
  readonly uid: number;
  /** 工具仓库树根;`loadPass` 不知道它时为 null(由守卫自己的配置核)。 */
  readonly toolRepoRoot: string | null;
};

const comps = (p: string): string[] => p.split('/').filter((c) => c.length > 0);
const prefixes = (p: string): string[] => {
  const parts = comps(p);
  const out = ['/'];
  for (let n = 1; n <= parts.length; n++) out.push('/' + parts.slice(0, n).join('/'));
  return out;
};

/**
 * 控制目录自身核验(`control_root` 必须已存在;**每个写入事务一次**,不沿用句柄):
 * 规范路径(每个分量无损往返);字面路径与 realpath 相同(不接受任何链接别名);真实目录;mode 恰 0700;属主 = uid;
 * 逐级祖先(含自身)无 `.git`(不存在才算无,其他错误即拒);不在、也不包含工具仓库;注入的守卫再核一遍(纵深)。
 * 任一不符、任何抛出的值 -> `control_unsafe`。返回控制根的 dev:ino。
 */
export async function verifyControlRoot(d: ControlDeps, root: string): Promise<string> {
  try {
    if (!isLosslessPath(root)) throw new Error('path');
    const st = await d.fs.lstat(root);
    // MUTATION-ANCHOR: M-SEAL-CONTROL-PERMS(控制目录须是真实目录、mode 恰 0700、属主 = uid)
    if (st.kind !== 'dir' || (st.mode & 0o7777) !== 0o700 || st.uid !== d.uid)
      throw new Error('perms');
    if ((await d.fs.realpath(root)) !== root) throw new Error('alias');
    for (const a of prefixes(root)) {
      // MUTATION-ANCHOR: M-SEAL-CONTROL-NO-GIT(控制目录及其每级祖先都不得含 .git;其他 I/O 错误同样拒绝)
      try {
        await d.fs.lstat(`${a === '/' ? '' : a}/.git`);
        throw new Error('git');
      } catch (e) {
        if (!isFsNotFound(e)) throw e;
      }
    }
    if (d.toolRepoRoot !== null && overlaps(root, d.toolRepoRoot)) throw new Error('repo');
    // MUTATION-ANCHOR: M-SEAL-CONTROL-GUARD(注入的守卫再核一遍(纵深):它拒绝或给出别的路径都是 control_unsafe)
    if ((await d.guard.checkOutput(root)) !== root) throw new Error('guard');
    await d.guard.checkDirPerms(root);
    return identityOf(st);
  } catch {
    throw leakFail('control_unsafe');
  }
}

/**
 * 控制根与全部活跃面互不包含(写前;每个写入事务一次):双向字面 / realpath 包含;双向「一方的根身份 dev:ino
 * 出现在另一方的祖先链上」;并对每个活跃面用独立枚举核控制根身份不在其条目内。更复杂的挂载布局是命名残余。
 */
export async function verifyDisjoint(
  d: ControlDeps,
  root: string,
  rootIdentity: string,
  surfaces: ReadonlyArray<{
    readonly channel_id: ChannelId | 'control_root';
    readonly root: string;
  }>,
): Promise<void> {
  const ctlChain: StatLite[] = [];
  const stat = async (p: string): Promise<StatLite> => {
    try {
      return await d.fs.lstat(p);
    } catch (e) {
      throw isFsNotFound(e) ? leakFail('surface_missing') : mapIo(e, 'surface_unreadable');
    }
  };
  for (const a of prefixes(root)) ctlChain.push(await stat(a));
  const quota = new EntryQuota(DEFAULT_SCAN_LIMITS.files);
  for (const s of surfaces) {
    let real: string;
    try {
      real = await d.fs.realpath(s.root);
    } catch (e) {
      throw isFsNotFound(e) ? leakFail('surface_missing') : mapIo(e, 'surface_unreadable');
    }
    // MUTATION-ANCHOR: M-SEAL-CONTROL-DISJOINT(控制根与活跃面双向字面 / realpath / dev:ino 祖先链互不包含)
    if (overlaps(root, s.root) || overlaps(root, real)) throw leakFail('control_unsafe');
    const sst = await stat(s.root);
    const sid = identityOf(sst);
    if (ctlChain.some((c) => identityOf(c) === sid)) throw leakFail('control_unsafe');
    for (const p of new Set([...prefixes(s.root), ...prefixes(real)])) {
      if (identityOf(await stat(p)) === rootIdentity) throw leakFail('control_unsafe');
    }
    // 活跃面内部(含别名 / 硬链接 / 挂载进来的目录)是否出现控制根对象
    if (sst.kind !== 'dir' && sst.kind !== 'file') throw leakFail('unsupported_kind');
    const cut = s.root.lastIndexOf('/');
    const entries =
      sst.kind === 'dir'
        ? await enumerateIndependent(d.fs, s.root, '', quota)
        : await enumerateIndependent(d.fs, s.root.slice(0, cut), s.root.slice(cut + 1), quota);
    // MUTATION-ANCHOR: M-SEAL-CONTROL-ENUM(写前用独立枚举核控制根身份不在任何活跃面条目内)
    if (entries.some((e) => `${e.dev}:${e.ino}` === rootIdentity)) throw leakFail('control_unsafe');
  }
}
