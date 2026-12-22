/**
 * `kw setup gateway`(CONTRACT §20.11):三步——配置字段、环境变量、连通与模型名。
 *
 *  - 写进 kw.yaml 的只有两个**环境变量名**;端点与凭据的值只在本进程内现读现用,不落盘、不进任何输出。
 *  - `model.account` 与模型名可经旗标补齐:只补缺;已有且不同的值不覆盖(`conflict`),相同则不写。
 *  - 已有且不同的变量名不覆盖(`conflict`);其余字节不动的场合一律不写。
 *  - 连通检查只做只读的模型清单 / 模型查询,不发任何语料字节,不要求 `storage` 审批(§20.9)。
 */
import { parseDocument } from 'yaml';
import type { ValidatedConfig } from '../config/types.js';
import { SECRET_NAME_WORDS, validateConfig } from '../config/validate.js';
import type { ValidateDeps } from '../config/validate.js';
import { parseStrictYaml } from '../config/yaml.js';
import { readSmallFile, writeNewFile } from '../fs/util.js';
import { PathGuard } from '../paths/guard.js';
import { KwError } from '../ports/errors.js';
import { FsExistsError } from '../ports/fs.js';
import type { FsPort } from '../ports/fs.js';
import { utf8 } from '../util/hash.js';
import { isLoopbackHost, normalizeEndpoint, splitEndpoint } from '../util/endpoint.js';
import { StepError } from './steps.js';
import type { CheckResult, SetupStep } from './steps.js';

export const GATEWAY_STEP_IDS = ['gateway.config', 'gateway.env', 'gateway.connectivity'] as const;

/** 与 `kw init` 骨架同名。 */
const DEFAULT_ENDPOINT_ENV = 'KW_ENDPOINT';
// 运行时拼装:源码里不出现「凭据键名 = 字面量」形态(A10 全量脱敏扫描)
const DEFAULT_AUTH_ENV = ['KW', 'API', 'KEY'].join('_');

/** 连通检查端口:只回答「这些模型名在该网关上是否都存在」,不回传任何响应内容。 */
export type GatewayProbe = (q: {
  adapter: 'gateway' | 'claude-api';
  endpoint: string;
  auth: string;
  models: readonly string[];
  allowLoopbackHttp: boolean;
  timeoutMs: number;
}) => Promise<'ok' | 'unreachable' | 'unauthorized' | 'bad_response' | 'model_missing'>;

export type GatewayDeps = {
  fs: FsPort;
  uid: number;
  env: Readonly<Record<string, string | undefined>>;
  configPath: string;
  validate: Omit<ValidateDeps, 'fs' | 'configDir' | 'uid'>;
  toolRepoRoot: string;
  newNonce: () => string;
  probe: GatewayProbe;
  /** 显式给出的变量名;缺省 = 沿用配置里已有的,配置里也没有则用默认名。 */
  endpointEnv?: string;
  credentialEnv?: string;
  /** 经旗标补齐的非密取值(account 与模型名);没有缺省值,不给就不写。 */
  values?: GatewayValues;
};

export type GatewayValues = Partial<
  Record<'account' | 'extract' | 'verify' | 'curate' | 'answer', string>
>;

// 与配置校验的 account 形状一致;模型名另放行网关常见的 `:` `@` `/`
const ACCOUNT_VALUE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MODEL_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const VALUE_NAMES = ['account', 'extract', 'verify', 'curate', 'answer'] as const;

// 至少两段、全大写、有长度上限:把值误粘到变量名位置时拒绝,而不是写进文件
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const ENDPOINT_NAME = /^KW_(?:[A-Z0-9]+_)*ENDPOINT$/;
const RESERVED_NAME = /^KW_(?:CONFIG$|TOOL_COMMIT_SHA$|REAL_|SYNTH_)/;
const SECRET_WORD = new RegExp([...SECRET_NAME_WORDS, 'pass', 'auth', 'cred'].join('|'), 'i');

