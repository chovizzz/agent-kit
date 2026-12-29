/**
 * 被测发布版的只读取锚(CONTRACT §26 第 1 条):`kw eval --estimate --release <id>` 产出确认记录要抄的 `release_id` / `release_sha256`。
 * 与读取端同一套判定(状态一致性、已提交资格、信任锚、清单自摘要),但不写租约、不读页面;只服务 `local` 后端。
 * 输出只供负责人签字时抄录;真正的核对在装配里(打开发布版后比信任锚),抄错或发布版事后被换都在那里拒。
 */
import type { ValidatedConfig } from '../config/types.js';
import type { ReadOnlyFs } from '../fs/read-only.js';
import { fsPortOfReadOnly } from '../fs/read-only.js';
import { KwError } from '../ports/errors.js';
import { anchorFor, isEligible } from '../publish/checks.js';
import { isSafeId, layout } from '../publish/layout.js';
import { assertConsistent, checkReleaseTuple, loadState } from '../publish/state.js';
import type { TestedRelease } from '../realcorpus/records.js';
import {
  CONFIRMATION_VERSION_KEY,
  EVAL_CONFIRMATION_VERSION,
  isReleaseIdShape,
} from '../realcorpus/records.js';
import { assertBackendOpen, assertRealCorpusOpen } from './backends.js';

export async function testedReleaseAnchor(
  ro: ReadOnlyFs,
  cfg: ValidatedConfig,
  release_id: string,
): Promise<TestedRelease> {
  if (cfg.storage.backend !== 'local') {
    assertBackendOpen(cfg.storage.backend);
    assertRealCorpusOpen(cfg.storage.backend);
  }
  // 形状不对的值不回显(可能是误贴的别的内容)
  if (!isReleaseIdShape(release_id) || !isSafeId(release_id))
    throw new KwError('E_REFUSED', { reason: 'eval_args_invalid', flag: '--release' });
  const fs = fsPortOfReadOnly(ro);
  const l = layout(cfg.storage.local.root);
  const st = await loadState(fs, l, { checkRelease: false });
  assertConsistent(st, { allowPending: true, checkRelease: false });
  // MUTATION-ANCHOR: M-EVALBIND-ANCHOR-ELIGIBLE(不核资格 -> 没提交过的版本目录也能拿到「可签」的摘要)
  if (!isEligible(release_id, st)) throw new KwError('E_RELEASE_UNPUBLISHED', { release_id });
  const anchor = anchorFor(release_id, st);
  if (anchor === null) throw new KwError('E_RELEASE_TAMPERED', { reason: 'no_anchor' });
  // MUTATION-ANCHOR: M-EVALBIND-ANCHOR-TUPLE(不核清单 -> 目录已被换掉的发布版仍给出可签的摘要)
  if ((await checkReleaseTuple(fs, l, anchor)) !== 'ok')
    throw new KwError('E_RELEASE_TAMPERED', { reason: 'release_anchor' });
  return { release_id: anchor.release_id, release_sha256: anchor.release_sha256 };
}

/** 估算输出里的附加字段:确认记录 2 版除 `by` / `on` / 额度之外要照抄的三项(键名就是记录里的键名)。 */
export const confirmationFieldsOf = (t: TestedRelease): Record<string, unknown> => ({
  [CONFIRMATION_VERSION_KEY]: EVAL_CONFIRMATION_VERSION,
  release_id: t.release_id,
  release_sha256: t.release_sha256,
});
