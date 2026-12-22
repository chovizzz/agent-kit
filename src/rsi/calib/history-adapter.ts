/**
 * V1.5 块 f:`SimHistorySource` 的生产适配器(只读)。只交工厂,装配接线不在本块;V1.5 校准用,**不接任何判定**,不得被生产闭包引用。
 *
 * 会话计数行与信号的月文件扫描直接复用 `analysis/read.ts` 的 `makeAnalysisSource`(逐行过 schema,任一行不合规整体失败);
 * 这里只用它的 `stats` / `signals` 两项,其余端口一律抛错(本适配器永远不该走到)。只保留采集中项目(`classify` = `P`)。
 */
import type { IoContext } from '../../io/paths.js';
import { makeAnalysisSource } from '../analysis/read.js';
import type { SimHistorySource } from './history-port.js';

export interface SimHistoryAdapterDeps {
  io: IoContext;
  classify(projectKey: string): Promise<'P' | 'X' | 'U'>;
  /** 与预置技能重叠的候选的聚类签名(装配处从候选记录取);读不到须抛错,不得返回空列表冒充 */
  presetSignatures(): Promise<readonly unknown[]>;
}

const unused = async (): Promise<never> => {
  throw new Error('sim history adapter: unused analysis port');
};

export function makeSimHistorySource(d: SimHistoryAdapterDeps): SimHistorySource {
  const source = makeAnalysisSource({
    io: d.io,
    rsiDir: '',
    classify: (k) => d.classify(k),
    payloadDrift: unused,
    collectedThrough: unused,
    c4Bytes: unused,
  });
  async function collecting<T>(rows: readonly T[], keyOf: (row: T) => string): Promise<T[]> {
    const cache = new Map<string, boolean>();
    const out: T[] = [];
    for (const row of rows) {
      const key = keyOf(row);
      let keep = cache.get(key);
      if (keep === undefined) {
        keep = (await d.classify(key)) === 'P';
        cache.set(key, keep);
      }
      if (keep) out.push(row);
    }
    return out;
  }
  return {
    async stats(sinceIso) {
      return collecting(await source.stats(sinceIso), (r) => r.stat.project_key);
    },
    async signals(sinceIso) {
      return collecting(await source.signals(sinceIso), (s) => s.project_key);
    },
    presetSignatures: () => d.presetSignatures(),
  };
}
