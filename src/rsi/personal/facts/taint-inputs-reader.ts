/**
 * `TaintInputsReader` 的生产适配器工厂(D3c;W0-35〔占位号〕第 1 条):复用 C2 已有的污染事实端口 `TaintFactsPort`(`assemble-personal.ts` 的 `makeTaintFacts`,
 * purge journal 只经 `readPurgeJournal` 的同一个解析函数),窄化成 `FactsProvider` 要的两个问题。**不新增第二份 journal / 标记读取**。
 * 失败语义(fail-closed):
 *  - `runTainted`:`tainted` → true;`clean` → false;`missing`(来源 run 目录不在)/ `unreadable` → **抛错**(不当 clean:调用方映射为事实不可得 = 整体 `null`);
 *  - `purgeJournalPresent`:`ok`(在场,含扩展后的 schema 由同一解析函数负责)→ true;`absent` → false;`invalid` / `unreadable` → **抛错**(journal 状态不明 ≠ 不在场)。
 */
import type { TaintFactsPort } from '../steps/steps-types.js';
import type { TaintInputsReader } from './facts-ports.js';

export class TaintInputsError extends Error {
  readonly code = 'RSI_TAINT_INPUTS';
  constructor(readonly why: string) {
    super(`taint inputs unavailable: ${why}`);
  }
}

export function makeTaintInputsReader(
  port: Pick<TaintFactsPort, 'journal' | 'runState'>,
): TaintInputsReader {
  return {
    async runTainted(runId: string): Promise<boolean> {
      const s = await port.runState(runId);
      if (s === 'tainted') return true;
      if (s === 'clean') return false;
      throw new TaintInputsError(`run_${s}`);
    },
    async purgeJournalPresent(): Promise<boolean> {
      const j = await port.journal();
      if (j.kind === 'ok') return true;
      if (j.kind === 'absent') return false;
      throw new TaintInputsError(`journal_${j.kind}`);
    },
  };
}