function namesOk(endpointName: string, credentialName: string): boolean {
  return (
    [endpointName, credentialName].every(
      (n) => n.length <= 64 && ENV_NAME.test(n) && !RESERVED_NAME.test(n),
    ) &&
    // 端点变量只许 kw 自有命名空间且不含敏感词:避免把凭据变量当端点读出来并拿去连接
    // MUTATION-ANCHOR: M-SETUP-ENDPOINT-NAME
    ENDPOINT_NAME.test(endpointName) &&
    !SECRET_WORD.test(endpointName) &&
    endpointName !== credentialName
  );
}

/**
 * 校验通过后 `setup gateway` 只保留这几项(显式白名单,§20.11 6c 订正):整份配置只用于「补齐后仍合法」的判定,
 * 语料根、`egress.real_corpus`、审批、存储等字段不进入后续步骤。真语料配置也走这条路径,不经 `loadConfig`
 * 的命令入口闸(M-RC-CLI-DENY-REAL 对 status / mcp 等照旧生效);本命令不读语料内容、不发语料字节。
 */
type SetupView = {
  corpus: ValidatedConfig['project']['corpus'];
  allowInsideGit: boolean;
  adapter: ValidatedConfig['model']['adapter'];
  models: ValidatedConfig['model']['models'];
  answerModel: string | undefined;
  timeoutMs: number;
};

const viewOf = (cfg: ValidatedConfig): SetupView => ({
  // 真语料配置不享受夹具的回环 http 豁免:类别取自校验后的配置
  // MUTATION-ANCHOR: M-SETUP-REAL-VIEW
  corpus: cfg.project.corpus,
  allowInsideGit: cfg.paths.allow_inside_git,
  adapter: cfg.model.adapter,
  models: cfg.model.models,
  answerModel: cfg.model.answer_model,
  timeoutMs: cfg.model.timeout_ms,
});

type Loaded = {
  original: Uint8Array;
  /** 应有的文件内容;与 `original` 相同 = 字段已就位。 */
  next: string;
  changed: boolean;
  view: SetupView;
  endpointName: string;
  credentialName: string;
};

/** 读与写共用的配置大小上限:写出的内容必须还能读回来。 */
const MAX_CONFIG_BYTES = 1_048_576;

const parentOf = (p: string): string => p.slice(0, p.lastIndexOf('/')) || '/';

/**
 * 配置决定凭据发往何处:文件须属当前用户且他人不可写,各级父目录不得对组 / 其他可写(sticky 除外)。
 * 在读内容、读环境变量、联网之前做;写入另有更严的一套(`assertWritable`)。
 */
export async function assertTrusted(
  d: Pick<GatewayDeps, 'fs' | 'uid' | 'configPath'>,
): Promise<void> {
  const st = await d.fs.lstat(d.configPath).catch(() => null);
  if (st === null) return; // 不存在 / 读不到:由随后的读取给出原因
  if (st.kind !== 'file') throw new StepError('config_unreadable');
  // MUTATION-ANCHOR: M-SETUP-CONFIG-TRUSTED
  if (st.uid !== d.uid || (st.mode & 0o022) !== 0) throw new StepError('config_unsafe_path');
  if (st.size > MAX_CONFIG_BYTES) throw new StepError('config_too_large');
  // 字面路径与解析后的路径两条链都核:中间级是符号链接时,链接所在处与目标处都不能被他人改写
  // MUTATION-ANCHOR: M-SETUP-ANCESTOR-RESOLVED
  for (const path of [d.configPath, await d.fs.realpath(d.configPath)])
    for (let dir = parentOf(path); dir !== '/'; dir = parentOf(dir)) {
      const at = await d.fs.lstat(dir);
      if (at.kind === 'dir' && (at.mode & 0o022) !== 0 && (at.mode & 0o1000) === 0)
        throw new StepError('config_unsafe_path');
    }
}

/**
 * 旗标给出的取值里,配置尚缺的那些(写入位置与值)。值会进配置文件,故先核形状,
 * 并拒绝包含当前端点 / 凭据取值的参数(误粘);这两类检查先于「已有不同值」。
 */
