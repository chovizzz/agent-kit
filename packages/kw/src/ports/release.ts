/**
 * 版本与指针的数据类型:发布端口(`ports/remote.ts`)的入参与返回值。端口层不反向依赖 publish / render(§14.2),
 * 所以声明在这里;`publish/types.ts` 与 `render/types.ts` 转口,原有引用处不变。只含类型。
 */
import type { FactId } from './types.js';

/** `kw_contract` 的取值(常量与读写口径在 `util/versions.ts`)。 */
export type ContractVersion = 1 | 2 | 3;

/** `S/current` 的内容(§11.1,规范 JSON)。 */
export type Pointer = {
  v: 1;
  release_id: string;
  generation: number;
  revision: number;
  release_sha256: string;
  commit_seq: number;
};

/** 提交序键(§11.2):字典序 (generation, revision),唯一排序依据。 */
export type Key = { generation: number; revision: number };

declare const verifiedBrand: unique symbol;
/** VERIFIED 通过的证明(只有 `publish/verify.ts: verifyPrefix` 能签发;§11.4:next 指向的版本必须已通过 VERIFIED)。 */
export type VerifiedRelease = {
  readonly [verifiedBrand]: true;
  readonly release_id: string;
  readonly release_sha256: string;
};

export type Anchor = {
  release_id: string;
  generation: number;
  revision: number;
  release_sha256: string;
};

export type ReleaseFileEntry = { path: string; sha256: string; bytes: number };

export type ReleaseJson = {
  kw_contract: ContractVersion;
  release_id: string;
  snapshot_id: string;
  generation: number;
  revision: number;
  snapshot_created_at: string;
  merger_version: string;
  renderer_version: string;
  files: ReleaseFileEntry[];
  counts: {
    facts: number;
    current: number;
    conflict: number;
    unconfirmed: number;
    superseded: number;
  };
  release_sha256: string;
};

export type RenderedRelease = {
  /** 全部文件(含 RELEASE.json),按 path 排序。 */
  files: Array<{ path: string; bytes: Uint8Array }>;
  release: ReleaseJson;
  notes: { curator_unknown_id: number; evidence_folded: number };
  /** fact_id -> 所在分页与锚点(与 facts.json 一致)。 */
  factPages: Map<FactId, { page: string; anchor: string }>;
};
