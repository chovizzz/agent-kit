import { EXPERIMENTAL_NOTE } from '../adapters/claude-cli.js';
import { assertBackendOpen, assertRealCorpusOpen } from './backends.js';
import { cmdPull } from './pull.js';
import { remoteTargetIdOf } from './remote-wiring.js';
import { cmdPublish, publishFlagsOf } from './publish.js';
import { readOnlyFsOf } from '../fs/read-only.js';
import { mkdirs } from '../fs/util.js';
import { runInit } from '../init/init.js';
import { estimateBuild } from '../pipeline/estimate.js';
import { runBuild } from '../pipeline/pipeline.js';
import { KwError } from '../ports/errors.js';
import type { ValidatedConfig } from '../config/types.js';
import { canonicalJson } from '../util/hash.js';
import { parseArgs } from './args.js';
import type { Command } from './args.js';
import { summaryOf, writeDeviationReport } from './deviation-report.js';
import {
  approveAndConstruct,
  approveForRegisteredBuild,
  guardOf,
  sourceReaderOf,
  wirePipeline,
} from './compose.js';
import type { RealCorpusPass } from '../realcorpus/gate.js';
import type { EvalPlan } from '../realcorpus/run-plan.js';
import type { SyntheticPlan } from '../realcorpus/synthetic-plan.js';
import {
  outboundNoEntropyScannerOf,
  provenanceOf,
  outboundPathScannerOf,
  outboundScannerOf,
  sealedFsOf,
  sealedSourceReaderOf,
} from './real-build.js';
import { createEstimateReportSink } from './estimate-report-out.js';
import { runRealEstimate } from './real-estimate.js';
import { cmdEvalFake, evalArgsOf } from './eval-run.js';
import { evalEstimateArgsOf } from './eval-estimate-args.js';
import { evalRealFlagsOf } from './eval-real-flags.js';
import { cmdEvalFreeze, evalFreezeArgsOf } from './eval-freeze.js';
import { budgetTotalArgsOf, runBudgetTotal } from './budget-total.js';
import { confirmationFieldsOf, testedReleaseAnchor } from './release-anchor.js';
import { runRealEvalEstimate } from './real-eval-estimate.js';
import { cmdEvalReal, realEvalPortsOf } from './real-eval.js';
import { assembleRealBuild, assembleRealEval } from './real-gate.js';
import type { CliHost } from './host.js';
import { cmdCorpusExport } from './corpus-export.js';
import { cmdEvalJudge } from './eval-judge.js';
import { budgetFail, registryRootPinned } from '../realcorpus/records.js';
import { assembleSyntheticBatch } from './synthetic-gate.js';
import { hasRegistryFlags, syntheticFlagsOf } from './synthetic-flags.js';
import { runJudgeEstimate } from './judge-estimate.js';
import { cmdLeakScan } from './leak-scan.js';
import {
  buildRegistryOf,
  buildStartInputOf,
  registryRootVerifierOf,
  toolCommitShaOf,
} from './attempt-wire.js';
import type { RealWire } from './attempt-wire.js';
import { buildIdOfRun, runBuildAttempt } from './build-attempt.js';
import { assertCurrencyApproved, sealedCurrencyGuardOf } from './currency-approval.js';
import { buildFlagsOf, hasBuildRegistryFlags } from './build-flags.js';
import type { BuildFlags } from './build-flags.js';
import { extractPromptCfgOf, extractPromptVersionOf } from '../model/extract.js';
import { judgePromptOf } from '../model/judge.js';
import { declaresSubject } from '../util/source-subject.js';
import { cmdMcp } from './mcp.js';
import { runRemoteStoreMain } from './remote-store.js';
import {
  cmdRemotePurge,
  cmdRemoteStatus,
  purgeAssemblyOf,
  remotePurgeFlagsOf,
} from './remote-purge.js';
import { cmdSetup } from './setup.js';
import { forgetConfig, loadConfig, readConfig, seenConfigOf, statusOf } from './status.js';
import { errorLine } from './error-line.js';
import type { ErrorRoots } from './error-line.js';
import { versionRequestOf, versionText } from './version.js';

