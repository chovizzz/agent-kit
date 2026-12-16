/**
 * 带外摘要(CONTRACT §19.2「信任根」):语料锁、`OwnerGrant`、验收核对记录、预算确认各一个 64 位小写 hex,
 * **只经环境变量或命令行**给出,不入任何配置文件。本模块是纯函数(环境对象由调用方传入,本模块不读进程环境)。
 * 严格:四个变量缺任一 / 空串 / 非 64 位小写 hex -> `E_REAL_CORPUS_GATE{pins}`;出现带本前缀的未知变量名 -> 同样拒(拼写错误不静默忽略)。
 */
import { KwError } from '../ports/errors.js';

export const REAL_PIN_ENV_PREFIX = 'KW_REAL_PIN_';
export const REAL_PIN_ENV = {
  lock: 'KW_REAL_PIN_LOCK',
  owner_grant: 'KW_REAL_PIN_OWNER_GRANT',
  acceptance_record: 'KW_REAL_PIN_ACCEPTANCE',
  budget_confirmation: 'KW_REAL_PIN_BUDGET',
} as const;

export type RealPins = {
  lock: string;
  owner_grant: string;
  acceptance_record: string;
  budget_confirmation: string;
};

const HEX64 = /^[0-9a-f]{64}$/;
const pinsError = (part: string): KwError =>
  new KwError('E_REAL_CORPUS_GATE', { reason: 'pins', part });

export function readRealPins(env: Readonly<Record<string, string | undefined>>): RealPins {
  const known = new Set<string>(Object.values(REAL_PIN_ENV));
  // MUTATION-ANCHOR: M-RC-ENV-KEYSET-STRICT(带前缀的未知变量名必须拒;缺任一已知变量必须拒)
  for (const k of Object.keys(env))
    if (k.startsWith(REAL_PIN_ENV_PREFIX) && !known.has(k)) throw pinsError('unknown_name');
  const out = {} as Record<keyof RealPins, string>;
  for (const [field, name] of Object.entries(REAL_PIN_ENV) as Array<[keyof RealPins, string]>) {
    const v = env[name];
    if (typeof v !== 'string' || !HEX64.test(v)) throw pinsError(`bad_${field}`);
    out[field] = v;
  }
  return out;
}

/**
 * 估算入口(S5.3b-1,§19.16)专用:**只读语料锁的带外摘要**一个变量(`KW_REAL_PIN_LOCK`),不读另三个(授权 / 验收 / 预算),
 * 也不枚举环境(不做 `readRealPins` 的未知名拼写检查:拼错的锁变量名等于缺失,同样拒)。对环境对象只发生一次属性读取。
 */
export function readLockPinOnly(env: Readonly<Record<string, string | undefined>>): string {
  // MUTATION-ANCHOR: M-S53B-EST-LOCKPIN-ONLY(改回 readRealPins -> 另三个 pin 与整个环境键集被读取 / 枚举)
  const v = env[REAL_PIN_ENV.lock];
  if (typeof v !== 'string' || !HEX64.test(v)) throw pinsError('bad_lock');
  return v;
}
