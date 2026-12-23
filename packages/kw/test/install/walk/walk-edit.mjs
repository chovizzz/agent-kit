#!/usr/bin/env node
// KW7 7b:在成员容器里按 INSTALL 的 YAML 编辑块改 kw.yaml(对应文档里「手动编辑」那几步)。
//   node walk-edit.mjs <编号> <kw.yaml 路径>   片段从 stdin 读(run.sh 经 walk-steps.mjs edit 取出并换好占位符)
// 落法取自 walk-plan.mjs 的 EDITS;replace 的模式命中不是恰好一次 = 拒,文件原样不动。
// 原地写回(不改文件权限;kw 要求配置 0600)。
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EDITS } from './walk-plan.mjs';

/**
 * @param {string} text 原文 @param {string} id 编号 @param {string} fragment 片段(以换行结尾)
 * @returns {string}
 */
export function applyEdit(text, id, fragment) {
  const op = /** @type {Record<string, { kind: string; find?: string }>} */ (EDITS)[id];
  if (op === undefined) throw new Error(`walk-edit: unknown edit ${id}`);
  if (!fragment.endsWith('\n') || fragment.trim() === '') throw new Error('walk-edit: fragment');
  if (op.kind === 'append') return (text.endsWith('\n') ? text : `${text}\n`) + fragment;
  const re = new RegExp(op.find ?? '', 'gm');
  const hits = [...text.matchAll(re)];
  if (hits.length !== 1) throw new Error(`walk-edit: ${id} matched ${hits.length} times`);
  const at = /** @type {number} */ (hits[0].index);
  return text.slice(0, at) + fragment + text.slice(at + hits[0][0].length);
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
const [id, path] = process.argv.slice(2);
if (isMain && (id === undefined || path === undefined)) {
  process.stderr.write('walk-edit: usage: <id> <kw.yaml>\n');
  process.exitCode = 2;
} else if (isMain && id !== undefined && path !== undefined) {
  try {
    const fragment = readFileSync(0, 'utf8');
    writeFileSync(path, applyEdit(readFileSync(path, 'utf8'), id, fragment));
    process.stdout.write(`walk-edit: ${id} applied\n`);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
