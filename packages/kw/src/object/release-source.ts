/**
 * 对象存放端的只读面(§20.1 `ReleaseSource`、I9 归属读取口)。只依赖 `ObjectReader`,没有任何写方法;
 * `pull`、发布者与(6b2)Worker 共用。读头结构校验走 `remote/resolve.ts` 的公共实现。
 */
import { KwError } from '../ports/errors.js';
import type { HeadView, ReleaseSource, RemoteInitReader } from '../ports/remote.js';
import { isSafeId } from '../publish/layout.js';
import { isSafeRelPath } from '../publish/release-json.js';
import { parseCurrentDoc } from '../remote/resolve.js';
import { KEYS, releasePrefix, versionKey } from './port.js';
import type { ObjectReader } from './port.js';

export type CurrentRead = {
  readonly view: HeadView;
  /** `current` 的对象标签;缺失为 null。 */
  readonly etag: string | null;
  readonly marker: boolean;
};

/**
 * 读 `current` 与「曾提交」标记。先读标记再读指针:标记总在指针之后写,反序读会把并发的首次提交看成指针丢失。
 */
export async function readCurrent(reader: ObjectReader): Promise<CurrentRead> {
  // MUTATION-ANCHOR: M-OBJ-MARKER-ORDER
  const marker = (await reader.get(KEYS.initialized)) !== null;
  const cur = await reader.get(KEYS.current);
  return {
    view: parseCurrentDoc(cur === null ? null : cur.bytes, marker),
    etag: cur === null ? null : cur.etag,
    marker,
  };
}

function assertId(id: string): void {
  if (!isSafeId(id)) throw new KwError('E_RELEASE_TAMPERED', { reason: 'release_id' });
}

export function createObjectReleaseSource(reader: ObjectReader, targetId: string): ReleaseSource {
  return {
    targetId,
    async readHead() {
      return (await readCurrent(reader)).view;
    },
    async get(releaseId, path) {
      assertId(releaseId);
      if (!isSafeRelPath(path)) throw new KwError('E_RELEASE_TAMPERED', { reason: 'path' });
      const o = await reader.get(versionKey(releaseId, path));
      if (o === null) throw new KwError('E_RELEASE_GONE');
      return o.bytes;
    },
    async list(releaseId) {
      assertId(releaseId);
      const pre = releasePrefix(releaseId);
      return (await reader.list(pre)).map((k) => k.slice(pre.length));
    },
  };
}

export function createObjectInitReader(reader: ObjectReader): RemoteInitReader {
  return {
    async readInit() {
      const owner = (await reader.get(KEYS.owner))?.bytes ?? null;
      const ready = (await reader.get(KEYS.ready)) !== null;
      // 「非空」只在没有 owner 时有意义(区分未认领与非本项目),有 owner 时不列举整桶
      const nonEmpty = owner !== null || (await reader.list('')).some((k) => k !== KEYS.owner);
      // 撤销记录按需现读:`checkInit` 在归属核对通过之后才调(§20.13b 第 3 条),归属不符时零读
      const readRevoked = async (): Promise<boolean> => (await reader.get(KEYS.revoked)) !== null;
      return { owner, ready, nonEmpty, readRevoked };
    },
  };
}
