#!/usr/bin/env node
// KW7 7f 走通 cloudflare 分支对 setup 输出的判定(CONTRACT §21.14 第 5 条):整份步骤清单逐项核,不按关键字计数。
//   node cf-result.mjs rerun <输出文件>             第二遍 setup:十三步齐全、按序、全部 skipped
//   node cf-result.mjs revoke <输出文件> <token_id>  撤销:恰三步,令牌一步 applied,记录标识是要撤销的那个
// 退出码:0 通过;1 不符;2 用法或读不到。只打印原因码与步数,不回显文件内容。
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CF_STEPS = Object.freeze(
  [
    'config',
    'admin',
    'bucket',
    'auth_bucket',
    'public',
    'owner',
    'auth_owner',
    'alloc',
    'ready',
    'token',
    'worker',
    'worker_logs',
    'workers_dev',
  ].map((s) => `cloudflare.${s}`),
);
export const CF_REVOKE_STEPS = Object.freeze(
  ['config', 'admin', 'token'].map((s) => `cloudflare.${s}`),
);

/** `名: 值` 行恰有一行时给值,否则 null。 */
const only = (/** @type {string} */ text, /** @type {string} */ name) => {
  const hits = text.split('\n').filter((l) => l.startsWith(`${name}: `));
  return hits.length === 1 ? /** @type {string} */ (hits[0]).slice(name.length + 2) : null;
};

/**
 * @param {string} text setup 的文本输出
 * @param {{ mode: 'rerun' } | { mode: 'revoke', tokenId: string }} want
 * @returns {string | null} 不符的原因码;通过 = null
 */
export function setupResultProblem(text, want) {
  /** @type {unknown} */
  let steps;
  try {
    steps = JSON.parse(only(text, 'steps') ?? '');
  } catch {
    return 'steps_unreadable';
  }
  const ids = want.mode === 'rerun' ? CF_STEPS : CF_REVOKE_STEPS;
  if (!Array.isArray(steps) || steps.length !== ids.length) return 'step_count';
  for (const [i, id] of ids.entries()) {
    const s = /** @type {{ id?: unknown, outcome?: unknown }} */ (steps[i] ?? {});
    if (s.id !== id) return 'step_id';
    const outcome = want.mode === 'revoke' && id === 'cloudflare.token' ? 'applied' : 'skipped';
    // MUTATION-ANCHOR: M-DIST-WALK-CF-RESULT(不逐项核 -> 第二遍又改了资源、或撤销没落到令牌上也算过)
    if (s.outcome !== outcome) return 'step_outcome';
  }
  if (want.mode === 'revoke' && only(text, 'token_id') !== want.tokenId) return 'token_id';
  return null;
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
  const [mode, path, tokenId] = process.argv.slice(2);
  const want =
    mode === 'rerun'
      ? /** @type {const} */ ({ mode })
      : mode === 'revoke' && tokenId !== undefined
        ? /** @type {const} */ ({ mode, tokenId })
        : null;
  let text = null;
  try {
    text = path === undefined ? null : readFileSync(path, 'utf8');
  } catch {
    text = null;
  }
  if (want === null || text === null) {
    process.stderr.write('cf-result: usage or unreadable\n');
    process.exitCode = 2;
  } else {
    const why = setupResultProblem(text, want);
    process.stdout.write(`cf-result: ${want.mode} ${why ?? 'ok'}\n`);
    process.exitCode = why === null ? 0 : 1;
  }
}
