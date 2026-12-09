/** 实体键 / 值规范化(CONTRACT §1.2、§9.2 P1):NFKC + 去首尾空白 + 折叠连续空白 + casefold。 */
export function normalizeText(s: string): string {
  return s.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

export function normalizeKey(s: string, mode: 'none' | 'trim_casefold' = 'trim_casefold'): string {
  return mode === 'none' ? s : normalizeText(s);
}

export function isRedactedText(s: string): boolean {
  return s.includes('[REDACTED:');
}
