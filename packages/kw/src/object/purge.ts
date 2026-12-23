/**
 * 对象存储后端的 `PurgePort`(§20.13 第 8 条,6r2):管理凭证下的版本桶与授权桶清除原语。工具无法核实发布者与只读
 * 成员的平台凭证已撤销,停写方式为 `declared`(须 `--writers-stopped` 自报)。只许 `cli/remote-purge.ts` 导入(依赖闸)。
 * 生产的 S3 删除实现随真账号块(6b3)提供;本块只有端口与内存原语上的验证。
 */
import { KwError } from '../ports/errors.js';
import type { PurgePort, PurgeRecords } from '../remote/purge.js';
import { canonicalJson, utf8 } from '../util/hash.js';
import { AUTH_KEYS, KEYS } from './port.js';
import type { ObjectAuthPurgeStore, ObjectPurgeStore } from './port.js';

/** 条件替换 `tokens` 的重读次数上限(与分配记录同口径)。 */
const TOKENS_CAS_TRIES = 5;

const KEEP_VERSIONS: ReadonlySet<string> = new Set([KEYS.owner, KEYS.revoked]);
const KEEP_AUTH: ReadonlySet<string> = new Set([AUTH_KEYS.owner, AUTH_KEYS.tokens]);

const tokensBad = (): KwError => new KwError('E_STORE_CORRUPT', { reason: 'tokens_shape' });

/**
 * `tokens` 文档的最小解析:`{v:1, tokens:[对象…]}`。清除只需给每条记录加 `revoked_at`,其余键原样保留
 * (完整形状由 Worker 与登记方核);外壳不合 -> `E_STORE_CORRUPT{tokens_shape}`(不能声称已撤销)。
 */
function parseTokens(bytes: Uint8Array): Array<Record<string, unknown>> {
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw tokensBad();
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw tokensBad();
  const o = j as Record<string, unknown>;
  if (Object.keys(o).sort().join(',') !== 'tokens,v' || o['v'] !== 1) throw tokensBad();
  const list = o['tokens'];
  if (!Array.isArray(list)) throw tokensBad();
  for (const r of list as unknown[])
    if (typeof r !== 'object' || r === null || Array.isArray(r)) throw tokensBad();
  return list as Array<Record<string, unknown>>;
}

const live = (rs: ReadonlyArray<Record<string, unknown>>): number =>
  rs.filter((r) => !Object.hasOwn(r, 'revoked_at')).length;

export function createObjectPurgePort(d: {
  versions: ObjectPurgeStore;
  auth: ObjectAuthPurgeStore;
}): PurgePort {
  const { versions, auth } = d;
  return {
    writerStop: 'declared',

    async readRecords(): Promise<PurgeRecords> {
      return {
        owner: (await versions.get(KEYS.owner))?.bytes ?? null,
        revoked: (await versions.get(KEYS.revoked))?.bytes ?? null,
        authOwner: (await auth.get(AUTH_KEYS.owner))?.bytes ?? null,
      };
    },

    async revokeTokens(at) {
      for (let i = 0; i < TOKENS_CAS_TRIES; i++) {
        const cur = await auth.get(AUTH_KEYS.tokens);
        if (cur === null) return 0;
        const rs = parseTokens(cur.bytes);
        const n = live(rs);
        if (n === 0) return 0;
        // MUTATION-ANCHOR: M-RC-PURGE-TOKENS
        const next = rs.map((r) => (Object.hasOwn(r, 'revoked_at') ? r : { ...r, revoked_at: at }));
        const w = await auth.replaceIfMatch(
          AUTH_KEYS.tokens,
          cur.etag,
          utf8(canonicalJson({ v: 1, tokens: next })),
        );
        if (w.fact === 'applied') return n;
        // 条件失败或不确定:重读再判(已全部撤销即完成)
      }
      throw new KwError('E_CAS_EXHAUSTED', { reason: 'tokens' });
    },

    async createRevoked(bytes) {
      const w = await versions.createIfAbsent(KEYS.revoked, bytes);
      if (w.fact === 'applied') return 'created';
      if (w.fact === 'precondition_failed') return 'present';
      if ((await versions.get(KEYS.revoked)) === null)
        throw new KwError('E_BACKEND_IO', { reason: 'write_unconfirmed' });
      return 'present';
    },

    async deleteResidue() {
      // 删除只在撤销记录在时(公共编排已核;端口自己再核一次,直接调用端口同样不删)
      // MUTATION-ANCHOR: M-RC-PURGE-ORDER-OBJ
      if ((await versions.get(KEYS.revoked)) === null)
        throw new KwError('E_INTERNAL', { reason: 'purge_order' });
      let n = 0;
      for (const k of await versions.list('')) {
        if (KEEP_VERSIONS.has(k)) continue;
        await versions.remove(k);
        n++;
      }
      for (const k of await auth.list('')) {
        if (KEEP_AUTH.has(k)) continue;
        await auth.remove(k);
        n++;
      }
      return n;
    },

    async countResidue() {
      const residue =
        (await versions.list('')).filter((k) => !KEEP_VERSIONS.has(k)).length +
        (await auth.list('')).filter((k) => !KEEP_AUTH.has(k)).length;
      const t = await auth.get(AUTH_KEYS.tokens);
      return { residue, liveTokens: t === null ? 0 : live(parseTokens(t.bytes)) };
    },
  };
}
