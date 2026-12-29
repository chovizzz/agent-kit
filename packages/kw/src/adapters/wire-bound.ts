/**
 * 输入上界的纯函数(CONTRACT §19.16,S5.3b-1):`kw build --estimate` 对 real 语料的上界**不经适配器**——
 * 估算入口不构造传输 / 适配器,只知道 `wire_version`(选择器产出)与配置里的模型名。
 * 与 `createHttpModelAdapter` 的 `inputUpperBound` 共用 `WIRE_OVERHEAD_BYTES`、`maxModelBytes` 与公式本体 `envelopeBound`(只此一份),
 * 所以估算与构建时的预留量在同一请求上相等(等价性测试仍钉住两处相等);
 * 「上界不低于实际编码字节」另由独立基准测试证明(用各编解码实际 `encode` 出的请求体,而不是这里的公式)。
 * 纯函数,零 IO;本模块只引端口层与三个纯编解码常量,不引传输 / 适配器实现。
 */
import { KwError } from '../ports/errors.js';
import type { ModelPurpose } from '../ports/model.js';
import { claudeApiCodec } from './wire-claude-api.js';
import { gatewayCodec } from './wire-gateway.js';
import { gatewayResponsesCodec } from './wire-gateway-responses.js';

/** 请求体里除 system / user 文本之外的固定开销(键名、角色标记、数字、模型名之外的部分)的上界。 */
export const WIRE_OVERHEAD_BYTES = 1024;

/**
 * 服务端余量:供应商侧可能在请求体之外另计输入 token,按内容算的上界覆盖不到。
 * **经验余量,不是严格上界**——服务端加得更多时仍会超,照旧走 `overrun` 否决发布。
 * 来源:一次真跑中网关对 1101 字节(system + user)的请求计了 3813 个输入 token。
 * 只进预留 / 估算的上界;不开放配置,改值即改计划摘要,需重做预算确认。
 */
export const PROVIDER_OVERHEAD_TOKENS = 4096;

const utf8 = new TextEncoder();
/** JSON 字符串形态的字节数(含引号与转义膨胀):线上体里文本最坏的占用。 */
export const jsonBytes = (s: string): number => utf8.encode(JSON.stringify(s)).length;

/**
 * 运行期适配器的**模型名表**(三个角色名;CONTRACT §19.26-wa1):`createHttpModelAdapter` 的 `inputUpperBound`、`kw build --estimate`、
 * 合成批计划(`syntheticPlansOf`)都从这一个函数取表;接了答题的一侧经 `answerModelNames` 在其后追加——同源不是「碰巧相同」。
 * 只取三个已知键(不是 `Object.values`):表里多出的键不会悄悄改变上界。
 */
// MUTATION-ANCHOR: M-WIRE-BOUND-SHARED(适配器 / 估算各自手写取表 -> 同源属性与调用方依赖闸红)
export const roleModelNames = (models: Readonly<Record<ModelPurpose, string>>): string[] => [
  models.extract,
  models.verify,
  models.curate,
];

/**
 * **接了答题的**运行期模型名表(CONTRACT §19.26-c6)= 三个角色名 + 答题模型名。只有两处用它:配了 `answerModel` 的真适配器、eval 估算
 * (`evalPlanFromEstimate`)——同一个函数,所以答题请求的估算上界与运行期预留不会各取各的表。
 * build / 合成批不答题,仍用 `roleModelNames`,它们的上界与计划摘要不受答题模型名影响。
 * 答题模型名为空 / 不是字符串 -> `E_CONFIG_HALF`(不退化成三名表:那会让答题请求的上界偏小)。
 */
export function answerModelNames(
  models: Readonly<Record<ModelPurpose, string>>,
  answerModel: string,
): string[] {
  if (typeof answerModel !== 'string' || answerModel === '')
    throw new KwError('E_CONFIG_HALF', { missing: 'model.models.answer' });
  // MUTATION-ANCHOR: M-C6-ANSWER-BOUND-NAMES(漏掉答题模型名 -> 答题名最长时上界低于实际请求体 / 估算偏小)
  return [...roleModelNames(models), answerModel];
}

/** 模型名表里最长者的 JSON 字节数(适配器与纯函数共用)。 */
export const maxModelBytes = (models: readonly string[]): number =>
  Math.max(...models.map((m) => jsonBytes(m)));

/** 上界公式本体(`createHttpModelAdapter` 的 `inputUpperBound` 与纯函数 `wireInputUpperBound` 共用这一份)。 */
export function envelopeBound(maxModel: number, r: { system: string; user: string }): number {
  // MUTATION-ANCHOR: M-S53B-EST-WIRE-BOUND(漏掉固定信封开销 / 模型名 -> 上界低于实际请求体,估算偏小;同一行也是适配器的 M-ADAPTER-OVERHEAD)
  const envelope = jsonBytes(r.system) + jsonBytes(r.user) + maxModel + WIRE_OVERHEAD_BYTES;
  // MUTATION-ANCHOR: M-WIRE-PROVIDER-OVERHEAD(漏掉服务端余量 -> 小请求的预留低于实跑计量,余量用例红)
  return envelope + PROVIDER_OVERHEAD_TOKENS;
}

/** real 下支持的线上协议版本(封闭集;来自三个编解码常量,不手写字符串)。 */
const KNOWN_WIRE_VERSIONS: ReadonlySet<string> = new Set([
  gatewayCodec.wire_version,
  gatewayResponsesCodec.wire_version,
  claudeApiCodec.wire_version,
]);

/**
 * 某 `wire_version` 下一次请求的输入上界(token 上界:JSON 字节数(1 字节 ≤ 1 token)加服务端余量 PROVIDER_OVERHEAD_TOKENS,§16.4 订正)。
 * 未知的 `wire_version`(含 claude-cli / fake 的版本)-> `E_CONFIG`,不退化成缺省上界;空模型名表 -> `E_CONFIG_HALF`。
 */
export function wireInputUpperBound(
  wireVersion: string,
  models: readonly string[],
  req: { system: string; user: string },
): number {
  if (!KNOWN_WIRE_VERSIONS.has(wireVersion))
    throw new KwError('E_CONFIG', { path: 'model.adapter', reason: 'wire_version' });
  if (models.length === 0) throw new KwError('E_CONFIG_HALF', { path: 'model.models' });
  return envelopeBound(maxModelBytes(models), req);
}
