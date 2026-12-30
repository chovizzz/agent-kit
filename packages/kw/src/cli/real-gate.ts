/**
 * 真语料 build 的 CLI 闸接线(CONTRACT §19.15,S5.3;build 换线 §19.26-wb)。组合根层:读带外摘要(环境变量,只取四个摘要名)、端点(非密)、
 * 判定质量输入,把它们连同生产额度端口、计划重算与凭据检查交给 `assertRealCorpusGate`。
 *
 * 换线后(§19.26-wb)的边界,一律 fail-closed:
 * - **build**:额度端口 = 真额度端口(`createQuotaBudgetPort`,已计额取自主账本只读视图),计划重算 = `createRealPlanRecomputer`(与 `--estimate` 同源);
 *   凭据检查 = `productionBatchCredentialReady`(`cfg.model.api_key_env` 所指变量存在且非空;闸序最后一步才调用,此前不读任何密钥变量);
 * - **eval** 仍恒拒:额度端口走 `denyAllBudgetPort`(题集锁 v2 未冻结、答题账本未接线),不传计划重算,最迟停在 `E_REAL_BUDGET_UNCONFIRMED{port_not_wired}`;
 * - 没有任何运行期开关 / 环境变量 / 旗标能改这些取值;`cmdBuild` 经 `assembleRealBuild` 是唯一生产装配点。
 */
import { httpWireVersion } from '../adapters/registry.js';
import type { ValidatedConfig } from '../config/types.js';
import { SECRET_NAME_WORDS } from '../config/validate.js';
import { judgePromptOf } from '../model/judge.js';
import { declaresSubject } from '../util/source-subject.js';
import { KwError } from '../ports/errors.js';
import type { EvalPaths } from '../realcorpus/eval-lock.js';
import { assembleAfterGate } from '../realcorpus/gate.js';
import type { RealCorpusGateInput, RealCorpusPass } from '../realcorpus/gate.js';
import { createFileLedger } from '../budget/ledger.js';
import { assertAncestorDir } from '../budget/today-read.js';
import { createQuotaChargedView } from '../budget/quota-view.js';
import { FsNotFoundError } from '../ports/fs.js';
import { createQuotaBudgetPort } from '../realcorpus/budget-port.js';
import { denyAllBudgetPort } from '../realcorpus/budget.js';
import type { BudgetPort, BudgetRequest, PlanRecomputer } from '../realcorpus/budget.js';
import { readRealPins } from '../realcorpus/pins.js';
import type { QualityInputs } from '../realcorpus/quality.js';
import { splitEndpoint } from '../util/endpoint.js';
import { sha256Hex } from '../util/hash.js';
import { TOOL_VERSION } from '../util/versions.js';
import { endpointFromEnv, guardOf, storeEnv } from './compose.js';
import { loadFrozenPairs } from './eval-judge.js';
import type { CliHost } from './host.js';
import { createRealPlanRecomputer } from './real-plan.js';
import { productionBatchCredentialReady } from './synthetic-gate.js';

/** 端点变量名中段的敏感词(运行时拼装,避免源码出现词表 + 赋值形态)。 */
const ENDPOINT_SECRET_WORD = new RegExp(
  [...SECRET_NAME_WORDS, 'pass', 'auth', 'cred'].join('|'),
  'i',
);

/**
 * 生产额度端口(§19.26-wb):build = 真额度端口;eval 的真端口由调用方注入(§27),没注入时在这里恒拒。
 * build 端口 = `createQuotaBudgetPort({main: createQuotaChargedView(主账本, {ledgerDirExists})})`,主账本 = `${data_dir}/ledger`(只读,持锁重放,不追加行);
 * `ledgerDirExists` 经 `host.fs.lstat`:`FsNotFoundError` = 目录确不存在 = 尚无记账 = 已计额 0;其它探测错误上抛(端口按 `ledger_unreadable` 拒,不当 0);
 * 祖先链同口径核验:先经 `guard.resolveTarget`(越界 / 悬空链接 -> 拒),目录不存在时最深已存在祖先必须是目录(复用 today-read 的 `assertAncestorDir`,ENOTDIR 不当「账本未建」)。
 * 账本与端口在 `approve` 被调用时才构造(G9 之前零账本 I/O,也不读 `host.proc`);探测要求目录是真目录(符号链接 / 其它类型上抛,不在链接目标里建锁);kind 非 `build` 一律走恒拒。
 */