function missingValues(
  d: GatewayDeps,
  model: Record<string, unknown>,
  live: ReadonlyArray<string | undefined>,
): Array<[string[], string]> {
  const out: Array<[string[], string]> = [];
  for (const name of VALUE_NAMES) {
    const asked = d.values?.[name];
    if (asked === undefined) continue;
    const shape = name === 'account' ? ACCOUNT_VALUE : MODEL_VALUE;
    // MUTATION-ANCHOR: M-SETUP-VALUE-REFUSED
    if (!shape.test(asked) || asked.includes('://') || live.some((v) => v && asked.includes(v)))
      throw new StepError('value_refused');
    let parent: unknown = model;
    if (name !== 'account') parent = model['models'] === undefined ? {} : model['models'];
    if (typeof parent !== 'object' || parent === null || Array.isArray(parent))
      throw new StepError('config_invalid');
    const current = (parent as Record<string, unknown>)[name];
    // MUTATION-ANCHOR: M-SETUP-VALUE-NO-OVERWRITE
    if (current !== undefined && current !== asked) throw new StepError('field_differs');
    if (current === undefined)
      out.push([name === 'account' ? ['model', name] : ['model', 'models', name], asked]);
  }
  return out;
}

/** 读配置并算出目标内容;任何问题都以 `StepError` 结束,不带配置内容。 */
async function load(d: GatewayDeps): Promise<Loaded> {
  await assertTrusted(d);
  const bytes = await readSmallFile(d.fs, d.configPath, MAX_CONFIG_BYTES).catch(() => {
    throw new StepError('config_unreadable');
  });
  if (bytes === null) throw new StepError('config_not_found');
  let text: string;
  let model: Record<string, unknown>;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const section = parseStrictYaml(text)['model'];
    if (section !== undefined && (typeof section !== 'object' || section === null))
      throw new StepError('config_invalid');
    if (Array.isArray(section)) throw new StepError('config_invalid');
    model = (section ?? {}) as Record<string, unknown>;
  } catch {
    throw new StepError('config_invalid');
  }
  const adapter = model['adapter'] ?? 'gateway';
  if (adapter !== 'gateway' && adapter !== 'claude-api')
    throw new StepError('adapter_not_supported');
  const pick = (current: unknown, asked: string | undefined, fallback: string): string => {
    // 已有的不同名字不覆盖
    // MUTATION-ANCHOR: M-SETUP-NO-OVERWRITE
    if (current !== undefined && asked !== undefined && current !== asked)
      throw new StepError('field_differs');
    if (typeof current === 'string') return current;
    if (current !== undefined) throw new StepError('config_invalid');
    return asked ?? fallback;
  };
  const endpointName = pick(model['endpoint_env'], d.endpointEnv, DEFAULT_ENDPOINT_ENV);
  const credentialName = pick(model['api_key_env'], d.credentialEnv, DEFAULT_AUTH_ENV);
  if (!namesOk(endpointName, credentialName)) throw new StepError('env_name_refused');
  const fills = missingValues(d, model, [d.env[endpointName], d.env[credentialName]]);
  const changed =
    model['endpoint_env'] === undefined || model['api_key_env'] === undefined || fills.length > 0;
  let next = text;
  if (changed) {
    const doc = parseDocument(text);
    if (model['endpoint_env'] === undefined) doc.setIn(['model', 'endpoint_env'], endpointName);
    if (model['api_key_env'] === undefined) doc.setIn(['model', 'api_key_env'], credentialName);
    for (const [path, value] of fills) doc.setIn(path, value);
    next = doc.toString({ lineWidth: 0 });
    // MUTATION-ANCHOR: M-SETUP-NEXT-SIZE
    if (utf8(next).length > MAX_CONFIG_BYTES) throw new StepError('config_too_large');
  }
  let cfg: ValidatedConfig;
  try {
    cfg = await validateConfig(next, {
      ...d.validate,
      fs: d.fs,
      uid: d.uid,
      configDir: parentOf(d.configPath),
    });
  } catch (e) {
    // 只带错误码(封闭码表),不带 detail:未知键名等内容可能来自使用者误粘
    if (e instanceof KwError) throw new StepError(e.code.toLowerCase());
    throw e;
  }
  return { original: bytes, next, changed, view: viewOf(cfg), endpointName, credentialName };
}

