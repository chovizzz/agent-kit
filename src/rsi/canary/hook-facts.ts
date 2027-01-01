/**
 * W10b M3(W0-53 第 4.3、4.4 条):钩子侧的两个**纯判定**,worker 收集准入输入时用。不做 I/O;目标字节与账本由调用方经只读出口取得。
 *  - {@link canaryInstalledIn}:装的是不是当前形状的 canary 变体,只看目标文件,不看账本(账本只说明「当时写过」);
 *  - {@link rearmEvidence}:账本里最后一条未中止的记录是不是一次「决定之后」的 canary 安装(用户在前台显式重开)。
 */
import {
  latestCommitted,
  sourceOf,
  type HookShape,
  type HooksLedger,
} from '../../contracts/rsi-hooks.js';

/** 整文件型:目标字节恰等于当前形状的 canary 源码。合并型(claude)首发恒假;没有 canary 变体 / 目标不存在 = 假 */
export function canaryInstalledIn(shape: HookShape, target: Uint8Array | null): boolean {
  if (shape.kind !== 'file' || target === null) return false;
  const want = sourceOf(shape, 'canary');
  return want !== null && Buffer.from(want, 'utf8').equals(target);
}

/** 三个条件同时成立才算;时间不可解析 = 不算。严格大于决定时间:同一次安装在下一次失败之后不再触发 */
export function rearmEvidence(i: {
  readonly shape: HookShape;
  readonly ledger: HooksLedger;
  readonly decidedAt: string | null;
  readonly now: Date;
}): boolean {
  if (i.decidedAt === null) return false;
  const last = latestCommitted(i.ledger, i.shape.agent);
  if (last === undefined || last.op !== 'install' || last.status !== 'applied') return false;
  const canary = last.added.some(
    (e) => e.variant === 'canary' && e.shape_version === i.shape.shape_version,
  );
  if (!canary) return false;
  const decided = Date.parse(i.decidedAt);
  const at = Date.parse(last.at);
  return decided < at && at <= i.now.getTime();
}
