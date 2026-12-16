/**
 * 估算闸 `assertRealEstimateGate`(CONTRACT §19.16,S5.3b-1):`kw build --estimate` 对 `corpus: real` 的前置。
 * = G1 的两项纯配置检查(`scope`、适配器)+ `verifyRealCorpus`(G2–G5、G3 realpath、G7)+ G8 位置检查(只对它读到的两个文件:配置路径与语料锁)。
 * **不含** grant / 验收记录 / G6 审批 / 质量报告 / 预算确认 / 额度端口 / 凭据 / 端点——入参里没有这些的路径、摘要或端口,
 * 所以这个函数在类型层与运行时都拿不到它们;`estimate-deps` 闭包测试另证模块图里没有传输 / 适配器。
 * 返回品牌 `RealEstimatePass`:只含 `VerifiedCorpus` 与入口快照的配置 / 扫描策略,**不含**授权材料、审批、端点。
 */
import type { ValidatedConfig } from '../config/types.js';
import { deepFreeze } from '../eval/freeze.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { assertRealAdapter } from './approvals.js';
import { isInside } from '../paths/guard.js';
import { readControlledOutsideRoot } from './locations.js';
import { verifyRealCorpus } from './verified-corpus.js';
import type { VerifiedCorpus } from './verified-corpus.js';

export type RealEstimateGateInput = {
  cfg: ValidatedConfig;
  /** 本配置文件的绝对路径(G8:不得在语料根之下)。 */
  configPath: string;
  fs: FsPort;
  uid: number;
  toolRepoRoot: string;
  /** 语料锁的带外摘要(环境变量,经 `readLockPinOnly`)。 */
  lockPin: string;
};

declare const EST_PASS: unique symbol;
/** 估算闸通过物(品牌类型:只由 `assertRealEstimateGate` 签发)。 */
export type RealEstimatePass = {
  readonly [EST_PASS]: true;
  /** 入口快照(深拷贝并深冻结):估算全程只用它,不再读调用方可变的配置。 */
  readonly cfg: ValidatedConfig;
  readonly corpus: VerifiedCorpus;
  /** G7 实际使用的扫描策略(= `cfg.egress.scan` 的快照)。 */
  readonly scan: ValidatedConfig['egress']['scan'];
};
const issued = new WeakSet<object>();
export const isRealEstimatePass = (x: unknown): x is RealEstimatePass =>
  typeof x === 'object' && x !== null && issued.has(x);

const gate = (reason: string, part?: string): KwError =>
  new KwError('E_REAL_CORPUS_GATE', part === undefined ? { reason } : { reason, part });
const LOCK_MAX = 64 * 1024;

export async function assertRealEstimateGate(i: RealEstimateGateInput): Promise<RealEstimatePass> {
  // 入口(第一个 await 之前)一次性快照:配置深拷贝并深冻结、路径、uid、工具仓库根、带外摘要、端口按引用取一次
  const fs = i.fs;
  const uid = i.uid;
  const toolRepoRoot = i.toolRepoRoot;
  const configPath = i.configPath;
  const lockPin = i.lockPin;
  const cfg: ValidatedConfig = deepFreeze(structuredClone(i.cfg));
  const rc = cfg.egress.real_corpus;
  if (cfg.project.corpus !== 'real') throw gate('corpus');
  if (rc === undefined) throw new KwError('E_CORPUS_REAL_UNAVAILABLE');

  // ---- G1(只做纯配置检查,先于任何文件读取):scope、适配器 ----
  // MUTATION-ANCHOR: M-S53B-EST-G1-CHECKS(去掉 -> fake / claude-cli 或非 public_only 的 real 配置也能走完估算)
  if (rc.scope !== 'public_only') throw gate('scope');
  assertRealAdapter(cfg);

  // ---- 角色碰撞:估算永不读取的受控记录路径不得落在语料根之下(否则 `verifyRealCorpus` 会把它当语料文件打开读取);
  // 先于任何读取,只比字面路径(别名解析归完整闸的 G8;估算不碰这些文件,连 lstat 都不做) ----
  // 导出目录 = 语料锁所在目录(锁、锁摘要副本、语料根三项):受控记录落在其中,会被 `verifyRealCorpus` 当锁或导出文件读取
  const exportDir = rc.lock.path.slice(0, Math.max(rc.lock.path.lastIndexOf('/'), 1));
  // MUTATION-ANCHOR: M-S53B-EST-ROLE-CLASH(去掉 -> 受控记录路径指向白名单内文件时被当语料读取)
  for (const [role, p] of [
    ['owner_grant', rc.owner_grant.path],
    ['acceptance_record', rc.acceptance_record.path],
    ['budget_confirmation', rc.budget_confirmation.path],
    ['judge_quality_report', rc.judge_quality_report.path],
  ] as const)
    if (cfg.sources.some((src) => isInside(p, src.root)) || isInside(p, exportDir))
      throw gate('control_in_root', role);

  // ---- G2–G5、G3 realpath、G7:`verifyRealCorpus`(入参里没有授权材料 / 预算端口 / 凭据 / 传输) ----
  // MUTATION-ANCHOR: M-S53B-EST-SCAN-GATE(换成不含 G7 的校验 -> 命中扫描规则的语料也被估算)
  const corpus = await verifyRealCorpus({ cfg, fs, uid, toolRepoRoot, lockPin });

  // ---- G8:位置检查,只对本入口读到的两个文件(配置:只查位置,无带外摘要;锁:在通过复核的 fd 上再读一次,摘要仍等于带外摘要) ----
  // 配置不是信任根(§19.14 第 20 条):这里只证明位置在根外,不声称配置字节来自哪里
  // MUTATION-ANCHOR: M-S53B-EST-LOCATION(去掉 -> 位于语料根之下的配置路径 / 链接别名不被拒)
  await readControlledOutsideRoot(fs, corpus.source.root, [
    { role: 'config', path: configPath },
    { role: 'lock', path: rc.lock.path, maxBytes: LOCK_MAX, expectSha256: corpus.lockSha256 },
  ]);

  const pass = Object.freeze({ cfg, corpus, scan: cfg.egress.scan }) as unknown as RealEstimatePass;
  issued.add(pass);
  return pass;
}
