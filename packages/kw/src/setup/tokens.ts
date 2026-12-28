/**
 * 授权桶 `tokens` 记录的纯判定(CONTRACT §20.11 查询令牌、§20.15 第 1 条形状;KW6 6b3-4)。零 IO:读写由
 * `setup/cloudflare.ts` 经条件写原语做,本文件只给「现有记录 -> 判定 / 下一份记录」。
 *
 * 不变量(失败时的行为):
 *  - 形状与 Worker 的 `parseTokensDoc` 同一口径:`{v:1, tokens:[…]}`,记录键集封闭,`token_id` 与 `sha256` 各自不重复,
 *    至多 100 条,时间是 `toISOString` 的形态。任一不合 -> `TokensShapeError`(调用方按冲突处理,零写)。
 *  - **不复活**(M-SETUP-NO-RESURRECT):摘要已在记录里(不论已撤销、已过期或不属本项目)就永不再登记;登记只在末尾
 *    追加一条新记录,已有记录逐字段不变。撤销只给目标记录补 `revoked_at`,已撤销的不改。没有任何一步删除记录或去掉
 *    `revoked_at`;每次写都由现读的整份记录推出并以条件写落盘,故并发的撤销不会被登记覆盖。
 *  - 有效期:`expires_at` = 登记时刻加 90 天,真语料类别另取审批到期的较早者(§20.13 第 7 条);到期判定与 Worker
 *    相同(`now < expires_at` 才算有效)。
 *  - 记录满 100 条 -> 拒绝登记(`tokens_full`),不挤掉旧记录。
 */
import { canonicalJson, sha256Hex, utf8 } from '../util/hash.js';

export const TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_TOKEN_RECORDS = 100;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const WORD_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const KEYS = 'corpus_class,created_at,expires_at,project,scope,sha256,token_id';

/** 一条记录(时间保留原字符串,重写时逐字节不变)。 */
export type TokenRow = {
  readonly token_id: string;
  readonly sha256: string;
  readonly project: string;
  readonly scope: string;
  readonly corpus_class: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly revoked_at?: string;
};

export class TokensShapeError extends Error {
  constructor() {
    super('tokens_shape');
    this.name = 'TokensShapeError';
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function iso(v: unknown): string {
  if (typeof v !== 'string') throw new TokensShapeError();
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== v) throw new TokensShapeError();
  return v;
}

/** `tokens` 的字节 -> 记录表;形状不合 -> `TokensShapeError`。 */
export function parseTokenRows(bytes: Uint8Array): readonly TokenRow[] {
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new TokensShapeError();
  }
  if (!isObj(j) || Object.keys(j).sort().join(',') !== 'tokens,v' || j['v'] !== 1)
    throw new TokensShapeError();
  const list = j['tokens'];
  if (!Array.isArray(list) || list.length > MAX_TOKEN_RECORDS) throw new TokensShapeError();
  const ids = new Set<string>();
  const sums = new Set<string>();
  const out: TokenRow[] = [];
  for (const r of list as unknown[]) {
    if (!isObj(r)) throw new TokensShapeError();
    if (
      Object.keys(r)
        .filter((k) => k !== 'revoked_at')
        .sort()
        .join(',') !== KEYS
    )
      throw new TokensShapeError();
    const id = r['token_id'];
    const sum = r['sha256'];
    if (typeof id !== 'string' || !ID_RE.test(id) || ids.has(id)) throw new TokensShapeError();
    if (typeof sum !== 'string' || !SHA_RE.test(sum) || sums.has(sum)) throw new TokensShapeError();
    for (const k of ['project', 'scope', 'corpus_class'] as const) {
      const v = r[k];
      if (typeof v !== 'string' || !WORD_RE.test(v)) throw new TokensShapeError();
    }
    ids.add(id);
    sums.add(sum);
    const row: TokenRow = {
      token_id: id,
      sha256: sum,
      project: r['project'] as string,
      scope: r['scope'] as string,
      corpus_class: r['corpus_class'] as string,
      created_at: iso(r['created_at']),
      expires_at: iso(r['expires_at']),
      ...(Object.hasOwn(r, 'revoked_at') ? { revoked_at: iso(r['revoked_at']) } : {}),
    };
    out.push(Object.freeze(row));
  }
  return Object.freeze(out);
}

/** 记录表 -> 规范 JSON 字节。 */
export function tokenRowsBytes(rows: readonly TokenRow[]): Uint8Array {
  return utf8(canonicalJson({ v: 1, tokens: rows.map((r) => ({ ...r })) }));
}

