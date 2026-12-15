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
    for (const a of calls)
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
