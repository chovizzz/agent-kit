import { describe, expect, it } from 'vitest';
import { FAKE_AWS_KEY, FAKE_GH_TOKEN } from './world.js';

// 夹具里的合成敏感标记改为运行时拼装(A10 全量脱敏扫描);这里钉死拼装结果的形状,防拼装时丢段 / 错位。
describe('合成敏感标记的拼装结果形状不变', () => {
  it('FAKE_AWS_KEY:AKIA + 16 位,共 20 字符', () => {
    expect(FAKE_AWS_KEY).toHaveLength(20);
    expect(FAKE_AWS_KEY.startsWith(['AK', 'IA'].join(''))).toBe(true);
    expect(FAKE_AWS_KEY.endsWith('ABCDEFGHIJKLMNOP')).toBe(true);
  });
  it('FAKE_GH_TOKEN:前缀 + 36 位,共 40 字符', () => {
    expect(FAKE_GH_TOKEN).toHaveLength(40);
    expect(FAKE_GH_TOKEN.startsWith(['gh', 'p_'].join(''))).toBe(true);
    expect(FAKE_GH_TOKEN.endsWith('q7R8')).toBe(true);
  });
});