/** 令牌摘要:令牌串 UTF-8 字节的 sha256(与 Worker 的 `tokenDigest` 同一口径)。 */
export const queryTokenDigest = (value: string): string => sha256Hex(utf8(value));

/** 记录标识:由摘要确定性推出,崩溃后重跑补登记得到同一个标识。不可由标识反推令牌。 */
export const recordIdOf = (digest: string): string =>
  `tk-${sha256Hex(utf8(`kw-token-id:${digest}`)).slice(0, 20)}`;

export type TokenScope = { readonly project: string; readonly corpusClass: 'fixture' | 'real' };

/** 某个摘要在记录里的处境。 */
export type Standing = 'unregistered' | 'live' | 'revoked' | 'expired' | 'foreign';

export function standingOf(
  rows: readonly TokenRow[],
  digest: string,
  scope: TokenScope,
  nowMs: number,
): Standing {
  const r = rows.find((x) => x.sha256 === digest);
  if (r === undefined) return 'unregistered';
  if (r.revoked_at !== undefined) return 'revoked';
  const exp = Date.parse(r.expires_at);
  if (!(nowMs < exp)) return 'expired';
  const created = Date.parse(r.created_at);
  if (
    r.project !== scope.project ||
    r.corpus_class !== scope.corpusClass ||
    r.scope !== 'read' ||
    // MUTATION-ANCHOR: M-SETUP-TOKEN-TTL-ORDER
    !(exp > created && exp - created <= TOKEN_TTL_MS)
  )
    return 'foreign';
  return 'live';
}

export type RegisterPlan =
  | { readonly kind: 'already'; readonly recordId: string }
  | { readonly kind: 'refuse'; readonly reason: string }
  | { readonly kind: 'write'; readonly rows: readonly TokenRow[]; readonly recordId: string };

/**
 * 登记一个摘要。已在记录里:有效 -> `already`;已撤销 / 已过期 / 不属本项目 -> `refuse`(永不再登记)。
 * 不在:满 100 条或标识撞车 -> `refuse`;否则在末尾追加一条,其余记录原样。
 * `expiresMs` 由调用方给(缺省 90 天;真语料另取审批到期的较早者),须晚于 `nowMs` 且不超过 90 天。
 */
export function planRegister(
  rows: readonly TokenRow[],
  digest: string,
  scope: TokenScope,
  nowMs: number,
  expiresMs: number,
): RegisterPlan {
  const standing = standingOf(rows, digest, scope, nowMs);
  // MUTATION-ANCHOR: M-SETUP-NO-RESURRECT
  if (standing !== 'unregistered')
    return standing === 'live'
      ? { kind: 'already', recordId: (rows.find((r) => r.sha256 === digest) as TokenRow).token_id }
      : { kind: 'refuse', reason: `token_${standing}` };
  // MUTATION-ANCHOR: M-SETUP-TOKENS-CAP
  if (rows.length >= MAX_TOKEN_RECORDS) return { kind: 'refuse', reason: 'tokens_full' };
  if (!(expiresMs > nowMs) || expiresMs - nowMs > TOKEN_TTL_MS)
    return { kind: 'refuse', reason: 'token_ttl' };
  const rid = recordIdOf(digest);
  if (rows.some((r) => r.token_id === rid)) return { kind: 'refuse', reason: 'token_id_taken' };
  const row: TokenRow = {
    token_id: rid,
    sha256: digest,
    project: scope.project,
    scope: 'read',
    corpus_class: scope.corpusClass,
    created_at: new Date(nowMs).toISOString(),
    expires_at: new Date(expiresMs).toISOString(),
  };
  return { kind: 'write', rows: Object.freeze([...rows, Object.freeze(row)]), recordId: rid };
}

export type RevokePlan =
  | { readonly kind: 'already' }
  | { readonly kind: 'refuse'; readonly reason: 'token_unknown' }
  | { readonly kind: 'write'; readonly rows: readonly TokenRow[] };

/** 撤销一条记录:不删,只补 `revoked_at`;已撤销 -> `already`(成功空操作);没有该标识 -> `refuse`。 */
export function planRevoke(rows: readonly TokenRow[], id: string, nowMs: number): RevokePlan {
  const i = rows.findIndex((r) => r.token_id === id);
  if (i < 0) return { kind: 'refuse', reason: 'token_unknown' };
  const r = rows[i] as TokenRow;
  // MUTATION-ANCHOR: M-SETUP-REVOKE-IDEMPOTENT
  if (r.revoked_at !== undefined) return { kind: 'already' };
  const next = rows.map((x, j) =>
    j === i ? Object.freeze({ ...x, revoked_at: new Date(nowMs).toISOString() }) : x,
  );
  return { kind: 'write', rows: Object.freeze(next) };
}
