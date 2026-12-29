/** 否定 / 草案 / 拟议词表(版本化;CONTRACT §5.4)。zh 子串匹配;en 词边界、大小写不敏感。 */
export const HEDGE_LEXICON_VERSION = 1;

export const HEDGE_ZH = [
  '不',
  '未',
  '没有',
  '非',
  '无需',
  '草案',
  '拟',
  '拟议',
  '计划',
  '待',
  '暂定',
  '可能',
  '考虑',
];
export const HEDGE_EN = [
  'not',
  'no longer',
  'never',
  'draft',
  'proposed',
  'pending',
  'tentative',
  'planned',
  'may',
  'might',
  'TBD',
  'WIP',
];

const EN_RE = new RegExp(
  `(?<![A-Za-z0-9_])(?:${HEDGE_EN.map((w) => w.replace(/ /g, '\\s+')).join('|')})(?![A-Za-z0-9_])`,
  'iu',
);

export function isHedgedText(text: string, language: 'zh' | 'en'): boolean {
  // MUTATION-ANCHOR: M-HEDGE
  if (language === 'zh') return HEDGE_ZH.some((w) => text.includes(w));
  return EN_RE.test(text);
}

/**
 * ---- 以下只用于 `stated` 来源(CONTRACT §24)。v1 词表与 `isHedgedText` 是 `explicit` 来源的签发规则,不得改动。----
 * 两种语言的词表总是都查。中文在去掉空白后按子串匹配,英文按字母数字边界匹配。
 * 词表只用合成夹具与 `judge-quality/dev.json` 调整。
 */
export const STATED_LEXICON_VERSION = 2;

/** 草案、拟议、将来时与不确定语气。`拟`、`未定` 另有排除写法,见 `DRAFT_ZH_RE`。 */
export const DRAFT_ZH_V2 = [
  '草案',
  '草稿',
  '草拟',
  '初稿',
  '拟议',
  '提案',
  '提议',
  '建议',
  '征求意见',
  '暂定',
  '待定',
  '待确认',
  '待审',
  '待批',
  '待评审',
  '待讨论',
  '待生效',
  '待实施',
  '有待',
  '尚待',
  '审批中',
  '审核中',
  '评审中',
  '讨论中',
  '规划中',
  '未决',
  '未批准',
  '未确认',
  '未生效',
  '未发布',
  '未上线',
  '尚未',
  '试行',
  '考虑',
  '可能',
  '或许',
  '也许',
  '大概',
  '似乎',
  '疑似',
  '猜测',
  '假设',
  '计划',
  '打算',
  '预计',
  '预期',
  '即将',
  '将要',
  '将于',
  '将会',
  '将在',
  '将从',
  '将改',
  '将被',
];
export const DRAFT_EN_V2 = [
  'draft',
  'drafts',
  'drafted',
  'proposed',
  'proposal',
  'proposals',
  'propose',
  'proposes',
  'suggested',
  'pending',
  'tentative',
  'tentatively',
  'provisional',
  'planned',
  'planning',
  'plan to',
  'plans to',
  'may',
  'might',
  'could',
  'maybe',
  'perhaps',
  'possibly',
  'probably',
  'likely',
  'considering',
  'under consideration',
  'under discussion',
  'under review',
  'in review',
  'awaiting',
  'awaits',
  'will',
  'going to',
  'intend to',
  'intends to',
  'if approved',
  'once approved',
  'subject to approval',
  'not yet',
  'to be determined',
  'to be confirmed',
  'to be decided',
  'TBD',
  'TBC',
  'TODO',
  'WIP',
];

/** 旧值标记,强:出现在值所在分句就足以说明这个值已经过时。 */
export const STALE_ZH = [
  '此前',
  '先前',
  '从前',
  '曾',
  '原为',
  '原来',
  '原先',
  '原本',
  '原值',
  '原定',
  '旧值',
  '旧版',
  '旧的',
  '老版',
  '上一版',
  '前一版',
  '历史值',
  '历史版本',
  '历史配置',
  '过时',
  '作废',
  '废弃',
  '废止',
  '弃用',
  '淘汰',
  '不再',
  '已停用',
  '已失效',
  '已过期',
  '已到期',
  '已下线',
  '已下架',
  '已取消',
  '已撤销',
  '已撤回',
  '已归档',
  '已替换',
  '被替',
  '被取代',
  '被撤销',
  '被撤回',
  '有效期至',
  '有效期到',
  '截至',
  '截止到',
  '为止',
  '当时',
];
export const STALE_EN = [
  'previously',
  'previous',
  'formerly',
  'former',
  'originally',
  'historically',
  'used to',
  'deprecated',
  'obsolete',
  'outdated',
  'superseded',
  'retired',
  'discontinued',
  'archived',
  'expired',
  'no longer',
  'legacy',
  'as of',
  'at the time',
  'prior to',
  'has been removed',
  'was removed',
];
/** 旧值标记,弱:也常有别的意思,只说明「陈旧与否不清」。 */
export const STALE_WEAK_ZH = [
  '之前',
  '以前',
  '过去',
  '早期',
  '历史',
  '旧',
  '临时',
  '暂时',
  '暂为',
  '撤销',
  '撤回',
];
export const STALE_WEAK_EN = [
  'was',
  'were',
  'had',
  'old',
  'until',
  'till',
  'temporary',
  'temporarily',
  'for now',
];

