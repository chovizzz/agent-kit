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
