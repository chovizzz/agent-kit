import { KwError } from '../ports/errors.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';
import type { SettleReason } from './types.js';

/**
 * 答题账本的行模式 `kw_answer_ledger:1`(CONTRACT §19.16 续,S5.3b-3a;D1 方案 L1)。
 *
 * 与主账本(§7.4)**互不相干**:独立文件、独立行类型(`a_` 前缀)、独立校验;已发布的主账本行、`purposes` 封闭集合与 op 都不动。
 * 主账本的读取端遇到本文件的行会按「未知行类型」拒绝,所以两种行**不得**写进同一个文件;这也是选 L1 而不是往主账本加 `answer` 用途的原因。
 * 链 / 盖章原语复用 `ledger-core`(`ZERO_HASH` / `verifyLink` / `hashOfLine`)。
 *
 * 行类型:`a_open`(首行,带版本与额度身份)/ `a_reserve` / `a_settle` / `a_deny`。
 * 桶:`eval_answer`。`eval_judge` 桶在本契约下恒空(§19.2 G11 末句):行里没有任何能写出它的字段值,校验端遇到即 CORRUPT。
 */
export const ANSWER_LEDGER_VERSION = 'kw_answer_ledger:1';
export const ANSWER_BUCKET = 'eval_answer';

export type AnswerArm = 'wiki' | 'control';
export type AnswerDenyLayer = 'call' | 'run' | 'daily';

/** 调用身份(同模型证明的依据):由额度闸在装配处取得(已签发的授权 + 已钉死的端点),**不是**臂的自报。 */
export type AnswerIdent = {
  adapter: string;
  model: string;
  wire_version: string;
  endpoint_origin_sha256: string;
};

export type AnswerEntry =
  | { t: 'a_open'; ver: typeof ANSWER_LEDGER_VERSION; quota_id: string }
  | {
      t: 'a_reserve';
      run_id: string;
      arm: AnswerArm;
      call_id: string;
      attempt: number;
      bucket: typeof ANSWER_BUCKET;
      ident_sha256: string;
      tokens: number;
      input_upper: number;
      output_cap: number;
      day: string;
      deadline: string;
    }
  | {
      t: 'a_settle';
      run_id: string;
      call_id: string;
      attempt: number;
      charged: number;
      reason: SettleReason;
      actual?: { in: number; out: number };
    }
  | { t: 'a_deny'; run_id: string; arm: AnswerArm; layer: AnswerDenyLayer };

export type AnswerRow = AnswerEntry & { seq: number; prev: string; ts: string };
export type AnswerReserveRow = Extract<AnswerRow, { t: 'a_reserve' }>;
export type AnswerSettleRow = Extract<AnswerRow, { t: 'a_settle' }>;

const HEX64 = /^[0-9a-f]{64}$/;
const corrupt = (reason: string, seq?: number): KwError =>
  new KwError('E_LEDGER_CORRUPT', seq === undefined ? { reason } : { reason, seq });

/** 额度身份:`sha256(plan_sha256 + "\n" + grant_sha256)`(§19.14 第 11 条),64 位小写十六进制;同时是答题账本文件的主名。 */
export const isQuotaId = (x: unknown): x is string => typeof x === 'string' && HEX64.test(x);

/**
 * 调用身份摘要:`sha256(canonicalJson({adapter, model, wire_version, endpoint_origin_sha256}))`。
 * 四个字段缺一 / 多一 / 非字符串 / `endpoint_origin_sha256` 不是 64 位十六进制 -> `E_INTERNAL`(装配错误,不落账)。
 */
