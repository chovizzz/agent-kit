/**
 * 真语料构建的来源现行口径核对(CONTRACT §24 第 5 条):核的是**将要使用的封存口径**,不是当前配置——
 * 普通构建 = 通过物里的来源(封存读取器只用它,§19.15);`--rebuild` = 快照清单。
 * `assertCurrencyApproved` 在登记之前调用(不符即拒,零登记零请求);`sealedCurrencyGuardOf` 交给流水线,
 * 在切块之前对实际打开的那份清单再核一次(两次打开之间快照被替换也不会用未核过的口径)。
 */
import type { ValidatedConfig } from '../config/types.js';
import { openRebuildSnapshot } from '../pipeline/pipeline.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import type { Manifest } from '../ports/types.js';
import { sourcesCurrencyPinned } from '../realcorpus/currency-pin.js';
import type { CurrencySource } from '../realcorpus/currency-pin.js';
import { isRealCorpusPass } from '../realcorpus/gate.js';
import type { RealCorpusPass } from '../realcorpus/gate.js';

function assertPass(pass: RealCorpusPass): void {
  if (!isRealCorpusPass(pass)) throw new KwError('E_REAL_CORPUS_GATE', { reason: 'pass' });
}
function check(pass: RealCorpusPass, sources: readonly CurrencySource[]): void {
  assertPass(pass);
  if (!sourcesCurrencyPinned(pass.sources_currency_sha256, sources))
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'sources_currency' });
}

export async function assertCurrencyApproved(
  fs: FsPort,
  cfg: ValidatedConfig,
  pass: RealCorpusPass,
  rebuildSnapshotId: string | undefined,
): Promise<void> {
  // MUTATION-ANCHOR: M-CUR-PASS-FIRST(去掉 -> 伪造的通过物先被解引用或先打开快照,不再报 pass)
  assertPass(pass);
  // MUTATION-ANCHOR: M-CUR-ACCEPT-SEALED(重建改核当前配置 / 通过物来源 -> 旧快照的 stated 不受验收记录约束)
  const sources =
    rebuildSnapshotId === undefined
      ? [pass.corpus.source]
      : (await openRebuildSnapshot(cfg, fs, rebuildSnapshotId)).manifest.sources;
  check(pass, sources);
}

export function sealedCurrencyGuardOf(pass: RealCorpusPass): (manifest: Manifest) => void {
  return (manifest) => check(pass, manifest.sources);
}