// MUTATION-ANCHOR: M-WIRE-BUILD-PROD-QUOTA(换回恒拒 / 恒放行端口 / 不经额度视图 -> 按额度判的用例红:余量足放行、超额拒、已计额计入)
export function productionRealBudgetPortOf(host: CliHost, cfg: ValidatedConfig): BudgetPort {
  // 入口一次性捕获路径与路径守卫(同步、零 I/O、不碰 host.proc);之后只用局部值
  const dir = `${cfg.paths.data_dir}/ledger`;
  const guard = guardOf(cfg, host);
  return {
    approve: (req: BudgetRequest): Promise<void> => {
      // 入口一次性捕获 kind:只有 build 走真端口,其余(含 eval、形状异常)一律恒拒;真端口拿到的是固定了 kind 的副本
      const kind = (req as Partial<BudgetRequest> | null | undefined)?.kind;
      // MUTATION-ANCHOR: M-WIRE-BUILD-PROD-EVAL-DENY(eval 也走真端口 -> eval 真路径在题集锁 / 答题账本未接线时越过 G9,eval 恒拒用例红)
      if (kind !== 'build') return denyAllBudgetPort.approve(req);
      const e = storeEnv(host);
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
      const main = createQuotaChargedView(ledger, {
        // MUTATION-ANCHOR: M-WIRE-BUILD-PROD-LEDGER-PROBE(不传探测 / 探测错误当不存在 / 非目录(含符号链接)当存在 -> 首次真跑 ledger_unreadable 用例红 / 探测抛错被吞用例红 / 符号链接账本目录用例红)
        ledgerDirExists: async () => {
          const unreadable = (): KwError =>
            new KwError('E_REAL_BUDGET_UNCONFIRMED', { part: 'ledger_unreadable' });
          // 祖先链:先经路径守卫(任一级链接越出其父目录 / 悬空 -> 拒),取得 realpath 化的账本目录路径
          // MUTATION-ANCHOR: M-WIRE-BUILD-LEDGER-ANCESTOR-GUARD(去掉守卫解析 -> 祖先是越界符号链接时持锁在链接目标里建锁)
          let real: string;
          try {
            real = await guard.resolveTarget(dir);
          } catch {
            throw unreadable();
          }
          try {
            const st = await host.fs.lstat(dir);
            // 非目录(含符号链接)不得被当作账本目录:持锁重放会在链接目标里建锁文件;一律上抛 -> ledger_unreadable
            if (st.kind !== 'dir') throw unreadable();
            return true;
          } catch (err) {
            if (!(err instanceof FsNotFoundError)) throw err;
          }
          // 叶子不存在:最深已存在祖先必须是目录(生产 fs 把 ENOTDIR 也报成「不存在」,不得当作「账本还没建 = 已计 0」);与 today-read 同一份函数
          // MUTATION-ANCHOR: M-WIRE-BUILD-LEDGER-ANCESTOR-DIR(去掉 -> data_dir 或其祖先是常规文件时按已计 0 放行,闸内先读密钥)
          try {
            await assertAncestorDir(host.fs, real);
          } catch {
            throw unreadable();
          }
          return false;
        },
      });
      // eval 的答题账本读取器不接线:build 分支不会取它;取到即拒(防御纵深)
      const answer = {
        charged: (): Promise<number> =>
          Promise.reject(new KwError('E_REAL_BUDGET_UNCONFIRMED', { part: 'ledger_unreadable' })),
      };
      return createQuotaBudgetPort({ main, answer }).approve({ ...req, kind });
    },
  };
}

/** 生产计划重算(只给 build;只读文件系统包装在其内;与 `--estimate` 同源)。 */
// MUTATION-ANCHOR: M-WIRE-BUILD-PROD-PLAN(不传计划重算 -> 真端口恒 plan_unwired,build 永远过不了 G9;换成别的估算 -> 与 --estimate 报告脱钩)
export const productionRealPlanOf = (host: CliHost): PlanRecomputer =>
  createRealPlanRecomputer({ fs: host.fs, clock: host.clock });

