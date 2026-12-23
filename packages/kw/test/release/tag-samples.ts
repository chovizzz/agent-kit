/** CONTRACT §21.2 第 1 条的 10 个样本:`[tag, 主包 v* 触发, kw-v* 触发, 合 kw 文法]`。 */
export const TAG_SAMPLES: readonly (readonly [string, boolean, boolean, boolean])[] = [
  ['v0.5.0', true, false, false],
  ['v0.1.0-rc.1', true, false, false],
  ['kw-v0.1.0', false, true, true],
  ['kw-v0.1.0-rc.0', false, true, true],
  ['kwv0.1.0', false, false, false],
  ['kw-0.1.0', false, false, false],
  ['kw-v0.1', false, true, false],
  ['kw-v01.0.0', false, true, false],
  ['kw-v0.1.0-beta.1', false, true, false],
  ['v-kw0.1.0', true, false, false],
];
