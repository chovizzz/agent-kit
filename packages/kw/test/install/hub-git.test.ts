/**
 * KW7 7h 查仓库 tag 的 git 适配层:注入的 `url.*.insteadOf` 不生效、tag 须指向提交。全程离线。
 * 适配层的逻辑经注入的假 git 核;隔离是否真挡得住改写,把适配层实际交出的 cwd 与环境交给真 git 核
 * (`ls-remote --get-url` 只展开配置,不连接)。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { remoteTagCommit, withIsolatedGit } from '../../scripts/lib/hub-git.mjs';
import type { GitExec } from '../../scripts/lib/hub-git.mjs';
import { HUB_REPO_URL } from '../../scripts/lib/hub-material.mjs';
import { gitForHubTest } from '../helpers/real-process.js';

const BASE_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
);
let root: string;
let mirror: string;
let configDir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'kw-hub-git-test-'));
  mirror = join(root, 'mirror');
  configDir = join(root, 'config');
  mkdirSync(configDir);
  writeFileSync(
    join(configDir, '.gitconfig'),
    `[url "${mirror}"]\n\tinsteadOf = ${HUB_REPO_URL}\n`,
  );
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const GET_URL = ['ls-remote', '--get-url', HUB_REPO_URL];

/** 取适配层交给 git 的 cwd 与环境,再按原样重建那两处文件,供真 git 使用(适配层返回前已删目录)。 */
function isolation(env: NodeJS.ProcessEnv, tmpRoot?: string) {
  let seen: { cwd: string; env: NodeJS.ProcessEnv } | undefined;
  const exec: GitExec = (_file, _args, options) => {
    seen = { cwd: String(options.cwd), env: options.env! };
    return '';
  };
  withIsolatedGit({ env, exec, ...(tmpRoot === undefined ? {} : { tmpRoot }) }, (git) =>
    git(GET_URL),
  );
  expect(seen).toBeDefined();
  const got = seen!;
  expect(existsSync(got.cwd)).toBe(false);
  // 先断言形状再取用:全局配置必须指向适配层自己的空文件
  const globalFile = got.env['GIT_CONFIG_GLOBAL'];
  expect(typeof globalFile).toBe('string');
  mkdirSync(got.cwd);
  writeFileSync(globalFile as string, '');
  return got;
}

describe('git 配置改不了查询目标', () => {
  const injections: [string, () => NodeJS.ProcessEnv][] = [
    ['HOME 下的 .gitconfig', () => ({ HOME: configDir })],
    ['GIT_CONFIG_GLOBAL', () => ({ GIT_CONFIG_GLOBAL: join(configDir, '.gitconfig') })],
    [
      'GIT_CONFIG_COUNT',
      () => ({
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${mirror}.insteadOf`,
        GIT_CONFIG_VALUE_0: HUB_REPO_URL,
      }),
    ],
    [
      'GIT_CONFIG_PARAMETERS',
      () => ({ GIT_CONFIG_PARAMETERS: `'url.${mirror}.insteadOf'='${HUB_REPO_URL}'` }),
    ],
  ];
  it.each(injections)('负例:经 %s 注入的 insteadOf 不生效', async (_name, inject) => {
    const env = { ...BASE_ENV, HOME: root, ...inject() };
    // 对照:同一份环境直接跑 git 确实被改写,注入本身是有效的
    expect(await gitForHubTest(GET_URL, { cwd: configDir, env })).toBe(mirror);
    const isolated = isolation(env);
    try {
      expect(await gitForHubTest(GET_URL, isolated)).toBe(HUB_REPO_URL);
    } finally {
      rmSync(isolated.cwd, { recursive: true, force: true });
    }
  });
  it('负例:临时目录落在带改写规则的仓库里,也不读那份仓库配置', async () => {
    const host = join(root, 'host');
    mkdirSync(host);
    const env = { ...BASE_ENV, HOME: root };
    await gitForHubTest(['init', '-q'], { cwd: host, env });
    await gitForHubTest(['config', `url.${mirror}.insteadOf`, HUB_REPO_URL], { cwd: host, env });
    const tmpRoot = join(host, 'tmp');
    mkdirSync(tmpRoot);
    expect(await gitForHubTest(GET_URL, { cwd: tmpRoot, env })).toBe(mirror);
    expect(await gitForHubTest(GET_URL, isolation(env, tmpRoot))).toBe(HUB_REPO_URL);
  });
  it('负例:临时根路径带冒号(ceiling 列表表达不了)时拒绝,且不调用 git、不建目录', () => {
    const tmpRoot = join(root, 'a:b');
    mkdirSync(tmpRoot);
    let calls = 0;
    const exec: GitExec = () => {
      calls += 1;
      return '';
    };
    expect(() => withIsolatedGit({ tmpRoot, exec }, (git) => git(GET_URL))).toThrow(
      'hub-git:tmp-root-colon',
    );
    expect(calls).toBe(0);
    expect(readdirSync(tmpRoot)).toEqual([]);
  });
  it('用完即删,执行出错也删', () => {
    const tmpRoot = join(root, 'scratch');
    mkdirSync(tmpRoot);
    const exec: GitExec = () => {
      throw new Error('boom');
    };
    expect(() => withIsolatedGit({ tmpRoot, exec }, (git) => git(GET_URL))).toThrow('boom');
    expect(readdirSync(tmpRoot)).toEqual([]);
  });
});

describe('tag 须指向提交', () => {
  const sha = 'a'.repeat(40);
  /** 假 git:ls-remote 报出这个 tag,cat-file 报给定类型。 */
  const commitOf = (type: string, version = '1.0.0'): string | null => {
    const exec: GitExec = (_file, args) => {
      if (args[0] === 'ls-remote') return `${sha}\trefs/tags/kw-v1.0.0\n`;
      return args.includes('cat-file') ? `${type}\n` : '';
    };
    return remoteTagCommit(version, { url: mirror, exec });
  };
  it('指向提交时取到提交', () => {
    expect(commitOf('commit')).toBe(sha);
  });
  it('负例:指向 tree、blob,或 tag 不存在', () => {
    expect(commitOf('tree')).toBeNull();
    expect(commitOf('blob')).toBeNull();
    expect(commitOf('commit', '9.9.9')).toBeNull();
  });
});
