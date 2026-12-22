/**
 * Worker 鉴权(§20.10 第 2–3 步、§20.13 第 7 条、I9「Worker 核两桶且内容一致」)。纯判定,零 IO:
 * 读取由 `WorkerRecords`(只读口)在组装处给出。
 *
 * 失败时的行为(调用方 `index.ts` 照此映射应答,本文件只给判定):
 *  - 头缺失 / 畸形 / 重复、无匹配记录、已撤销、已过期、错项目、错 scope、类别不合法、令牌类别 ≠ owner 类别 -> `deny`(401,字节完全相同);
 *  - `tokens` 不可解析或形状不符 -> 抛 `TokensInvalid`(503);
 *  - 命名空间:有撤销记录、owner 缺失 / 不符 / 两桶不一致 / 桶名与部署配置不符、未 ready、owner 类别 ≠ 部署类别 -> `refused`(固定应答)。
 */
import { checkInit } from '../src/remote/resolve.js';
import type { CorpusClass } from '../src/remote/resolve.js';
import { sha256Hex, utf8 } from '../src/util/hash.js';
import { RECORD_ID_RE } from './log.js';

/** 唯一读取的请求头名(小写)。 */
export const AUTH_HEADER = 'authorization';
/** 恰一个 `Bearer` 值,值为 64 位小写十六进制(§20.11:32 字节随机值或使用者自备的同形值)。 */
const BEARER_RE = /^Bearer ([0-9a-f]{64})$/;
/** §20.6:授权记录超过 100 条即拒(Worker 读取时独立执行)。 */
export const MAX_TOKEN_RECORDS = 100;
/** D4:令牌有效期至多 90 天(真语料另取审批到期的较早者,由登记方写进 `expires_at`)。 */
export const TOKEN_TTL_MAX_MS = 90 * 24 * 60 * 60 * 1000;

const SHA_RE = /^[0-9a-f]{64}$/;
const WORD_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export type TokenRecord = {
  readonly token_id: string;
  readonly sha256: string;
  readonly project: string;
  readonly scope: string;
  readonly corpus_class: string;
  readonly created_at: number;
  readonly expires_at: number;
  readonly revoked_at: number | null;
};

/** `tokens` 不可解析或形状不符(503)。不带任何内容。 */
export class TokensInvalid extends Error {
  constructor() {
    super('tokens_invalid');
    this.name = 'TokensInvalid';
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** 规范 ISO 时间(`toISOString` 的形态)-> 毫秒;其余形态不认。 */
function isoMs(v: unknown): number {
  if (typeof v !== 'string') throw new TokensInvalid();
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== v) throw new TokensInvalid();
  return ms;
}

const REQUIRED = [
  'corpus_class',
  'created_at',
  'expires_at',
  'project',
  'scope',
  'sha256',
  'token_id',
] as const;

/**
 * 授权桶 `tokens` 记录 `{v:1, tokens:[…]}` -> 校验过的记录表。键集封闭;`token_id` 与 `sha256` 各自不重复;
 * 条数 ≤ 100。`project` / `scope` / `corpus_class` 只核形状,取值由 `authenticate` 判(错值是 401,不是 503)。
 */
export function parseTokensDoc(bytes: Uint8Array): readonly TokenRecord[] {
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new TokensInvalid();
  }
  if (!isObj(j) || Object.keys(j).sort().join(',') !== 'tokens,v' || j['v'] !== 1)
    throw new TokensInvalid();
  const list = j['tokens'];
  if (!Array.isArray(list)) throw new TokensInvalid();
  // MUTATION-ANCHOR: M-WK-TOKENS-CAP
  if (list.length > MAX_TOKEN_RECORDS) throw new TokensInvalid();
  const ids = new Set<string>();
  const sums = new Set<string>();
  const out: TokenRecord[] = [];
  for (const r of list as unknown[]) {
    if (!isObj(r)) throw new TokensInvalid();
    const keys = Object.keys(r).filter((k) => k !== 'revoked_at');
    if (keys.sort().join(',') !== REQUIRED.join(',')) throw new TokensInvalid();
    const id = r['token_id'];
    const sum = r['sha256'];
    if (typeof id !== 'string' || !RECORD_ID_RE.test(id) || ids.has(id)) throw new TokensInvalid();
    if (typeof sum !== 'string' || !SHA_RE.test(sum) || sums.has(sum)) throw new TokensInvalid();
    for (const k of ['project', 'scope', 'corpus_class'] as const) {
      const v = r[k];
      if (typeof v !== 'string' || !WORD_RE.test(v)) throw new TokensInvalid();
    }
    ids.add(id);
    sums.add(sum);
    out.push(
      Object.freeze({
        token_id: id,
        sha256: sum,
        project: r['project'] as string,
        scope: r['scope'] as string,
        corpus_class: r['corpus_class'] as string,
        created_at: isoMs(r['created_at']),
        expires_at: isoMs(r['expires_at']),
        revoked_at: Object.hasOwn(r, 'revoked_at') ? isoMs(r['revoked_at']) : null,
      }),
    );
  }
  return Object.freeze(out);
}

