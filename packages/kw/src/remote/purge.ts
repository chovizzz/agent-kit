/**
 * KW6 §20.13 第 8 条撤销清除(6r2)的公共编排:固定次序、超期判定与残留核验,ssh 与对象存储共用这一份。
 * 删除只经 `PurgePort`;本模块与各后端的清除实现只许 `cli/remote-purge.ts` 导入(依赖闸 `test/gates/purge-deps.test.ts`)。
 *
 * 不变量(失败时的行为):
 *  - 目标先过 `owner` 的项目与类别核对(cloudflare 另核两桶 owner 字节相同),不读版本内容;不符即拒,零写。
 *  - 次序固定:① 全部查询令牌写 `revoked_at` → ② 以「不存在」条件写撤销记录 → ③ 停掉写入者 → ④ 删除 → ⑤ 列举核验。
 *    每步幂等,任一步失败即抛,重跑从头按同一次序续做;撤销记录已在时沿用其 `at`(超期从第一次写成起算)。
 *  - 删除之前重读撤销记录,读不到就不删(`E_INTERNAL{purge_order}`)。
 *  - 对象后端停写只能自报:未声明 `--writers-stopped` -> `purge_pending`,不进入删除。
 *  - 核验只认「现列举为零残留且没有未撤销令牌」;有残留 -> `purge_incomplete`,撤销记录写成超过 24 小时 -> `purge_overdue`。
 *  - 不要求 `storage` 审批(§20.13 第 8 条):本模块不读审批,也不接受审批参数。
 */
import { KwError } from '../ports/errors.js';
import type { Clock } from '../ports/fs.js';
import { canonicalJson, utf8 } from '../util/hash.js';
import { checkOwner } from './resolve.js';
import type { InitWant } from './resolve.js';

/** 时限缺省值(§20.13 第 8 条):决定撤销后 1 小时内完成第 1、2 步;撤销记录写成起 24 小时内完成第 5 步。 */
export const PURGE_STOP_MS = 60 * 60 * 1000;
export const PURGE_DELETE_MS = 24 * 60 * 60 * 1000;

/** 清除读取的两条命名空间记录(原始字节;`authOwner` 只有带授权桶的后端给出)。 */
export type PurgeRecords = {
  readonly owner: Uint8Array | null;
  readonly revoked: Uint8Array | null;
  /** 授权桶 `owner`;没有授权桶的后端(ssh)为 `undefined`。 */
  readonly authOwner?: Uint8Array | null;
};

/** 只读的一半:`kw status --remote` 式的现列举核验也只用它。 */
export interface PurgeInspectPort {
  readRecords(): Promise<PurgeRecords>;
  /**
   * 现列举:版本端除 `owner` / `revoked` 之外的对象数(ssh 为目录内容),授权桶除 `owner` / `tokens` 之外的键数,
   * 以及未撤销的令牌记录数。列不全或无权列举 -> 抛(调用方报「查不到」,不得当作零)。
   */
  countResidue(): Promise<{ readonly residue: number; readonly liveTokens: number }>;
}

/**
 * 删除端口(§20.13 第 8 条「删除端口是单独的 `PurgePort`」)。实现:`remote/ssh-purge.ts`(远端助手持存储锁执行)、
 * `object/purge.ts`(版本桶与授权桶的清除原语)。每个方法幂等。
 */
export interface PurgePort extends PurgeInspectPort {
  /**
   * 停写方式:`locked` = 远端助手在同一把锁内先核撤销记录再写(ssh);`declared` = 工具无法核实,须使用者以
   * `--writers-stopped` 自报已撤销发布者与只读成员的平台凭证(对象存储)。
   */
  readonly writerStop: 'locked' | 'declared';
  /** 第 1 步:全部未撤销的查询令牌写 `revoked_at = at`(已撤销的不改)。没有令牌记录的后端返回 0。 */
  revokeTokens(at: string): Promise<number>;
  /** 第 2 步:以「不存在」条件写撤销记录;已存在 -> `present`(不覆盖)。 */
  createRevoked(bytes: Uint8Array): Promise<'created' | 'present'>;
  /** 第 4 步:删除版本端除 `owner` / `revoked` 外的一切(授权桶除 `owner` / `tokens`)。返回删掉的数目。 */
  deleteResidue(): Promise<number>;
}

export type PurgeState = 'purged' | 'purge_pending' | 'purge_incomplete' | 'purge_overdue';

export type PurgeReport = {
  readonly state: PurgeState;
  /** 撤销记录里的时间(重跑沿用第一次写成的值)。 */
  readonly revoked_at: string;
  readonly tokens_revoked: number;
  readonly deleted: number;
  readonly residue: number;
  readonly live_tokens: number;
  /** `locked` / `declared`(自报)/ `undeclared`(未声明,未删除)。 */
  readonly writers: 'locked' | 'declared' | 'undeclared';
};

export type PurgeDeps = {
  readonly port: PurgePort;
  readonly want: InitWant;
  readonly clock: Clock;
  /** `--writers-stopped`(对象存储自报;ssh 不需要,给了也只记录)。 */
  readonly writersStopped: boolean;
};

const corrupt = (reason: string): KwError => new KwError('E_STORE_CORRUPT', { reason });

const equalBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** 目标核对:owner 的项目、类别(与 cloudflare 的桶名);有授权桶时两桶 owner 字节须相同。 */
function checkTarget(rec: PurgeRecords, want: InitWant): void {
  // MUTATION-ANCHOR: M-RC-PURGE-OWNER
  checkOwner(rec.owner, false, want);
  if (
    rec.authOwner !== undefined &&
    (rec.authOwner === null || !equalBytes(rec.authOwner, rec.owner as Uint8Array))
  )
    throw corrupt('not_owned');
}