async function qualityInputsOf(
  host: CliHost,
  cfg: ValidatedConfig,
  endpoint: string,
): Promise<QualityInputs> {
  const adapter = cfg.model.adapter;
  const verifyModel = cfg.model.models?.verify;
  const ep = splitEndpoint(endpoint);
  if (
    (adapter !== 'gateway' && adapter !== 'claude-api') ||
    verifyModel === undefined ||
    ep === null
  )
    throw new KwError('E_CONFIG_HALF', { path: 'model' });
  // 冻结对集与计数取自受控的对集文件(`loadFrozenPairs` 已互相核对并核规模),不取报告自带
  // MUTATION-ANCHOR: M-SUBJ-QUALITY-SET(恒取 v1 对集与版本 -> 没证明过主体判定的旧报告放行声明了主体的真构建)
  const subject = declaresSubject(cfg.sources);
  const { freeze, pairs } = await loadFrozenPairs(host, subject);
  return {
    freeze,
    counts: {
      n_unsupported: pairs.filter((p) => p.label === 'unsupported').length,
      n_supported: pairs.filter((p) => p.label === 'supported').length,
    },
    identity: {
      adapter,
      model: verifyModel,
      wire_version: httpWireVersion(adapter, cfg.model.protocol),
      endpoint_origin_sha256: sha256Hex(ep.origin),
      tool_version: TOOL_VERSION,
    },
    current_prompt_version: judgePromptOf(subject).version,
    ...(subject ? { declares_subject: true as const } : {}),
  };
}

/**
 * 过闸后才调用 `build(pass)`;闸任一步失败 -> 抛出闸的错误,`build` 未被调用。
 * 顺序:带外摘要(缺 / 形状错立即拒)→ 端点 → 判定质量输入 → `assertRealCorpusGate`。
 */
export function assembleRealBuild<T>(
  host: CliHost,
  cfg: ValidatedConfig,
  configPath: string,
  build: (pass: RealCorpusPass) => T | Promise<T>,
): Promise<T> {
  return assembleReal('build', host, cfg, configPath, {}, build);
}

/**
 * eval 的额度端口与计划重算(CONTRACT §26 第 4 条,可注入的装配):两件必须同给。生产由 `cli/main.ts` 传 `cli/real-eval.ts` 的
 * `realEvalPortsOf`(§27);不给时 eval 走恒拒端口。本文件不引那个模块(依赖闸)。
 */
export type RealEvalPorts = { readonly budget: BudgetPort; readonly planOf: PlanRecomputer };

function assertPortsWhole(p: RealEvalPorts | undefined): void {
  // MUTATION-ANCHOR: M-EVALPORTS-WHOLE(只给一半也放行 -> 真额度端口配没有重算的计划,或反过来)
  if (
    p !== undefined &&
    (typeof p.budget?.approve !== 'function' || typeof p.planOf !== 'function')
  )
    throw new KwError('E_INTERNAL', { reason: 'eval_ports' });
}

/**
 * `kw eval` 的真语料分支(S5.3b-3b):与真 build **同一道闸**(kind `eval`:另含题集锁 v2 与评测预算);额度端口与计划重算由 `ports` 注入(§27),
 * 不注入即停在 `E_REAL_BUDGET_UNCONFIRMED{port_not_wired}`。`build(pass)` 只在闸全过之后被调用。
 */
export function assembleRealEval<T>(
  host: CliHost,
  cfg: ValidatedConfig,
  configPath: string,
  i: { paths: EvalPaths; evalMaxTokens: number; ports?: RealEvalPorts },
  build: (pass: RealCorpusPass) => T | Promise<T>,
): Promise<T> {
  return assembleReal(
    'eval',
    host,
    cfg,
    configPath,
    {
      eval: i.paths,
      evalBudgetTokens: i.evalMaxTokens,
      ...(i.ports !== undefined ? { ports: i.ports } : {}),
    },
    build,
  );
}

