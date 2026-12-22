/**
 * 通用 HTTP 模型适配器(CONTRACT §16.3 / §16.4):`checkDispatch` -> 编码 -> 经传输层发一次 POST -> 解码。
 *  - 连接目标**只取** `req.auth.destination.endpoint`(已验 mac 的批准目的地);不重读环境变量 / 配置。
 *  - 凭据 `secret()` 在发送瞬间取,不缓存;不进 WireRequest / 日志 / 结果。
 *  - 无状态:不按 call_id 去重、不缓存结果;call_id 原样放 `x-kw-call-id` 头。
 *  - `call` 永不抛:任何异常都落成固定的 protocol_error / retryable,不携带底层消息。
 */
import type { HttpTransport } from '../ports/http.js';
import { TransportError } from '../ports/http.js';
import type {
  AuthVerifier,
  ModelAdapter,
  ModelPurpose,
  ModelRequest,
  ModelResult,
  VoucherClaimer,
} from '../ports/model.js';
import type { SecretSource as SecFn, WireCodec } from '../ports/wire.js';
import { checkDispatch } from './dispatch.js';
import type { BypassReport } from './dispatch.js';
import { WIRE_OVERHEAD_BYTES, envelopeBound, maxModelBytes, roleModelNames } from './wire-bound.js';
import { NOT_SENT, UNKNOWN, protocolError } from './wire-common.js';

/**
 * 请求体里除 system / user 文本之外的固定开销的上界。常量只此一份(`wire-bound.ts`:`kw build --estimate` 对 real 语料的
 * 纯函数上界与本适配器共用它);此处转口保持既有导出。
 */
export { WIRE_OVERHEAD_BYTES };
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const RESPONSE_SLACK_BYTES = 64 * 1024;

export type HttpModelAdapterDeps = {
  id: 'gateway' | 'claude-api';
  codec: WireCodec;
  transport: HttpTransport;
  secret: SecFn;
  models: Readonly<Record<ModelPurpose, string>>;
  temperature: number;
  verifier: AuthVerifier;
  vouchers: VoucherClaimer;
  onBypass?: BypassReport | undefined;
};

export function createHttpModelAdapter(d: HttpModelAdapterDeps): ModelAdapter {
  const maxModel = maxModelBytes(roleModelNames(d.models));
  // 公式本体在 wire-bound.ts(`envelopeBound`;变异锚点 M-ADAPTER-OVERHEAD 在那一行)
  const inputUpperBound = (r: Pick<ModelRequest, 'system' | 'user'>): number =>
    envelopeBound(maxModel, r);
  const timeout: ModelResult = { kind: 'retryable', cause: 'timeout', usage: UNKNOWN };

  const send = async (req: ModelRequest, signal: AbortSignal): Promise<ModelResult> => {
    // 真适配器对 `answer` 用途恒拒(S5.3b-3b:评测答题只许 fake / 回放适配器;real 路径不新增任何可达的真调用)。
    // 比较在取模型名、编码与读密钥之前,零 IO
    // MUTATION-ANCHOR: M-S53B3B-ADAPTER-NO-ANSWER(放行 answer -> 真适配器可被评测答题请求驱动)
    if (req.purpose === 'answer') return protocolError('answer_not_supported');
    const wire = d.codec.encode(req, {
      model: d.models[req.purpose],
      temperature: d.temperature,
    });
    // MUTATION-ANCHOR: M-ADAPTER-CALLID
    const headers = { ...wire.headers, 'x-kw-call-id': req.call_id };
    // MUTATION-ANCHOR: M-ADAPTER-ABORT
    if (signal.aborted) return timeout;
    const key = d.secret();
    if (typeof key !== 'string' || key === '') return protocolError('no_credential');
    const maxResponseBytes = Math.min(
      MAX_RESPONSE_BYTES,
      8 * req.max_output_tokens + RESPONSE_SLACK_BYTES,
    );
    try {
      const res = await d.transport.post(
        // MUTATION-ANCHOR: M-HTTP-ORIGIN-FROM-AUTH
        req.auth.destination.endpoint,
        { ...wire, headers },
        d.codec.authHeader(key),
        signal,
        { maxResponseBytes },
      );
      return d.codec.decode(res);
    } catch (e) {
      if (e instanceof TransportError) {
        // §19.26-ng:只有传输层明确声明「未写出」才带 not_sent;其余(含 notSent 非真值)保持 unknown
        // MUTATION-ANCHOR: M-NETGUARD-ADAPTER-MAP(不看 notSent / 恒带 not_sent -> 已写出后的网络失败按 0 结算)
        const usage = e.notSent === true ? NOT_SENT : UNKNOWN;
        switch (e.kind) {
          case 'network':
            return { kind: 'retryable', cause: 'network', usage };
          case 'aborted':
            return timeout;
          case 'bad_request':
          case 'insecure_origin':
            return protocolError(e.kind, usage);
          default:
            return protocolError(e.kind);
        }
      }
      return protocolError('adapter_internal');
    }
  };

  return {
    id: d.id,
    bound: 'enforced',
    inputUpperBound,
    async call(req, signal): Promise<ModelResult> {
      try {
        const refused = checkDispatch(req, {
          adapterId: d.id,
          verifier: d.verifier,
          vouchers: d.vouchers,
          inputUpperBound,
          onBypass: d.onBypass,
        });
        if (refused) return refused;
        return await send(req, signal);
      } catch {
        // MUTATION-ANCHOR: M-ADAPTER-NOTHROW
        return protocolError('adapter_internal');
      }
    },
  };
}
