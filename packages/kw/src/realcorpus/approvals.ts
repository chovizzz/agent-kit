/**
 * G1(适配器)与 G6(单一类别 + 用途审批)(CONTRACT §19.2)。
 * 用途集合是**封闭**的:`build` = {extract, verify};`eval` 另加 `answer`。**`curate` 不在任何集合里**(§19.12 ①:
 * `corpus: real` 的构建不得发出 curate 请求;G6 / G11 没有为它列审批用途,故默认拒)。
 */
import { checkApproval } from '../approval/check.js';
import type { Purpose } from '../approval/check.js';
import type { ValidatedConfig } from '../config/types.js';
import { KwError } from '../ports/errors.js';

export type RealKind = 'build' | 'eval';
export type RealPurpose = 'extract' | 'verify' | 'answer';

// MUTATION-ANCHOR: M-CURATE-REAL-OFF(把 curate 加进任一集合 -> 真语料构建出现 curate 用途)
export const REAL_PURPOSES: Readonly<Record<RealKind, readonly RealPurpose[]>> = Object.freeze({
  build: Object.freeze(['extract', 'verify'] as const),
  eval: Object.freeze(['extract', 'verify', 'answer'] as const),
});

const gate = (reason: string, part?: string): KwError =>
  new KwError('E_REAL_CORPUS_GATE', part === undefined ? { reason } : { reason, part });

/** G1:适配器 ∈ {gateway, claude-api};`claude-cli`(沿 X4)与 `fake` 在 `corpus: real` 下拒。 */
export function assertRealAdapter(cfg: Pick<ValidatedConfig, 'model'>): void {
  if (cfg.model.adapter !== 'gateway' && cfg.model.adapter !== 'claude-api') throw gate('adapter');
}

/** G6:`allow_categories` 恰为 `[锁的类别]`;各用途都有覆盖 端点 + base_path + account + 类别 且未过期的审批。 */
export function assertRealApprovals(i: {
  cfg: Pick<ValidatedConfig, 'egress' | 'model'>;
  category: string;
  endpoint: string;
  kind: RealKind;
  now: Date;
}): readonly RealPurpose[] {
  const cats = i.cfg.egress.allow_categories;
  // MUTATION-ANCHOR: M-RC-ONE-CATEGORY
  if (cats.length !== 1 || cats[0] !== i.category) throw gate('category');
  const account = i.cfg.model.account;
  if (account === undefined) throw gate('approval', 'account');
  for (const purpose of REAL_PURPOSES[i.kind]) {
    const r = checkApproval(
      i.cfg.egress.approvals,
      { adapter: i.cfg.model.adapter, endpoint: i.endpoint, account },
      [i.category],
      // `answer` 在 Approval.purpose 枚举里要到 S5.3 才加入(§19.2 G6 / §19.10);此前配置无法携带它,eval 的 G6 恒不过(fail-closed)
      purpose as Purpose,
      i.now,
    );
    if (!r.ok) throw gate('approval', purpose);
  }
  return REAL_PURPOSES[i.kind];
}
