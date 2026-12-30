/**
 * 合成批(`judge_quality` / `smoke`)真跑的受闸入口(CONTRACT §19.26-w6):`kw eval-judge --kind <k> --run-id <id> --registry-root <abs>` 的装配。
 * 非回环端点的合成批真发送**只**经本入口(旧 `cmdEvalJudge` 路径对非回环端点已拒,§19.26-w4)。顺序固定,每步失败即停、其后各步零执行:
 *   1 变量名检查(端点 / 密钥名不互相同名、不占 pin / 工具提交 / 配置路径变量名;**读任何环境变量之前**)
 *   2 `egress.synthetic_batch` 缺 -> `synth_unconfigured`
 *   3 两个合成 pin(只读这两个名字)  4 端点(非密)
 *   5 `verifyBatchBudget`(额度端口取自 `productionBatchPortsOf`,生产 = 按额度放行的真端口,§19.26-ws)
 *   6 配置预检(单笔 / 单 attempt / 当日余量)+ 对集预扫描——都先于登记,所以配置不足不产生失联 attempt
 *   7 凭据检查 `productionBatchCredentialReady`(生产 = 密钥变量存在且非空;**此前不读任何密钥变量**)
 *   8 `approveForSyntheticBatch`(身份绑定 + 端点钉死)  9 目录准备  10 `registerAttemptStart`(start 落盘后才有能力)
 *   11 `wireModel`(attempt + 额度 + 出站扫描 + 来源标签)  12 跑批  13 终态登记(收尾路径内)
 *
 * **唯一换线位置**:本文件的 `productionBatchPortsOf` 与 `productionBatchCredentialReady`(§19.26-ws 已换线:真额度端口 + 真凭据检查)。
 * **没有任何运行期开关 / 环境变量 / 旗标能让生产端口放行**:授权仍 = owner 签的验收记录 + 预算确认文件 + 两个带外 pin。
 * 测试用 `assembleSyntheticBatchWith` 注入端口 / 凭据检查 / 登记根核验器,生产包装 `assembleSyntheticBatch` 只绑生产常量(与 `assembleAfterGate` 同形)。
 */
import { createFileLedger } from '../budget/ledger.js';
import { createQuotaChargedView } from '../budget/quota-view.js';
import { FsNotFoundError } from '../ports/fs.js';
import { createBatchQuotaBudgetPort } from '../realcorpus/batch-budget-port.js';
import { fsPortOfReadOnly, readOnlyFsOf } from '../fs/read-only.js';
import { mkdirs, writeNewFile } from '../fs/util.js';
import { strictTodayCharged } from '../budget/today-read.js';
import { realBuildId } from '../budget/quota-id.js';
import type { ValidatedConfig } from '../config/types.js';
import { judgePromptOf } from '../model/judge.js';
import { declaresSubject } from '../util/source-subject.js';
import { createSyntheticProvenance } from '../model/synthetic-provenance.js';
import { KwError } from '../ports/errors.js';
import type { BatchBudgetPort } from '../realcorpus/batch-budget.js';
import { budgetFail } from '../realcorpus/records.js';
import { planDigest } from '../realcorpus/run-plan.js';
import { readSyntheticPins } from '../realcorpus/synthetic-pins.js';
import { isLoopbackHost, splitEndpoint } from '../util/endpoint.js';
import { canonicalJson, sha256Hex, utf8 } from '../util/hash.js';
import type { SynthKind } from './attempt-wire.js';
import {
  registryRootVerifierOf,
  syntheticRegistryOf,
  syntheticStartInputOf,
  toolCommitShaOf,
} from './attempt-wire.js';
import { verifyBatchBudget } from './batch-budget-verify.js';
import {
  approveForSyntheticBatch,
  endpointFromEnv,
  guardOf,
  storeEnv,
  wireModel,
} from './compose.js';
import { assertEndpointEnvNames } from './endpoint-names.js';
import type { CliHost } from './host.js';
import { pairsDeclareSubject } from '../eval/judge-pairs.js';
import { loadFrozenPairs } from './judge-pairs-load.js';
import { syntheticOutboundScanner, prescanSyntheticPairs } from './synthetic-scan.js';
import { maxCallBoundOf, syntheticPlansOf, syntheticWireOf } from './synthetic-plans.js';
import { runSyntheticBatch } from './synthetic-run.js';
import type { SyntheticRunResult } from './synthetic-run.js';

/** 受闸入口的三个旗标(已由调用方校验形状;本入口只信 `kind` 取值与 `run_id` / 登记根的下游校验)。 */
export type SyntheticFlags = {
  readonly kind: SynthKind;
  readonly run_id: string;
  readonly registry_root: string;
};

