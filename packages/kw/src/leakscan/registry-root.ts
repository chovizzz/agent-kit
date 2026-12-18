import { verifyControlRoot, verifyDisjoint, type ControlGuard } from './control.js';
import type { SealFs } from './fsio.js';
import type { ChannelId } from './types.js';
import { KwError } from '../ports/errors.js';

/**
 * 登记根核验器(CONTRACT §19.23,S5.2b-3;规则在这里,`registry/` 只拿到注入的函数):与控制目录 / 捕获根**同一套**核验
 * (`verifyControlRoot`:规范绝对路径 / 字面 = realpath / 真实目录 / 0700 / 属主 = uid / 祖先无 `.git` / 不在也不含工具仓库 / 守卫纵深),
 * 并与全部扫描面根、控制根、捕获根双向不相交(`verifyDisjoint`)。封存后唯一允许写入的是固定字段的登记事件,
 * 所以登记根必须在所有活跃面之外,否则 `attempt_end` / 扫描行会让活跃面变陈旧。任一不符、任何抛出的值一律 `E_REGISTRY{root}`(不带细节)。
 */
export type RegistryRootVerifierDeps = {
  readonly fs: SealFs;
  readonly guard: ControlGuard;
  readonly uid: number;
  readonly tool_repo_root: string;
  readonly control_root: string;
  readonly capture_root: string;
  /** 全部面根(数据目录 / 存储根 / 外部输出 / 工作树等)。 */
  readonly surface_roots: ReadonlyArray<{ readonly channel_id: ChannelId; readonly root: string }>;
};

export function makeRegistryRootVerifier(
  o: RegistryRootVerifierDeps,
): (root: string) => Promise<void> {
  return async (root: string): Promise<void> => {
    try {
      const deps = { fs: o.fs, guard: o.guard, uid: o.uid, toolRepoRoot: o.tool_repo_root };
      const id = await verifyControlRoot(deps, root);
      // MUTATION-ANCHOR: M-ATTEMPTREG-ROOT-DISJOINT(去掉互不相交核对 -> 登记根落在扫描面 / 控制根 / 捕获根内或包含它们的用例红)
      await verifyDisjoint(deps, root, id, [
        { channel_id: 'control_root', root: o.control_root },
        { channel_id: 'control_root', root: o.capture_root },
        ...o.surface_roots,
      ]);
    } catch {
      throw new KwError('E_REGISTRY', { reason: 'root' });
    }
  };
}
