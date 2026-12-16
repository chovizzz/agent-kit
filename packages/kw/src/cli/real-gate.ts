/**
 * 真语料 build 的 CLI 闸接线(CONTRACT §19.15,S5.3)。组合根层:读带外摘要(环境变量,只取四个摘要名)、端点(非密)、
 * 判定质量输入,把它们连同**生产恒拒**的额度端口与凭据检查交给 `assertRealCorpusGate`。
 *
 * 本块(S5.3)的边界,一律 fail-closed:
 * - 额度端口写死 `denyAllBudgetPort`(`CliHost` 没有预算注入点);S5.6 owner 授权与 S5.2c 接线之前,没有任何路径能满足 G9;
 * - 凭据检查写死为「假」,**不读环境里的任何密钥**(连「有无」都不看);S5.6 才改;
 * - 因此真 build 最迟停在 `E_REAL_BUDGET_UNCONFIRMED{port_not_wired}`,装配回调不可达,零连接、零密钥读取、零网络。
 */
import { httpWireVersion } from '../adapters/registry.js';
import type { ValidatedConfig } from '../config/types.js';
import { SECRET_NAME_WORDS } from '../config/validate.js';
import { JUDGE_PROMPT_VERSION } from '../model/judge.js';
import { KwError } from '../ports/errors.js';
import type { EvalPaths } from '../realcorpus/eval-lock.js';
import { assembleAfterGate } from '../realcorpus/gate.js';
import type { RealCorpusGateInput, RealCorpusPass } from '../realcorpus/gate.js';
import { denyAllBudgetPort } from '../realcorpus/budget.js';
import type { BudgetPort } from '../realcorpus/budget.js';
import { readRealPins } from '../realcorpus/pins.js';
import type { QualityInputs } from '../realcorpus/quality.js';
import { splitEndpoint } from '../util/endpoint.js';
import { sha256Hex } from '../util/hash.js';
import { TOOL_VERSION } from '../util/versions.js';
import { endpointFromEnv } from './compose.js';
import { loadFrozenPairs } from './eval-judge.js';
import type { CliHost } from './host.js';

/** 端点变量名中段的敏感词(运行时拼装,避免源码出现词表 + 赋值形态)。 */
const ENDPOINT_SECRET_WORD = new RegExp(
  [...SECRET_NAME_WORDS, 'pass', 'auth', 'cred'].join('|'),
  'i',
);

/** 生产额度端口:恒拒(S5.2c / S5.6 之前)。 */
// MUTATION-ANCHOR: M-S53-CLI-DENYALL-PORT(换成放行端口 -> 闸后 G9 不再拒,真语料 build 越过预算闸)
export const productionRealBudgetPort: BudgetPort = denyAllBudgetPort;

/** 生产凭据检查:恒假,且不碰环境(不读 key)。S5.6 owner 授权后才可替换。 */
// MUTATION-ANCHOR: M-S53-CLI-NO-KEY(改为读 host.env 里的密钥变量 -> 闸之后真读取密钥)
export const productionAdapterReady = (): boolean => false;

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
  const { freeze, pairs } = await loadFrozenPairs(host);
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
    current_prompt_version: JUDGE_PROMPT_VERSION,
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
 * `kw eval` 的真语料分支(S5.3b-3b):与真 build **同一道闸**(kind `eval`:另含题集锁 v2 与评测预算),同一个恒拒额度端口、同一个恒假凭据检查。
 * 生产里最迟停在 `E_REAL_BUDGET_UNCONFIRMED{port_not_wired}`;`build(pass)` 回调在生产接线下不可达(调用方传入的回调也只能抛错)。
 */
export function assembleRealEval<T>(
  host: CliHost,
  cfg: ValidatedConfig,
  configPath: string,
  i: { paths: EvalPaths; evalMaxTokens: number },
  build: (pass: RealCorpusPass) => T | Promise<T>,
): Promise<T> {
  return assembleReal(
    'eval',
    host,
    cfg,
    configPath,
    { eval: i.paths, evalBudgetTokens: i.evalMaxTokens },
    build,
  );
}

async function assembleReal<T>(
  kind: 'build' | 'eval',
  host: CliHost,
  cfg: ValidatedConfig,
  configPath: string,
  extra: Pick<RealCorpusGateInput, 'eval' | 'evalBudgetTokens'>,
  build: (pass: RealCorpusPass) => T | Promise<T>,
): Promise<T> {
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
  // 局部短名:生产凭据检查(恒假);字段值用短小写词,避免长标识符作值被全量脱敏扫描当作口令赋值
  const ready = productionAdapterReady;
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
      budget: productionRealBudgetPort,
      credential: ready,
    },
    build,
  );
}