export type SyntheticGateDeps = {
  port: BatchBudgetPort;
  credentialReady: () => boolean;
  /** 登记根核验器(每个登记入口开头核一次);生产 = 子进程一侧的 `registryRootVerifierOf`。 */
  verifyRoot: (root: string) => Promise<void>;
  /** 中止信号(缺省 = 无);生产宿主目前没有信号来源。 */
  signal?: AbortSignal;
};

/**
 * 生产额度端口取值点(**换线位置之一**,§19.26-ws):按额度放行。
 * 端口 = `createBatchQuotaBudgetPort({quota: createQuotaChargedView(主账本, {ledgerDirExists})})`;账本在 `${data_dir}/ledger`,
 * 只读(持锁重放,不追加行)。`ledgerDirExists` 经 host.fs 探测:目录**确不存在**(FsNotFoundError)= 尚无任何记账 = 已计额 0;
 * 其它探测错误上抛(不当 0);目录在但账本损坏 / 不可读仍 `ledger_unreadable`。没有任何运行期开关 / 环境变量能改这个取值。
 */
// MUTATION-ANCHOR: M-WIRE-PROD-QUOTA(换回恒拒 / 恒放行端口 / 不经额度视图 -> 生产端口按额度判的用例红:余量足放行、超额拒、已计额计入)
export function productionBatchPortsOf(host: CliHost, cfg: ValidatedConfig): BatchBudgetPort {
  const dir = `${cfg.paths.data_dir}/ledger`;
  const e = storeEnv(host);
  const guard = guardOf(cfg, host);
  const ledger = createFileLedger({
    fs: host.fs,
    clock: host.clock,
    dir,
    lock: {
      host: e.host,
      pid: e.pid,
      isPidAlive: e.isPidAlive,
      sleep: e.sleep,
      newNonce: e.newNonce,
    },
    checkLeaf: (p) => guard.checkLeaf(p),
  });
  return createBatchQuotaBudgetPort({
    quota: createQuotaChargedView(ledger, {
      // MUTATION-ANCHOR: M-WIRE-PROD-LEDGER-PROBE(不传探测 / 探测错误当不存在 -> 首次真跑 ledger_unreadable 用例红 / 探测抛错被吞用例红)
      ledgerDirExists: async () => {
        try {
          await host.fs.lstat(dir);
          return true;
        } catch (err) {
          if (err instanceof FsNotFoundError) return false;
          throw err;
        }
      },
    }),
  });
}

/**
 * 生产凭据检查(**换线位置之二**,§19.26-ws):`cfg.model.api_key_env` 所指变量存在且非空。只在闸序第 7 步被调用(此前不读任何密钥变量);
 * 只返回布尔,不缓存、不打印、不进错误详情;名字未配 = 假。
 */
// MUTATION-ANCHOR: M-WIRE-PROD-CRED-CHECK(恒真 / 不检查空串 / 读错变量 -> 缺 / 空 / 错名变量用例红)
export function productionBatchCredentialReady(
  env: Readonly<Record<string, string | undefined>>,
  cfg: ValidatedConfig,
): boolean {
  const name = cfg.model.api_key_env;
  if (name === undefined) return false;
  const v = env[name];
  return v !== undefined && v !== '';
}

const configBudgetFail = (which: 'call' | 'build' | 'daily'): KwError =>
  new KwError('E_REAL_BUDGET_UNCONFIRMED', { part: 'config_budget', which });
const identityFail = (): KwError => new KwError('E_REAL_CORPUS_GATE', { reason: 'synth_identity' });

