/**
 * ssh 后端的 `PurgePort`(§20.13 第 8 条,6r2):经帧协议的四个 `purge_*` 操作,由远端助手持存储锁执行写撤销记录、
 * 删除与列举;写入者在同一把锁内先核撤销记录(`server.ts`),故停写方式为 `locked`。ssh 没有查询令牌,第 1 步为空操作。
 * 只许 `cli/remote-purge.ts` 导入(依赖闸)。
 * 一个实例只起一个会话(§20.19 第 2 条):会话断开后的调用报 `E_BACKEND_IO{closed}`,不重连;重跑由命令从头做。
 * 写撤销记录与删除之前核远端的安全清除能力(§20.19 第 1 条):握手应答的 `purge_cap` 须恰为 `PURGE_CAP`,缺失(6r4 之前的
 * 助手)或不认识 -> `E_BACKEND_PROTO{purge_capability}`,不发该帧(零写)。两个读方法不核,`status --remote` 照常。
 */
import { KwError } from '../ports/errors.js';
import type { PurgePort, PurgeRecords } from './purge.js';
import { Session, asBool, parseJson, portError, sshArgv, sshEnvOf } from './ssh-transport.js';
import type { SshBackendDeps } from './ssh-transport.js';
import { PURGE_CAP } from './protocol.js';
import type { OpName } from './protocol.js';

const shape = (): KwError => new KwError('E_BACKEND_PROTO', { reason: 'response_shape' });

const nat = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw shape();
  return v;
};

export function createSshPurgePort(
  d: Omit<SshBackendDeps, 'onPut'>,
): PurgePort & { close(): void } {
  const argv = sshArgv(d.dest, d.trust);
  const env = sshEnvOf(d.env);
  let cur: Session | null = null;
  /** 本实例是否已起过会话:一个清除端口实例只用一个会话(§20.19 第 2 条)。 */
  let started = false;

  async function session(): Promise<Session> {
    if (cur !== null && cur.alive) return cur;
    // 会话断了不重连:新会话会重新握手、重新绑定目录,本机此前的归属核对与撤销记录读回就不再对应同一个目录
    // MUTATION-ANCHOR: M-RP-SSH-ONE-SESSION
    if (started) throw new KwError('E_BACKEND_IO', { reason: 'closed' });
    started = true;
    const s = new Session({
      spawn: d.spawn,
      file: d.sshFile ?? 'ssh',
      args: argv,
      env,
      after: d.after,
      ...(d.opTimeoutMs === undefined ? {} : { opTimeoutMs: d.opTimeoutMs }),
    });
    try {
      // 目录缺失 = 从未 setup 过,没有可清除的命名空间
      if ((await s.hello(d.dest.dir)) !== 'present') {
        s.close();
        throw new KwError('E_STORE_CORRUPT', { reason: 'not_initialized' });
      }
    } catch (e) {
      s.kill();
      throw portError(e);
    }
    cur = s;
    return s;
  }

  /** `write` = 写或删的操作:发出之前核远端的安全清除能力,不符不发。 */
  async function call(op: OpName, o: { write: boolean; body?: Uint8Array }) {
    const s = await session();
    // MUTATION-ANCHOR: M-RP-SSH-CAP
    if (o.write && s.purgeCap !== PURGE_CAP)
      throw new KwError('E_BACKEND_PROTO', { reason: 'purge_capability' });
    const body = o.body;
    try {
      return await s.request(op, {}, body);
    } catch (e) {
      throw portError(e);
    }
  }

  return {
    writerStop: 'locked',
    async readRecords(): Promise<PurgeRecords> {
      const r = await call('purge_records', { write: false });
      const j = parseJson(r.payload) as Record<string, unknown> | null;
      if (typeof j !== 'object' || j === null || Array.isArray(j)) throw shape();
      const text = (k: 'owner' | 'revoked'): Uint8Array | null => {
        const v = j[k];
        const has = asBool(r.header[k]);
        if (v === null && !has) return null;
        if (typeof v !== 'string' || !has) throw shape();
        return new TextEncoder().encode(v);
      };
      return { owner: text('owner'), revoked: text('revoked') };
    },
    async revokeTokens() {
      return 0;
    },
    async createRevoked(bytes) {
      const res = (await call('purge_revoke', { write: true, body: bytes })).header['result'];
      if (res !== 'created' && res !== 'present') throw shape();
      return res;
    },
    async deleteResidue() {
      return nat((await call('purge_delete', { write: true })).header['deleted']);
    },
    async countResidue() {
      return {
        residue: nat((await call('purge_list', { write: false })).header['residue']),
        liveTokens: 0,
      };
    },
    close() {
      cur?.close();
      cur = null;
    },
  };
}
