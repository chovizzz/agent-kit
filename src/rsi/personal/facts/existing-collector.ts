/**
 * `GateContextReader.existing` 的只读收集器(D3d Seg C;W0-40 第 9 条;R21-1.2 / G2 / G4):把已有内容枚举成闸的「比对集合」。**不含 `presets`**(由 `PresetSource` 单独给)。
 *  - `atoms` = kit 仓库的合并后原子(框架 / org / 个人层既有原子;逐个 `{id,title,layer,do,why,status,signature}`);
 *  - `stableCandidates` = 全部 `stable` 候选的比对形(来源:私有仓库 HEAD 的原子文件 + 权威记录);
 *  - `frameworkIds` = 框架方法技能 id ∪ 预置技能 id ∪ `rules/org/**` 原子 id(R21-1.2);
 *  - `safetyAtomIds` = `strength = must` 的既有原子 id;
 *  - `projectNames` = 项目索引里各根路径的目录名 ∪ `exclude_names`(去重、排序)。
 * **已知缺口(如实)**:`GateContextReader.existing()` 无参数,收集器不知道「本候选 / 本 run」,所以**不收**暂存区里别的提案(收了会与候选自己的暂存文本 / 私有仓库副本自撞 g4_conflict / g4_near_dup);
 * 同聚类并发由 G7 `clusterBusy` 管,跨 run 的暂存提案互相近重复在 V1 不被闸比对(登记)。
 * 一致性:同 id 重复、字段形状不对 → 抛(不静默取一份);所有来源读失败原样抛,不返回空集合冒充成功。
 */
import type { DedupeTarget } from '../../../reflect/dedupe.js';
import type { ExistingAtomView, GateExisting } from '../gate-types.js';

export interface KitAtomRow {
  id: string;
  title: string;
  layer: string;
  do: string;
  why: string;
  status?: string | undefined;
  signature?: { type: string; pattern: string | undefined } | undefined;
  strength: 'must' | 'should' | string;
  /** 来自 `rules/org/**` */
  org: boolean;
}

export interface ExistingSources {
  kitAtoms(): Promise<readonly KitAtomRow[]>;
  /** 框架方法技能(`agent-kit-rsi` / `agent-kit-capability`)与预置技能的 id */
  frameworkSkillIds(): Promise<readonly string[]>;
  stableCandidates(): Promise<readonly DedupeTarget[]>;
  /** 项目索引里的目录名 */
  indexProjectNames(): Promise<readonly string[]>;
  excludeNames(): readonly string[];
}

export class ExistingCollectError extends Error {
  readonly code = 'RSI_EXISTING_COLLECT';
  constructor(what: string) {
    super(`existing: ${what}`);
  }
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

export function makeExistingCollector(
  s: ExistingSources,
): () => Promise<Omit<GateExisting, 'presets'>> {
  return async () => {
    const rows = await s.kitAtoms();
    const seen = new Set<string>();
    const atoms: ExistingAtomView[] = [];
    const safety = new Set<string>();
    const framework = new Set<string>();
    for (const r of rows) {
      if (!isStr(r.id) || typeof r.title !== 'string' || typeof r.layer !== 'string') {
        throw new ExistingCollectError('atom_shape');
      }
      if (typeof r.do !== 'string' || typeof r.why !== 'string') {
        throw new ExistingCollectError('atom_shape');
      }
      if (seen.has(r.id)) throw new ExistingCollectError('duplicate_atom_id');
      seen.add(r.id);
      atoms.push({
        id: r.id,
        title: r.title,
        layer: r.layer,
        do: r.do,
        why: r.why,
        status: r.status,
        signature: r.signature,
      });
      if (r.strength === 'must') safety.add(r.id);
      if (r.org) framework.add(r.id);
    }
    for (const id of await s.frameworkSkillIds()) {
      if (!isStr(id)) throw new ExistingCollectError('framework_id_shape');
      framework.add(id);
    }
    const stable = [...(await s.stableCandidates())];
    const stableIds = new Set<string>();
    for (const t of stable) {
      if (!isStr(t.id) || typeof t.do !== 'string' || typeof t.why !== 'string') {
        throw new ExistingCollectError('stable_shape');
      }
      // 稳定候选列表内同 id 重复即抛(W0-40 第 13 条③;不要求与 kit 原子 / 框架 id 的并集互斥)
      if (stableIds.has(t.id)) throw new ExistingCollectError('duplicate_stable_id');
      stableIds.add(t.id);
    }
    const names = new Set<string>();
    for (const n of [...(await s.indexProjectNames()), ...s.excludeNames()]) {
      if (typeof n !== 'string') throw new ExistingCollectError('project_name_shape');
      if (n !== '') names.add(n);
    }
    return {
      atoms,
      stableCandidates: stable,
      frameworkIds: framework,
      safetyAtomIds: safety,
      projectNames: [...names].sort(),
    };
  };
}