export async function assembleSyntheticBatchWith(
  host: CliHost,
  cfg: ValidatedConfig,
  configPath: string,
  flags: SyntheticFlags,
  deps: SyntheticGateDeps,
): Promise<SyntheticRunResult> {
  // 入口一次性捕获:之后只用局部值(端口 / 回调是行为,按引用取一次)
  const kind = flags.kind;
  const runId = flags.run_id;
  const registryRoot = flags.registry_root;
  const port = deps.port;
  const credentialReady = deps.credentialReady;
  const verifyRoot = deps.verifyRoot;
  const signal = deps.signal;
  // 1:变量名(读任何环境变量之前)
  assertEndpointEnvNames(cfg);
  // 2:块缺 -> 拒(分流在入口已按块有无分过,这里是纵深)
  const synth = cfg.egress.synthetic_batch;
  if (synth === undefined) throw budgetFail('synth_unconfigured');
  // 3:带外摘要(只读两个名字)  4:端点(非密)
  const pins = readSyntheticPins(host.env);
  const endpoint = endpointFromEnv(cfg, host);
  if (endpoint === null)
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'bad_endpoint' });
  // 5:预算核对(额度不足 / 记录不符 -> 停在这里;其后各步零执行)
  // MUTATION-ANCHOR: M-WIRE-GATE-ORDER(把凭据检查 / 装配 / 登记提到 verifyBatchBudget 之前 -> N1:生产装配在 port_not_wired 之前已读密钥 / 已登记,用例红)
  const ro = readOnlyFsOf(host.fs);
  const approval = await verifyBatchBudget({
    kind,
    cfg,
    fs: ro,
    fixtureRoot: host.fixtureRoot,
    pins,
    port,
  });
  // 6:配置预检 + 对集预扫描(先于登记)。对集与计划从同一冻结对集重算,并与凭证绑定逐项核对
  const fsr = fsPortOfReadOnly(ro);
  const { freeze, pairs } = await loadFrozenPairs(
    { fs: fsr, fixtureRoot: host.fixtureRoot },
    declaresSubject(cfg.sources),
  );
  const judgePrompt = judgePromptOf(pairsDeclareSubject(pairs));
  const w = syntheticWireOf(cfg.model);
  const plans = syntheticPlansOf({ ...w, pairs_sha256: freeze.pairs_sha256, pairs });
  const plan = kind === 'judge_quality' ? plans.quality : plans.smoke;
  if (
    freeze.pairs_sha256 !== approval.pairs_sha256 ||
    planDigest(plan) !== approval.plan_sha256 ||
    w.wire !== approval.wire_version
  )
    throw identityFail();
  const b = cfg.model.budget;
  // MUTATION-ANCHOR: M-WIRE-PREFLIGHT-CALL(去掉单笔上限核对 -> call_max_tokens 小于最大单笔预留时,真跑中途才被 deny)
  if (!(b.call_max_tokens >= maxCallBoundOf({ ...w, pairs }))) throw configBudgetFail('call');
  // MUTATION-ANCHOR: M-WIRE-PREFLIGHT-BUILD(去掉单 attempt 上限核对 -> build_max_tokens 小于计划最坏值时,真跑中途才被 deny)
  if (!(b.build_max_tokens >= plan.tokens.worst)) throw configBudgetFail('build');
  const rc = cfg.egress.real_corpus;
  const charged = await strictTodayCharged(
    fsr,
    { data_dir: cfg.paths.data_dir, timezone: b.timezone },
    host.clock,
    host.uid,
    host.toolRepoRoot,
    {
      paths: [
        synth.acceptance_record.path,
        synth.budget_confirmation.path,
        ...(rc === undefined
          ? []
          : [
              rc.owner_grant.path,
              rc.acceptance_record.path,
              rc.budget_confirmation.path,
              rc.judge_quality_report.path,
              rc.lock.path,
            ]),
      ],
      configPath,
    },
  );
  // MUTATION-ANCHOR: M-WIRE-PREFLIGHT-DAILY(去掉当日余量核对 / 读不到当 0 -> 当日额度不足时真跑中途才被 deny)
  if (!(b.daily_max_tokens - charged >= plan.tokens.worst)) throw configBudgetFail('daily');
  const provenance = createSyntheticProvenance({
    pairsSha256: freeze.pairs_sha256,
    pairs,
    verifySystem: judgePrompt.system,
  });
  const outbound = syntheticOutboundScanner(cfg.egress.scan);
  // MUTATION-ANCHOR: M-WIRE-PREFLIGHT-SCAN(去掉对集预扫描 -> 带命中内容的对到真发送才被拦,且已登记 attempt)
  prescanSyntheticPairs({ scan: cfg.egress.scan, provenance, pairs });
  // 7:凭据检查(此前不读任何密钥变量)
  if (!credentialReady()) throw new KwError('E_ADAPTER_CREDENTIAL', { path: 'model.api_key_env' });
  // 8:装配(身份绑定 + 端点钉死;key 的存在检查在其内)
  const approved = approveForSyntheticBatch(cfg, host, approval, endpoint);
  const ep = splitEndpoint(approved.dest.endpoint);
  if (ep === null)
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'bad_endpoint' });
  const adapter = cfg.model.adapter;
  if (adapter !== 'gateway' && adapter !== 'claude-api')
    throw new KwError('E_CONFIG_HALF', { path: 'model.models' });
  // 额度归属键:build_id = realBuildId(额度身份, run_id)——run_id 同时是 nonce(同形,无第二个随机源);重启 = 新 run_id = 新 build_id
  // MUTATION-ANCHOR: M-WIRE-QUOTA-BUILD-ID(build_id 不经 realBuildId -> 额度层不归属本批预留,P-W6a / P-W6b 红)
  const buildId = realBuildId(approval.quota_id, runId);
  const commit = toolCommitShaOf(host.env);
  // 9:目录准备(登记之前:这里失败不产生失联 attempt)
  const D = cfg.paths.data_dir;
  const guard = guardOf(cfg, host);
  await guard.createPrivateDir(D);
  await guard.createPrivateDir(cfg.storage.local.root);
  await mkdirs(host.fs, `${D}/ledger`);
  await guard.createPrivateDir(`${D}/eval`);
  // 10:登记(落盘后才返回能力;I/O 失败 = 没有能力 = 零请求)
  const registry = syntheticRegistryOf({
    fs: host.fs,
    uid: host.uid,
    root: registryRoot,
    verifyRoot,
  });
  // 同 run_id 重放一律拒(崩溃重启 = 新 run_id):不靠「start 字节恰好不同」——时钟同毫秒时字节全等会被登记库当作幂等重签发
  // MUTATION-ANCHOR: M-WIRE-RUNID-FRESH(去掉 -> 同 run_id 二次装配在 start 字节全等时被幂等重签发并再次发送)
  if (await registry.has(runId)) throw new KwError('E_REGISTRY', { reason: 'run_id_reused' });
  const startedAt = host.clock.now().toISOString();
  // MUTATION-ANCHOR: M-WIRE-ATTEMPT-AFTER-GATE(登记提到闸 / 预检之前 -> 预检失败也留下失联 attempt,前缀零用例红)
  const cap = await registry.register(
    syntheticStartInputOf({
      kind,
      run_id: runId,
      model: w.verifyModel,
      adapter,
      protocol: cfg.model.protocol ?? 'default',
      wire_version: w.wire,
      endpoint_origin_sha256: sha256Hex(ep.origin),
      judge_prompt_version: judgePrompt.version,
      started_at: startedAt,
      quota_id: approval.quota_id,
      plan_sha256: approval.plan_sha256,
      confirmation_sha256: approval.confirmation_sha256,
      pairs_sha256: approval.pairs_sha256,
      tool_commit_sha: commit,
    }),
  );
  // 11:管线装配(attempt + 额度 + 出站扫描 + 来源标签);此后任何失败都要把终态登记为 failed(不留失联 attempt)
  let wired: ReturnType<typeof wireModel>;
  try {
    // MUTATION-ANCHOR: M-WIRE-QUOTA-DEP(不给主账本闸传 quota -> 额度层不生效,P-W6b 红)
    wired = wireModel(
      cfg,
      host,
      approved,
      buildId,
      outbound,
      undefined,
      undefined,
      provenance.gate,
      {
        attempt: cap,
        run_id: runId,
        quota: { id: approval.quota_id, maxTokens: approval.cap_tokens },
      },
    );
  } catch (e) {
    try {
      await registry.result(cap, {
        terminal: 'failed',
        tokens_charged: 0,
        outcome:
          kind === 'judge_quality' ? { passed: false, accepted: false } : { round_trip_ok: false },
        ended_at: host.clock.now().toISOString(),
      });
    } catch {
      host.stderr('error: E_REGISTRY {"reason":"result_io"}\n');
    }
    throw e;
  }
  const reportPath = `${D}/eval/judge-quality-${runId}.json`;
  return await runSyntheticBatch({
    kind,
    run_id: runId,
    build_id: buildId,
    budget: wired.budget,
    model: wired.model,
    freeze,
    pairs,
    provenance,
    identity: {
      adapter,
      model: w.verifyModel,
      endpoint_kind: isLoopbackHost(ep.hostname) ? 'loopback' : 'remote',
      endpoint_origin_sha256: sha256Hex(ep.origin),
      wire_version: w.wire,
    },
    registry,
    cap,
    now: () => host.clock.now(),
    writeReport: async (report) => {
      const tmp = `${reportPath}.tmp-${host.proc.newNonce()}`;
      await guard.checkOutput(`${D}/eval`);
      await writeNewFile(host.fs, tmp, utf8(canonicalJson(report) + '\n'));
      await host.fs.rename(tmp, reportPath);
    },
    warn: (line) => host.stderr(line),
    ...(signal !== undefined ? { signal } : {}),
  });
}

/** 生产包装:只绑生产取值(真额度端口、真凭据检查、子进程一侧的登记根核验器)。 */
export function assembleSyntheticBatch(
  host: CliHost,
  cfg: ValidatedConfig,
  configPath: string,
  flags: SyntheticFlags,
): Promise<SyntheticRunResult> {
  return assembleSyntheticBatchWith(host, cfg, configPath, flags, {
    port: productionBatchPortsOf(host, cfg),
    credentialReady: () => productionBatchCredentialReady(host.env, cfg),
    verifyRoot: registryRootVerifierOf(host, cfg),
  });
}
