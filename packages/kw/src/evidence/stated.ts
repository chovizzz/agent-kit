import type { FieldName, StatedBlock, StatedReject, Verdict } from '../ports/types.js';
import type { BoundEvidence } from './bind.js';
import type { GuardIndex, GuardWindow } from './guard-window.js';
import { guardWindowOf, headEffectiveLines } from './guard-window.js';
import {
  DRAFT,
  foldText,
  HEAD_DRAFT,
  HEAD_STALE,
  hitsLexicon,
  maskCodeNames,
  STALE,
  STALE_WEAK,
} from './hedge.js';
import { isBooleanValue, valueSignals } from './value-polarity.js';

/**
 * `stated` 来源的提升判断(CONTRACT §24):一条已通过全部签发前置条件的陈述能不能算现行。
 * 纯函数,无 IO。拿不准一律不提升;各条独立判断、全部收集,再选诊断主原因。
 */

export type StatedContext = {
  /** 冻结文件的结构索引;建不出来为 null。 */
  index: GuardIndex | null;
  /** 快照日 `YYYY-MM-DD`(清单 `created_at` 的前十位)。 */
  snapshot_date: string;
};

/** 主原因的固定顺序;漏一个成员即编译失败。 */
// MUTATION-ANCHOR: M-CUR-REJECT-ORDER(换顺序 -> 诊断主原因与契约 §24 第 11 条的表不符)
const REJECT_RANK: Readonly<Record<StatedReject, number>> = {
  future: 0,
  stale_value: 1,
  draft: 2,
  boolean: 3,
  value_not_literal: 4,
  negation_unclear: 5,
  stale_context: 6,
  scope: 7,
  date: 8,
  claim: 9,
  window: 10,
};
export const STATED_REJECTS = (Object.keys(REJECT_RANK) as StatedReject[]).sort(
  (a, b) => REJECT_RANK[a] - REJECT_RANK[b],
);
/** 阻断效果的固定顺序。每条拒绝都带 `other_value`:被拒的记录不得让同键的另一个值上位。 */
const BLOCK_ORDER: readonly StatedBlock[] = ['other_value', 'same_value', 'future'];

/** 签发记录上的新键:恰为两种形状之一。 */
export type StatedMark =
  { stated_current: true } | { stated_reject: StatedReject; stated_blocks: readonly StatedBlock[] };

/** 命中的全部原因 -> 阻断效果。签发记录与没判成的提示共用。 */
export function blocksOf(hits: ReadonlySet<StatedReject>): readonly StatedBlock[] {
  const on: Readonly<Record<StatedBlock, boolean>> = {
    other_value: true,
    same_value: hits.has('stale_value'),
    future: hits.has('future'),
  };
  // MUTATION-ANCHOR: M-CUR-BLOCKS-ALL(只按主原因给阻断 -> 同时命中未来与旧值时丢掉同值阻断)
  return BLOCK_ORDER.filter((b) => on[b]);
}

export function markOf(hits: ReadonlySet<StatedReject>): StatedMark {
  const reason = STATED_REJECTS.find((r) => hits.has(r));
  if (reason === undefined) return { stated_current: true };
  return { stated_reject: reason, stated_blocks: blocksOf(hits) };
}

const MONTHS = [
  'jan(?:uary)?',
  'feb(?:ruary)?',
  'mar(?:ch)?',
  'apr(?:il)?',
  'may',
  'june?',
  'july?',
  'aug(?:ust)?',
  'sep(?:t(?:ember)?)?',
  'oct(?:ober)?',
  'nov(?:ember)?',
  'dec(?:ember)?',
];
const MONTH = MONTHS.join('|');
const YMD = /(?<!\d)(\d{4}) ?[-/.年] ?(\d{1,2}) ?[-/.月] ?(\d{1,2})(?!\d)(?: ?[日号])?/gu;
const COMPACT = /(?<!\d)((?:19|20)\d{2})(\d{2})(\d{2})(?!\d)/gu;
const MDY = new RegExp(
  `(?<![a-z])(${MONTH})\\.? (\\d{1,2})(?:st|nd|rd|th)?,? (\\d{4})(?!\\d)`,
  'gu',
);
const DMY = new RegExp(
  `(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)? (?:of )?(${MONTH})\\.?,? (\\d{4})(?!\\d)`,
  'gu',
);