/** `kw status` 在「配置有效而尚无已发布版本」时的退出码(§12.3)。 */
export const EXIT_NO_RELEASE = 9;

function emit(host: CliHost, json: boolean, fields: Record<string, unknown>): void {
  if (json) {
    host.stdout(canonicalJson(fields) + '\n');
    return;
  }
  // 文本形态也只写一次(逐键多次写会让中途失败的输出停在半份;§19.16 第 1 条「stdout 只一次输出」)
  const text = Object.entries(fields)
    .map(
      ([k, v]) => `${k}: ${typeof v === 'object' && v !== null ? canonicalJson(v) : String(v)}\n`,
    )
    .join('');
  if (text !== '') host.stdout(text);
}

/** 真语料 build 的登记输入(§19.26-w9):旗标(已校验形状)+ 登记根核验器;与 `pass` 成对出现,缺一 = 拒。 */
export type RealBuildRun = {
  readonly flags: BuildFlags;
  /** 登记根核验器(每个登记入口开头核一次);生产 = 子进程一侧的 `registryRootVerifierOf`。 */
  readonly verifyRoot: (root: string) => Promise<void>;
  /** 中止信号(缺省 = 无);生产宿主目前没有信号来源。 */
  readonly signal?: AbortSignal;
};

export async function cmdBuild(
  hostIn: CliHost,
  cfg: ValidatedConfig,
  c: Extract<Command, { cmd: 'build' }>,
  json: boolean,
  /** 仅真语料:闸签发的通过物(只经 `assembleRealBuild` 的回调到达)。有它 = 审批范围取 `pass.purposes`、读封存字节、带出站扫描。 */
  pass?: RealCorpusPass,
  /** 仅真语料:登记输入(与 `pass` 成对;真路径没有它 = 没有登记 = 拒,不退回无登记的真装配)。 */
  real?: RealBuildRun,
): Promise<number> {
  // 成对核对先于一切(含适配器装配):真路径必带登记输入,夹具路径不得带
  // MUTATION-ANCHOR: M-WIRE-BUILD-REAL-PAIRED(去掉 -> 真路径漏传登记输入时静默退回无登记的真装配)
  if ((pass === undefined) !== (real === undefined))
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'attempt_wiring' });
  // 真路径:整个构建(状态锁 / 账本 / 缓存 / 日志 / 快照 / 发布)的文件 I/O 都经封存覆盖层:根下只读、根外先过输出别名检查
  // MUTATION-ANCHOR: M-S53-BUILD-IO-GUARDED(改回 hostIn -> data_dir/state 等子目录预置为指向语料根的链接时,构建写入落进语料根)
  const host: CliHost =
    pass === undefined ? hostIn : { ...hostIn, fs: sealedFsOf(hostIn.fs, pass) };
  // 步骤 1:审批核对先于适配器构造;失败即停(适配器工厂未被调用)
  const approved =
    pass === undefined
      ? await approveAndConstruct(cfg, host)
      : approveForRegisteredBuild(cfg, host, pass);
  const readerOf = (dryRun: boolean): ReturnType<typeof sourceReaderOf> =>
    pass === undefined ? sourceReaderOf(host, dryRun) : sealedSourceReaderOf(host, pass, dryRun);
  if (c.estimate) {
    const est = await estimateBuild({
      cfg,
      fs: host.fs,
      clock: host.clock,
      source: readerOf(true),
      adapter: approved.adapter,
    });
    emit(host, json, {
      estimate: est.total,
      extract_tokens: est.extract_tokens,
      verify_tokens: est.verify_tokens,
      curate_tokens: est.curate_tokens,
      chunks: est.chunks,
      over: est.over,
      ...(cfg.model.adapter === 'claude-cli' ? { experimental: EXPERIMENTAL_NOTE } : {}),
    });
    // 构建/每日/单次调用任一上限超限 -> 4(fail-closed:构建时该调用必被 Denied(call))
    return est.over.build || est.over.daily || est.over.call ? 4 : 0;
  }
  // 远端后端:目的地形状(缺 user -> E_CONFIG_HALF 等)在任何本机写之前核;传输在装配处构造(remote-wiring.ts)
  if (cfg.storage.backend !== 'local') remoteTargetIdOf(cfg, host.env);
  // 真正要跑了才做有副作用的准备(claude-cli 的本次运行专用沙箱);--estimate 在上面已返回
  await approved.prepare?.();
  const guard = guardOf(cfg, host);
  await guard.createPrivateDir(cfg.paths.data_dir);
  await guard.createPrivateDir(cfg.storage.local.root);
  await mkdirs(host.fs, `${cfg.paths.data_dir}/ledger`);
  // 真路径:build_id = buildIdOfRun(额度身份, run_id)(取代 b<时间>-<nonce>);夹具路径沿用旧形
  const buildId =
    pass !== undefined && real !== undefined
      ? buildIdOfRun(pass.budget.quota_id, real.flags.run_id)
      : `b${host.clock.now().toISOString().replace(/\D/g, '').slice(0, 14)}-${host.proc.newNonce()}`;
  // 估算(上界)在构建前取一次;取不到则不写报告(报告是尽力而为,不影响构建)
  // --rebuild 复用历史快照:这里的估算只会读当前源,与账本里的实绩不是同一输入,所以不出报告
  const est =
    c.rebuild !== undefined
      ? null
      : await estimateBuild({
          cfg,
          fs: host.fs,
          clock: host.clock,
          source: readerOf(true),
          adapter: approved.adapter,
        }).catch(() => null);
  const pipelineOf = (attempt: RealWire | null): ReturnType<typeof wirePipeline> =>
    wirePipeline(
      cfg,
      host,
      approved,
      buildId,
      pass === undefined
        ? undefined
        : {
            source: readerOf(false),
            outbound: outboundScannerOf(pass),
            outboundPath: outboundPathScannerOf(pass),
            outboundNoEntropy: outboundNoEntropyScannerOf(pass),
            provenance: provenanceOf(pass, extractPromptCfgOf(cfg)),
            attempt,
          },
    );
  const exec = async ({
    deps,
    cacheStats,
    close,
  }: ReturnType<typeof wirePipeline>): Promise<{
    s: Awaited<ReturnType<typeof runBuild>>;
    dev: Awaited<ReturnType<typeof writeDeviationReport>> | null;
  }> => {
    let s;
    try {
      s = await runBuild(deps, {
        ...(c.rebuild !== undefined ? { rebuildSnapshotId: c.rebuild } : {}),
        ...(pass !== undefined ? { assertSealed: sealedCurrencyGuardOf(pass) } : {}),
      });
    } catch (e) {
      // 失败路径也写报告(例如抽取阶段预算耗尽);写失败不得盖掉原错误
      // MUTATION-ANCHOR: M-DEV-REPORT(失败路径不写报告)
      if (est !== null)
        await writeDeviationReport(host, cfg, buildId, est, cacheStats()?.hits ?? 0);
      throw e;
    } finally {
      // 远端会话随构建结束(含失败)关闭;local = 空操作
      close();
    }
    const dev =
      est === null
        ? null
        : await writeDeviationReport(host, cfg, buildId, est, cacheStats()?.hits ?? 0);
    return { s, dev };
  };
  let out;
  if (pass === undefined || real === undefined) {
    out = await exec(pipelineOf(null));
  } else {
    const p = pass;
    const flags = real.flags;
    const startedAt = host.clock.now().toISOString();
    const commit = toolCommitShaOf(host.env);
    const start = buildStartInputOf({
      run_id: flags.run_id,
      model: p.models.extract,
      adapter: p.judge.adapter,
      protocol: p.protocol ?? 'default',
      wire_version: p.judge.wire_version,
      endpoint_origin_sha256: p.judge.endpoint_origin_sha256,
      extract_prompt_version: extractPromptVersionOf(extractPromptCfgOf(cfg)),
      judge_prompt_version: judgePromptOf(declaresSubject(cfg.sources)).version,
      started_at: startedAt,
      quota_id: p.budget.quota_id,
      plan_sha256: p.budget.plan_sha256,
      confirmation_sha256: p.budget.confirmation_sha256,
      corpus_commit_sha: p.grant.commit_sha,
      corpus_lock_sha256: p.corpus.lockSha256,
      tool_commit_sha: commit,
    });
    // 登记根钉住(§20.13 第 2 条):验收记录带登记根摘要时,登记之前核 --registry-root,不符即拒(零登记零请求)
    if (!registryRootPinned(p.registry_root_sha256, flags.registry_root, 'optional'))
      throw new KwError('E_REAL_CORPUS_GATE', { reason: 'registry_root' });
    // 来源现行口径(§24 第 5 条):登记之前核将要使用的封存口径,不符即拒(零登记零请求)
    // MUTATION-ANCHOR: M-CUR-ACCEPT-BEFORE-REGISTER(去掉 / 挪到登记之后 -> 零登记用例红)
    await assertCurrencyApproved(host.fs, cfg, p, c.rebuild);
    // 登记写入经封存覆盖层的 fs:登记根若落在语料根之内(只读)则写不进去,fail-closed
    const registry = buildRegistryOf({
      fs: host.fs,
      uid: host.uid,
      root: flags.registry_root,
      verifyRoot: real.verifyRoot,
    });
    out = await runBuildAttempt({
      registry,
      start,
      now: () => host.clock.now(),
      warn: (line) => host.stderr(line),
      ...(real.signal !== undefined ? { signal: real.signal } : {}),
      wire: (cap) => {
        const wired = pipelineOf({
          attempt: cap,
          run_id: flags.run_id,
          // MUTATION-ANCHOR: M-WIRE-BUILD-QUOTA-DEP(不给主账本闸传 quota / 传别的额度 -> 额度层不生效,同源属性红)
          quota: { id: p.budget.quota_id, maxTokens: p.budget.cap_tokens },
        });
        return {
          run: () => exec(wired),
          denied: () => [
            ...wired.deps.denials.extract(),
            ...wired.deps.denials.verify(),
            ...wired.deps.denials.curate(),
          ],
          charged: async () => (await wired.budget.usage(buildId)).build_charged,
        };
      },
    });
  }
  const { s, dev } = out;
  emit(host, json, {
    release_id: s.release_id,
    facts: s.counts,
    gaps: s.gaps,
    usage: {
      build: s.usage.build_charged,
      today: s.usage.day_charged,
      build_max: s.usage.build_max,
      daily_max: s.usage.daily_max,
    },
    parse_params_drift: s.parse_params_drift,
    // 只在有漂移时出键:没有漂移的构建输出与之前相同
    ...(s.currency_drift > 0 ? { currency_drift: s.currency_drift } : {}),
    // 只在封存清单含 `stated` 来源时出键(§24 第 20 条)
    ...(s.current_stated !== undefined ? { current_stated: s.current_stated } : {}),
    // 远端后端:发布后镜像再同步的结果(§20.4;stale 不改变发布结果)
    ...(s.mirror !== undefined ? { mirror: s.mirror } : {}),
    ...(dev === null
      ? {}
      : { deviation_report: dev.file, deviation_summary: summaryOf(dev.report) }),
    ...(cfg.model.adapter === 'claude-cli' ? { experimental: EXPERIMENTAL_NOTE } : {}),
  });
  return 0;
}