/** 撤销记录 -> `at`;形状不符或项目不符 -> `E_STORE_CORRUPT{revoked_shape}`。 */
export function revokedAtOf(bytes: Uint8Array, project: string): string {
  let o: unknown;
  try {
    o = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw corrupt('revoked_shape');
  }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) throw corrupt('revoked_shape');
  const r = o as Record<string, unknown>;
  const at = r['at'];
  if (
    Object.keys(r).sort().join(',') !== 'at,project,v' ||
    r['v'] !== 1 ||
    r['project'] !== project ||
    typeof at !== 'string' ||
    !Number.isFinite(Date.parse(at)) ||
    new Date(Date.parse(at)).toISOString() !== at
  )
    throw corrupt('revoked_shape');
  return at;
}

/** 核验结论(第 5 步与现列举共用):零残留且零未撤销令牌才算清净;否则按撤销记录的年龄分未完成 / 超期。 */
export function purgeVerdict(
  counts: { residue: number; liveTokens: number },
  revokedAt: string,
  now: Date,
): 'purged' | 'purge_incomplete' | 'purge_overdue' {
  // MUTATION-ANCHOR: M-RC-PURGE-VERIFY
  if (counts.residue === 0 && counts.liveTokens === 0) return 'purged';
  // MUTATION-ANCHOR: M-RC-PURGE-OVERDUE
  if (now.getTime() - Date.parse(revokedAt) > PURGE_DELETE_MS) return 'purge_overdue';
  return 'purge_incomplete';
}

/**
 * `kw remote-purge` 的业务实现。返回报告;任一步的端口错误原样抛出(此时没有报告,调用方按错误码退出,重跑续做)。
 */
export async function runPurge(d: PurgeDeps): Promise<PurgeReport> {
  const { port, want } = d;
  const first = await port.readRecords();
  checkTarget(first, want);
  const nowIso = d.clock.now().toISOString();

  // ① 令牌(先于撤销记录:Worker 先以 401 停服务)
  const tokensRevoked = await port.revokeTokens(nowIso);

  // ② 撤销记录:已在则不覆盖,沿用其 at
  await port.createRevoked(utf8(canonicalJson({ v: 1, project: want.project, at: nowIso })));
  const after = await port.readRecords();
  checkTarget(after, want);
  // 删除只在撤销记录读回之后:读不到就停,不删
  // MUTATION-ANCHOR: M-RC-PURGE-ORDER
  if (after.revoked === null) throw new KwError('E_INTERNAL', { reason: 'purge_order' });
  const revokedAt = revokedAtOf(after.revoked, want.project);

  // ③ 停写:ssh 由远端助手的锁内核对保证;对象存储只能自报
  const writers: PurgeReport['writers'] =
    port.writerStop === 'locked' ? 'locked' : d.writersStopped ? 'declared' : 'undeclared';
  const base = { revoked_at: revokedAt, tokens_revoked: tokensRevoked, writers };
  // MUTATION-ANCHOR: M-RC-PURGE-PENDING
  if (writers === 'undeclared') {
    const c = await port.countResidue();
    return Object.freeze({
      ...base,
      state: 'purge_pending',
      deleted: 0,
      residue: c.residue,
      live_tokens: c.liveTokens,
    });
  }

  // ④ 删除;⑤ 重新列举核验
  const deleted = await port.deleteResidue();
  const c = await port.countResidue();
  return Object.freeze({
    ...base,
    state: purgeVerdict(c, revokedAt, d.clock.now()),
    deleted,
    residue: c.residue,
    live_tokens: c.liveTokens,
  });
}

export type PurgeInspection =
  | { readonly state: 'not_revoked' }
  | { readonly state: 'unreachable' }
  | {
      readonly state: 'purged' | 'purge_incomplete' | 'purge_overdue';
      readonly revoked_at: string;
      readonly residue: number;
      readonly live_tokens: number;
    };

/**
 * 远端命名空间的现列举(§20.13 第 8 条「`kw status --remote` 每次现列举,不缓存已清净」)。不写任何东西。
 * 次序(§20.18):归属(`checkTarget`,与 `runPurge` 同口径,不符即抛)→ 撤销记录 → 计数。
 * 连不上、无权列举、记录读不到 -> `unreachable`(不得报无残留);归属相符且没有撤销记录 -> `not_revoked`。
 */
export async function inspectPurge(
  port: PurgeInspectPort,
  want: InitWant,
  clock: Clock,
): Promise<PurgeInspection> {
  // MUTATION-ANCHOR: M-RC-PURGE-UNREACHABLE
  const unreachable = Object.freeze({ state: 'unreachable' } as const);
  let rec: PurgeRecords;
  try {
    rec = await port.readRecords();
  } catch {
    return unreachable;
  }
  // MUTATION-ANCHOR: M-ST-REMOTE-OWNER
  checkTarget(rec, want);
  if (rec.revoked === null) return Object.freeze({ state: 'not_revoked' });
  const at = revokedAtOf(rec.revoked, want.project);
  let counts: { residue: number; liveTokens: number };
  try {
    counts = await port.countResidue();
  } catch {
    return unreachable;
  }
  return Object.freeze({
    state: purgeVerdict(counts, at, clock.now()),
    revoked_at: at,
    residue: counts.residue,
    live_tokens: counts.liveTokens,
  });
}
