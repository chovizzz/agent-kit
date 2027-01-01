import { KwError } from '../ports/errors.js';
import { JSON_BYTES_PER_UNIT } from './estimate-input.js';

/**
 * 评测答题估算的**草案**纯函数(CONTRACT §19.16 续,S5.3b-3a):`answer_wiki` / `answer_control` 两个计划项。
 * 零 IO:不构造适配器、不读环境变量、不读文件、不落盘;轮数与工具调用上限**一律来自入参**(取自冻结锁与配置),源码里没有写死的轮数。
 *
 * **只是「估算草案」,不是上界证明,不接 G9 / 预算确认**:
 * - `max_read_chars` 不涵盖历史里的模型输出、动作 JSON、工具错误文案、逐块头与分隔符,所以另有入参 `output_max_bytes`(单轮模型输出的**字节**硬上限)
 *   与 `per_round_framing_chars`(每轮固定骨架字符数上界);二者由 3b 的解析器 / 提示词常量给出,本文件不猜;
 * - 多轮时第 k 轮的输入含前 k-1 轮的最坏历史:`输入_k = 信封上界(system, 空 user) + 6 * 用户部分字符数_k`(信封上界由装配处注入,`eval/` 不得引适配器)
 *   (JSON 里一个 UTF-16 码元最坏占 6 字节:`\uXXXX`;孤立代理项同样转义为 6 字节;等价性与不低于实际编码另由测试钉住);
 * - 全部用 BigInt 精确计算,超出安全整数 -> `E_CONFIG{reason:'overflow'}`,不返回丢精度的数。
 * 落盘估算报告与 `eval_plan` 摘要属 S5.2b / S5.2c,不在本块。
 */

export type AnswerArmPlan = 'answer_wiki' | 'answer_control';

/**
 * 输入上界端口(与 `ModelAdapter.inputUpperBound` 同形,但在此本地声明:`eval/` 不得 import 适配器 / 模型端口,依赖闸钉住)。
 * 装配处注入 `(r) => wireInputUpperBound(wire_version, models, r)`:未知 `wire_version` / 空模型表在那里拒(`E_CONFIG` / `E_CONFIG_HALF`),
 * 本函数不退化成缺省上界;返回值非安全整数 -> `E_INTERNAL`。
 */
export type InputUpperBound = (req: { system: string; user: string }) => number;

export type AnswerEstimateInput = {
  /** 输入上界(信封 = system + 模型名 + 固定开销;user 部分另按每码元最坏 6 字节加)。 */
  bound: InputUpperBound;
  /** 该臂固定的 `system` 文本(3b 的提示词常量;本函数只量它)。 */
  system: string;
  /** 题数(冻结题集)与单题问题文本的最大字符数(UTF-16 码元数)。 */
  question_count: number;
  question_max_chars: number;
  /** 问题之外、每次请求都有的固定 user 骨架字符数上界。 */
  fixed_user_chars: number;
  /** 取自冻结锁 `arms.budget`:每题每臂的工具调用次数与读入字符数上限。轮数 = `max_tool_calls + 1`(最后一轮必须作答)。 */
  max_tool_calls: number;
  max_read_chars: number;
  /** 每轮输出 token 上限(`model.params.max_output_tokens`),单轮模型输出字节硬上限与每轮历史骨架字符数。 */
  output_cap_tokens: number;
  output_max_bytes: number;
  per_round_framing_chars: number;
  /** 每轮的尝试次数上限(`model.retry.max_attempts`,含首次):每次尝试各占一笔预留。 */
  retry_max_attempts: number;
  /** 超限判定所需的额度(取自配置 / 确认记录;今日已计由调用方读取后给,本函数不读账本)。 */
  limits: {
    call_max_tokens: number;
    eval_max_tokens: number;
    daily_max_tokens: number;
    today_charged: number;
  };
};

export type AnswerEstimate = {
  plan: AnswerArmPlan;
  /** 本臂全部题目的预留上界之和(输入上界 + 输出 cap,每次尝试各计一笔)。 */
  tokens: number;
  /** 最坏的预留笔数(题数 × 轮数 × 每轮尝试数)。 */
  reservations: number;
  rounds: number;
  first_round_input_upper: number;
  last_round_input_upper: number;
  over: { call: boolean; eval: boolean; daily: boolean };
  /** 恒为 `draft`:这是估算草案,不是预算确认的输入。 */
  status: 'draft';
};

const overflow = (): never => {
  throw new KwError('E_CONFIG', { path: 'eval.estimate', reason: 'overflow' });
};
const badValue = (field: string): never => {
  throw new KwError('E_CONFIG', { path: `eval.estimate.${field}`, reason: 'bad_value' });
};
const isCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const toSafe = (n: bigint): number => {
  if (n > MAX_SAFE) return overflow();
  return Number(n);
};
/** JSON 里一个 UTF-16 码元最坏占用的字节数(`\uXXXX`)。 */
const BYTES_PER_UNIT = BigInt(JSON_BYTES_PER_UNIT);