/** 错误行渲染用的已知目录:配置读出来之后才有 data_dir / 存放目录 / 语料根(校验期抛的错只认宿主给的几类)。 */
function rootsOf(host: CliHost): ErrorRoots {
  const cfg = seenConfigOf(host);
  return {
    ...(cfg === undefined
      ? {}
      : {
          dataDir: cfg.paths.data_dir,
          storeRoot: cfg.storage.local.root,
          sourceRoots: cfg.sources.map((s) => s.root),
        }),
    toolRepoRoot: host.toolRepoRoot,
    cwd: host.cwd,
    homeDir: host.homeDir,
  };
}

/** CLI 入口:返回退出码(§12);所有环境经 `host` 注入,本函数不读 process。 */
export async function runCli(argv: readonly string[], host: CliHost): Promise<number> {
  forgetConfig(host);
  // `kw --version`(§21.6):先于一切分派;只写 stdout,不读配置 / 环境 / 文件。带别的参数 = E_CONFIG(退出码 2)
  try {
    const v = versionRequestOf(argv);
    if (v !== null) {
      host.stdout(versionText(v));
      return 0;
    }
  } catch (e) {
    if (!(e instanceof KwError)) throw e;
    // MUTATION-ANCHOR: M-ERRLINE-VERSION
    host.stderr(errorLine(e, rootsOf(host)));
    return e.exitCode;
  }
  // `kw leak-scan`:自己的旗标解析与统一脱敏错误映射(不经 `parseArgs`:`--` 之后是目标子命令的参数,其中的 `--config` 不是本命令的)
  if (argv[0] === 'leak-scan') return await cmdLeakScan(host, argv.slice(1));
  // `kw remote-store --stdio`(§20.5):stdout 是帧通道,不经统一错误输出
  if (argv[0] === 'remote-store')
    return await runRemoteStoreMain(argv.slice(1), {
      io: host.remoteStoreIo,
      fs: host.fs,
      uid: host.uid,
      toolRepoRoot: host.toolRepoRoot,
      clock: host.clock,
      host: host.proc.host,
      pid: host.proc.pid,
      isPidAlive: (p) => host.proc.isPidAlive(p),
      sleep: (ms) => host.proc.sleep(ms),
      newNonce: () => host.proc.newNonce(),
      after: (ms, fn) => host.scheduler.after(ms, fn),
    });
  try {
    const p = parseArgs(argv);
    const c = p.command;
    switch (c.cmd) {
      case 'init': {
        const out = c.out !== undefined && !c.out.startsWith('/') ? `${host.cwd}/${c.out}` : c.out;
        const r = await runInit(
          {
            name: c.name ?? '',
            ...(out !== undefined ? { out } : {}),
            fixture: c.fixture,
            force: c.force,
          },
          {
            fs: host.fs,
            homeDir: host.homeDir,
            toolRepoRoot: host.toolRepoRoot,
            uid: host.uid,
            fixtureRoot: host.fixtureRoot,
          },
        );
        emit(host, p.json, { written: r.path });
        return 0;
      }
      case 'build': {
        const { cfg, configPath } = await readConfig(host, p.config);
        if (cfg.project.corpus !== 'real') {
          // MUTATION-ANCHOR: M-RUNPLAN-WRITE-REPORT-REAL-ONLY(非 real 带 --write-report 不拒 -> 夹具路径静默忽略旗标,用例红)
          if (c.writeReport) throw new KwError('E_REFUSED', { reason: 'write_report_real_only' });
          // MUTATION-ANCHOR: M-WIRE-BUILD-FIXTURE-NO-FLAGS(夹具路径带登记旗标不拒 -> 旗标被静默忽略,用例红)
          if (hasBuildRegistryFlags(c))
            throw new KwError('E_REFUSED', { reason: 'registry_flags_gated_only' });
          return await cmdBuild(host, cfg, c, p.json);
        }
        // 真语料 `--estimate`(S5.3b-1,§19.16):窄入口(只读 fs、只读语料锁一个 pin、不读 key / 端点、无工厂、零写入);
        // `--rebuild` 在它之前拒(估算不复用历史快照)。真 build 必经闸(§19.15),通过物只在闸的回调里存在
        if (c.estimate) {
          if (c.rebuild !== undefined)
            throw new KwError('E_REAL_CORPUS_GATE', { reason: 'rebuild' });
          const r = await runRealEstimate(
            {
              env: host.env,
              fs: readOnlyFsOf(host.fs),
              clock: host.clock,
              uid: host.uid,
              toolRepoRoot: host.toolRepoRoot,
            },
            cfg,
            configPath,
            // 写端口只在带 `--write-report` 时构造(默认路径零写入);它不进估算入口的五键能力面
            c.writeReport
              ? createEstimateReportSink({
                  fs: host.fs,
                  uid: host.uid,
                  toolRepoRoot: host.toolRepoRoot,
                  cfg,
                })
              : undefined,
          );
          emit(host, p.json, r.fields);
          if (r.report !== undefined) host.stderr(`report ${r.report}\n`);
          return r.exit;
        }
        // `--rebuild` 复用历史 staged 快照,不经封存读取器,字节不受本次闸批准 -> 真路径恒拒(§19.15 第 7 条)
        // MUTATION-ANCHOR: M-S53-REAL-NO-REBUILD(放行 --rebuild -> 历史快照的字节绕过本次闸的锁绑定)
        if (c.rebuild !== undefined) throw new KwError('E_REAL_CORPUS_GATE', { reason: 'rebuild' });
        // 远端后端的真语料构建(§20.0 / §20.13 第 1 条,§20.8 次序):在闸读取任何材料、任何连接之前按两张开门表拒
        // MUTATION-ANCHOR: M-WIRE-REAL-REMOTE-EARLY(去掉 -> 真语料 + ssh 先走闸读取材料,拒绝来得更晚)
        if (cfg.storage.backend !== 'local') {
          assertBackendOpen(cfg.storage.backend);
          assertRealCorpusOpen(cfg.storage.backend);
        }
        // 登记旗标(§19.26-w9):先于 assembleRealBuild——校验失败时没有读过任何环境变量(pin / 端点 / key)
        const flags = buildFlagsOf(c);
        const verifyRoot = registryRootVerifierOf(host, cfg);
        return await assembleRealBuild(host, cfg, configPath, (pass) =>
          cmdBuild(host, cfg, c, p.json, pass, { flags, verifyRoot }),
        );
      }
      case 'status': {
        // `--remote`(§20.18):只报撤销清除状态;同 remote-purge 经 `readConfig`(不读语料),不读本机存放目录
        // MUTATION-ANCHOR: M-ST-REMOTE-DISPATCH
        if (c.remote === true)
          return await cmdRemoteStatus((await readConfig(host, p.config)).cfg, { host });
        const r = await statusOf(host, await loadConfig(host, p.config));
        emit(host, p.json, r.fields);
        return r.exit === 9 ? EXIT_NO_RELEASE : r.exit;
      }
      case 'setup':
        return await cmdSetup(host, p.config, c.target, c.args, (f) => emit(host, p.json, f));
      case 'pull':
        return await cmdPull(host, await loadConfig(host, p.config), (f) => emit(host, p.json, f));
      case 'publish': {
        // 旗标先于读配置(§20.13a A:缺 / 非法 -> E_CONFIG{publish_usage},零读写)
        const flags = publishFlagsOf(c.flags);
        return await cmdPublish(await loadConfig(host, p.config), flags);
      }
      case 'remote-purge': {
        // 旗标先于读配置;清除不读语料,真语料配置同样可用(不经 loadConfig 的 cli_not_wired)
        const flags = remotePurgeFlagsOf(c);
        const { cfg } = await readConfig(host, p.config);
        return await cmdRemotePurge(cfg, flags, {
          clock: host.clock,
          emit: (f) => emit(host, p.json, f),
          // 生产删除端口(§20.19):ssh 经帧协议清除;不注入 -> 库层缺省 not_wired
          // MUTATION-ANCHOR: M-RP-WIRE
          assemble: purgeAssemblyOf(host),
        });
      }
      case 'mcp':
        return await cmdMcp(host, await loadConfig(host, p.config), c.release);
      case 'eval-judge': {
        // `--estimate`(S5.2c-2,§19.25):合成批计划与估算的窄入口,只收 real 配置;非估算入口见下(§19.26-w6 分流)
        if (c.estimate) {
          const { cfg } = await readConfig(host, p.config);
          // MUTATION-ANCHOR: M-SYNBATCH-JUDGE-EST-REAL-ONLY(非 real 带 --estimate 不拒 -> 夹具路径静默出报告,用例红)
          if (cfg.project.corpus !== 'real')
            throw new KwError('E_REFUSED', { reason: 'judge_estimate_real_only' });
          const r = await runJudgeEstimate(
            { fs: readOnlyFsOf(host.fs), fixtureRoot: host.fixtureRoot },
            cfg,
            // 写端口只在带 `--write-report` 时构造(默认路径零写入)
            c.writeReport
              ? createEstimateReportSink<SyntheticPlan>({
                  fs: host.fs,
                  uid: host.uid,
                  toolRepoRoot: host.toolRepoRoot,
                  cfg,
                })
              : undefined,
          );
          emit(host, p.json, r.fields);
          if (r.reports !== undefined)
            host.stderr(
              `report judge_quality ${r.reports.judge_quality}\nreport smoke ${r.reports.smoke}\n`,
            );
          return r.exit;
        }
        // 非估算入口(§19.26-w6):先读配置(不读 api_key_env / endpoint_env、不触网),再按配置分流:
        //   带 `egress.synthetic_batch` -> 受闸入口(三个旗标必带;生产装配恒停 port_not_wired);
        //   无该块的 real 配置 -> `synth_unconfigured`(取代旧的 cli_not_wired;零写入、零工厂);
        //   无该块的非 real 配置 -> 旧路径(仅回环 + 夹具重放),带任一新旗标 -> `registry_flags_gated_only`。
        // MUTATION-ANCHOR: M-WIRE-NONEST-REAL(real 配置非估算仍报 cli_not_wired 或放行未经闸 -> 契约订正用例红)
        const { cfg, configPath } = await readConfig(host, p.config);
        if (cfg.egress.synthetic_batch !== undefined) {
          const r = await assembleSyntheticBatch(host, cfg, configPath, syntheticFlagsOf(c));
          emit(host, p.json, r.fields);
          if (r.fail !== null) throw new KwError('E_EVAL_JUDGE_FAIL', { reasons: r.fail });
          return 0;
        }
        if (cfg.project.corpus === 'real') throw budgetFail('synth_unconfigured');
        // MUTATION-ANCHOR: M-WIRE-LEGACY-LOOPBACK-ONLY(旧路径放行新旗标 / 对 real 放行 -> 旗标互斥用例红)
        if (hasRegistryFlags(c))
          throw new KwError('E_REFUSED', { reason: 'registry_flags_gated_only' });
        await cmdEvalJudge(host, cfg, (f) => emit(host, p.json, f));
        return 0;
      }
      case 'corpus-export':
        await cmdCorpusExport(host, c, (f) => emit(host, p.json, f));
        return 0;
      case 'eval-freeze': {
        const a = evalFreezeArgsOf(c, p.config);
        const { cfg, configPath } = await readConfig(host, p.config);
        await cmdEvalFreeze(host, cfg, configPath, a, (f) => emit(host, p.json, f));
        return 0;
      }
      case 'budget-total': {
        const a = budgetTotalArgsOf(c, p.config);
        const { cfg } = await readConfig(host, p.config);
        const { env, uid, toolRepoRoot } = host;
        const r = await runBudgetTotal(
          { env, fs: readOnlyFsOf(host.fs), uid, toolRepoRoot },
          cfg,
          a,
        );
        emit(host, p.json, r.fields);
        return r.exit;
      }
      case 'eval': {
        // `--estimate`(S5.2b-2,§19.22):只估不跑的窄入口,旗标集合与 `kw eval` 互斥,先于 `evalArgsOf`
        if (c.estimate) {
          const ea = evalEstimateArgsOf(c, p.config);
          const { cfg, configPath } = await readConfig(host, p.config);
          // MUTATION-ANCHOR: M-EVALEST-REAL-ONLY(非 real 带 --estimate 不拒 -> 夹具路径静默走估算入口)
          if (cfg.project.corpus !== 'real')
            throw new KwError('E_REFUSED', { reason: 'eval_estimate_real_only' });
          // 带 `--release`:只读取锚(不写租约),先于估算与落盘;不带则行为与输出不变
          const tested =
            c.release === undefined
              ? undefined
              : await testedReleaseAnchor(readOnlyFsOf(host.fs), cfg, c.release);
          const r = await runRealEvalEstimate(
            {
              env: host.env,
              fs: readOnlyFsOf(host.fs),
              clock: host.clock,
              uid: host.uid,
              toolRepoRoot: host.toolRepoRoot,
            },
            cfg,
            configPath,
            ea,
            // 写端口只在带 `--write-report` 时构造(默认路径零写入);它不进估算入口的五键能力面
            c.writeReport
              ? createEstimateReportSink<EvalPlan>({
                  fs: host.fs,
                  uid: host.uid,
                  toolRepoRoot: host.toolRepoRoot,
                  cfg,
                })
              : undefined,
          );
          emit(host, p.json, {
            ...r.fields,
            ...(tested !== undefined ? confirmationFieldsOf(tested) : {}),
          });
          if (r.report !== undefined) host.stderr(`report ${r.report}\n`);
          return r.exit;
        }
        // 旗标先校验(缺 -> E_REFUSED,不读配置、不碰 env);`--config` 必须显式给(不回退 KW_CONFIG)
        const a = evalArgsOf(c, p.config);
        const { cfg, configPath } = await readConfig(host, p.config);
        // 三个真评测旗标:real 必带且形状合法,夹具带了就拒;都在读任何 env 之前(此处返回 null = 夹具)
        // MUTATION-ANCHOR: M-EVALWIRE-FLAGS(挪到过闸之后 -> 缺发布版 / 登记旗标时已经读过环境变量)
        const real = evalRealFlagsOf(c, cfg.project.corpus);
        // 真语料(§27):同真 build 的完整闸,额度端口与计划重算取评测自己的那一份;过闸后才进真装配。非 real:只许夹具 + fake / 回放适配器
        if (real !== null) {
          const { release_id, ...flags } = real;
          const verifyRoot = registryRootVerifierOf(host, cfg);
          // MUTATION-ANCHOR: M-EVALWIRE-PORTS(不传额度件 -> 恒停 port_not_wired;换成放行的端口 -> 未签预算也发请求)
          const ports = realEvalPortsOf(host, cfg);
          const paths = {
            lock: a.evalLock,
            lockDigest: a.evalLockSha256,
            questions: a.questions,
            controlScript: a.controlScript,
          };
          // MUTATION-ANCHOR: M-EVALWIRE-GATED(绕过 assembleRealEval 直接装配 -> 真评测不经闸)
          return await assembleRealEval(
            host,
            cfg,
            configPath,
            { paths, evalMaxTokens: a.evalMaxTokens, ports },
            (pass) =>
              cmdEvalReal(host, cfg, a, pass, { flags, release_id, verifyRoot }, (f) =>
                emit(host, p.json, f),
              ),
          );
        }
        return await cmdEvalFake(host, cfg, a, (f) => emit(host, p.json, f));
      }
      case 'export':
        throw new KwError('E_REFUSED', { reason: 'not_implemented_in_block_1', command: c.cmd });
    }
  } catch (e) {
    if (e instanceof KwError) {
      // MUTATION-ANCHOR: M-ERRLINE-MAIN
      host.stderr(errorLine(e, rootsOf(host)));
      return e.exitCode;
    }
    host.stderr(errorLine({ code: 'E_INTERNAL', detail: {} }));
    return 1;
  }
}
