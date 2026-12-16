/**
 * 应急验收取数口(docs/contracts.md W0-44 第 13 条):把「GitHub Actions 的 ci.yml 在该 sha 上 push 到 main 的 verify 与 supply-chain 两个作业都成功」
 * 当作全量 PASS 记录。**只在 `release-tag.mjs --acceptance-from-ci` 显式旗标下注入**;W10b 的验收取数口就位后取代它。
 *
 * 判定(全部满足才返回记录,任一不满足 / 多义 / 解析失败 / gh 失败 / 无法确认 = null,核心随即拒):
 *  1. sha 是 40 位小写十六进制
 *  2. origin URL 解析出的 owner/repo 等于固定值 {@link FIXED_SLUG}(不信任重写的远端)
 *  3. workflow run:path = `.github/workflows/ci.yml`、event = push、head_branch = main、head_sha = sha、仓库 = 固定值;
 *     且列表完整(total_count = 返回条数);这样的 run 每一个都须 status = completed 且 conclusion = success——重跑一旦排队,
 *     run 就不再是 completed,此时 check-runs 里可能还只有上一轮的成功记录,不能拿来放行
 *  4. 名为 verify 与 supply-chain 的 check-run(两者都必需):各由 github-actions 应用创建、head_sha = sha、status = completed、
 *     conclusion = success,且属于同一个合格 workflow run 的 check suite(查询带 filter=all,重跑留下的历史记录也计入;无法归属的 verify 整体拒);属于合格 run 的每个必需作业恰好一个且成功(0 个、多个、非成功都是 null)
 * 子进程只经显式 env:白名单(scrubEnv)+ 令牌变量 GH_TOKEN / GITHUB_TOKEN;gh 用自己的登录态(HOME),
 * 且在 {@link GH_CWD} 启动(端点是完整路径,不需要仓库目录):PATH 的空段 / 相对段不再相对目标检出解析。
 * PATH 本身原样继承,不声称校验 gh 可执行文件的来源(调用者自己的 PATH 属本地信任域)。
 */
import { defaultExec, scrubEnv } from './release-tag-ports.mjs';

export const FIXED_SLUG = 'chovizzz/agent-kit';
export const CI_WORKFLOW_PATH = '.github/workflows/ci.yml';
/** 「全量」= ci.yml 里这两个作业都成功(主代理 12-16 裁定:supply-chain 一并计入) */
export const REQUIRED_JOBS = ['verify', 'supply-chain'];
/** gh 子进程的工作目录:不得是目标检出(见文件头) */
export const GH_CWD = '/';
const HEX40 = /^[0-9a-f]{40}$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const okRun = (r) => r.status === 0 && r.signal === null && r.error === undefined;

/** 只转发白名单环境 + 令牌类变量(gh 取数要用);固定 GH_HOST,关交互 */
export function ghEnv(parentEnv) {
  const out = scrubEnv(parentEnv);
  for (const k of ['GH_TOKEN', 'GITHUB_TOKEN']) {
    const v = parentEnv?.[k];
    if (typeof v === 'string' && v !== '') out[k] = v;
  }
  out.GH_HOST = 'github.com';
  out.GH_PROMPT_DISABLED = '1';
  return out;
}

/** 从 origin URL 解析 `owner/repo`;只认 github.com 的 scp / ssh / https 三种形态,其它 = undefined */
export function parseGithubSlug(url) {
  if (typeof url !== 'string') return undefined;
  const m =
    /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url) ??
    /^ssh:\/\/git@github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url) ??
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url);
  return m === null ? undefined : `${m[1]}/${m[2]}`;
}

