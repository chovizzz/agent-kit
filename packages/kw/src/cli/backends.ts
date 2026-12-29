/**
 * KW6 §20.0 开门:生产装配的「已放行后端」常量表(初始只有 `local`)。不在表里的后端一律 `E_BACKEND_UNAVAILABLE`,
 * 在任何远端调用之前。某后端在 §20.12 的整列(含它的 `setup`)通过后,才以单独提交把它加进表;子块合入不等于放行。
 * `ssh`:6a3 交付传输与 `setup ssh`,6a4 接上生产装配(§20.16)后加入。
 * `cloudflare`:6b3 各子块(真 R2 原语与一致性套件、生产装配、`setup cloudflare`、Worker 发送端与部署)合入、§20.12 第 1–6 行
 * 的证据齐了之后加入(证据清单见 CONTRACT §20.23)。真语料另有下方的表(仍为空)。
 */
import { KwError } from '../ports/errors.js';

export type Backend = 'local' | 'ssh' | 'cloudflare';

export const OPEN_BACKENDS: readonly Backend[] = Object.freeze([
  'local',
  'ssh',
  'cloudflare',
] as const);

/** 生产入口共用的开门判定(组合根各命令在装配适配器 / 后端之前调用)。 */
export function assertBackendOpen(backend: Backend): void {
  // MUTATION-ANCHOR: M-RS-OPEN-TABLE-CLI
  if (!OPEN_BACKENDS.includes(backend)) throw new KwError('E_BACKEND_UNAVAILABLE', { backend });
}

/**
 * KW6 §20.13 第 1 条:「已放行真语料的后端」常量表,**初始为空**。后端须先在 `OPEN_BACKENDS` 里,且 §20.13 第 11 条全部用例对它通过,
 * 才以单独提交加入本表。不在表里 -> `E_BACKEND_UNAVAILABLE{reason:'real_corpus'}`,零连接零调用零上传。测试经装配传入自己的表开门。
 */
export const REAL_CORPUS_OPEN_BACKENDS: readonly Backend[] = Object.freeze([] as Backend[]);

/** 生产入口的真语料开门判定(`kw publish` 在任何证据读取与连接之前调用)。 */
export function assertRealCorpusOpen(backend: Backend): void {
  // MUTATION-ANCHOR: M-RC-OPEN-TABLE
  if (!REAL_CORPUS_OPEN_BACKENDS.includes(backend))
    throw new KwError('E_BACKEND_UNAVAILABLE', { backend, reason: 'real_corpus' });
}