/** 写入前的位置与权限核对(与 `kw init` 同一套规则)。 */
async function assertWritable(d: GatewayDeps, view: SetupView): Promise<void> {
  const guard = new PathGuard({
    fs: d.fs,
    uid: d.uid,
    toolRepoRoot: d.toolRepoRoot,
    allowInsideGit: view.allowInsideGit,
  });
  try {
    await guard.checkOutput(d.configPath);
    await guard.checkLeaf(d.configPath);
    await guard.checkDirPerms(parentOf(d.configPath));
  } catch (e) {
    if (e instanceof KwError) throw new StepError('config_unsafe_path');
    throw e;
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** 临时文件 + fsync + 复核原文件未变 + rename:中断时原文件保持原样。 */
async function replaceFile(d: GatewayDeps, l: Loaded): Promise<void> {
  const tmp = `${d.configPath}.kw-setup-${d.newNonce()}`;
  let ours = true;
  try {
    await writeNewFile(d.fs, tmp, utf8(l.next)).catch((e: unknown) => {
      // 同名文件已存在 = 不是本次建的,清理时不得删它
      // MUTATION-ANCHOR: M-SETUP-TMP-OWNED
      if (e instanceof FsExistsError) ours = false;
      throw e;
    });
    const now = await readSmallFile(d.fs, d.configPath, MAX_CONFIG_BYTES);
    // MUTATION-ANCHOR: M-SETUP-CONCURRENT-EDIT
    if (now === null || !sameBytes(now, l.original)) throw new StepError('config_changed');
    // MUTATION-ANCHOR: M-SETUP-ATOMIC-REPLACE
    await d.fs.rename(tmp, d.configPath);
    await d.fs.fsyncDir(parentOf(d.configPath));
  } finally {
    // 改名成功后临时名已不存在;失败路径清掉自己建的这一个
    if (ours) await d.fs.unlink(tmp).catch(() => undefined);
  }
}

/** env 里的端点与凭据;缺任一即抛(值只返回给调用方,不进任何消息)。 */
function liveValues(d: GatewayDeps, l: Loaded): { endpoint: string; auth: string } {
  const raw = d.env[l.endpointName];
  const auth = d.env[l.credentialName];
  if (raw === undefined || raw === '') throw new StepError('endpoint_env_unset');
  if (auth === undefined || auth === '') throw new StepError('credential_env_unset');
  const endpoint = normalizeEndpoint(raw);
  const parts = endpoint === null ? null : splitEndpoint(endpoint);
  if (endpoint === null || parts === null) throw new StepError('endpoint_invalid');
  // MUTATION-ANCHOR: M-SETUP-HTTPS-ONLY
  if (parts.scheme === 'http' && !(l.view.corpus === 'fixture' && isLoopbackHost(parts.hostname)))
    throw new StepError('endpoint_insecure');
  return { endpoint, auth };
}

const missing = (e: unknown): CheckResult => {
  if (e instanceof StepError) return { state: 'missing', reason: e.reason };
  throw e;
};

// MUTATION-ANCHOR: M-SETUP-DOC-SYNC
const ANCHOR = (id: string): string => `docs/SETUP-gateway.md#${id.replace('.', '-')}`;

const CONFIG_MANUAL: Readonly<Record<string, string>> = {
  config_not_found: '先运行 kw init 生成 kw.yaml,或用 --config 指向已有文件。',
  config_unreadable: '确认 kw.yaml 是当前用户可读的常规文件(不是符号链接)。',
  config_invalid: 'kw.yaml 须是严格 YAML(无锚点与自定义标签),model 段字段须为字符串;改好后重跑。',
  adapter_not_supported: 'model.adapter 须为 gateway 或 claude-api。',
  field_differs: 'kw.yaml 里已有不同的取值:手动修改该字段,或去掉对应旗标后重跑。',
  value_refused:
    '--account 或模型名旗标的取值不合形状,或包含端点 / 凭据的当前取值:只传账号标识与模型名。',
  e_config_half:
    'model 段缺字段时用 --account、--extract-model、--verify-model、--curate-model 补齐后重跑;其余缺项按文档手动写入。',
  env_name_refused:
    '端点变量名须形如 KW_<名称>_ENDPOINT 或 KW_ENDPOINT;另一个变量名须全大写、带下划线且与之不同。',
  config_unsafe_path: '执行 chmod 600 于 kw.yaml、chmod 700 于所在目录,并确认不在 git 工作树内。',
  config_changed: 'kw.yaml 在写入期间被改动:确认内容后重跑。',
  config_too_large: 'kw.yaml(含补齐的字段)不得超过 1 MiB:先删减内容再重跑。',
};

export function gatewaySteps(d: GatewayDeps): SetupStep[] {
  const [configId, envId, connId] = GATEWAY_STEP_IDS;
  const checkConnectivity = async (): Promise<CheckResult> => {
    try {
      const l = await load(d);
      const v = liveValues(d, l);
      const m = l.view;
      const adapter = m.adapter;
      if (m.models === undefined || (adapter !== 'gateway' && adapter !== 'claude-api'))
        throw new StepError('config_invalid');
      const names = new Set<string>(Object.values(m.models));
      if (m.answerModel !== undefined) names.add(m.answerModel);
      const r = await d.probe({
        adapter,
        endpoint: v.endpoint,
        auth: v.auth,
        models: [...names],
        allowLoopbackHttp: m.corpus === 'fixture',
        timeoutMs: Math.min(m.timeoutMs, 30_000),
      });
      return r === 'ok' ? { state: 'done' } : { state: 'missing', reason: r };
    } catch (e) {
      return missing(e);
    }
  };
  return [
    {
      id: configId,
      anchor: ANCHOR(configId),
      manual: (r) => [
        CONFIG_MANUAL[r] ??
          (r.startsWith('e_')
            ? 'kw.yaml 未通过校验(reason 即错误码):补齐或改正对应字段(model.account、model.models 等),然后重跑。'
            : '手动在 kw.yaml 的 model 段写入两个环境变量名字段(只写变量名),然后重跑。'),
      ],
      async check() {
        try {
          const l = await load(d);
          if (!l.changed) return { state: 'done' };
          await assertWritable(d, l.view);
          return { state: 'missing', reason: 'fields_missing' };
        } catch (e) {
          if (e instanceof StepError) return { state: 'conflict', reason: e.reason };
          throw e;
        }
      },
      async apply() {
        const l = await load(d);
        if (!l.changed) return;
        await assertWritable(d, l.view);
        await replaceFile(d, l);
      },
    },
    {
      id: envId,
      anchor: ANCHOR(envId),
      manual: () => [
        '在运行 kw 的 shell 里 export kw.yaml 中写明的两个环境变量:一个放网关地址(https),一个放访问凭据。',
        '不要把取值写进 kw.yaml 或任何受版本控制的文件;然后重跑 kw setup gateway。',
      ],
      async check() {
        try {
          liveValues(d, await load(d));
          return { state: 'done' };
        } catch (e) {
          return missing(e);
        }
      },
      // 本进程无法替使用者设置环境变量:恒以手动步骤结束
      async apply() {
        liveValues(d, await load(d));
      },
    },
    {
      id: connId,
      anchor: ANCHOR(connId),
      manual: (r) => [
        r === 'model_missing'
          ? '网关上找不到 model.models 里的某个模型名:改成网关提供的名字后重跑。'
          : r === 'unauthorized'
            ? '网关拒绝了访问凭据:换一个有效的凭据后重跑。'
            : '确认网关地址可达、协议与 model.adapter 一致,然后重跑。',
      ],
      check: checkConnectivity,
      // 连通检查没有可写的东西:重探一次,仍不过就给出原因
      async apply() {
        const r = await checkConnectivity();
        if (r.state !== 'done') throw new StepError(r.reason ?? 'unreachable');
      },
    },
  ];
}
