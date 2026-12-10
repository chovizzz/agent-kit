/**
 * 权威副本端口的真实适配器:私有仓库 `lifecycle/<id>.json`(R21-3.8)。读 = `readPersonalFiles`,写 = W2 的 `commitPersonal`。
 * 本文件不直接碰 git(git 出口只在 W2 的三个授权文件里)。
 *
 * 任何 `lifecycle/*.json` 解析失败 / schema 不过 / 文件名与记录 id 不一致 → 整个读取按 `invalid` 处理(`candidate_invalid`,安全阻断):
 * 不跳过坏记录继续,因为名额(R21-6.8)与聚类退火(G7)的判定依赖「全部记录」,少读一条就可能放过两个并行评估。
 */
import { PersonalLifecycleRecordSchema } from '../../contracts/rsi-personal.js';
import type { PersonalLifecycleRecord } from '../../contracts/rsi-personal.js';
import {
  commitPersonal,
  readPersonalFiles,
  readPersonalFilesPure,
  type PersonalLocks,
  type PersonalRepoDeps,
  type ReadFilesResult,
} from './commit.js';
import type { AuthoritativeStore, RecordRead, RepoRead } from './candidate-ports.js';

/** 把 `lifecycle/*.json` 文件全集解析成按 id 排序的记录;任一文件不合规 → `invalid`(整体,不跳过) */
function parseRecords(
  r: Extract<ReadFilesResult, { status: 'ok' }>,
): RepoRead<PersonalLifecycleRecord[]> {
  const records: PersonalLifecycleRecord[] = [];
  for (const f of r.files) {
    const m = /^lifecycle\/([^/]+)\.json$/.exec(f.path);
    if (m === null) return { kind: 'invalid', why: 'candidate_invalid' };
    let raw: unknown;
    try {
      raw = JSON.parse(f.content);
    } catch {
      return { kind: 'invalid', why: 'candidate_invalid' };
    }
    const p = PersonalLifecycleRecordSchema.safeParse(raw);
    if (!p.success || p.data.id !== m[1]) return { kind: 'invalid', why: 'candidate_invalid' };
    records.push(p.data);
  }
  records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { kind: 'ok', head: r.head, value: records };
}

/**
 * **纯读**读口(W0-40 第 17 条):闸 / 增影响读口与 bootstrap 续做判定的事实源。零写(经 `readPersonalFilesPure`:不建目录、不收紧 `.git`、不恢复 journal、不写 `head.json`);
 * 合法 bootstrap journal 在场 → `bootstrap_pending`(不折叠成 invalid)。没有 `commit`:类型上就没有写出口。
 */
export type PureRepoRead =
  RepoRead<PersonalLifecycleRecord[]> | { kind: 'bootstrap_pending'; phase: string };

export interface PureRecordsReader {
  readAll(): Promise<PureRepoRead>;
  /** 单条:`bootstrap_pending` 对单条读取不可见(按 `invalid{bootstrap_pending}` 报,与 `RecordRead` 同形) */
  read(id: string): Promise<RecordRead>;
}

export function personalRepoPureReader(
  deps: PersonalRepoDeps,
  locks: PersonalLocks,
): PureRecordsReader {
  async function readAll(): Promise<PureRepoRead> {
    const r = await readPersonalFilesPure(deps, locks, ['lifecycle']);
    if (r.status === 'bootstrap_pending') return { kind: 'bootstrap_pending', phase: r.phase };
    if (r.status === 'absent') return { kind: 'absent' };
    if (r.status === 'deferred') return { kind: 'deferred', reason: r.reason, why: r.why };
    if (r.status === 'invalid') return { kind: 'invalid', why: r.why };
    return parseRecords(r);
  }
  return {
    readAll,
    async read(id): Promise<RecordRead> {
      const all = await readAll();
      if (all.kind === 'bootstrap_pending') return { kind: 'invalid', why: 'bootstrap_pending' };
      if (all.kind !== 'ok') return all;
      const rec = all.value.find((x) => x.id === id);
      return rec === undefined
        ? { kind: 'missing', head: all.head }
        : { kind: 'ok', head: all.head, record: rec };
    },
  };
}

export function personalRepoStore(
  deps: PersonalRepoDeps,
  locks: PersonalLocks,
): AuthoritativeStore {
  async function readAll(): Promise<RepoRead<PersonalLifecycleRecord[]>> {
    const r = await readPersonalFiles(deps, locks, ['lifecycle']);
    if (r.status === 'absent') return { kind: 'absent' };
    if (r.status === 'deferred') return { kind: 'deferred', reason: r.reason, why: r.why };
    if (r.status === 'invalid') return { kind: 'invalid', why: r.why };
    return parseRecords(r);
  }
  return {
    readAll,
    async read(id): Promise<RecordRead> {
      const all = await readAll();
      if (all.kind !== 'ok') return all;
      const rec = all.value.find((x) => x.id === id);
      return rec === undefined
        ? { kind: 'missing', head: all.head }
        : { kind: 'ok', head: all.head, record: rec };
    },
    commit: (spec) => commitPersonal(deps, locks, spec),
  };
}
