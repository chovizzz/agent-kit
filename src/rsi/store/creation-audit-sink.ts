/**
 * 创建审计的**生产直连工厂**(D3c;W0-35第 2 条;W0-30 第 9 条把 `appendKeyed(first{region})` 的生产直连划给 D3):
 * 把 `AuditSink.appendKeyed(items)`(`candidate-ports.ts`,无区域参数)绑到存储核的 `AuditAppender.appendKeyed(lines, origin)`。
 * **本块只交工厂**:不接线(`assemble-*.ts` 归 D3d),所以生产惰性不变;依赖方向:`store/` → `personal/` 的**类型**(反向禁止,见 `creation-audit.ts` 头注)。
 *
 * 来源选择(唯一规则,不靠调用方传):
 *  - 当前有**已 stamp 且未关闭**的封存区域(`RegionTracker.current()`),且**每一行的 `at` 逐字等于该区域的 stamp** → `first{region}`
 *    (创建条目刚由本区域取时产生:事件日 ≤ W 抛 `sealed_interval`;尝试结束后区域由追加器自动关闭);
 *  - 否则(崩溃后的补做 / 往轮遗留的待办 / 区域已关)→ `replay{source}`,`source = {kind:'entry', ref:'<候选>:<idem_key>'}`(与 `reconcile-source.ts` 的 locator 同形;`resolve` 只校验种类,不信 `ref`)。
 *    区域取时的「再取一次」用**抛错的时钟**:已 stamp 的区域直接返回原 stamp、不调时钟;区域状态不是 `stamped` / `source_committed` 一律走 replay,不会因此让区域多取一次时。
 *    状态已是 `stamped` / `source_committed` 而取戳仍抛(区域自相矛盾,如 `stamp_mismatch`)= 原样传播,**不降级为 replay**(那会绕过 `first` 的区域检查)。
 * 同一行的键以 `item.idem_key` 为准;行里已带的键与之不一致 → `audit_key_conflict`(同 `apply-once.ts` 的审计效果)、缺键 → `audit_key_missing`;零写入。
 * `append`(无键)一律抛 `audit_key_missing`(与 `keyedAuditSink` 同:无键行不参与键去重);`appendObservation` 原样走追加器(其规则:无键、非转移、非保护标记行)。
 * **单来源批次(D3d,W0-40;订正 D3c 残余)**:批内各行必须是**同一候选**(`line.id` 全等),否则 `audit_batch_mixed`、零写入——来源(`first` / `replay`)只由首行判定,混批会把别的候选的行套上不属于它的来源。
 * 返回值:`appended` / `already` / `compacted` 都视为「已耐久」→ 正常返回(不返回 `'deferred'`:存储核要么落地要么抛);抛错原样传播(`sealed_interval` 由调用方按 `isSealedInterval` 识别)。
 */
import type { RsiAuditLine } from '../../contracts/rsi-personal.js';
import type { AuditSink } from '../personal/candidate-ports.js';
import { StoreError } from './errors.js';
import type { AuditAppender, SealRegion, SourceLocator } from './ports.js';

/** 记录「当前未关闭的封存区域」:包住 `SealGuard.open`,返回**同一个**真实区域(追加器要求真区域,不能换成包装) */
export interface RegionTracker {
  open(): Promise<SealRegion>;
  /** 最近一次打开且未关闭的区域;已关闭 / 从未打开 = `null` */
  current(): SealRegion | null;
}

export function trackRegions(open: () => Promise<SealRegion>): RegionTracker {
  let last: SealRegion | null = null;
  return {
    async open(): Promise<SealRegion> {
      const r = await open();
      last = r;
      return r;
    },
    current(): SealRegion | null {
      return last !== null && last.state !== 'closed' ? last : null;
    },
  };
}

export interface CreationAuditSinkDeps {
  appender: Pick<AuditAppender, 'appendKeyed' | 'appendObservation'>;
  regions: Pick<RegionTracker, 'current'>;
}

const noClock = (): Date => {
  throw new StoreError('stamp_mismatch', 'region_not_stamped');
};

export function makeCreationAuditSink(d: CreationAuditSinkDeps): Required<AuditSink> {
  /** 当前区域已 stamp 的时刻(没有可用区域 / 区域未 stamp = `null`) */
  const stampOf = (): { region: SealRegion; at: string } | null => {
    const region = d.regions.current();
    if (region === null) return null;
    if (region.state !== 'stamped' && region.state !== 'source_committed') return null;
    // 状态已是 stamped / source_committed:取戳失败(如 stamp_mismatch)是区域自相矛盾,原样传播,不降级为 replay
    return { region, at: region.stampFirst(noClock) };
  };

  const keyedLines = (
    items: readonly { line: RsiAuditLine; idem_key?: string }[],
  ): RsiAuditLine[] =>
    items.map((it) => {
      if (it.idem_key === undefined) throw new StoreError('audit_key_missing', 'creation_audit');
      if (it.line.idem_key !== undefined && it.line.idem_key !== it.idem_key) {
        throw new StoreError('audit_key_conflict', 'line_vs_effect');
      }
      return { ...it.line, idem_key: it.idem_key };
    });

  return {
    async append(): Promise<void> {
      throw new StoreError('audit_key_missing', 'append_without_key');
    },
    async appendKeyed(items): Promise<void> {
      const lines = keyedLines(items);
      if (lines.length === 0) return;
      const head = lines[0] as RsiAuditLine;
      if (lines.some((l) => l.id !== head.id))
        throw new StoreError('audit_batch_mixed', 'creation_audit');
      const st = stampOf();
      if (st !== null && lines.every((l) => l.at === st.at)) {
        await d.appender.appendKeyed(lines, { kind: 'first', region: st.region });
        return;
      }
      const source: SourceLocator = { kind: 'entry', ref: `${head.id}:${head.idem_key as string}` };
      await d.appender.appendKeyed(lines, { kind: 'replay', source });
    },
    async appendObservation(row): Promise<void> {
      await d.appender.appendObservation(row);
    },
  };
}
