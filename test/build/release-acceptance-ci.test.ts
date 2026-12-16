/**
 * W0-44 第 13 条:应急验收取数口(读 GitHub Actions ci.yml 的 verify 成功记录)。
 * ① 取数口本身:假进程运行器喂录制 JSON,逐条判定规则各配一个负例(任一放宽都应变红);
 * ② CLI:无旗标恒拒 TAG_ACCEPTANCE_UNWIRED;有旗标但取数为 null → 拒,且不触达 tag 写入。
 * 本文件不访问网络、不调用真实 gh,不写本仓库的 git 引用。
 */
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { releaseTag } from '../../scripts/lib/release-tag-core.mjs';
import {
  CI_WORKFLOW_PATH,
  FIXED_SLUG,
  GH_CWD,
  createCiAcceptancePort,
  ghEnv,
  parseGithubSlug,
} from '../../scripts/lib/release-acceptance-ci.mjs';
import type { Exec, ExecResult } from '../../scripts/lib/release-tag-ports.mjs';
import { runSync } from '../../src/io/exec.js';
import { existsSync, readTextSync } from '../../src/io/read-fs.js';
import * as safe from '../../src/io/safe-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import { makeSandbox, type Sandbox } from './helpers.js';
import { spawnTool } from './real-pack-helper.js';

const SHA = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);
/** scp / ssh 形态的 GitHub 用户段:运行时拼接(字面量会被 A10 脱敏扫描判为邮箱) */
const GH_SSH = ['git', 'github.com'].join('@');
const ORIGIN = `${GH_SSH}:${FIXED_SLUG}.git`;
const SUITE = 4242;
const RUN_ID = 777;
const RUN_URL = `https://github.com/${FIXED_SLUG}/actions/runs/${RUN_ID}`;

type J = Record<string, unknown>;
const goodRun = (): J => ({
  id: RUN_ID,
  check_suite_id: SUITE,
  path: CI_WORKFLOW_PATH,
  event: 'push',
  head_branch: 'main',
  head_sha: SHA,
  repository: { full_name: FIXED_SLUG },
  html_url: RUN_URL,
  status: 'completed',
  conclusion: 'success',
});
const goodCheck = (): J => ({
  name: 'verify',
  status: 'completed',
  conclusion: 'success',
  head_sha: SHA,
  app: { slug: 'github-actions' },
  check_suite: { id: SUITE },
});
const goodSc = (): J => ({ ...goodCheck(), name: 'supply-chain' });
const runsBody = (runs: J[]): string =>
  JSON.stringify({ total_count: runs.length, workflow_runs: runs });
const checksBody = (cs: J[]): string => JSON.stringify({ total_count: cs.length, check_runs: cs });

interface Script {
  origin?: string | ExecResult;
  runs?: string | ExecResult;
  checks?: string | ExecResult;
}
const okOut = (stdout: string): ExecResult => ({ status: 0, signal: null, stdout, stderr: '' });
const asRes = (v: string | ExecResult): ExecResult => (typeof v === 'string' ? okOut(v) : v);

function rig(s: Script = {}) {
  const calls: { cmd: string; args: string[]; cwd: string; env: Record<string, string> }[] = [];
  const exec: Exec = (cmd, args, o) => {
    calls.push({ cmd, args: [...args], cwd: o.cwd, env: o.env });
    if (cmd === 'git') return asRes(s.origin ?? `${ORIGIN}\n`);
    const ep = String(args[args.length - 1]);
    if (ep.includes('/actions/runs')) return asRes(s.runs ?? runsBody([goodRun()]));
    if (ep.includes('/check-runs')) return asRes(s.checks ?? checksBody([goodCheck(), goodSc()]));
    throw new Error(`未预期的调用:${cmd} ${args.join(' ')}`);
  };
  const port = createCiAcceptancePort({
    repoRoot: '/repo',
    parentEnv: { PATH: '/bin', HOME: '/h', GH_TOKEN: 'tok', NPM_TOKEN: 'secret', FOO: 'x' },
    exec,
  });
  return { port, calls };
}
const fail = (stderr = 'boom'): ExecResult => ({ status: 1, signal: null, stdout: '', stderr });