function estimate(plan: AnswerArmPlan, i: AnswerEstimateInput): AnswerEstimate {
  if (typeof i !== 'object' || i === null || typeof i.limits !== 'object' || i.limits === null)
    badValue('input');
  const counts: Array<[string, unknown, number]> = [
    ['question_count', i.question_count, 0],
    ['question_max_chars', i.question_max_chars, 0],
    ['fixed_user_chars', i.fixed_user_chars, 0],
    ['max_tool_calls', i.max_tool_calls, 0],
    ['max_read_chars', i.max_read_chars, 0],
    ['output_cap_tokens', i.output_cap_tokens, 1],
    ['output_max_bytes', i.output_max_bytes, 0],
    ['per_round_framing_chars', i.per_round_framing_chars, 0],
    ['retry_max_attempts', i.retry_max_attempts, 1],
    ['limits.call_max_tokens', i.limits.call_max_tokens, 0],
    ['limits.eval_max_tokens', i.limits.eval_max_tokens, 0],
    ['limits.daily_max_tokens', i.limits.daily_max_tokens, 0],
    ['limits.today_charged', i.limits.today_charged, 0],
  ];
  for (const [name, v, min] of counts) if (!isCount(v) || v < min) badValue(name);
  if (typeof i.system !== 'string') badValue('system');

  // 信封部分(system + 模型名 + 固定开销)由注入的上界给出:user 取空串,用户部分按「每码元最坏 6 字节」另加
  const envelope = i.bound({ system: i.system, user: '' });
  if (!isCount(envelope)) throw new KwError('E_INTERNAL', { reason: 'estimate_bound' });
  const base = BigInt(envelope);
  // MUTATION-ANCHOR: M-S53B3-ESTIMATE-ROUNDS(轮数写死 / 不随 max_tool_calls 变化 -> 多轮历史累积被低估或单轮配置被高估)
  const rounds = BigInt(i.max_tool_calls) + 1n;
  const attempts = BigInt(i.retry_max_attempts);
  const a = BigInt(i.fixed_user_chars) + BigInt(i.question_max_chars);
  const b = BigInt(i.output_max_bytes) + BigInt(i.per_round_framing_chars);
  const t = BigInt(i.max_read_chars);
  const out = BigInt(i.output_cap_tokens);
  // 第 k 轮用户部分字符数(k 从 1 起):首轮 = a;之后每轮多一份最坏历史(上一轮输出 + 骨架 b),且全部读入 t 都发生在更早的轮次里
  // MUTATION-ANCHOR: M-S53B3-ESTIMATE-HISTORY(漏掉历史累积 / 读入量 -> 多轮估算低于最坏输入)
  const unitsAt = (k: bigint): bigint => a + (k - 1n) * b + (k >= 2n ? t : 0n);
  const inputAt = (k: bigint): bigint => base + BYTES_PER_UNIT * unitsAt(k);
  // 求和用闭式(等差数列),不按轮数循环:max_tool_calls 可以很大,循环既慢又无必要
  const sumUnits = rounds * a + (b * rounds * (rounds - 1n)) / 2n + (rounds - 1n) * t;
  const sumInput = rounds * base + BYTES_PER_UNIT * sumUnits;
  const perQuestion = attempts * (sumInput + rounds * out);
  const tokens = toSafe(perQuestion * BigInt(i.question_count));
  const reservations = toSafe(BigInt(i.question_count) * rounds * attempts);
  const first = toSafe(inputAt(1n));
  const last = toSafe(inputAt(rounds));
  const today = BigInt(i.limits.today_charged);
  return {
    plan,
    tokens,
    reservations,
    rounds: toSafe(rounds),
    first_round_input_upper: first,
    last_round_input_upper: last,
    over: {
      // 单笔预留最大的是最后一轮(历史只增不减)
      call: BigInt(last) + out > BigInt(i.limits.call_max_tokens),
      eval: BigInt(tokens) > BigInt(i.limits.eval_max_tokens),
      daily: today + BigInt(tokens) > BigInt(i.limits.daily_max_tokens),
    },
    status: 'draft',
  };
}

/** wiki 臂(答题臂 + wiki 工具)的估算草案。 */
export const estimateAnswerWiki = (i: AnswerEstimateInput): AnswerEstimate =>
  estimate('answer_wiki', i);
/** 对照臂(grep + 读原文)的估算草案。 */
export const estimateAnswerControl = (i: AnswerEstimateInput): AnswerEstimate =>
  estimate('answer_control', i);
