/**
 * 真语料 build 的闸后装配件(CONTRACT §19.15,S5.3):只消费 `RealCorpusPass`(品牌类型,只由 `assertRealCorpusGate` 签发)。
 * - 前置 a:语料从**闸返回的同一份已验证字节**读取,不按路径重读;
 * - 最终出站正文扫描:真装配必带,扫描配置取自已通过 G7 的 `cfg.egress.scan`。
 * 本块内 CLI 恒停在闸(`real-gate.ts`),这里的函数只在通过物存在时可达(离线通过物的测试)。
 */
import { isRealCorpusPass } from '../realcorpus/gate.js';
import type { RealCorpusPass } from '../realcorpus/gate.js';
import { ANSWER_TEMPLATES } from '../eval/answer-prompt.js';
import { deepFreeze } from '../eval/freeze.js';
import { KwError } from '../ports/errors.js';
import { createScanner } from '../scan/scanner.js';
import type { Scanner } from '../scan/scanner.js';
import { componentPathScanner, realScanner } from '../realcorpus/scan.js';
import { createSealedFs } from '../source/sealed-fs.js';
import { createSourceReader } from '../source/reader.js';
import type { SourceReader } from '../source/reader.js';
import { createProvenance } from '../model/provenance.js';
import type { Provenance } from '../model/provenance.js';
import { judgePromptOf } from '../model/judge.js';
import { extractSystemOf } from '../model/extract.js';
import type { ExtractPromptCfg } from '../model/extract.js';
import type { FsPort } from '../ports/fs.js';
import type { SourceSubject } from '../ports/types.js';
import type { CliHost } from './host.js';

const badPass = (): KwError => new KwError('E_REAL_CORPUS_GATE', { reason: 'pass' });

/**
 * 真构建的**全部**文件 I/O 所用的 fs(CONTRACT §19.15):语料根之下由通过物的私有副本字节回答且只读;根之外的每个路径先过输出别名检查
 * (状态锁、账本、缓存、日志、快照、发布目录预置为指向语料根的符号链接也写不进语料根)。
 */
export function sealedFsOf(base: FsPort, pass: RealCorpusPass): FsPort {
  if (!isRealCorpusPass(pass)) throw badPass();
  return createSealedFs(base, {
    root: pass.corpus.source.root,
    rootIdentity: pass.corpus.source.rootIdentity,
    files: pass.corpus.files,
  });
}

/**
 * 读取器:语料根之下的枚举 / 打开 / 读取全部由通过物里的私有副本字节提供(`createSealedFs`),
 * 底层文件系统只服务根之外的路径(快照写入 `data_dir`)。真装配拿不到按路径读语料的 reader。
 * 路径扫描按组件(与 G7 同口径,否则真白名单里的长路径会被整串熵规则静默拒收);
 * 冻结结果必须与已验证的锁**精确相等**(路径集合、逐文件摘要、无拒收 / 跳过),否则 `snapshot_mismatch`——
 * build 不得在 G4 的精确相等之后又悄悄少文件或换字节。
 */