describe('取数口:成功路径', () => {
  it('合格 run + 成功的 verify → 全量 PASS 记录;job 为该 run 的链接', () => {
    const { port } = rig();
    expect(port.fetchAcceptance(SHA)).toEqual({
      sha: SHA,
      result: 'PASS',
      scope: 'full',
      job: RUN_URL,
    });
  });
  it('html_url 不是本仓库 run 链接 → job 退为 run:<id>(不回显任意 URL)', () => {
    const { port } = rig({
      runs: runsBody([{ ...goodRun(), html_url: 'https://evil.example/x' }]),
    });
    expect(port.fetchAcceptance(SHA)?.job).toBe(`run:${RUN_ID}`);
  });
  it('同 sha 上另有 pull_request 事件的 verify(不属于合格 run)被忽略,不构成多义', () => {
    const other = { ...goodCheck(), check_suite: { id: 9 } };
    const { port } = rig({
      checks: checksBody([other, { ...other, name: 'supply-chain' }, goodCheck(), goodSc()]),
    });
    expect(port.fetchAcceptance(SHA)?.result).toBe('PASS');
  });
});

describe('取数口:判定规则的负例(MUTATION-ANCHOR:放宽 release-acceptance-ci.mjs 对应判定应使本组变红)', () => {
  const cases: [string, Script][] = [
    [
      'conclusion = failure',
      { checks: checksBody([goodSc(), { ...goodCheck(), conclusion: 'failure' }]) },
    ],
    ['conclusion = null', { checks: checksBody([goodSc(), { ...goodCheck(), conclusion: null }]) }],
    [
      'status = in_progress',
      { checks: checksBody([goodSc(), { ...goodCheck(), status: 'in_progress' }]) },
    ],
    [
      'check-run 的 head_sha 不符',
      { checks: checksBody([goodSc(), { ...goodCheck(), head_sha: OTHER }]) },
    ],
    [
      'check-run 不是 github-actions 应用创建',
      { checks: checksBody([goodSc(), { ...goodCheck(), app: { slug: 'evil' } }]) },
    ],
    ['check-run 缺 app', { checks: checksBody([goodSc(), { ...goodCheck(), app: undefined }]) }],
    ['事件不是 push', { runs: runsBody([{ ...goodRun(), event: 'pull_request' }]) }],
    ['分支不是 main', { runs: runsBody([{ ...goodRun(), head_branch: 'feat' }]) }],
    [
      'workflow 不是 ci.yml',
      { runs: runsBody([{ ...goodRun(), path: '.github/workflows/other.yml' }]) },
    ],
    [
      'workflow path 带后缀',
      { runs: runsBody([{ ...goodRun(), path: `${CI_WORKFLOW_PATH}@refs/heads/main` }]) },
    ],
    ['run 的 head_sha 不符', { runs: runsBody([{ ...goodRun(), head_sha: OTHER }]) }],
    [
      '重跑已排队:run 回到 queued,check-runs 里只有上一轮的两条成功记录',
      { runs: runsBody([{ ...goodRun(), status: 'queued', conclusion: null, run_attempt: 2 }]) },
    ],
    [
      'run 未完成但 conclusion 仍显示 success',
      { runs: runsBody([{ ...goodRun(), status: 'in_progress' }]) },
    ],
    [
      'run 已完成但 conclusion = failure',
      { runs: runsBody([{ ...goodRun(), conclusion: 'failure' }]) },
    ],
    [
      '两个合格 run:一个成功、另一个仍在跑',
      {
        runs: runsBody([
          goodRun(),
          { ...goodRun(), id: 778, check_suite_id: 4243, status: 'in_progress', conclusion: null },
        ]),
      },
    ],
    [
      '成功 run 之外还有一条命中目标但缺 check_suite_id 的 run(畸形不当成无关)',
      {
        runs: runsBody([goodRun(), { ...goodRun(), id: 778, check_suite_id: undefined }]),
      },
    ],
    [
      '成功 run 之外还有一条命中目标但 id 非整数的 run',
      { runs: runsBody([goodRun(), { ...goodRun(), id: 'x', check_suite_id: 4243 }]) },
    ],
    [
      'verify 与 supply-chain 分属两个合格 run',
      {
        runs: runsBody([goodRun(), { ...goodRun(), id: 778, check_suite_id: 4243 }]),
        checks: checksBody([goodCheck(), { ...goodSc(), check_suite: { id: 4243 } }]),
      },
    ],
    ['run 的仓库不符', { runs: runsBody([{ ...goodRun(), repository: { full_name: 'x/y' } }]) }],
    [
      'verify 不属于合格 run 的 check suite',
      { checks: checksBody([goodSc(), { ...goodCheck(), check_suite: { id: 1 } }]) },
    ],
    ['缺 verify(只有 supply-chain)', { checks: checksBody([goodSc()]) }],
    ['缺 supply-chain(只有 verify)', { checks: checksBody([goodCheck()]) }],
    [
      'supply-chain 失败(verify 成功)',
      { checks: checksBody([goodCheck(), { ...goodSc(), conclusion: 'failure' }]) },
    ],
    [
      'supply-chain 未完成',
      {
        checks: checksBody([goodCheck(), { ...goodSc(), status: 'in_progress', conclusion: null }]),
      },
    ],
    ['supply-chain 重复(同属合格 run)', { checks: checksBody([goodCheck(), goodSc(), goodSc()]) }],
    [
      'supply-chain 重复:一个成功一个失败',
      { checks: checksBody([goodCheck(), goodSc(), { ...goodSc(), conclusion: 'failure' }]) },
    ],
    [
      'supply-chain 缺 check_suite(无法归属)',
      { checks: checksBody([goodCheck(), goodSc(), { ...goodSc(), check_suite: undefined }]) },
    ],
    [
      'supply-chain 不是 github-actions 创建',
      { checks: checksBody([goodCheck(), { ...goodSc(), app: { slug: 'evil' } }]) },
    ],
    [
      'supply-chain 的 head_sha 不符',
      { checks: checksBody([goodCheck(), { ...goodSc(), head_sha: OTHER }]) },
    ],
    [
      'supply-chain 属于别的 check suite(不属于合格 run)',
      { checks: checksBody([goodCheck(), { ...goodSc(), check_suite: { id: 1 } }]) },
    ],
    ['没有任何 check-run', { checks: checksBody([]) }],
    ['没有任何 workflow run', { runs: runsBody([]) }],
    [
      '一个成功 verify + 一个缺 check_suite 的同名 verify(无法归属)',
      { checks: checksBody([goodSc(), goodCheck(), { ...goodCheck(), check_suite: undefined }]) },
    ],
    [
      '一个成功 verify + 一个 check_suite.id 非整数的同名 verify',
      { checks: checksBody([goodSc(), goodCheck(), { ...goodCheck(), check_suite: { id: 'x' } }]) },
    ],
    [
      '两个合格 run 对应同一个 check suite(关联多义)',
      { runs: runsBody([goodRun(), { ...goodRun(), id: RUN_ID + 1 }]) },
    ],
    ['多个 verify(同属合格 run)', { checks: checksBody([goodSc(), goodCheck(), goodCheck()]) }],
    [
      '一个成功 + 一个失败的 verify(不静默忽略失败的)',
      { checks: checksBody([goodSc(), goodCheck(), { ...goodCheck(), conclusion: 'failure' }]) },
    ],
    [
      // 两个必需作业都在列表里:拒绝只可能来自 total_count 校验(原先只有 verify,缺 supply-chain 也会拒)
      'total_count 与条数不符(分页截断,verify 与 supply-chain 都在)',
      { checks: JSON.stringify({ total_count: 150, check_runs: [goodCheck(), goodSc()] }) },
    ],
    [
      'runs 的 total_count 与条数不符',
      { runs: JSON.stringify({ total_count: 2, workflow_runs: [goodRun()] }) },
    ],
    ['runs JSON 坏', { runs: '{not json' }],
    ['check-runs JSON 坏', { checks: '{not json' }],
    ['runs 不是对象', { runs: '[]' }],
    ['check-runs 缺数组', { checks: JSON.stringify({ total_count: 0 }) }],
    ['gh 取 runs 失败', { runs: fail() }],
    ['gh 取 check-runs 失败', { checks: fail() }],
    ['gh 被信号杀', { checks: { status: null, signal: 'SIGKILL', stdout: '', stderr: '' } }],
    [
      'gh 启动失败(error)',
      { runs: { status: null, signal: null, stdout: '', stderr: '', error: 'ENOENT' } },
    ],
    ['origin 读取失败', { origin: fail() }],
    ['origin 不是 github', { origin: '/tmp/some/bare.git\n' }],
    ['origin 指向别的仓库', { origin: `${GH_SSH}:someone/else.git\n` }],
    ['origin 用别的主机', { origin: `https://example.invalid/${FIXED_SLUG}.git\n` }],
  ];
  for (const [name, script] of cases) {
    it(`${name} → null`, () => {
      const { port } = rig(script);
      expect(port.fetchAcceptance(SHA)).toBeNull();
    });
  }
  it('sha 形态不合法(缩写 / 大写 / 非字符串 / 带路径片段)→ null,且不发起任何调用', () => {
    for (const bad of ['abc', SHA.toUpperCase(), 7, `${SHA}/../x`, `${SHA}?x=1`, '']) {
      const { port, calls } = rig();
      expect(port.fetchAcceptance(bad as never), String(bad)).toBeNull();
      expect(calls).toEqual([]);
    }
  });
  it('端口自身永不抛:exec 抛错 → null', () => {
    const port = createCiAcceptancePort({
      repoRoot: '/repo',
      parentEnv: {},
      exec: () => {
        throw new Error('x');
      },
    });
    expect(port.fetchAcceptance(SHA)).toBeNull();
  });
  it('记录的 sha 就是被问的 sha(核心核对 sha 一致不会被端口绕过)', () => {
    const { port } = rig();
    expect(port.fetchAcceptance(SHA)?.sha).toBe(SHA);
  });
});

