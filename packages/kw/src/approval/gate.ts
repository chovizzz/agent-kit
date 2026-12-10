import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Approval } from '../config/types.js';
import type {
  ApprovalDenied,
  ApprovalGate,
  AuthVerifier,
  SendAuthorization,
} from '../ports/model.js';
import { canonicalJson } from '../util/hash.js';
import { checkApproval } from './check.js';
import { normalizeEndpoint } from '../util/endpoint.js';
import type { Destination, Purpose } from './check.js';
import { KwError } from '../ports/errors.js';

export type ApprovalGateDeps = {
  approvals: readonly Approval[];
  /** 进程内随机 32 字节(组合根创建,不落盘);只注入这里的签出端。 */
  gateKey?: Uint8Array;
  newNonce?: () => string;
};

const isStr = (x: unknown): x is string => typeof x === 'string';

/** 信任边界:验证端先核形状,再算 mac(categories 必为 string[]、destination 三字段必为 string)。 */
function wellFormed(a: SendAuthorization): boolean {
  const d = a.destination as unknown;
  if (typeof d !== 'object' || d === null) return false;
  const dd = d as Record<string, unknown>;
  return (
    isStr(dd['adapter']) &&
    isStr(dd['endpoint']) &&
    isStr(dd['account']) &&
    Array.isArray(a.categories) &&
    a.categories.every(isStr) &&
    isStr(a.purpose) &&
    isStr(a.nonce)
  );
}

/**
 * 适配器 / Merger 拿到的验证端:运行时只含 `verify` 的冻结闭包对象(KW1h #2;M-VERIFIER-NARROW)。
 * 类型上的 `Pick<>` 不隔离运行时——把整个 gate 交出去,持有者仍可 `authorize`。
 */
export function createAuthVerifier(gate: AuthVerifier): AuthVerifier {
  // MUTATION-ANCHOR: M-VERIFIER-NARROW
  return Object.freeze({ verify: (a: SendAuthorization): boolean => gate.verify(a) });
}

/**
 * ApprovalGate(CONTRACT §1.5 / §6.3):`check` 为纯判定(1a 的 checkApproval);`authorize` 以 check 为准,
 * 通过才签出不可变的发送凭证 `{destination, categories, purpose, nonce, mac}`,destination.endpoint 为规范化 origin + base_path。
 * `verify` 是只读验证端(适配器经 AuthVerifier 拿到它,拿不到 authorize / gate_key)。
 */
export function createApprovalGate(d: ApprovalGateDeps): ApprovalGate {
  const key = d.gateKey ?? randomBytes(32);
  const newNonce = d.newNonce ?? ((): string => randomBytes(16).toString('hex'));
  const macOf = (a: Omit<SendAuthorization, 'mac'>): string =>
    createHmac('sha256', key)
      .update(
        canonicalJson({
          destination: a.destination,
          categories: a.categories,
          purpose: a.purpose,
          nonce: a.nonce,
        }),
      )
      .digest('hex');
  return {
    check(dest, categories, purpose, now) {
      return checkApproval(d.approvals, dest, categories, purpose, now);
    },
    authorize(dest, categories, purpose, now): SendAuthorization | ApprovalDenied {
      const r = checkApproval(d.approvals, dest, categories, purpose, now);
      if (!r.ok) return { kind: 'denied', layer: 'approval', code: r.code };
      const bound = normalizeEndpoint(dest.endpoint);
      if (bound === null)
        return { kind: 'denied', layer: 'approval', code: 'E_APPROVAL_DESTINATION' };
      const body: Omit<SendAuthorization, 'mac'> = {
        destination: { adapter: dest.adapter, endpoint: bound, account: dest.account },
        categories: [...categories],
        purpose,
        nonce: newNonce(),
      };
      // 深冻结:destination 与 categories 同样不可改(契约「不可变」不只冻外层)
      return Object.freeze({
        destination: Object.freeze(body.destination),
        categories: Object.freeze(body.categories),
        purpose: body.purpose,
        nonce: body.nonce,
        mac: macOf(body),
      });
    },
    verify(a: SendAuthorization): boolean {
      if (typeof a !== 'object' || a === null || typeof a.mac !== 'string') return false;
      if (!/^[0-9a-f]{64}$/.test(a.mac)) return false;
      if (!wellFormed(a)) return false;
      const { mac, ...rest } = a;
      let want: Buffer;
      try {
        want = Buffer.from(macOf(rest), 'hex');
      } catch {
        return false;
      }
      const got = Buffer.from(mac, 'hex');
      return want.length === got.length && timingSafeEqual(want, got);
    },
  };
}

/**
 * 构建开始前的审批核对(§1.5 / §6.3 边界 (a),变异锚点 M-APPROVAL-BUILD):对配置的目的地与全部将发送的类别核一次;
 * 不符 -> E_APPROVAL_DESTINATION / E_APPROVAL_MISSING,**此时适配器从未被构造**。
 */
export function assertBuildApproval(
  gate: Pick<ApprovalGate, 'check'>,
  dest: Destination,
  categories: string[],
  purposes: readonly Purpose[],
  now: Date,
): void {
  // MUTATION-ANCHOR: M-APPROVAL-BUILD
  for (const p of purposes) {
    const r = gate.check(dest, categories, p, now);
    if (!r.ok) throw new KwError(r.code, { purpose: p });
  }
}

/**
 * 发送前签出凭证(§6.3 边界 (b),变异锚点 M-APPROVAL-SEND):由 ModelPipeline 在每次发送(含每次重试)前调用,
 * `dest` 取自配置解析出的实际将连接的目的地(调用时现取,不缓存构建前的值)。
 */
export function authorizeSend(
  gate: Pick<ApprovalGate, 'authorize'>,
  dest: Destination,
  categories: string[],
  purpose: Purpose,
  now: Date,
): SendAuthorization | ApprovalDenied {
  // MUTATION-ANCHOR: M-APPROVAL-SEND
  return gate.authorize(dest, categories, purpose, now);
}
