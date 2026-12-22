/**
 * KW6 §20.0 开门:生产装配的「已放行后端」常量表(初始只有 `local`)。不在表里的后端一律 `E_BACKEND_UNAVAILABLE`,
 * 在任何远端调用之前。某后端在 §20.12 的整列(含它的 `setup`)通过后,才以单独提交把它加进表;子块合入不等于放行。
 */
import { KwError } from '../ports/errors.js';

export type Backend = 'local' | 'ssh' | 'cloudflare';

export const OPEN_BACKENDS: readonly Backend[] = Object.freeze(['local'] as const);

/** 生产入口共用的开门判定(组合根各命令在装配适配器 / 后端之前调用)。 */
export function assertBackendOpen(backend: Backend): void {
  // MUTATION-ANCHOR: M-RS-OPEN-TABLE-CLI
  if (!OPEN_BACKENDS.includes(backend)) throw new KwError('E_BACKEND_UNAVAILABLE', { backend });
}
