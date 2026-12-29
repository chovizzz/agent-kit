#!/usr/bin/env node
// 对同一发布版、同一题集锁跑三次真评测,取最差一次作结论(CONTRACT §26 第 5 条)。
//   node kw-eval-k3.mjs leak-scan run <leak-scan 旗标…> --k3-entry <kw 入口> --k3-summary <汇总> \
//     --k3-release-sha256 <摘要> --k3-lock-sha256 <摘要> -- eval <评测旗标…>
// 可直接作为 kw-run-remote.sh 的 --entry。凭据由上层进程的环境原样继承给 kw,这里不读任何环境变量;
// kw 的 stdout / stderr 不透传,只取外壳的一行结论与错误码。
import { spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { constants as osConstants } from 'node:os';
import { runEvalK3 } from './lib/eval-k3.mjs';

const MAX_STDOUT = 1 << 20;
const MAX_REPORT = 1 << 28;
let child = null;
let stopSignal = null;
// 收到信号:转给正在跑的 kw,等它自己收尾;不再启动后面的运行
// MUTATION-ANCHOR: M-EVALK3-FORWARD(不转发 / 不停 -> 启动脚本的 TERM 用例红)
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'])
  process.on(sig, () => {
    stopSignal ??= sig;
    child?.kill(sig);
  });

const run = (entry, args) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (code, signal) => {
      if (settled) return;
      settled = true;
      child = null;
      const hit = /\bE_[A-Z][A-Z_]{1,40}\b/.exec(stderr);
      resolve({ code, signal, stdout, error_code: hit === null ? null : hit[0] });
    };
    child = spawn(process.execPath, [entry, ...args], {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8').on('data', (d) => {
      // 超出上限的输出不是一行结论:截断后解析必然失败,按没有完成计
      if (stdout.length <= MAX_STDOUT) stdout += d;
    });
    child.stderr.setEncoding('utf8').on('data', (d) => {
      if (stderr.length <= MAX_STDOUT) stderr += d;
    });
    child.on('error', () => done(null, null));
    child.on('close', done);
  });

/** 不跟随符号链接,只读普通文件;读不到一律 null(由调用方按报告缺失处理)。 */
const readReport = (path) => {
  let fd = null;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    return st.isFile() && st.size <= MAX_REPORT ? readFileSync(fd, 'utf8') : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
};

const code = await runEvalK3(process.argv.slice(2), {
  // 读不到状态按「存在」处理(拒绝启动)
  exists: (p) => {
    try {
      lstatSync(p);
      return true;
    } catch (e) {
      return e.code !== 'ENOENT';
    }
  },
  readReport,
  // 先写同目录临时文件再 link:不覆盖已有汇总,也不留半份
  writeSummary: (path, text) => {
    const tmp = `${path}.tmp-${process.pid}`;
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      linkSync(tmp, path);
    } finally {
      unlinkSync(tmp);
    }
  },
  run,
  aborted: () => stopSignal !== null,
  out: (text) => void process.stdout.write(text),
  err: (line) => void process.stderr.write(`${line}\n`),
});
process.exitCode = stopSignal === null ? code : 128 + osConstants.signals[stopSignal];