export function identSha256(ident: AnswerIdent): string {
  const keys = Object.keys(ident).sort().join(',');
  if (keys !== 'adapter,endpoint_origin_sha256,model,wire_version')
    throw new KwError('E_INTERNAL', { reason: 'answer_ident_shape' });
  for (const k of ['adapter', 'model', 'wire_version'] as const) {
    const v = ident[k];
    if (typeof v !== 'string' || v === '')
      throw new KwError('E_INTERNAL', { reason: 'answer_ident_shape' });
  }
  if (!isQuotaId(ident.endpoint_origin_sha256))
    throw new KwError('E_INTERNAL', { reason: 'answer_ident_shape' });
  // MUTATION-ANCHOR: M-S53B3-IDENT-FIELDS(摘要漏掉某个身份字段 -> 换模型 / 换协议 / 换端点后同一摘要,同模型证明空放)
  return sha256Hex(
    canonicalJson({
      adapter: ident.adapter,
      endpoint_origin_sha256: ident.endpoint_origin_sha256,
      model: ident.model,
      wire_version: ident.wire_version,
    }),
  );
}

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
/**
 * 标识(run_id / call_id)形状:1..256 个码元,不含 C0 控制字符、`|` 与孤立代理项。
 * 账本幂等键用 NUL 拼接、凭证签发器用 `|` 拼接:允许这些字符就会让不同的调用元组撞成同一个键(一笔调用被当成另一笔的重放)。
 * 孤立代理项按 UTF-8 编码都变成 U+FFFD,不同标识会得到同一张凭证。
 */
// MUTATION-ANCHOR: M-S53B3-ID-SHAPE(放开标识字符集 -> ("a\0b","c") 与 ("a","b\0c") 撞键,第二笔调用不落账)
export const isAnswerId = (x: unknown): x is string =>
  typeof x === 'string' && x.length >= 1 && x.length <= 256 && !/[\u0000-\u001f|\p{Cs}]/u.test(x);
const nonEmpty = isAnswerId;
const isCount = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isPosInt = (x: unknown): x is number => isCount(x) && x >= 1;
const REASONS = new Set(['exact', 'unknown_full', 'overrun', 'timeout_full', 'not_sent']);
const ARMS = new Set(['wiki', 'control']);
const LAYERS = new Set(['call', 'run', 'daily']);

const KEYS: Record<string, readonly string[]> = {
  a_open: ['ver', 'quota_id'],
  a_reserve: [
    'run_id',
    'arm',
    'call_id',
    'attempt',
    'bucket',
    'ident_sha256',
    'tokens',
    'input_upper',
    'output_cap',
    'day',
    'deadline',
  ],
  a_settle: ['run_id', 'call_id', 'attempt', 'charged', 'reason', 'actual'],
  a_deny: ['run_id', 'arm', 'layer'],
};