/** 改动动词:跟在值后面(同句)时,前面的值是改动之前的值。 */
export const CHANGE_ZH = [
  '改为',
  '改成',
  '改到',
  '改至',
  '调整为',
  '调整到',
  '调整至',
  '变更为',
  '变为',
  '变成',
  '更新为',
  '升级为',
  '升级到',
  '替换为',
  '换成',
  '换为',
  '提高到',
  '提升到',
  '提升至',
  '降到',
  '降至',
  '降低到',
  '迁移到',
  '迁移至',
];
export const CHANGE_EN = [
  'changed',
  'changes to',
  'replaced',
  'replaces',
  'raised',
  'lowered',
  'increased',
  'decreased',
  'reduced',
  'updated',
  'upgraded',
  'migrated',
  'switched',
  'moved',
];

/** 否定词。中文单字按子串匹配;`NEGATION_ZH_HARMLESS` 里的固定词先剔除。 */
export const NEGATION_ZH = ['不', '未', '没', '无', '非', '否', '勿', '莫', '禁止', '严禁', '拒绝'];
export const NEGATION_ZH_HARMLESS = ['非常', '不仅', '不但', '无论', '不论'];
export const NEGATION_EN = [
  'not',
  'no',
  'non',
  'never',
  'none',
  'neither',
  'nor',
  'without',
  'cannot',
  'dont',
  'doesnt',
  'isnt',
  'arent',
  'cant',
  'wont',
  'shouldnt',
  'mustnt',
  'didnt',
  'wasnt',
  'werent',
  'couldnt',
  'wouldnt',
  'hasnt',
  'havent',
  'hadnt',
  'forbid',
  'forbids',
  'forbidden',
  'prohibit',
  'prohibits',
  'prohibited',
  'disallow',
  'disallows',
  'disallowed',
  'ban',
  'banned',
  'deny',
  'denies',
  'denied',
  'unsupported',
  'invalid',
  'incorrect',
  'wrong',
  'false',
];
/** 比较类写法:含否定字,但说的是上下限,不是在否定这个值;只算「意味不清」。 */
export const BOUND_PHRASES = [
  '不超过',
  '不超出',
  '不多于',
  '不少于',
  '不低于',
  '不高于',
  '不大于',
  '不小于',
  '不晚于',
  '不早于',
  '不足',
  'no more than',
  'not more than',
  'no less than',
  'not less than',
  'no later than',
  'no fewer than',
  'not exceed',
  'not exceeding',
];
/** 驳斥语:否定的是别处的整句话。 */
export const REFUTE_ZH = [
  '不对',
  '不正确',
  '不准确',
  '不成立',
  '不属实',
  '不适用',
  '不可用',
  '并非如此',
  '有误',
  '误传',
  '是错误的',
  '都是错',
  '是错的',
];
export const REFUTE_EN = [
  'incorrect',
  'wrong',
  'untrue',
  'inaccurate',
  'myth',
  'misconception',
  'does not apply',
  'do not apply',
  'no longer applies',
  'no longer apply',
];

/** 文件开头(文件头元数据与前几行)的强标记:对整个文件生效,所以不收「可能」「计划」这类常用词。 */
export const HEAD_DRAFT_ZH = [
  '草案',
  '草稿',
  '初稿',
  '拟议',
  '提案',
  '提议',
  '征求意见',
  '暂定',
  '待定',
  '待确认',
  '待审',
  '待批',
  '待评审',
  '审批中',
  '审核中',
  '评审中',
  '讨论中',
  '未批准',
  '未生效',
  '尚未生效',
  '尚未批准',
];
export const HEAD_DRAFT_EN = [
  'draft',
  'drafted',
  'proposed',
  'proposal',
  'pending',
  'tentative',
  'provisional',
  'under review',
  'in review',
  'under discussion',
  'TBD',
  'WIP',
];
export const HEAD_STALE_ZH = [
  '作废',
  '废弃',
  '废止',
  '弃用',
  '过时',
  '已停用',
  '已失效',
  '已过期',
  '已归档',
  '已撤销',
  '已撤回',
  '不再维护',
  '不再适用',
  '被取代',
  '被替代',
  '有效期至',
  '有效期到',
  '到期日',
  '失效日期',
  '失效时间',
];
export const HEAD_STALE_EN = [
  'deprecated',
  'obsolete',
  'outdated',
  'superseded',
  'retired',
  'archived',
  'withdrawn',
  'rejected',
  'expired',
  'expires',
  'expiry',
  'expiration',
  'valid until',
  'valid_until',
  'valid-until',
  'valid till',
  'valid_till',
  'valid-till',
  'valid to',
  'valid_to',
  'valid-to',
  'end of life',
  'end-of-life',
  'end_of_life',
  'no longer maintained',
];

