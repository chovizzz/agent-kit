#!/usr/bin/env node
// M-DIST-MAIN-DIFF-EMPTY 的验证步骤(CONTRACT §21.3):每个 KW7 分支的验证作业跑一次。
//   node packages/kw/test/install/main-diff-check.mjs <基线提交或引用>
// 比较 `git diff --name-only <基线>...HEAD` 与主包发布面路径集合;ci.yml 有改动时核冻结步骤文本块逐字节不变。
// 通过打印一行 PASS,退出码 0;有交集或读不到输入打印 FAIL,退出码 1;参数错退出码 2。
import { execFileSync } from 'node:child_process';
import { CI_PATH, mainDiffProblems } from './main-surface.mjs';

const base = process.argv[2];
if (base === undefined || process.argv.length !== 3 || base.startsWith('-')) {
  process.stderr.write('main-diff-check: usage: main-diff-check.mjs <base>\n');
  process.exit(2);
}
const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
let problems;
let changed = [];
try {
  const mb = git(['merge-base', base, 'HEAD']).trim();
  changed = git(['diff', '--name-only', `${mb}...HEAD`])
    .split('\n')
    .filter((l) => l !== '');
  const ci = changed.includes(CI_PATH)
    ? { ciBase: git(['show', `${mb}:${CI_PATH}`]), ciHead: git(['show', `HEAD:${CI_PATH}`]) }
    : {};
  problems = mainDiffProblems({ changed, ...ci });
} catch (e) {
  problems = [`git:${String(e && e.message).split('\n')[0]}`];
}
if (problems.length > 0) {
  process.stderr.write(`main-diff-check: FAIL\n${problems.map((p) => `  ${p}\n`).join('')}`);
  process.exit(1);
}
process.stdout.write(`main-diff-check: PASS changed=${changed.length} intersection=0\n`);