function isIso(x: unknown): x is string {
  if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(x))
    return false;
  const t = Date.parse(x);
  return Number.isFinite(t) && new Date(t).toISOString() === x;
}
function isDay(x: unknown): x is string {
  if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x)) return false;
  const t = Date.parse(`${x}T00:00:00.000Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === x;
}

/** 单行字段校验(写入端与重放端共用;不看账本其余部分)。 */
export function validateAnswerRow(row: AnswerRow): void {
  // MUTATION-ANCHOR: M-S53B3-ANSWER-ROW-VALIDATE(去掉字段校验 -> 垃圾 tokens / 缺 ident / 非法桶行进入账本并被计入额度)
  const seq = row.seq;
  const r = row as unknown as Record<string, unknown>;
  const bad = (field: string): never => {
    throw corrupt(`row_${String(r['t'])}_${field}`, seq);
  };
  if (!isPosInt(r['seq'])) bad('seq');
  if (typeof r['prev'] !== 'string' || !HEX64.test(r['prev'])) bad('prev');
  if (!isIso(r['ts'])) bad('ts');
  // 只认自有键:`constructor` / `__proto__` 之类继承属性不是行类型
  const allowed =
    typeof r['t'] === 'string' && Object.hasOwn(KEYS, r['t']) ? KEYS[r['t']] : undefined;
  if (allowed === undefined) return bad('t');
  for (const k of Object.keys(r))
    if (k !== 'seq' && k !== 'prev' && k !== 'ts' && k !== 't' && !allowed.includes(k)) bad(k);
  switch (row.t) {
    case 'a_open':
      if (r['ver'] !== ANSWER_LEDGER_VERSION) bad('ver');
      if (!isQuotaId(r['quota_id'])) bad('quota_id');
      return;
    case 'a_reserve':
      if (!nonEmpty(r['run_id'])) bad('run_id');
      if (!ARMS.has(r['arm'] as string)) bad('arm');
      if (!nonEmpty(r['call_id'])) bad('call_id');
      if (!isPosInt(r['attempt'])) bad('attempt');
      // MUTATION-ANCHOR: M-S53B3-JUDGE-BUCKET-EMPTY(桶放宽为多值 -> `eval_judge` 行能写进答题账本并被计入额度)
      // 桶只有一个取值:`eval_judge`(或任何别的)写不进来
      if (r['bucket'] !== ANSWER_BUCKET) bad('bucket');
      if (!isQuotaId(r['ident_sha256'])) bad('ident_sha256');
      if (!isCount(r['tokens'])) bad('tokens');
      if (!isCount(r['input_upper'])) bad('input_upper');
      if (!isCount(r['output_cap'])) bad('output_cap');
      if ((r['input_upper'] as number) + (r['output_cap'] as number) !== r['tokens']) bad('tokens');
      if (!isDay(r['day'])) bad('day');
      if (!isIso(r['deadline'])) bad('deadline');
      return;
    case 'a_settle': {
      if (!nonEmpty(r['run_id'])) bad('run_id');
      if (!nonEmpty(r['call_id'])) bad('call_id');
      if (!isPosInt(r['attempt'])) bad('attempt');
      if (!isCount(r['charged'])) bad('charged');
      if (!REASONS.has(r['reason'] as string)) bad('reason');
      const a = r['actual'];
      if (a !== undefined) {
        if (!isObj(a) || Object.keys(a).some((k) => k !== 'in' && k !== 'out')) bad('actual');
        if (!isCount((a as Record<string, unknown>)['in'])) bad('actual');
        if (!isCount((a as Record<string, unknown>)['out'])) bad('actual');
      }
      const exactish = r['reason'] === 'exact' || r['reason'] === 'overrun';
      if (exactish !== (a !== undefined)) bad('actual');
      // §19.26-ng:not_sent 必须恰为 0(无 actual 已由上一行保证)
      // MUTATION-ANCHOR: M-NETGUARD-AROW-ZERO(去掉 -> 带非零 charged 的 not_sent 行可写入 / 可重放)
      if (r['reason'] === 'not_sent' && r['charged'] !== 0) bad('charged');
      if (a !== undefined) {
        const sum = (a as { in: number }).in + (a as { out: number }).out;
        if (!Number.isSafeInteger(sum) || sum !== r['charged']) bad('charged');
      }
      return;
    }
    case 'a_deny':
      if (!nonEmpty(r['run_id'])) bad('run_id');
      if (!ARMS.has(r['arm'] as string)) bad('arm');
      if (!LAYERS.has(r['layer'] as string)) bad('layer');
      return;
  }
}

/** settle 与其 reserve 的一致性(与主账本 `validateSettleAgainst` 同规则,行类型不同故各自一份)。 */
export function validateAnswerSettleAgainst(res: AnswerReserveRow, s: AnswerSettleRow): void {
  const bad = (f: string): never => {
    throw corrupt(`row_a_settle_${f}`, s.seq);
  };
  if (s.reason === 'exact' && s.charged > res.tokens) bad('charged');
  if (s.reason === 'overrun' && s.charged <= res.tokens) bad('charged');
  if ((s.reason === 'unknown_full' || s.reason === 'timeout_full') && s.charged !== res.tokens)
    bad('charged');
}