/** 匹配前的统一写法:NFKC、小写、去掉不可见字符与强调符、折叠空白。 */
export function foldText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{Cf}*`]/gu, '')
    .replace(/\s+/gu, ' ');
}

export type Lexicon = { zh: RegExp | null; en: RegExp | null };

const esc = (w: string): string => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const zhRe = (words: readonly string[]): RegExp | null =>
  words.length === 0 ? null : new RegExp(words.map(esc).join('|'), 'u');
const enRe = (words: readonly string[]): RegExp | null =>
  words.length === 0
    ? null
    : new RegExp(
        `(?<![a-z0-9])(?:${words.map((w) => esc(w.toLowerCase())).join('|')})(?![a-z0-9])`,
        'u',
      );

/** 「模拟」「虚拟」「拟合」「拟人」不是拟议;「未定义」不是未定。 */
const DRAFT_ZH_RE = new RegExp(
  `${DRAFT_ZH_V2.map(esc).join('|')}|(?<![模虚])拟(?![合人])|未定(?!义)`,
  'u',
);
export const DRAFT: Lexicon = { zh: DRAFT_ZH_RE, en: enRe(DRAFT_EN_V2) };
export const STALE: Lexicon = { zh: zhRe(STALE_ZH), en: enRe(STALE_EN) };
export const STALE_WEAK: Lexicon = { zh: zhRe(STALE_WEAK_ZH), en: enRe(STALE_WEAK_EN) };
export const CHANGE: Lexicon = { zh: zhRe(CHANGE_ZH), en: enRe(CHANGE_EN) };
export const REFUTE: Lexicon = { zh: zhRe(REFUTE_ZH), en: enRe(REFUTE_EN) };
export const HEAD_DRAFT: Lexicon = { zh: zhRe(HEAD_DRAFT_ZH), en: enRe(HEAD_DRAFT_EN) };
export const HEAD_STALE: Lexicon = { zh: zhRe(HEAD_STALE_ZH), en: enRe(HEAD_STALE_EN) };

export function hitsLexicon(text: string, lex: Lexicon): boolean {
  const folded = foldText(text);
  // 中文去掉空白再查:换行、空格不能把一个词切开
  return lex.zh?.test(folded.replace(/ /g, '')) === true || lex.en?.test(folded) === true;
}

/** 「不断增长」不是否定;「不断开」「不断电」是。 */
const HARMLESS_RE = new RegExp(
  `${NEGATION_ZH_HARMLESS.map(esc).join('|')}|不断(?!开(?![发启展拓])|连(?!续)|[电网链言线流供裂])`,
  'gu',
);
const NEG_ZH_RE = zhRe(NEGATION_ZH) as RegExp;
const NEG_EN_SRC = `(?<![a-z0-9])(?:${NEGATION_EN.map(esc).join('|')}|[a-z]{1,8}n['\u2019]t)(?![a-z0-9])`;
const NEG_EN_RE = new RegExp(NEG_EN_SRC, 'u');
const BOUND_RE = new RegExp(BOUND_PHRASES.map(esc).join('|'), 'gu');

function negated(folded: string, drop: RegExp | null): boolean {
  const zh = folded.replace(/ /g, '');
  const cut = (t: string): string => (drop === null ? t : t.replace(drop, '\u0000'));
  return NEG_ZH_RE.test(cut(zh).replace(HARMLESS_RE, '\u0000')) || NEG_EN_RE.test(cut(folded));
}

/** 有任何否定词(比较类写法也算)。 */
export function hasNegation(text: string): boolean {
  return negated(foldText(text), null);
}

/** 去掉比较类写法之后仍有否定词。 */
export function hasPlainNegation(text: string): boolean {
  return negated(foldText(text), BOUND_RE);
}

const AFTER_ZH_RE = new RegExp(
  `^(?:已|也|仍|均|都|就|又|还|则|是|经|被)*(?:${NEGATION_ZH.map(esc).join('|')})`,
  'u',
);
const AFTER_EN_RE = new RegExp(
  `^ ?(?:(?:is|are|was|were|has|have|had|be|been|also|still|already|which|that|does|do|did) )*${NEG_EN_SRC}`,
  'u',
);

/** 否定词紧跟在开头(中间只允许空白、引号与虚词):「5 已不允许」「5 is not allowed」。 */
export function startsWithNegation(text: string): boolean {
  const folded = foldText(text)
    // 引号去掉,词中间的撇号留着(isn't)
    .replace(/["“”「」『』_~]|(?<![a-z])['’‘]|['’‘](?![a-z])/gu, '')
    .replace(BOUND_RE, '\u0000');
  const zh = folded.replace(/ /g, '').replace(BOUND_RE, '\u0000').replace(HARMLESS_RE, '\u0000');
  return AFTER_ZH_RE.test(zh) || AFTER_EN_RE.test(folded);
}
