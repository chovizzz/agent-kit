import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli/args.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import { KwError } from '../../src/ports/errors.js';
import type { ProcessRunner } from '../../src/ports/process.js';
import { cliEnv } from '../helpers/cli-env.js';
import { buildRepo, standardEntries } from './repo-fake.js';
import type { FakeRepo } from './repo-fake.js';

const FLAGS = (commit: string, over: Record<string, string> = {}): string[] => {
  const m: Record<string, string> = {
    '--repo': '/srv/pub',
    '--commit': commit,
    '--out': '/safe/out',
    '--repo-id': 'example-org/example-repo',
    '--category': 'public-docs',
    '--named-by': 'owner-label',
    '--named-on': '2026-12-15',
    '--scope': 'public_only',
    ...over,
  };
  return Object.entries(m).flatMap(([k, v]) => [k, v]);
};

/** 假 git:按 `--git-dir <d> cat-file <type> <oid>` 从假仓库取对象(与真 ProcessRunner 同形状)。 */
function fakeGit(repo: FakeRepo, calls: string[][]): () => ProcessRunner {
  return () => ({
    run: async (spec) => {
      calls.push([...spec.args]);
      // 本地配置键探测(cat-file 之前的一次 `config --get-regexp`):退出码 1 = 无命中
      if (spec.args.includes('config'))
        return { kind: 'exited', code: 1, stdout: new Uint8Array() };
      const at = spec.args.indexOf('cat-file');
      const [sub, type, oid] = spec.args.slice(at);
      const o = repo.objects.get(oid as string);
      if (sub !== 'cat-file' || o === undefined || o.type !== type)
        return { kind: 'exited', code: 128, stdout: new Uint8Array() };
      return { kind: 'exited', code: 0, stdout: o.bytes };
    },
  });
}

function setup(over: Record<string, string> = {}) {
  const repo = buildRepo(standardEntries());
  const calls: string[][] = [];
  const env = cliEnv({
    host: {
      processRunnerFactory: fakeGit(repo, calls),
      env: { PATH: '/usr/bin' },
      proc: {
        pid: 1,
        host: 'h',
        isPidAlive: () => true,
        sleep: () => Promise.resolve(),
        newNonce: () => 'nonce00000001',
      },
    },
  });
  env.mem.mkdirp('/srv/pub/.git/objects');
  env.mem.mkdirp('/safe', 0o700);
  return { repo, calls, env, argv: ['corpus-export', ...FLAGS(repo.commit, over)] };
}

describe('args:corpus-export', () => {
  it('全部旗标必填;缺任一 / 缺值 / 未知旗标 / 多余参数 -> E_CONFIG(退出 2)', () => {
    const c = 'a'.repeat(40);
    expect(parseArgs(['corpus-export', ...FLAGS(c)]).command).toMatchObject({
      cmd: 'corpus-export',
      scope: 'public_only',
      repoId: 'example-org/example-repo',
    });
    for (const k of Object.keys(
      Object.fromEntries(
        FLAGS(c)
          .filter((_, i) => i % 2 === 0)
          .map((x) => [x, 1]),
      ),
    )) {
      const argv = FLAGS(c);
      const i = argv.indexOf(k);
      argv.splice(i, 2);
      expect(() => parseArgs(['corpus-export', ...argv]), k).toThrow(KwError);
    }
    expect(() => parseArgs(['corpus-export', ...FLAGS(c), '--bogus', 'x'])).toThrow(KwError);
    expect(() => parseArgs(['corpus-export', ...FLAGS(c), 'extra'])).toThrow(KwError);
    expect(() => parseArgs(['corpus-export', '--repo'])).toThrow(KwError);
  });
});