/** 剔除写全且不晚于快照日的日期之后,还像日期的写法:缺年缺日、季度、相对时间、次序不明、占位。 */
const DOUBTS: readonly RegExp[] = [
  /(?:19|20)\d{2} ?[-/.年] ?\d{1,2}(?!\d{2})/u,
  /(?:19|20)\d{2} ?(?:年|财年|q[1-4]|h[12])/u,
  /(?<![a-z0-9])(?:q[1-4]|h[12])(?![a-z0-9])/u,
  /(?<![\d.,:#a-z_-])20[123]\d(?![\d%a-z_]|[.,:]\d| ?(?:个|条|次|人|元|件|行|字|毫秒|秒|分|(?:[kmgt]?i?b|ms|s|px|tokens?|items?|rows?|connections?)(?![a-z])))/u,
  /[〇零一二三四五六七八九]{4} ?年/u,
  /[上下]半年|(?<!每)(?<!每个)季度|年[初底末中]|月[初底末中]|[上中下]旬/u,
  /(?<!\d)\d{1,2} ?月(?![活球])/u,
  /(?<!个)[一二三四五六七八九十]{1,3}月(?!球)/u,
  /\d{1,2} ?[日号] ?(?:起|开始|前|后|之|生效|上线|截|止)/u,
  /(?<![\d/])(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12]\d|3[01])(?![\d/])/u,
  /(?<!\d)\d{1,2}[/-]\d{1,2}[/-]\d{2,4}(?!\d)/u,
  /(?<![\d.])\d{1,2} ?\. ?\d{1,2} ?\. ?(?:19|2\d)\d{2}(?![\d.]\d)/u,
  /(?:19|20)\d{2} ?[-/.年] ?[x?]|y{4}|(?<![a-z])[x?]{1,2} ?月/u,
  new RegExp(`(?<![a-z])(?:${MONTHS.filter((m) => m !== 'may').join('|')})(?![a-z])`, 'u'),
  /明天|后天|昨天|前天|今天|今日|昨日|明日|近日|明年|后年|去年|前年|今年|来年|[上下本这]个?(?:月|季|周|星期|版本|迭代|阶段)|下一?(?:版|期|阶段|迭代)/u,
  /未来|将来|近期|届时|到时|日后|今后|以后|最近/u,
  /(?<!每)(?<!每个)(?:周|星期|礼拜)[一二三四五六日末天]/u,
  /(?<![a-z])(?:tomorrow|yesterday|today|tonight|upcoming|soon|eventually|later|recently|future)(?![a-z])/u,
  /(?<![a-z])(?:next|last|this|coming|following|on|by) (?:day|week|month|quarter|year|release|version|sprint|phase|(?:mon|tues|wednes|thurs|fri|satur|sun)day)(?![a-z])/u,
  /(?<![a-z])(?:in|since|by|from|until|till|before|after|during|circa|around) (?:19|20)\d{2}(?!\d)/u,
];

const two = (s: string): string => s.padStart(2, '0');
function isRealDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(iso);
}
const monthNo = (name: string): string =>
  two(String(MONTHS.findIndex((m) => new RegExp(`^(?:${m})$`, 'u').test(name)) + 1));

/** 一段原文里的日期疑点。`dated`:这段话明说在写时间(文件开头的生效行),单独的年份与 may 也算日期。 `future`:有写全且晚于快照日的日期;`doubtful`:有不完整或无法判定的日期。 */
export function dateSignals(
  text: string,
  snapshotDate: string,
  dated = false,
): { future: boolean; doubtful: boolean } {
  if (!isRealDate(snapshotDate)) return { future: false, doubtful: true };
  let future = false;
  let doubtful = false;
  const judge = (iso: string): string => {
    if (!isRealDate(iso)) doubtful = true;
    else if (iso > snapshotDate) future = true;
    return '\u0000';
  };
  const rest = foldText(text)
    .replace(YMD, (_m, y: string, m: string, d: string) => judge(`${y}-${two(m)}-${two(d)}`))
    .replace(MDY, (_m, m: string, d: string, y: string) => judge(`${y}-${monthNo(m)}-${two(d)}`))
    .replace(DMY, (_m, d: string, m: string, y: string) => judge(`${y}-${monthNo(m)}-${two(d)}`))
    // 八位数字可能只是编号:真实日期才按日期判
    .replace(COMPACT, (all: string, y: string, m: string, d: string) =>
      isRealDate(`${y}-${m}-${d}`) ? judge(`${y}-${m}-${d}`) : all,
    );
  // MUTATION-ANCHOR: M-CUR-DATE-DOUBT(去掉 -> 「3 月起」「下季度」一类不完整日期被忽略)
  if (DOUBTS.some((re) => re.test(rest))) doubtful = true;
  // MUTATION-ANCHOR: M-CUR-HEAD-MAY(去掉 may -> `effective_from: May 5` 既不算日期也不算草案)
  if (dated && /(?<!\d)(?:19|2\d)\d{2}(?!\d)|(?<![a-z])may(?![a-z])/u.test(rest)) doubtful = true;
  return { future, doubtful };
}