/**
 * 取 `Authorization` 头里的令牌:恰一个 `Bearer <64 位小写十六进制>`。缺失、别的方案、多值(同名头被合并成
 * 逗号分隔)、多余空白 -> null。只看这一个头。
 */
export function parseBearer(value: string | null): string | null {
  if (value === null) return null;
  return BEARER_RE.exec(value)?.[1] ?? null;
}

/** 令牌摘要:令牌串的 UTF-8 字节的 sha256(登记方与 Worker 同一口径)。 */
export const tokenDigest = (token: string): string => sha256Hex(utf8(token));

/** 定长比较(两边都是 64 位十六进制;逐字符异或,不提前返回)。 */
function sameDigest(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export type AuthVerdict =
  | { readonly ok: true; readonly recordId: string; readonly corpusClass: CorpusClass }
  | { readonly ok: false };

const DENY: AuthVerdict = Object.freeze({ ok: false });

/**
 * 基础鉴权(§20.10 第 2–3 步;§20.13 第 7 条前一段):只凭令牌记录。摘要与**每一条**记录定长比较(不提前退出),
 * 命中后逐项核:项目、`scope:'read'`、未撤销、未过期、有效期不超过 90 天、类别合法。任一不符 -> `deny`。
 */
export function authenticate(
  token: string,
  records: readonly TokenRecord[],
  want: { project: string; nowMs: number },
): AuthVerdict {
  const digest = tokenDigest(token);
  let hit: TokenRecord | null = null;
  for (const r of records) if (sameDigest(r.sha256, digest)) hit = r;
  if (hit === null) return DENY;
  // MUTATION-ANCHOR: M-WK-PROJECT-SCOPE
  if (hit.project !== want.project) return DENY;
  // MUTATION-ANCHOR: M-WK-SCOPE-READ
  if (hit.scope !== 'read') return DENY;
  // MUTATION-ANCHOR: M-WK-REVOKED
  if (hit.revoked_at !== null) return DENY;
  // MUTATION-ANCHOR: M-WK-EXPIRY
  if (!(want.nowMs < hit.expires_at)) return DENY;
  // MUTATION-ANCHOR: M-WK-TTL-CAP
  if (!(hit.expires_at - hit.created_at <= TOKEN_TTL_MAX_MS)) return DENY;
  const cls = hit.corpus_class;
  // MUTATION-ANCHOR: M-WK-CLASS-VALID
  if (cls !== 'fixture' && cls !== 'real') return DENY;
  return Object.freeze({ ok: true, recordId: hit.token_id, corpusClass: cls });
}

/** 鉴权通过后、读请求体之前读的命名空间记录(§20.13 第 7 条;I9)。 */
export type NamespaceRecords = {
  readonly versionOwner: Uint8Array | null;
  readonly authOwner: Uint8Array | null;
  readonly ready: boolean;
  /** 版本桶的撤销记录 `revoked` 是否存在(§20.13 第 8 条)。 */
  readonly revoked: boolean;
};

export type WorkerScope = {
  readonly project: string;
  readonly corpusClass: CorpusClass;
  readonly bucket: string;
  readonly authBucket: string;
};

const equalBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * 命名空间核对。次序:撤销记录(先于 I9 的 ready 与完整性判定)-> 版本桶 owner 形状 / 项目 / 类别 = 部署类别 / ready
 * (公共 `checkInit`)-> 授权桶 owner 与版本桶 owner 字节相同 -> owner 里的桶名与部署配置相同。
 * 任一不符 -> `refused`;通过返回 owner 的类别(随后与令牌类别比)。
 */
export function checkNamespace(
  r: NamespaceRecords,
  scope: WorkerScope,
): { readonly ownerClass: CorpusClass } | 'refused' {
  // MUTATION-ANCHOR: M-WK-REVOKED-NAMESPACE
  if (r.revoked) return 'refused';
  try {
    checkInit(
      { owner: r.versionOwner, ready: r.ready, nonEmpty: true },
      { project: scope.project, corpusClass: scope.corpusClass, backend: 'cloudflare' },
    );
  } catch {
    return 'refused';
  }
  const owner = r.versionOwner as Uint8Array;
  // MUTATION-ANCHOR: M-WK-OWNER-BOTH
  if (r.authOwner === null || !equalBytes(owner, r.authOwner)) return 'refused';
  const o = JSON.parse(new TextDecoder().decode(owner)) as Record<string, unknown>;
  // MUTATION-ANCHOR: M-WK-OWNER-BUCKETS
  if (o['bucket'] !== scope.bucket || o['auth_bucket'] !== scope.authBucket) return 'refused';
  return Object.freeze({ ownerClass: scope.corpusClass });
}
