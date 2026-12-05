/**
 * `HeadAtomReader` 的生产适配器工厂(D3c;W0-35〔占位号〕第 1 条):私有仓库里 `head.json` 所记提交下、该候选 `target_paths[0]` 的原子文件全文。
 * 读法与 `auto/read/recorded-records.ts` 同一套(`head.json` 原文 → `PersonalHeadSchema` → `readCommit` → `listTree` → `readBlob`),只经受限只读 git 适配器(`RecordedReadPort`,
 * 契约 W0-22 第 6 条;零写入、不碰引用 / 索引 / 工作树、不持锁),所以本文件没有任何写出口,也不 import exec。
 *
 * 三态映射(`HeadAtomReader` 契约:「文件不在 → `null`」,读失败 = 抛错,组合层据此映射为「事实不可得」):
 *  - `head.json` 不存在(私有仓库从未建过)/ 树里没有该路径 / 该路径不是普通 blob(符号链接、子模块)→ `null`;
 *  - `head.json` 不合规 / 不可读、提交或树或 blob 读失败 / `retry`(对象消失:HEAD 与读取之间被推进)→ **抛错**(绝不当成 `null`,更不当成空文本)。
 * 调用方(`makeFactsProvider`)会把抛错映射为整体 `null`;`RsiLockError` 本适配器不会产生(不取锁)。
 */
import {
  PersonalHeadSchema,
  type PersonalLifecycleRecord,
} from '../../../contracts/rsi-personal.js';
import type { HomeReadPort } from '../../auto/read/ports.js';
import type { RecordedReadPort, RecordedWhy } from '../read/recorded-port.js';
import type { HeadAtomReader } from './facts-ports.js';

export class HeadAtomReadError extends Error {
  readonly code = 'RSI_HEAD_ATOM_READ';
  constructor(readonly why: string) {
    super(`head atom unreadable: ${why}`);
  }
}

export interface HeadAtomReaderDeps {
  /** 只用 `head()`(`head.json` 原文) */
  home: Pick<HomeReadPort, 'head'>;
  recorded: RecordedReadPort;
}

const unreadable = (why: RecordedWhy | string): never => {
  throw new HeadAtomReadError(why);
};

export function makeHeadAtomReader(d: HeadAtomReaderDeps): HeadAtomReader {
  return {
    async read(rec: PersonalLifecycleRecord): Promise<string | null> {
      const relPath = rec.target_paths[0];
      if (relPath === undefined) return unreadable('no_target_path');
      const h = await d.home.head();
      if (h.kind === 'absent') return null;
      if (h.kind === 'unreadable') return unreadable('head_json_unreadable');
      let head: string;
      try {
        const p = PersonalHeadSchema.safeParse(JSON.parse(h.text));
        if (!p.success) return unreadable('head_json_invalid');
        head = p.data.head;
      } catch (e) {
        if (e instanceof HeadAtomReadError) throw e;
        return unreadable('head_json_invalid');
      }
      const c = await d.recorded.readCommit(head);
      if (c.kind === 'missing') return unreadable('retry');
      if (c.kind === 'unreadable') return unreadable(c.why);
      const tree = await d.recorded.listTree(head);
      if (tree.kind === 'missing') return unreadable('retry');
      if (tree.kind === 'unreadable') return unreadable(tree.why);
      const e = tree.value.find((x) => x.path === relPath);
      if (e === undefined) return null;
      if (e.mode !== '100644' && e.mode !== '100755') return null;
      const b = await d.recorded.readBlob(e.oid);
      if (b.kind === 'missing') return unreadable('retry');
      if (b.kind === 'unreadable') return unreadable(b.why);
      return b.value;
    },
  };
}