describe('runCli corpus-export', () => {
  it('正常:退出 0,输出带外摘要;语料与锁落在 out;只对 cat-file 发过调用', async () => {
    const { env, argv, calls } = setup();
    const r = await env.run([...argv, '--json']);
    expect(r.code, r.err).toBe(0);
    const out = JSON.parse(r.out) as Record<string, unknown>;
    expect(out['written']).toBe(true);
    expect(out['file_count']).toBe(13);
    expect(env.mem.readText('/safe/out/REALCORPUS.lock.sha256')).toBe(
      `${out['lock_sha256'] as string}  REALCORPUS.lock.json\n`,
    );
    expect(env.mem.walk('/safe/out/corpus').filter((x) => !x.endsWith('/'))).toEqual([
      ...KW5_WHITELIST_V1,
    ]);
    expect(calls.length).toBeGreaterThan(0);
    // 第一次调用是本地配置探测,之后全是 cat-file;都显式 --git-dir 且只对对象库
    expect(calls[0]?.slice(2, 5)).toEqual(['--git-dir', '/srv/pub/.git', 'config']);
    for (const a of calls.slice(1))
      expect(a.slice(2, 5)).toEqual(['--git-dir', '/srv/pub/.git', 'cat-file']);
    // 再跑一次:幂等
    const r2 = await env.run([...argv, '--json']);
    expect(r2.code).toBe(0);
    expect((JSON.parse(r2.out) as Record<string, unknown>)['written']).toBe(false);
  });
  it('私有 / 非 public_only -> 退出 3,零对象读取、零写入', async () => {
    const { env, argv, calls } = setup({ '--scope': 'private' });
    const r = await env.run(argv);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_REAL_CORPUS_GATE');
    expect(calls).toEqual([]);
    expect(env.mem.exists('/safe/out')).toBe(false);
  });
  it('多项非法:scope 的拒绝原因先于仓库 / 路径错误(纯入参校验先于文件系统访问)', async () => {
    const { env, argv, calls } = setup({ '--scope': 'private', '--repo': '/does/not/exist' });
    const r = await env.run(argv);
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"scope"');
    expect(calls).toEqual([]);
  });
  it('--out 非规范(尾斜杠 / 空段 / . / .. / 相对)-> out_location、退出 3,先于仓库探测(仓库不存在也报 out_location),零调用零写入', async () => {
    for (const out of ['/safe/out/', '/safe//out', '/safe/./out', '/safe/../safe/out', 'rel/out']) {
      const { env, argv, calls } = setup({ '--out': out, '--repo': '/does/not/exist' });
      const r = await env.run(argv);
      expect(r.code, out).toBe(3);
      expect(r.err, out).toContain('"reason":"out_location"');
      expect(calls, out).toEqual([]);
      expect(env.mem.exists('/safe/out'), out).toBe(false);
    }
  });
  it('--out 的父目录不存在 -> out_parent、退出 3,零对象读取、不建目录', async () => {
    const { env, argv, calls } = setup({ '--out': '/safe/new/deeper/out' });
    const r = await env.run(argv);
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"out_parent"');
    expect(calls.every((a) => a.includes('config'))).toBe(true);
    expect(env.mem.exists('/safe/new')).toBe(false);
  });
  it('--out 的父路径是普通文件 -> out_parent、退出 3(走真实路径守卫),零 cat-file、不建目录', async () => {
    const { env, argv, calls } = setup({ '--out': '/safe/afile/out' });
    env.mem.writeFile('/safe/afile', 'x', 0o600);
    const r = await env.run(argv);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_REAL_CORPUS_GATE');
    expect(r.err).toContain('"reason":"out_parent"');
    expect(calls.every((a) => a.includes('config'))).toBe(true);
    expect(env.mem.exists('/safe/afile/out')).toBe(false);
  });
  it('本地配置含 include 等外部读取键 -> repo_config、退出 3,零 cat-file、零写入', async () => {
    const repo = buildRepo(standardEntries());
    const seen: string[][] = [];
    const bad = cliEnv({
      host: {
        processRunnerFactory: () => ({
          run: async (spec) => {
            seen.push([...spec.args]);
            return spec.args.includes('config')
              ? { kind: 'exited', code: 0, stdout: new TextEncoder().encode('include.path x\n') }
              : {
                  kind: 'exited',
                  code: 0,
                  stdout:
                    repo.objects.get(spec.args[spec.args.length - 1] as string)?.bytes ??
                    new Uint8Array(),
                };
          },
        }),
        env: { PATH: '/usr/bin' },
        proc: {
          pid: 1,
          host: 'h',
          isPidAlive: () => true,
          sleep: () => Promise.resolve(),
          newNonce: () => 'nonce00000001',
        },
      },
    });
    bad.mem.mkdirp('/srv/pub/.git/objects');
    bad.mem.mkdirp('/safe', 0o700);
    const r = await bad.run(['corpus-export', ...FLAGS(repo.commit)]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"repo_config"');
    expect(seen.some((a) => a.includes('cat-file'))).toBe(false);
    expect(bad.mem.exists('/safe/out')).toBe(false);
  });
  it('repo 不是目录 / 不是对象库(linked worktree 的 .git 文件、普通目录)-> 退出 3,零调用', async () => {
    for (const prep of [
      (e: ReturnType<typeof setup>['env']) => e.mem.removeTree('/srv/pub'),
      (e: ReturnType<typeof setup>['env']) => {
        e.mem.removeTree('/srv/pub/.git');
        e.mem.writeFile('/srv/pub/.git', 'gitdir: /elsewhere\n');
      },
      (e: ReturnType<typeof setup>['env']) => e.mem.removeTree('/srv/pub/.git'),
    ]) {
      const { env, argv, calls } = setup();
      prep(env);
      const r = await env.run(argv);
      expect(r.code).toBe(3);
      expect(calls).toEqual([]);
    }
  });
  it('对象库布局不受支持(commondir / alternates / http-alternates / objects/pack 是链接)-> repo_layout、退出 3,零子进程调用、零写入', async () => {
    const preps: Array<(e: ReturnType<typeof setup>['env']) => void> = [
      (e) => e.mem.writeFile('/srv/pub/.git/commondir', '../..\n', 0o600),
      (e) => {
        e.mem.mkdirp('/srv/pub/.git/objects/info');
        e.mem.writeFile('/srv/pub/.git/objects/info/alternates', '/elsewhere/objects\n', 0o600);
      },
      (e) => {
        e.mem.mkdirp('/srv/pub/.git/objects/info');
        e.mem.writeFile('/srv/pub/.git/objects/info/http-alternates', 'x\n', 0o600);
      },
      (e) => {
        e.mem.mkdirp('/elsewhere/pack');
        e.mem.symlink('/elsewhere/pack', '/srv/pub/.git/objects/pack');
      },
    ];
    for (const prep of preps) {
      const { env, argv, calls } = setup();
      prep(env);
      const r = await env.run(argv);
      expect(r.code).toBe(3);
      expect(r.err).toContain('"reason":"repo_layout"');
      expect(calls).toEqual([]);
      expect(env.mem.exists('/safe/out')).toBe(false);
    }
  });
  it('--repo 带尾斜杠 / 空段 -> repo(形状拒绝)、退出 3,零子进程调用、零写入', async () => {
    for (const repo of ['/srv/pub/', '/srv//pub', '/srv/pub/.git/']) {
      const { env, argv, calls } = setup({ '--repo': repo });
      const r = await env.run(argv);
      expect(r.code, repo).toBe(3);
      expect(r.err, repo).toContain('"reason":"repo"');
      expect(calls, repo).toEqual([]);
      expect(env.mem.exists('/safe/out'), repo).toBe(false);
    }
  });
  it('out 在被导出仓库(工作树)内、或包含该仓库 -> 退出 3,零写入', async () => {
    for (const out of ['/srv/pub/export', '/srv/pub', '/srv', '/repo/out']) {
      const { env, argv } = setup({ '--out': out });
      const r = await env.run(argv);
      expect(r.code, out).toBe(3);
      expect(env.mem.exists(`${out}/REALCORPUS.lock.json`), out).toBe(false);
    }
  });
  it('旧占位命令 export 行为不变(E_REFUSED)', async () => {
    const { env } = setup();
    const r = await env.run(['export']);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_REFUSED');
  });
});