/** 判定之前就能算出的部分:只看绑定结果与冻结原文,不看判定结论,也不看模型写的 `statement`。 */
export type StatedGuard = {
  /** 值被确定地否定:不请求判定、不签发,只留提示。 */
  negated: boolean;
  /** 草案命中(决定 `hedged`)。 */
  draft: boolean;
  hits: ReadonlySet<StatedReject>;
};

export function guardStated(b: BoundEvidence, ctx: StatedContext): StatedGuard {
  const w: GuardWindow = guardWindowOf(ctx.index, b.evidence.locator, b.quote);
  const texts = [...w.own.map((o) => w.text.slice(o.start, o.end)), ...w.context];
  const signals = valueSignals(w, b.value);
  // MUTATION-ANCHOR: M-CUR-HEAD-DATE(不看文件开头的生效行 -> 整份文件尚未生效也照常提升)
  const dates = [
    ...texts.map((t) => dateSignals(t, ctx.snapshot_date)),
    ...headEffectiveLines(w.head).map((t) => dateSignals(t, ctx.snapshot_date, true)),
  ];
  // MUTATION-ANCHOR: M-CUR-BOOLEAN(去掉 -> 是非类的值被提升)
  const boolean = isBooleanValue(b.value);
  // MUTATION-ANCHOR: M-CUR-DRAFT-WINDOW(只看引文 -> 前一单元、标题、引导段里的草案声明漏掉)
  // MUTATION-ANCHOR: M-CUR-HEAD-DRAFT(不看文件开头 -> `status: proposed` 的文件照常提升)
  // MUTATION-ANCHOR: M-CURN-CODE-MASK(不先遮住代码名 -> 反引号里的 `drafts/*.yaml` 被当成草案声明)
  const draft =
    texts.some((t) => hitsLexicon(maskCodeNames(t), DRAFT)) ||
    hitsLexicon(maskCodeNames(w.head), HEAD_DRAFT);
  const lateClaim = b.effective_date !== undefined && b.effective_date > ctx.snapshot_date;
  const checks: Partial<Record<StatedReject, boolean>> = {
    window: !w.complete || signals.truncated,
    draft,
    boolean,
    value_not_literal: !signals.literal,
    negation_unclear: signals.negationUnclear,
    stale_value: signals.staleValue,
    // MUTATION-ANCHOR: M-CUR-STALE-CONTEXT(去掉 -> 「旧版配置」标题下、已废弃文件里的值被提升)
    stale_context:
      signals.changedLater ||
      texts.some(
        (t) =>
          hitsLexicon(t, STALE) || hitsLexicon(t, STALE_WEAK) || /~~|<(?:del|s|strike)\b/i.test(t),
      ) ||
      hitsLexicon(w.head, HEAD_STALE),
    // MUTATION-ANCHOR: M-CUR-SCOPE-LITERAL(去掉 -> 自拟作用域的陈述被提升)
    scope: b.scope_claimed,
    // MUTATION-ANCHOR: M-CUR-WINDOW-FUTURE(去掉窗口一半 -> 候选漏报的未来日期不拦)
    future: lateClaim || dates.some((d) => d.future),
    date: dates.some((d) => d.doubtful),
  };
  const hits = new Set(STATED_REJECTS.filter((r) => checks[r] === true));
  // 布尔类的否定要看属性名的正反向,代码判断不了:不当作确定的否定
  return { negated: signals.negated && !boolean, draft, hits };
}

/** 加上判定结论里的两条(日期、生效声明),得出签发记录上的键。调用方保证四项必要判定都已 `supported`。 */
export function markStated(
  b: BoundEvidence,
  guard: StatedGuard,
  verdicts: Partial<Record<FieldName, Verdict>>,
): StatedMark {
  const hits = new Set(guard.hits);
  // MUTATION-ANCHOR: M-CUR-DATE-CLAIM(去掉 -> 日期不受支持的陈述照常提升)
  if (b.effective_date !== undefined && verdicts.effective_date !== 'supported') hits.add('date');
  // MUTATION-ANCHOR: M-CUR-EFFECTIVE-CLAIM(去掉 -> 自报已生效而未获支持的陈述照常提升)
  if (b.effective_claimed && verdicts.effective !== 'supported') hits.add('claim');
  return markOf(hits);
}
