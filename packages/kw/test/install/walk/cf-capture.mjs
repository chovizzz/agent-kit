#!/usr/bin/env node
// KW7 7f 走通 cloudflare 分支的输出闸(CONTRACT §21.14 第 2 条):跑一条命令,stdout / stderr 只留在内存里,
// 扫过凭据、查询令牌与账号标识之后才写进给定的两个文件;命中则两个文件都不写,本脚本也什么都不打印。
//   node cf-capture.mjs <stdout 文件> <stderr 文件> <命令> [参数…]    待查值从 KW_WALK_NEEDLES 读(换行分隔);stdin 交给命令
// 待查值另加由 KW_OBJ_REAL_ADMIN 派生的对象签名值(withDerivedNeedles);两者缺一即 2。
// 退出码:命令自己的退出码(被信号杀掉 = 128 + 信号号);97 命中;96 命令跑不起来或输出超限;2 用法或待查值缺失。
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { countNeedles, withDerivedNeedles } from './walk-scan.mjs';

const [outFile, errFile, cmd, ...args] = process.argv.slice(2);
const given = (process.env['KW_WALK_NEEDLES'] ?? '').split('\n').filter((s) => s !== '');

function main() {
  // 没有待查值 = 扫不了:命令不跑
  if (outFile === undefined || errFile === undefined || cmd === undefined || given.length === 0)
    return 2;
  /** @type {string[]} */
  let needles;
  try {
    needles = withDerivedNeedles(given, process.env['KW_OBJ_REAL_ADMIN']);
    countNeedles(new Uint8Array(0), needles);
  } catch {
    return 2;
  }
  const env = { ...process.env };
  delete env['KW_WALK_NEEDLES'];
  const r = spawnSync(cmd, args, {
    env,
    stdio: ['inherit', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error !== undefined) return 96;
  // MUTATION-ANCHOR: M-DIST-WALK-CF-SCREEN(不扫或扫之前先写 -> 凭据落进步骤文件与日志)
  if (countNeedles(r.stdout, needles) + countNeedles(r.stderr, needles) > 0) return 97;
  writeFileSync(outFile, r.stdout);
  writeFileSync(errFile, r.stderr);
  if (r.signal !== null) return 128 + (constants.signals[r.signal] ?? 0);
  return r.status ?? 96;
}

process.exitCode = main();
