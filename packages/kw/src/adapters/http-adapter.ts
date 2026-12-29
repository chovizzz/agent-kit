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
import {
  WIRE_OVERHEAD_BYTES,
  answerModelNames,
  envelopeBound,
  maxModelBytes,
  roleModelNames,
} from './wire-bound.js';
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
  /**
   * 答题模型名(CONTRACT §19.26-c6):**给了才支持 `answer` 用途**;缺省 = 对 `answer` 恒拒 `answer_not_supported`(零编码、零密钥、零连接)。
   * 给了之后上界的模型名表也随之多一个名字(与 eval 估算同源),所以 build / 合成批的装配不得给它。空串 / 非字符串 -> 构造即抛 `E_CONFIG_HALF`。
   */
  answerModel?: string;
  temperature: number;
  verifier: AuthVerifier;
  vouchers: VoucherClaimer;
  onBypass?: BypassReport | undefined;
};

export function createHttpModelAdapter(d: HttpModelAdapterDeps): ModelAdapter {
  // 构造时取一次:上界用的名字与请求体里写的名字是同一份值
  const answerModel = d.answerModel;
  const maxModel = maxModelBytes(
    answerModel === undefined ? roleModelNames(d.models) : answerModelNames(d.models, answerModel),
  );
  // 公式本体在 wire-bound.ts(`envelopeBound`;变异锚点 M-ADAPTER-OVERHEAD 在那一行)
  const inputUpperBound = (r: Pick<ModelRequest, 'system' | 'user'>): number =>
    envelopeBound(maxModel, r);
  const timeout: ModelResult = { kind: 'retryable', cause: 'timeout', usage: UNKNOWN };

  const send = async (req: ModelRequest, signal: AbortSignal): Promise<ModelResult> => {
    // 答题模型只认显式给的那一个,不回退到任何角色名
    // MUTATION-ANCHOR: M-C6-ANSWER-MODEL-NAME(改取 verify 等角色名 -> 答题请求用错模型,与冻结锁 / 账本身份不符)
    const model = req.purpose === 'answer' ? answerModel : d.models[req.purpose];
    // 没配答题模型的装配(build / 合成批 / 今天的全部生产装配)对 `answer` 恒拒;比较在编码与读密钥之前,零 IO
    // MUTATION-ANCHOR: M-S53B3B-ADAPTER-NO-ANSWER(缺答题模型仍放行 -> 未接答题的装配可被评测答题请求驱动)
    if (model === undefined) return protocolError('answer_not_supported');
    const wire = d.codec.encode(req, {
      model,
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
