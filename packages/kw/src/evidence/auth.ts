import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IssuedRecord, RecordAuthenticator } from '../ports/types.js';
import { canonicalJson } from '../util/hash.js';

/**
 * 进程内签发 / 验证(CONTRACT §5.5):`issuer_key` 为随机 32 字节,不落盘。
 * 组合根创建后把 `sign` 只给 EvidenceVerifier、把 `verify` 只给 Merger(接口隔离)。
 */
export function createAuthenticator(key: Uint8Array = randomBytes(32)): RecordAuthenticator {
  const mac = (r: Omit<IssuedRecord, 'mac'>): string =>
    createHmac('sha256', key).update(canonicalJson(r)).digest('hex');
  return {
    sign(r: Omit<IssuedRecord, 'mac'>): IssuedRecord {
      return { ...r, mac: mac(r) };
    },
    verify(r: IssuedRecord): boolean {
      const { mac: given, ...rest } = r;
      if (typeof given !== 'string' || !/^[0-9a-f]{64}$/.test(given)) return false;
      const want = Buffer.from(mac(rest), 'hex');
      const got = Buffer.from(given, 'hex');
      return want.length === got.length && timingSafeEqual(want, got);
    },
  };
}

export type RecordVerifier = Pick<RecordAuthenticator, 'verify'>;
export type RecordSigner = Pick<RecordAuthenticator, 'sign'>;
