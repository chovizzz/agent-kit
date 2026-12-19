/**
 * 估算用的封存读取器(CONTRACT §19.16,S5.3b-1):只收 `RealEstimatePass`(估算闸通过物,不含授权 / 审批 / 端点),
 * 语料字节来自通过物里已验证的那一份(`createSealedFs` 覆盖层),不按路径重读盘。
 * 与 `real-build.ts` 的 `sealedSourceReaderOf`(收完整闸通过物)是并列的另写版本,**不改旧函数**;三道保护各自带过来:
 * 源列表在入口固定、冻结结果与锁精确相等、路径按组件扫描。`dryRun` 恒真(不写快照、不分配代际)。
 */
import type { ValidatedConfig } from '../config/types.js';
import { deepFreeze } from '../eval/freeze.js';
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import { isRealEstimatePass } from '../realcorpus/estimate-gate.js';
import type { RealEstimatePass } from '../realcorpus/estimate-gate.js';
import type { VerifiedCorpus } from '../realcorpus/verified-corpus.js';
import { componentPathScanner } from '../realcorpus/scan.js';
import { createSealedFs } from '../source/sealed-fs.js';
import { createSourceReader } from '../source/reader.js';
import type { SourceReader } from '../source/reader.js';

export function sealedReaderFromVerified(
  io: { fs: FsPort; clock: Clock },
  pass: RealEstimatePass,
): SourceReader {
  if (!isRealEstimatePass(pass)) throw new KwError('E_REAL_CORPUS_GATE', { reason: 'pass' });
  return sealedReaderOfCorpus(io, pass.corpus, pass.scan);
}

/**
 * 同一份读取器,入参是已验证的语料与扫描策略(S5.2c-1b:`kw build|eval` 完整闸的 G9 位置重算运行计划时,手里是 `VerifiedCorpus` 而不是估算通过物)。
 * 语料字节仍来自已验证的那一份,不按路径重读盘;品牌核对由 `sealedReaderFromVerified` 做,本函数的调用方自己负责入参来自闸。
 */
export function sealedReaderOfCorpus(
  io: { fs: FsPort; clock: Clock },
  corpus: VerifiedCorpus,
  scanCfg: ValidatedConfig['egress']['scan'],
): SourceReader {
  // MUTATION-ANCHOR: M-S53B-EST-SEALED-BYTES(改回 io.fs -> 估算再按路径读盘,闸后换文件即绕过闸)
  const fs = createSealedFs(io.fs, {
    root: corpus.source.root,
    rootIdentity: corpus.source.rootIdentity,
    files: corpus.files,
  });
  const inner = createSourceReader({
    fs,
    clock: io.clock,
    pathScanner: componentPathScanner(scanCfg),
    dryRun: true,
  });
  const want = new Map<string, string>(
    corpus.lock.files.map((f): [string, string] => [`${corpus.source.id}/${f.path}`, f.sha256]),
  );
  return {
    async freeze(c, gen) {
      const only = c.sources[0];
      if (
        c.sources.length !== 1 ||
        only === undefined ||
        only.root !== corpus.source.root ||
        only.rootIdentity !== corpus.source.rootIdentity ||
        only.id !== corpus.source.id
      )
        throw new KwError('E_REAL_CORPUS_GATE', { reason: 'snapshot_mismatch' });
      // 源列表由通过物的源构造(不用调用方的数组),其余配置深冻结副本;读取器遍历的是这份固定副本
      // MUTATION-ANCHOR: M-S53B-EST-SRC-PINNED(改回 inner.freeze(c, gen) -> 调用方在枚举期间追加源,读到闸外文件)
      const pinned = deepFreeze({
        ...structuredClone({ ...c, sources: [] }),
        sources: [structuredClone(corpus.source)],
      }) as typeof c;
      const snap = await inner.freeze(pinned, gen);
      const got = snap.manifest.files;
      // MUTATION-ANCHOR: M-S53B-EST-SNAP-EXACT(不核冻结结果与锁的精确相等 -> 拒收 / 跳过的文件让估算静默少文件)
      const exact =
        snap.manifest.rejected.length === 0 &&
        snap.manifest.skipped.length === 0 &&
        got.length === want.size &&
        got.every((f) => want.get(f.path) === f.frozen_sha256);
      if (!exact) throw new KwError('E_REAL_CORPUS_GATE', { reason: 'snapshot_mismatch' });
      return snap;
    },
  };
}
