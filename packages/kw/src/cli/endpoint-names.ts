/**
 * 端点 / 密钥变量名的读取前检查(CONTRACT §19.15 第 6 条;从 `cli/real-gate.ts` 的 `assembleReal` 前半**原样抽取口径**,KW5 W6 起合成批受闸入口共用):
 * 端点变量只许 kw 自有命名空间 `KW_*_ENDPOINT`(该命名空间不放凭据),名字不含敏感词,不得与密钥变量同名,
 * 两个变量名都不得占用 pin 名(真语料 / 合成批)、工具提交变量名与 `KW_CONFIG`。**在读任何环境变量之前**调用;纯函数,不读环境。
 * `real-gate.ts` 属另一块的范围,本块不改它;两处口径一致由 `test/cli/endpoint-names.test.ts` 钉住(同一张名字表,real 闸的拒绝集 ⊆ 本函数的拒绝集)。
 */
import type { ValidatedConfig } from '../config/types.js';
import { SECRET_NAME_WORDS } from '../config/validate.js';
import { KwError } from '../ports/errors.js';
import { REAL_PIN_ENV_PREFIX } from '../realcorpus/pins.js';
import { SYNTH_PIN_ENV_PREFIX } from '../realcorpus/synthetic-pins.js';

/** 端点变量名中段的敏感词(运行时拼装,避免源码出现词表 + 赋值形态)。 */
const ENDPOINT_SECRET_WORD = new RegExp(
  [...SECRET_NAME_WORDS, 'pass', 'auth', 'cred'].join('|'),
  'i',
);

/** 合成批入口额外保留的名字:工具提交变量(启动脚本传入)与配置路径变量。 */
const RESERVED_EXACT: ReadonlySet<string> = new Set(['KW_TOOL_COMMIT_SHA', 'KW_CONFIG']);
const reservedName = (n: string): boolean =>
  n.startsWith(REAL_PIN_ENV_PREFIX) || n.startsWith(SYNTH_PIN_ENV_PREFIX) || RESERVED_EXACT.has(n);

export function assertEndpointEnvNames(cfg: Pick<ValidatedConfig, 'model'>): void {
  // MUTATION-ANCHOR: M-WIRE-ENDPOINT-NOT-KEY(去掉 -> 配置把 endpoint_env 指向密钥变量 / pin 名时,闸前就读取了它)
  const ee = cfg.model.endpoint_env;
  const ak = cfg.model.api_key_env;
  if (
    (ee !== undefined && (ee === ak || reservedName(ee))) ||
    (ak !== undefined && reservedName(ak))
  )
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'aliases_key' });
  // MUTATION-ANCHOR: M-WIRE-ENDPOINT-NS-ONLY(放宽为后缀启发式 -> 非 kw 命名空间变量在闸前被读取)
  if (ee !== undefined && !/^KW_[A-Z0-9_]*_ENDPOINT$/.test(ee))
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'endpoint_env_name' });
  // 命名空间内仍按敏感词拒(宁拒勿放):词表 = 配置层键名词表 + 认证类词(pass / auth / cred),子串匹配,不另抄一份
  // MUTATION-ANCHOR: M-WIRE-ENDPOINT-NO-SECRET(去掉 -> 名字含敏感词的 KW_*_ENDPOINT 在闸前被读取)
  if (ee !== undefined && ENDPOINT_SECRET_WORD.test(ee.slice('KW_'.length, -'_ENDPOINT'.length)))
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'endpoint_env_name' });
}