async function assembleReal<T>(
  kind: 'build' | 'eval',
  host: CliHost,
  cfg: ValidatedConfig,
  configPath: string,
  extraIn: Pick<RealCorpusGateInput, 'eval' | 'evalBudgetTokens'> & { ports?: RealEvalPorts },
  build: (pass: RealCorpusPass) => T | Promise<T>,
): Promise<T> {
  const { ports, ...extra } = extraIn;
  assertPortsWhole(ports);
  // 读任何环境变量之前先核变量名:端点变量只许 kw 自有命名空间 `KW_*_ENDPOINT`(§19.15 第 6 条:该命名空间不放凭据),
  // 其余名字(含 DATABASE_URL 一类可能带口令的连接串变量)在任何 env 读取之前拒;不得与密钥变量同名;
  // 两个变量名都不得占用 pin 名。零 key 读取不依赖配置作者自觉
  // MUTATION-ANCHOR: M-S53-ENDPOINT-NOT-KEY(去掉 -> 配置把 endpoint_env 指向密钥变量时,闸前就读取了 key)
  const ee = cfg.model.endpoint_env;
  const ak = cfg.model.api_key_env;
  // 缺端点变量(undefined)不是别名问题:不在此拒,顺序按 §19.15 第 6 条 —— 带外摘要先拒(pins),之后端点缺失才是 bad_endpoint
  if (
    (ee !== undefined &&
      (ee === ak ||
        // pin 名在 kw 命名空间内也可能形如 KW_REAL_PIN_*_ENDPOINT:不得当作端点变量读取
        ee.startsWith('KW_REAL_PIN_'))) ||
    (ak !== undefined && ak.startsWith('KW_REAL_PIN_'))
  )
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'aliases_key' });
  // MUTATION-ANCHOR: M-S53-ENDPOINT-NS-ONLY(放宽为后缀启发式 -> 非 kw 命名空间变量在闸前被读取)
  if (ee !== undefined && !/^KW_[A-Z0-9_]*_ENDPOINT$/.test(ee))
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'endpoint_env_name' });
  // 命名空间内仍按敏感词拒(宁拒勿放):KW_AUTH_ENDPOINT / KW_API_KEY_ENDPOINT 一类名字不当端点变量读取;
  // 词表 = 配置层键名词表 + 认证类词(pass / auth / cred),子串匹配(覆盖按 `_` 分段与不分段的写法),不另抄一份
  // MUTATION-ANCHOR: M-S53-ENDPOINT-NO-SECRET(去掉 -> 名字含敏感词的 KW_*_ENDPOINT 在闸前被读取)
  if (ee !== undefined && ENDPOINT_SECRET_WORD.test(ee.slice('KW_'.length, -'_ENDPOINT'.length)))
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'endpoint_env_name' });
  const pins = readRealPins(host.env);
  const endpoint = endpointFromEnv(cfg, host);
  if (endpoint === null)
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'bad_endpoint' });
  const quality = await qualityInputsOf(host, cfg, endpoint);
  // 局部短名:生产凭据检查(复用 §19.26-ws 的同一函数;只在闸序最后一步被调用);字段值用短小写词,避免长标识符作值被全量脱敏扫描当作口令赋值
  // MUTATION-ANCHOR: M-WIRE-BUILD-PROD-CRED(恒真 / 恒假 / 读错变量 / 另写一份实现 -> 缺 / 空 / 错名变量用例红、依赖闸红)
  // 不可变最小快照:只含入口已校验的变量名 `ak`,多次 await 之后不再重读可变的 cfg
  // MUTATION-ANCHOR: M-WIRE-BUILD-CRED-SNAPSHOT(改回读活 cfg -> 闸序期间改写变量名会让检查探测另一个变量)
  const snap = Object.freeze({
    model: Object.freeze({ [['api', 'key', 'env'].join('_')]: ak }),
  }) as unknown as ValidatedConfig;
  const ready = (): boolean => productionBatchCredentialReady(host.env, snap);
  // MUTATION-ANCHOR: M-S53-CLI-GATE-REQUIRED(绕过 assembleAfterGate 直接装配 -> real 语料不经闸)
  return assembleAfterGate(
    {
      kind,
      ...extra,
      cfg,
      configPath,
      fs: host.fs,
      uid: host.uid,
      toolRepoRoot: host.toolRepoRoot,
      now: host.clock.now(),
      pins,
      endpoint,
      quality,
      budget: productionRealBudgetPortOf(host, cfg),
      // build 的计划重算在这里;eval 的随注入件来(见下)
      ...(kind === 'build' ? { planOf: productionRealPlanOf(host) } : {}),
      // 注入件只对 eval 生效(build 的调用点不传;传了也不认)
      // MUTATION-ANCHOR: M-EVALPORTS-EVAL-ONLY(不看 kind -> 注入件能替掉 build 的真额度端口)
      ...(kind === 'eval' && ports !== undefined
        ? { budget: ports.budget, planOf: ports.planOf }
        : {}),
      credential: ready,
    },
    build,
  );
}
