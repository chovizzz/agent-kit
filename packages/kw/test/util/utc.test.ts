import { describe, expect, it } from 'vitest';
import { isIsoDate, isUtcTimestamp } from '../../src/util/utc.js';

describe('utc 形状 + 日历校验', () => {
  it.each(['2026-12-13', '2024-02-29', '2000-01-01'])('日期 %s 合法', (s) => {
    expect(isIsoDate(s)).toBe(true);
  });
  it.each([
    '2026-99-99',
    '2026-02-31',
    '2025-02-29',
    '2026-13-01',
    '2026-1-1',
    '',
    '2026-12-13T00:00:00Z',
  ])('日期 %j 非法', (s) => {
    expect(isIsoDate(s)).toBe(false);
  });
  it.each(['2026-12-13T08:00:00Z', '2026-12-13T08:00:00.123Z', '2026-12-13T23:59:59Z'])(
    '时间戳 %s 合法',
    (s) => {
      expect(isUtcTimestamp(s)).toBe(true);
    },
  );
  it.each([
    '2026-99-99T00:00:00Z',
    '2026-12-13T:Z',
    '2026-12-13T24:00:00Z',
    '2026-12-13T08:60:00Z',
    '2026-12-13T08:00:00',
    '2026-12-13T08:00:00+08:00',
    '2026-12-13',
  ])('时间戳 %j 非法', (s) => {
    expect(isUtcTimestamp(s)).toBe(false);
  });
});
