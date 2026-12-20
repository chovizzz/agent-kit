/** 红阶段桩:全放行(先红后绿;实现见下一提交)。 */
export const GATE_ENTRIES = [
  'scripts/build-payload.mjs',
  'scripts/check-publish.mjs',
  'scripts/tgz-digest.mjs',
  'scripts/check-release-tgz.mjs',
];
export const GATE_LIB_DIR = 'scripts/lib/';
export function verifyWorktreeBinding() {
  return undefined;
}