export function sealedSourceReaderOf(
  host: Pick<CliHost, 'fs' | 'clock'>,
  pass: RealCorpusPass,
  dryRun: boolean,
): SourceReader {
  if (!isRealCorpusPass(pass)) throw badPass();
  // MUTATION-ANCHOR: M-S53-SEALED-BYTES(改回 host.fs -> build / 切块再按路径读盘,核后换文件即绕过闸)
  const fs = sealedFsOf(host.fs, pass);
  const inner = createSourceReader({
    fs,
    clock: host.clock,
    // 扫描策略取自通过物(G7 实际用的那份),不取可变的调用方配置
    pathScanner: componentPathScanner(pass.scan),
    ...(dryRun ? { dryRun } : {}),
  });
  // 键类型显式为 string:冻结结果里的 path 是普通字符串,不是模板字面量类型
  const want = new Map<string, string>(
    pass.corpus.lock.files.map((f): [string, string] => [
      `${pass.corpus.source.id}/${f.path}`,
      f.sha256,
    ]),
  );
  return {
    async freeze(c, gen) {
      // 调用方给的配置必须仍指向通过物里的同一个语料根(否则覆盖层不覆盖它,读取会落到底层按路径读盘)
      const only = c.sources[0];
      if (
        c.sources.length !== 1 ||
        only === undefined ||
        only.root !== pass.corpus.source.root ||
        only.rootIdentity !== pass.corpus.source.rootIdentity ||
        only.id !== pass.corpus.source.id
      )
        throw new KwError('E_REAL_CORPUS_GATE', { reason: 'snapshot_mismatch' });
      // 入口(首个 await 之前)一次性取副本并固定:源列表**由通过物的源构造**(不用调用方的数组),其余配置深冻结副本;
      // reader 跨 await 遍历的是这份固定副本,调用方之后追加 / 改写源或路径都不进入读取
      // MUTATION-ANCHOR: M-S53-SOURCES-PINNED(改回 inner.freeze(c, gen) -> 过闸后调用方在枚举期间追加源,读取器读到闸外文件)
      const pinned = deepFreeze({
        ...structuredClone({ ...c, sources: [] }),
        sources: [structuredClone(pass.corpus.source)],
      }) as typeof c;
      const snap = await inner.freeze(pinned, gen);
      const got = snap.manifest.files;
      // MUTATION-ANCHOR: M-S53-SNAPSHOT-EXACT(不核冻结结果与锁的精确相等 -> 拒收 / 跳过的文件让 build 静默少文件)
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

/** 真路径里请求逻辑路径的扫描器:与 G7 / 路径读取同口径(组件熵 + 完整路径自定义规则),策略同样取自通过物。 */
export function outboundPathScannerOf(pass: RealCorpusPass): Scanner {
  if (!isRealCorpusPass(pass)) throw badPass();
  return componentPathScanner(pass.scan);
}

/** 真路径:内置规则 + 自定义词 / 正则、不含熵的出站扫描器(扫原文,配合路径口径;策略取自通过物)。 */
export function outboundNoEntropyScannerOf(pass: RealCorpusPass): Scanner {
  if (!isRealCorpusPass(pass)) throw badPass();
  realScanner(pass.scan); // 配置形状与 G7 同一道检查(on_hit / 内置 / 熵开启)
  return createScanner({ ...pass.scan, entropy: { ...pass.scan.entropy, enabled: false } });
}

/** 真路径的出站扫描器:扫描策略 = 通过物携带的、G7 实际使用的那份(内置规则 / 熵 / 自定义词)。 */
export function outboundScannerOf(pass: RealCorpusPass): Scanner {
  if (!isRealCorpusPass(pass)) throw badPass();
  // MUTATION-ANCHOR: M-S53-OUTBOUND-POLICY-BOUND(改回取调用方 cfg -> 闸后放宽配置即可放宽出站扫描)
  return createScanner(pass.scan);
}

/**
 * 主体声明与两份系统模板成对给出(§29):声明取自**通过物**(验收记录核过的那一份),模板版本取自配置视图;
 * 一边有一边没有 = 调用方的配置已不是过闸的那份,拒。
 */
function subjectWiring(
  pass: RealCorpusPass,
  extractCfg: ExtractPromptCfg,
): { verify_system: string; subject: { subject?: SourceSubject } } {
  const s = pass.corpus.source.subject;
  const declared = extractCfg.declared_subject === true;
  // MUTATION-ANCHOR: M-SUBJ-PROV-PAIRED(去掉 -> 过闸后改配置的声明,模板与声明各用一份)
  if (declared !== (s !== undefined))
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'sources_currency' });
  return {
    verify_system: judgePromptOf(declared).system,
    subject: s === undefined ? {} : { subject: s },
  };
}

/**
 * 真路径的来源标签实例(§19.16,G11 前半):上下文 = 闸通过物里的 grant 摘要 + 已验证语料(锁)摘要;锁内文件集合与判定模板
 * 取自通过物 / 源码常量;抽取模板由本函数按调用方给的已校验配置视图经 `extractSystemOf` 生成(与估算 / 真实请求同源;入参是配置视图而不是任意文本)。每次装配新建一个实例 = 登记为空(不持久化来源证据)。
 */
export function provenanceOf(pass: RealCorpusPass, extractCfg: ExtractPromptCfg): Provenance {
  if (!isRealCorpusPass(pass)) throw badPass();
  const w = subjectWiring(pass, extractCfg);
  return createProvenance({
    grantSha256: pass.grant_sha256,
    corpusSha256: pass.corpus.lockSha256,
    files: new Map(
      pass.corpus.lock.files.map((f): [string, string] => [
        `${pass.corpus.source.id}/${f.path}`,
        f.sha256,
      ]),
    ),
    // MUTATION-ANCHOR: M-EXT2-PROVENANCE-TEMPLATE-INSIDE(改回收调用方给的任意串 / 取别的模板 -> 来源模板与真实请求脱钩;拦截靠类型、provenance-deps 依赖闸与 provenance-build 的来源模板断言)
    templates: { extract_system: extractSystemOf(extractCfg), verify_system: w.verify_system },
    ...w.subject,
  });
}

/**
 * 真评测的来源标签实例(CONTRACT §25):授权摘要与语料锁摘要取自通过物;文件键是**题集锁**的语料路径(对照臂摘录按它核),
 * 题面取自冻结题集。`answer` 之外的槽位模板照给,但评测装配没有那两种用途的授权。
 */
export function evalProvenanceOf(pass: RealCorpusPass, extractCfg: ExtractPromptCfg): Provenance {
  if (!isRealCorpusPass(pass) || pass.kind !== 'eval' || pass.frozen === undefined) throw badPass();
  const w = subjectWiring(pass, extractCfg);
  return createProvenance({
    grantSha256: pass.grant_sha256,
    corpusSha256: pass.corpus.lockSha256,
    files: new Map(pass.frozen.lock.corpus.map((e): [string, string] => [e.path, e.sha256])),
    templates: { extract_system: extractSystemOf(extractCfg), verify_system: w.verify_system },
    ...w.subject,
    answer: {
      templates: ANSWER_TEMPLATES,
      questions: new Map(pass.frozen.questions.map((q): [string, string] => [q.id, q.question])),
    },
  });
}
