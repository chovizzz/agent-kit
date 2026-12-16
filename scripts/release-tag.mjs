#!/usr/bin/env node
/**
 * 官方发版 tag 的核对与创建(docs/contracts.md W0-44 第 12 条;承 W0-13「检查先于 tag」)。
 *
 * 用法:node scripts/release-tag.mjs [--repo <dir>] [--dry-run] [--acceptance-from-ci] <vX.Y.Z> <40 位小写提交 sha>
 *   --repo     操作的仓库根(缺省 = 本脚本所在检出);测试用临时仓库时指定
 *   --dry-run  跑完全部核对但不创建 / 推送 tag
 *   --acceptance-from-ci  应急:注入读 GitHub Actions ci.yml 的 verify 与 supply-chain 成功记录的取数口(缺省不注入,仍恒拒)
 *
 * 步骤(任何一步不过即拒,不创建 tag):端口齐全 → tag / sha 形态 → 提交存在 → 是本次 fetch 的 origin/main 的祖先 → tag 尚不存在
 *   → 取全量 PASS 验收记录并严格校验 → 隔离 worktree 内:干净、HEAD = sha、frozen-lockfile 安装、构建、打包、同一道发版闸(G1–G6)
 *   → 清理 worktree → 创建并推送 tag(推送失败只回滚本地 ref)。
 *
 * **验收记录取数口在 W10a 阶段没有默认实现**(W10b 交付):本壳缺省组装的端口里不含 acceptance,所以不带 --acceptance-from-ci 时对任何通过参数解析的调用都恒拒
 * TAG_ACCEPTANCE_UNWIRED(用法错仍退 2)。这是「相位 0 期间官方发版冻结」的执行点(W0-44 第 8 / 12 条);不得为了跑通而在这里塞默认实现。
 *
 * 退出码:0 完成 | 1 拒绝(stderr 一行 `TAG_<码>: …`)| 2 用法错。
 */
import * as path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { releaseTag } from './lib/release-tag-core.mjs';
import { createCiAcceptancePort } from './lib/release-acceptance-ci.mjs';
import { createLocalPorts } from './lib/release-tag-ports.mjs';

function usage(msg) {
  if (msg) console.error(`release-tag: ${msg}`);
  console.error(
    '用法: node scripts/release-tag.mjs [--repo <dir>] [--dry-run] [--acceptance-from-ci] <vX.Y.Z> <40 位提交 sha>',
  );
  process.exit(2);
}

let repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let dryRun = false;
let acceptanceFromCi = false;
const positional = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dry-run') dryRun = true;
  else if (a === '--acceptance-from-ci') acceptanceFromCi = true;
  else if (a === '--repo') {
    const v = args[++i];
    if (v === undefined || v.startsWith('-') || v === '') usage('--repo 缺值');
    repoRoot = path.resolve(v);
  } else if (a.startsWith('-')) usage(`未知参数 ${a}`);
  else positional.push(a);
}
if (positional.length !== 2) usage('需要且只要 <tag> 与 <sha>');
const [tag, sha] = positional;

// 没有 acceptance 端口:W10b 之前恒拒。环境只整张交给端口模块做白名单过滤(令牌类变量不转发)
const parentEnv = process.env;
const ports = createLocalPorts({ repoRoot, parentEnv });
// 应急例外(W0-44 第 13 条):只有显式 --acceptance-from-ci 才注入「读 CI verify + supply-chain 成功记录」的取数口;不带旗标行为不变
if (acceptanceFromCi) ports.acceptance = createCiAcceptancePort({ repoRoot, parentEnv });
const r = await releaseTag({ tag, sha, dryRun, ports });
if (!r.ok) {
  console.error(r.message);
  process.exit(1);
}
console.log(
  r.tagged
    ? `release-tag: ${tag} 已创建并推送(${sha})`
    : `release-tag: dry-run 通过,未创建 tag(${tag} → ${sha})`,
);
