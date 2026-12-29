#!/usr/bin/env node
// KW7 7f 走通 cloudflare 分支的开关与凭据闸(CONTRACT §21.14)。纯判定供 vitest 用,命令行供 run.sh 在任何动作之前调。
// 口径与真账号测试(object-real)一致:开关没开 = 跳过;开关开了而凭据缺或形状不对 = 失败。两种都以非 0 退出,
// run.sh 随即结束,不产生通过记录。输出只有变量名,没有任何取值。
// 退出码:0 可以运行;3 开关没开;1 开关值、缺变量或形状不对。
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CF_SWITCH = 'KW_WALK_CF';

/** 必填变量名与形状。账号标识与只读凭证沿用真账号测试的变量;发布者凭证是走通自己的(只限版本桶读写)。 */
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
// 写成键值对数组:变量名带凭据字样,写成对象字面量会被仓库脱敏扫描当成赋值
export const CF_VARS = Object.freeze(
  Object.fromEntries([
    ['KW_OBJ_REAL_ACCOUNT', HEX32],
    ['KW_OBJ_REAL_ADMIN', /^[A-Za-z0-9_-]{20,512}$/],
    ['KW_WALK_CF_PUBLISH_ID', HEX32],
    ['KW_WALK_CF_PUBLISH_SECRET', HEX64],
    ['KW_OBJ_REAL_WK_READ_ID', HEX32],
    ['KW_OBJ_REAL_WK_READ_SECRET', HEX64],
  ]),
);

/**
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {{ kind: 'on' } | { kind: 'off' } | { kind: 'bad', reason: string, names: string[] }}
 */
export function cfGate(env) {
  const sw = env[CF_SWITCH];
  // MUTATION-ANCHOR: M-DIST-WALK-CF-SWITCH(开关没开也往下走 -> 没人要求时动真账号、产生通过记录)
  if (sw === undefined || sw === '') return { kind: 'off' };
  if (sw !== '1') return { kind: 'bad', reason: 'switch_value', names: [CF_SWITCH] };
  // MUTATION-ANCHOR: M-DIST-WALK-CF-REQUIRED(缺变量放行 -> 半套凭据也开跑)
  const missing = Object.keys(CF_VARS).filter((n) => (env[n] ?? '') === '');
  if (missing.length > 0) return { kind: 'bad', reason: 'missing', names: missing };
  // MUTATION-ANCHOR: M-DIST-WALK-CF-SHAPE(不核形状 -> 带空白或填错位的值进容器)
  const bad = Object.entries(CF_VARS)
    .filter(([n, re]) => !re.test(/** @type {string} */ (env[n])))
    .map(([n]) => n);
  if (bad.length > 0) return { kind: 'bad', reason: 'credential_shape', names: bad };
  return { kind: 'on' };
}

const isMain = (() => {
  try {
    return (
      process.argv[1] !== undefined &&
      fileURLToPath(import.meta.url) === realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
})();
if (isMain) {
  const r = cfGate(process.env);
  if (r.kind === 'off') {
    process.stdout.write(`[walk cf] SKIPPED: ${CF_SWITCH} is not set, nothing ran\n`);
    process.exitCode = 3;
  } else if (r.kind === 'bad') {
    process.stderr.write(`[walk cf] FAIL ${r.reason}: ${r.names.join(', ')}\n`);
    process.exitCode = 1;
  }
}
