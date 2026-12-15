#!/usr/bin/env node
/**
 * tarball 摘要工具(W0-44 G6),release.yml 用:
 *   node scripts/tgz-digest.mjs print <file.tgz>               → stdout 打印 sha256(小写十六进制)
 *   node scripts/tgz-digest.mjs verify <file.tgz> <sha256>     → 相等退 0;不等 / 期望值空或格式错 / 文件读不到退 1(stderr `REL_DIGEST_MISMATCH: …`)
 * 退出码:0 通过 | 1 拒 | 2 用法错(缺参 / 未知子命令 / 多余参数)。
 */
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { digestViolations, sha256Hex } from './lib/tgz-digest.mjs';

function usage(msg) {
  if (msg) console.error(`tgz-digest: ${msg}`);
  console.error('用法: node scripts/tgz-digest.mjs print <file.tgz> | verify <file.tgz> <sha256>');
  process.exit(2);
}

const [cmd, file, expected, ...rest] = process.argv.slice(2);
if (cmd === 'print') {
  if (file === undefined || expected !== undefined) usage('print 需要且只要 <file.tgz>');
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (e) {
    console.error(`REL_DIGEST_MISMATCH: 读不到 ${file}:${e?.code ?? e}`);
    process.exit(1);
  }
  console.log(sha256Hex(bytes));
} else if (cmd === 'verify') {
  if (file === undefined || expected === undefined || rest.length > 0) {
    usage('verify 需要 <file.tgz> 与 <sha256>');
  }
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch {
    bytes = undefined;
  }
  const v = digestViolations(expected, bytes);
  if (v.length > 0) {
    for (const x of v) console.error(x);
    process.exit(1);
  }
  console.log(`tgz-digest: ${file} 摘要一致(sha256=${expected})`);
} else {
  usage(cmd === undefined ? '缺子命令' : `未知子命令 ${cmd}`);
}
