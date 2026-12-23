#!/usr/bin/env node
// kw 发布前置(CONTRACT §21.2 第 2–3 条、§21.1 第 4 条)。在 tag 的检出里由 kw-release 工作流运行:
//   node packages/kw/scripts/check-kw-publish.mjs preflight --tag <kw-v…> --commit <tag 提交>
//   node packages/kw/scripts/check-kw-publish.mjs tgz --tgz <路径> --sha256 <门禁记下的摘要> --tag <kw-v…>
// preflight 读本包的 package.json 与 src/util/versions.ts,经 git 核 HEAD 与 origin/main 祖先关系(调用前先 fetch main)。
// 只读,不写任何文件,不联网。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runCheckKwPublish } from './lib/publish-cli.mjs';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const git = (/** @type {string[]} */ args) =>
  execFileSync('git', ['-C', pkgRoot, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString(
    'utf8',
  );
// 结果只取决于参数、本包文件与 git;不看仓库根的任何冻结标记(§21.3 Q2 a)。
// MUTATION-ANCHOR: M-DIST-FREEZE-INDEPENDENT(偷读主包冻结标记 -> 主包冻结时 kw 发布前置结果改变)
process.exitCode = runCheckKwPublish(process.argv.slice(2), {
  pkgRoot,
  readFile: (p) => readFileSync(p),
  gitHead: () => git(['rev-parse', '--verify', 'HEAD^{commit}']),
  isAncestor: (commit, ref) => {
    try {
      git(['merge-base', '--is-ancestor', commit, ref]);
      return true;
    } catch (e) {
      // 退出码 1 = 不是祖先;其他(提交或引用不存在等)= 读不到,按拒绝处理
      if (e && typeof e === 'object' && 'status' in e && e.status === 1) return false;
      throw e;
    }
  },
  out: (line) => void process.stdout.write(`${line}\n`),
  err: (line) => void process.stderr.write(`${line}\n`),
});
