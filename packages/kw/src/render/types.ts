import type { ContribIndex } from '../merge/lost.js';
import type { Fact, FactId, Manifest } from '../ports/types.js';
import type { ReleaseFileEntry, ReleaseJson, RenderedRelease } from '../ports/release.js';

export type { ReleaseFileEntry, ReleaseJson, RenderedRelease };

export const RENDERER_VERSION = 'kw-render-1';
export const MAX_PAGE_BYTES = 102_400;
export const NAV_RESERVE = 2_048;
export const EVIDENCE_PER_ROW_MAX = 20;

/** 整理器看到的事实摘要行(每事实 ≤ 200 字,§7.7)。 */
export type FactSummary = {
  fact_id: FactId;
  entity_type: string;
  entity_key: string;
  attribute: string;
  scope: string;
  outcome: Fact['outcome'];
};
/** 整理器只能返回 fact_id[](§10.1);页面文字只由代码模板与事实数据生成。 */
export interface Curator {
  order(facts: FactSummary[]): Promise<string[]>;
}

/** 缺口计数(只给计数与块 id,不含引文,§10.2)。 */
export type GapReport = {
  counts: Record<string, number>;
  block_ids: Record<string, string[]>;
};

export type RenderContext = {
  project: string;
  language: 'zh' | 'en';
  snapshot: Manifest;
  release_id: string;
  revision: number;
  merger_version: string;
  /** 整理器返回的 fact_id(未知 id 由 Renderer 丢弃并计数 curator_unknown_id)。 */
  curator_ids: string[];
  contrib: ContribIndex;
  gaps: GapReport;
};

/** facts.json 里一个事实的记录(`kw_fact` 的数据源,§10.2)。 */
export type FactRecord = {
  page: string;
  anchor: string;
  entity: { type: string; key: string };
  attribute: string;
  scope: string;
  outcome: Fact['outcome'];
  rows: Array<{
    row_id: string;
    status: string;
    reason: string;
    value: string;
    evidence: Array<Record<string, unknown>>;
  }>;
};
export type FactsJson = { release_id: string; facts: Record<FactId, FactRecord> };