export function createCiAcceptancePort({ repoRoot, parentEnv, exec = defaultExec }) {
  const env = ghEnv(parentEnv);
  const genv = scrubEnv(parentEnv);
  const gh = (endpoint) => {
    const r = exec('gh', ['api', '-H', 'Accept: application/vnd.github+json', endpoint], {
      cwd: GH_CWD,
      env,
      timeoutMs: 60_000,
    });
    if (!okRun(r)) return undefined;
    try {
      const v = JSON.parse(r.stdout);
      return isObj(v) ? v : undefined;
    } catch {
      return undefined;
    }
  };
  const originSlug = () => {
    const r = exec('git', ['config', '--get', 'remote.origin.url'], {
      cwd: repoRoot,
      env: genv,
      timeoutMs: 30_000,
    });
    if (!okRun(r)) return undefined;
    return parseGithubSlug(r.stdout.replace(/\n$/, ''));
  };
  /** 完整列表:数组存在且 total_count 与条数一致(未分页截断),否则 undefined */
  const listOf = (body, key) => {
    const arr = body?.[key];
    if (!Array.isArray(arr) || body.total_count !== arr.length) return undefined;
    return arr;
  };

  return {
    fetchAcceptance(sha) {
      try {
        // MUTATION-ANCHOR: sha 形态 / origin 与固定值比对(任一放宽都应使测试变红)
        if (typeof sha !== 'string' || !HEX40.test(sha)) return null;
        const slug = originSlug();
        if (slug !== FIXED_SLUG) return null;

        const runsBody = gh(
          `repos/${slug}/actions/runs?head_sha=${sha}&event=push&branch=main&per_page=100`,
        );
        const runs = listOf(runsBody, 'workflow_runs');
        if (runs === undefined) return null;
        // MUTATION-ANCHOR: workflow run 判定(path / event / branch / sha / 仓库)
        const goodRuns = runs.filter(
          (w) =>
            isObj(w) &&
            w.path === CI_WORKFLOW_PATH &&
            w.event === 'push' &&
            w.head_branch === 'main' &&
            w.head_sha === sha &&
            isObj(w.repository) &&
            w.repository.full_name === slug,
        );
        if (goodRuns.length === 0) return null;
        // MUTATION-ANCHOR: 命中目标 workflow 但 id 形状不对的 run 不当成无关 run 跳过(它可能正是未完成的那个):整体拒
        if (goodRuns.some((w) => !Number.isInteger(w.id) || !Number.isInteger(w.check_suite_id)))
          return null;
        // MUTATION-ANCHOR: 合格 run 自身必须已完成且成功(重跑排队 / 进行中时,旧一轮的成功 check-run 不算数);有一个不是就整体拒
        if (goodRuns.some((w) => w.status !== 'completed' || w.conclusion !== 'success'))
          return null;
        // 合格 run 的 check suite 必须两两不同(一个 suite 对应多个合格 run = 关联多义)
        if (new Set(goodRuns.map((w) => w.check_suite_id)).size !== goodRuns.length) return null;

        const crBody = gh(`repos/${slug}/commits/${sha}/check-runs?filter=all&per_page=100`);
        const checks = listOf(crBody, 'check_runs');
        if (checks === undefined) return null;
        // MUTATION-ANCHOR: 必需作业集合(verify 与 supply-chain 缺一不可;全量 = ci.yml 的这两个作业)与逐作业判定
        // (名 / 应用 / sha / status / conclusion / 属于合格 run)
        const hits = new Map(REQUIRED_JOBS.map((n) => [n, []]));
        for (const c of checks) {
          if (!isObj(c) || !REQUIRED_JOBS.includes(c.name)) continue;
          // 无法归属(缺 check_suite / id 不是整数)的必需作业不能证明与合格 run 无关:整体拒
          if (!isObj(c.check_suite) || !Number.isInteger(c.check_suite.id)) return null;
          const run = goodRuns.find((w) => w.check_suite_id === c.check_suite.id);
          if (run === undefined) continue;
          if (
            c.status !== 'completed' ||
            c.conclusion !== 'success' ||
            c.head_sha !== sha ||
            !isObj(c.app) ||
            c.app.slug !== 'github-actions'
          ) {
            // 合格 run 下的必需作业不是成功记录:不静默忽略,整体拒
            return null;
          }
          hits.get(c.name).push(run);
        }
        // MUTATION-ANCHOR: 每个必需作业恰好一个(0 个 / 多个都是 null),且同属一个合格 run
        for (const n of REQUIRED_JOBS) if (hits.get(n).length !== 1) return null;
        const run = hits.get(REQUIRED_JOBS[0])[0];
        if (REQUIRED_JOBS.some((n) => hits.get(n)[0] !== run)) return null;
        const prefix = `https://github.com/${slug}/actions/runs/`;
        const job =
          typeof run.html_url === 'string' && run.html_url.startsWith(prefix)
            ? run.html_url
            : `run:${run.id}`;
        return { sha, result: 'PASS', scope: 'full', job };
      } catch {
        return null;
      }
    },
  };
}