describe('取数口:进程与环境边界', () => {
  it('固定仓库值钉死;gh 在根目录启动,不在目标检出里启动(PATH 的相对段不相对检出解析)', () => {
    expect(FIXED_SLUG).toBe('chovizzz/agent-kit');
    expect(GH_CWD).toBe('/');
    const { port, calls } = rig();
    port.fetchAcceptance(SHA);
    const cwds = calls.filter((c) => c.cmd === 'gh').map((c) => c.cwd);
    expect(cwds).toEqual(['/', '/']);
  });
  it('gh 经 argv 数组调用(无 shell),端点按固定仓库与 sha 拼出;只读 api', () => {
    const { port, calls } = rig();
    port.fetchAcceptance(SHA);
    const ghCalls = calls.filter((c) => c.cmd === 'gh');
    expect(ghCalls).toHaveLength(2);
    for (const c of ghCalls) {
      expect(c.args[0]).toBe('api');
      expect(c.args).not.toContain('-X');
      expect(c.args).not.toContain('--method');
    }
    expect(ghCalls[0]?.args.at(-1)).toBe(
      `repos/${FIXED_SLUG}/actions/runs?head_sha=${SHA}&event=push&branch=main&per_page=100`,
    );
    expect(ghCalls[1]?.args.at(-1)).toBe(
      `repos/${FIXED_SLUG}/commits/${SHA}/check-runs?filter=all&per_page=100`,
    );
  });
  it('gh 的 env 只含白名单 + 令牌变量;其它变量(含 NPM_TOKEN)不转发;git 的 env 不含任何令牌', () => {
    const { port, calls } = rig();
    port.fetchAcceptance(SHA);
    const gh = calls.find((c) => c.cmd === 'gh')?.env ?? {};
    expect(gh).toEqual({
      PATH: '/bin',
      HOME: '/h',
      GH_TOKEN: 'tok',
      GH_HOST: 'github.com',
      GH_PROMPT_DISABLED: '1',
    });
    const g = calls.find((c) => c.cmd === 'git')?.env ?? {};
    expect(g).toEqual({ PATH: '/bin', HOME: '/h' });
  });
  it('ghEnv:GITHUB_TOKEN 转发,空值 / 非字符串不转发,GH_HOST 固定', () => {
    expect(ghEnv({ GITHUB_TOKEN: 't', GH_TOKEN: '', GH_HOST: 'evil.example' })).toEqual({
      GITHUB_TOKEN: 't',
      GH_HOST: 'github.com',
      GH_PROMPT_DISABLED: '1',
    });
    expect(ghEnv(null)).toEqual({ GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' });
  });
  it('parseGithubSlug:三种形态通过,其它拒', () => {
    expect(parseGithubSlug(`${GH_SSH}:a/b.git`)).toBe('a/b');
    expect(parseGithubSlug(['ssh:/', GH_SSH, 'a', 'b'].join('/'))).toBe('a/b');
    expect(parseGithubSlug('https://github.com/a/b.git')).toBe('a/b');
    for (const bad of [
      'http://github.com/a/b',
      'https://github.com.evil.example/a/b',
      'https://evil.example/github.com/a/b',
      `${GH_SSH}:a/b/c.git`,
      '/local/path',
      '',
      undefined,
    ]) {
      expect(parseGithubSlug(bad), String(bad)).toBeUndefined();
    }
  });
});

describe('核心 + 取数口:null 即拒', () => {
  it('取数口返回 null → TAG_ACCEPTANCE_MISSING,且不建 worktree、不写 tag', async () => {
    const calls: string[] = [];
    const rec = (n: string, v: unknown) => () => (calls.push(n), v);
    const { port } = rig({ checks: checksBody([]) });
    const r = await releaseTag({
      tag: 'v0.4.0',
      sha: SHA,
      ports: {
        git: {
          resolveCommit: rec('resolve', SHA),
          isAncestorOfMain: rec('anc', true),
          tagExists: rec('exists', false),
          createTag: rec('createTag', 'o'),
          pushTag: rec('pushTag', undefined),
          deleteLocalTag: rec('del', undefined),
        },
        worktree: { add: rec('wt.add', '/wt'), remove: rec('wt.remove', undefined) },
        gate: { run: rec('gate', { stage: 'passed', headSha: SHA }) },
        acceptance: port,
      },
    });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('TAG_ACCEPTANCE_MISSING');
    expect(calls).not.toContain('wt.add');
    expect(calls).not.toContain('createTag');
    expect(calls).not.toContain('pushTag');
  });
});

describe('CLI 壳', () => {
  let sb: Sandbox;
  let seq = 0;
  beforeAll(async () => {
    sb = await makeSandbox('release-acc-ci-');
  });
  const SCRIPT = path.join(REPO_ROOT, 'scripts', 'release-tag.mjs');
  const SAFE_PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`;
  const genv = (): Record<string, string> => ({
    HOME: sb.home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'ci',
    GIT_AUTHOR_EMAIL: 'ci@example.invalid',
    GIT_COMMITTER_NAME: 'ci',
    GIT_COMMITTER_EMAIL: 'ci@example.invalid',
  });
  const git = (cwd: string, ...args: string[]): string => {
    const r = runSync(sb.wctx, 'git', args, { cwd, env: genv() });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  async function world(): Promise<{
    repo: string;
    remote: string;
    sha: string;
    bin: string;
    marker: string;
  }> {
    const mk = async (n: string) => {
      const d = path.join(sb.dir, `${n}-${++seq}`);
      await safe.mkdirp(sb.wctx, d);
      return d;
    };
    const remote = await mk('remote.git');
    git(remote, 'init', '-q', '--bare', '-b', 'main');
    const repo = await mk('repo');
    git(repo, 'init', '-q', '-b', 'main');
    await safe.writeFile(sb.wctx, path.join(repo, 'a.txt'), 'one\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'c');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', 'origin', 'main');
    const sha = git(repo, 'rev-parse', 'HEAD');
    // PATH 最前放一个会留标记的假 gh:取数口若在 origin 核对失败前就调了 gh,标记就会出现
    const bin = await mk('ghbin');
    const marker = path.join(sb.dir, `gh-called-${++seq}`);
    await safe.writeFile(
      sb.wctx,
      path.join(bin, 'gh'),
      `#!/bin/sh\necho called > '${marker}'\nexit 1\n`,
    );
    await safe.chmod(sb.wctx, path.join(bin, 'gh'), 0o755);
    return { repo, remote, sha, bin, marker };
  }
  const run = (args: string[], cwd: string, bin: string) =>
    spawnTool(process.execPath, [SCRIPT, ...args], cwd, {
      HOME: sb.home,
      PATH: `${bin}:${SAFE_PATH}`,
    });

  it('无旗标:仍恒拒 TAG_ACCEPTANCE_UNWIRED,不调 gh,不建 tag', async () => {
    const w = await world();
    const r = run(['--repo', w.repo, 'v0.4.0', w.sha], w.repo, w.bin);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('TAG_ACCEPTANCE_UNWIRED');
    expect(existsSync(w.marker)).toBe(false);
    expect(git(w.remote, 'tag', '-l')).toBe('');
  });
  it('有旗标但 origin 不是固定仓库 → 取数为 null → 拒 TAG_ACCEPTANCE_MISSING;不调 gh,不建 tag(dry-run 同)', async () => {
    const w = await world();
    for (const extra of [[], ['--dry-run']]) {
      const r = run(
        ['--repo', w.repo, ...extra, '--acceptance-from-ci', 'v0.4.0', w.sha],
        w.repo,
        w.bin,
      );
      expect(r.status, extra.join(' ')).toBe(1);
      expect(r.stderr).toContain('TAG_ACCEPTANCE_MISSING');
      expect(r.stderr).not.toContain('TAG_ACCEPTANCE_UNWIRED');
      expect(existsSync(w.marker)).toBe(false);
      expect(git(w.repo, 'tag', '-l')).toBe('');
      expect(git(w.remote, 'tag', '-l')).toBe('');
    }
  });
  it('有旗标时用法错仍退 2(缺参)', async () => {
    const w = await world();
    const r = run(['--acceptance-from-ci', 'v0.4.0'], w.repo, w.bin);
    expect(r.status).toBe(2);
  });
  it('静态:旗标只在 CLI 壳里出现;createLocalPorts 缺省组装与核心 / 端口模块不引用本取数口', () => {
    const shell = readTextSync(SCRIPT);
    expect(shell).toContain("'--acceptance-from-ci'");
    expect(shell).toMatch(/if \(acceptanceFromCi\) ports\.acceptance = createCiAcceptancePort/);
    for (const f of ['release-tag-core.mjs', 'release-tag-ports.mjs']) {
      const src = readTextSync(path.join(REPO_ROOT, 'scripts', 'lib', f));
      expect(src, f).not.toContain('release-acceptance-ci');
    }
    const ci = readTextSync(path.join(REPO_ROOT, 'scripts', 'lib', 'release-acceptance-ci.mjs'));
    expect(ci).not.toContain('process.env');
  });
});
