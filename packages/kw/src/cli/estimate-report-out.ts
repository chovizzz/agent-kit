/**
 * 估算报告落盘(CONTRACT §19.21,S5.2b-1;组合根层):`D/eval/estimate-build-<plan_sha256>.json`;S5.2b-2(§19.22)起对 `RunPlan` 泛化,eval 计划落 `estimate-eval-<plan_sha256>.json`,
 * 其余口径(位置守卫 / link 发布 / 幂等 / 冲突)完全相同。
 * 文件名只由计划摘要决定(不收用户路径)。位置守卫沿用答题账本目录的口径:`checkOutput`(工具仓库 / git 树 / 符号链接祖先)、
 * 与每个语料根的字面 / realpath / 大小写 + NFC 折叠三种重叠检查、私有目录 0700、父目录与 `data_dir` 的目录项同步。
 * 写入 = 临时文件(create_excl 0600、写全、fsync)-> `link` 到目标(不覆盖)-> `fsyncDir` -> 尽力删本次自己的临时文件:
 * 目标只由 `link` 一步出现且内容已落盘,不存在「半份报告」。目标已存在 -> 读回逐字节比对:相等零写入;不等
 * `report_exists_mismatch`,**不删不覆盖**。已存在且相等的路径上没有任何写类 fs 调用(含 `fsyncDir`)。
 * 已存在的目标只读不改,所以不做追加路径那种单链接(`nlink`)检查:并发发布方在 `link` 与删临时名之间会让链接数短暂为 2。
 */
import { randomBytes } from 'node:crypto';
import type { ValidatedConfig } from '../config/types.js';
import { readSmallFile, writeNewFile } from '../fs/util.js';
import { PathGuard, overlaps } from '../paths/guard.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsExistsError, FsNotFoundError } from '../ports/fs.js';
import { estimateReportName, renderEstimateReport } from '../realcorpus/estimate-report.js';
import type { ReportSink } from '../realcorpus/estimate-report.js';
import type { BuildPlan, RunPlan } from '../realcorpus/run-plan.js';
import { planDigest } from '../realcorpus/run-plan.js';

export type ReportOutDeps = {
  fs: FsPort;
  uid: number;
  toolRepoRoot: string;
  cfg: ValidatedConfig;
  /** 临时文件名随机部分(测试可注入;缺省取随机字节)。 */
  nonce?: () => string;
};

const gate = (reason: string): KwError => new KwError('E_REAL_CORPUS_GATE', { reason });
const fold = (p: string): string => p.normalize('NFC').toLowerCase();

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** 已存在的目标:叶子检查(常规文件 / 属主 / 权限)、单链接、逐字节相等才算「已落盘」;否则 `report_exists_mismatch`。 */
async function assertExistingEquals(
  fs: FsPort,
  guard: PathGuard,
  target: string,
  bytes: Uint8Array,
): Promise<void> {
  await guard.checkLeaf(target);
  // 不做单链接检查:已存在的目标只读不改(无「经别名改到另一个对象」的风险),而并发发布方在 `link` 之后、删临时名之前
  // 目标的链接数短暂为 2,拒绝它会把合法并发误判成错误
  const st = await fs.lstat(target);
  // 长度不等必不相等:不读入(也让读取上限恒等于期望长度)
  // MUTATION-ANCHOR: M-RUNPLAN-REPORT-NOCLOBBER(已存在且不等时覆盖 / 删除 -> 磁盘字节变化;此处必须抛而不是放行)
  if (st.size !== bytes.length) throw gate('report_exists_mismatch');
  let got: Uint8Array | null;
  try {
    got = await readSmallFile(fs, target, bytes.length);
  } catch {
    throw gate('report_exists_mismatch');
  }
  if (got === null || !sameBytes(got, bytes)) throw gate('report_exists_mismatch');
}

export async function writeEstimateReport(
  d: ReportOutDeps,
  plan: RunPlan,
): Promise<{ written: boolean }> {
  const fs = d.fs;
  const dataDir = d.cfg.paths.data_dir;
  const sha = planDigest(plan);
  const bytes = renderEstimateReport(plan);
  const guard = new PathGuard({
    fs,
    uid: d.uid,
    toolRepoRoot: d.toolRepoRoot,
    allowInsideGit: d.cfg.paths.allow_inside_git,
  });
  const dir = `${dataDir}/eval`;
  const real = await guard.checkOutput(dir);
  for (const root of d.cfg.sources.map((s) => s.root)) {
    const realRoot = await guard.resolveTarget(root);
    // MUTATION-ANCHOR: M-RUNPLAN-REPORT-LOCATION(只比字面路径 / 去掉折叠比较 -> 符号链接或大小写别名的 data_dir 把报告写进语料根)
    if (
      overlaps(dir, root) ||
      overlaps(real, realRoot) ||
      overlaps(fold(real), fold(realRoot)) ||
      overlaps(fold(dir), fold(root))
    )
      throw new KwError('E_PATH_OVERLAP', { what: 'estimate_report' });
  }
  const target = `${real}/${estimateReportName(plan.kind, sha)}`;
  let exists = true;
  try {
    await fs.lstat(target);
  } catch (e) {
    if (!(e instanceof FsNotFoundError)) throw e;
    exists = false;
  }
  // MUTATION-ANCHOR: M-RUNPLAN-REPORT-IDEMPOTENT(已存在且相等仍改写 / 更新 mtime / 补 fsyncDir -> 第二次运行的写类调用计数 > 0)
  if (exists) {
    await assertExistingEquals(fs, guard, target, bytes);
    return { written: false };
  }
  await guard.createPrivateDir(real);
  await fs.fsyncDir(real.slice(0, real.lastIndexOf('/')));
  const tmp = `${real}/.tmp-${(d.nonce ?? (() => randomBytes(8).toString('hex')))()}`;
  try {
    await writeNewFile(fs, tmp, bytes);
    try {
      // MUTATION-ANCHOR: M-RUNPLAN-REPORT-LINK-PUBLISH(改成直接 create_excl 写目标 -> 崩溃留半份报告,下次被当作冲突)
      await fs.link(tmp, target);
    } catch (e) {
      if (!(e instanceof FsExistsError)) throw e;
      // 并发的另一进程先发布了:读回比对,相等不算写入,不等 = 冲突
      await assertExistingEquals(fs, guard, target, bytes);
      return { written: false };
    }
    await fs.fsyncDir(real);
    return { written: true };
  } finally {
    // 只清自己本次创建的临时名(最大努力);残留的临时名不被读取
    try {
      await fs.unlink(tmp);
    } catch {
      // 忽略
    }
  }
}

export function createEstimateReportSink<P extends RunPlan = BuildPlan>(
  d: ReportOutDeps,
): ReportSink<P> {
  return { commit: (plan) => writeEstimateReport(d, plan) };
}
