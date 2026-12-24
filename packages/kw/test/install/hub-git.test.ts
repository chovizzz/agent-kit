/**
 * KW7 7h 查仓库 tag 的 git 适配层:注入的 `url.*.insteadOf` 不生效、tag 须指向提交。
 * 全程离线:改写用 `ls-remote --get-url` 观察(只展开配置,不连接);tag 类型用本地临时仓库。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { remoteTagCommit, withIsolatedGit } from '../../scripts/lib/hub-git.mjs';
import { HUB_REPO_URL } from '../../scripts/lib/hub-material.mjs';

const BASE_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
);
let root: string;
let mirror: string;
let configDir: string;
let rule: string;

/** 造夹具用的 git:只带测试自己的身份,不读本机配置。 */
const fixture = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    env: {
      ...BASE_ENV,
      HOME: root,
      XDG_CONFIG_HOME: root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'kw-test',
      GIT_AUTHOR_EMAIL: 'kw-test',
      GIT_COMMITTER_NAME: 'kw-test',
      GIT_COMMITTER_EMAIL: 'kw-test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .toString('utf8')
    .trim();

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'kw-hub-git-test-'));
  mirror = join(root, 'mirror');
  mkdirSync(mirror);
  fixture(mirror, 'init', '-q');
  writeFileSync(join(mirror, 'a'), 'a\n');
  fixture(mirror, 'add', 'a');
  fixture(mirror, 'commit', '-q', '-m', 'a');
  fixture(mirror, 'tag', 'kw-v1.0.0');
  fixture(mirror, 'tag', '-a', '-m', 't', 'kw-v1.0.1');
  fixture(mirror, 'tag', 'kw-v1.0.2', 'HEAD^{tree}');
  fixture(mirror, 'tag', '-a', '-m', 't', 'kw-v1.0.3', 'HEAD:a');

  configDir = join(root, 'config');
  mkdirSync(configDir);
  rule = `[url "${mirror}"]\n\tinsteadOf = ${HUB_REPO_URL}\n`;
  writeFileSync(join(configDir, '.gitconfig'), rule);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const GET_URL = ['ls-remote', '--get-url', HUB_REPO_URL];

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
  it.each(injections)('负例:经 %s 注入的 insteadOf 不生效', (_name, inject) => {
    const env = { ...BASE_ENV, HOME: root, ...inject() };
    // 对照:同一份环境直接跑 git 确实被改写,注入本身是有效的
    expect(execFileSync('git', GET_URL, { cwd: root, env }).toString('utf8').trim()).toBe(mirror);
    expect(withIsolatedGit({ env }, (git) => git(GET_URL)).trim()).toBe(HUB_REPO_URL);
  });
  it('负例:临时目录落在带改写规则的仓库里,也不读那份仓库配置;用完即删', () => {
    const host = join(root, 'host');
    mkdirSync(host);
    fixture(host, 'init', '-q');
    fixture(host, 'config', `url.${mirror}.insteadOf`, HUB_REPO_URL);
    const tmpRoot = join(host, 'tmp');
    mkdirSync(tmpRoot);
    expect(fixture(tmpRoot, ...GET_URL)).toBe(mirror);
    expect(withIsolatedGit({ env: BASE_ENV, tmpRoot }, (git) => git(GET_URL)).trim()).toBe(
      HUB_REPO_URL,
    );
    expect(readdirSync(tmpRoot)).toEqual([]);
  });
});

describe('tag 须指向提交', () => {
  const commitOf = (version: string): string | null => remoteTagCommit(version, { url: mirror });
  it('轻量与附注 tag 指向提交时取到提交', () => {
    const head = fixture(mirror, 'rev-parse', 'HEAD');
    expect(commitOf('1.0.0')).toBe(head);
    expect(commitOf('1.0.1')).toBe(head);
  });
  it('负例:指向 tree、blob,或 tag 不存在', () => {
    expect(commitOf('1.0.2')).toBeNull();
    expect(commitOf('1.0.3')).toBeNull();
    expect(commitOf('9.9.9')).toBeNull();
  });
});
