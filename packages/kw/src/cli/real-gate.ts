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
import { JUDGE_PROMPT_VERSION } from '../model/judge.js';
import { KwError } from '../ports/errors.js';
import { assembleAfterGate } from '../realcorpus/gate.js';
import type { RealCorpusPass } from '../realcorpus/gate.js';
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
export async function assembleRealBuild<T>(
  host: CliHost,
  cfg: ValidatedConfig,
  configPath: string,
  build: (pass: RealCorpusPass) => T | Promise<T>,
): Promise<T> {
  // 读任何环境变量之前先核变量名:端点变量只能是「端点形」名(以 ENDPOINT / URL 结尾,不含密钥字样、不是 pin 名),
  // 且不得与密钥变量同名;密钥变量名不得占用 pin 名。否则读端点 / 读 pin 就会读到 key(零 key 读取不依赖配置作者自觉)
  // MUTATION-ANCHOR: M-S53-ENDPOINT-NOT-KEY(去掉 -> 配置把 endpoint_env 指向密钥变量时,闸前就读取了 key)
  const ee = cfg.model.endpoint_env;
  const ak = cfg.model.api_key_env;
  // 缺端点变量(undefined)不是别名问题:不在此拒,顺序按 §19.15 第 6 条 —— 带外摘要先拒(pins),之后端点缺失才是 bad_endpoint
  if (
    (ee !== undefined &&
      (ee === ak ||
        !/(ENDPOINT|URL)$/.test(ee) ||
        /KEY|TOKEN|SECRET|PASSW|CRED|AUTH/.test(ee) ||
        ee.startsWith('KW_REAL_PIN_'))) ||
    (ak !== undefined && ak.startsWith('KW_REAL_PIN_'))
  )
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'aliases_key' });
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
      kind: 'build',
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
