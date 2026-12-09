import { describe, expect, it } from 'vitest';
import { renderSkeleton, runInit } from '../../src/init/init.js';
import type { InitDeps } from '../../src/init/init.js';
import { KwError } from '../../src/ports/errors.js';
import { cfgEnv, codeOf } from '../helpers/cfg-env.js';

const FIXTURE_ROOT = '/repo/examples/synthetic';

function env() {
  const e = cfgEnv();
  const deps: InitDeps = {
    fs: e.rec,
    homeDir: '/home/u',
    toolRepoRoot: '/repo',
    uid: 1000,
    fixtureRoot: FIXTURE_ROOT,
  };
  return { ...e, deps };
}

async function exitOf(p: Promise<unknown>): Promise<number | null> {
  try {
    await p;
  } catch (e) {
    if (e instanceof KwError) return e.exitCode;
    throw e;
  }
  return null;
}

describe('kw init(§12.1)', () => {
  it('缺省输出 ~/.kw/<name>/kw.yaml;目录 0700、文件 0600;返回路径', async () => {
    const e = env();
    const r = await runInit({ name: 'demo', fixture: true, force: false }, e.deps);
    expect(r.path).toBe('/home/u/.kw/demo/kw.yaml');
    expect(e.mem.modeOf('/home/u/.kw/demo')).toBe(0o700);
    expect(e.mem.modeOf(r.path)).toBe(0o600);
  });
  it('--fixture 骨架通过校验(只承诺能通过校验;可 build 的承诺到 1b)', async () => {
    const e = env();
    const r = await runInit({ name: 'demo', fixture: true, force: false }, e.deps);
    const cfg = await e.validate(e.mem.readText(r.path));
    expect(cfg.project.corpus).toBe('fixture');
    expect(cfg.model.adapter).toBe('fake');
    expect(cfg.sources[0]?.root).toBe(FIXTURE_ROOT);
  });
  it('非 fixture 骨架带 TODO 占位,因 sources[].root 为空被校验拒绝(退出码 2)', async () => {
    const e = env();
    const r = await runInit({ name: 'demo', fixture: false, force: false }, e.deps);
    const text = e.mem.readText(r.path);
    expect(text).toContain('TODO');
    expect(text).toContain('root: ""');
    const rej = await codeOf(e.validate(text));
    expect(rej.code).toBe('E_CONFIG');
    expect(new KwError('E_CONFIG').exitCode).toBe(2);
  });
  it('骨架只含环境变量名,不含密钥字面量;含第 1 块全部必填段', () => {
    const t = renderSkeleton('demo', false, FIXTURE_ROOT);
    expect(t).toMatch(/endpoint_env: KW_ENDPOINT/);
    expect(t).toContain(['api_key_env', 'KW_API_KEY'].join(': '));
    for (const section of [
      'project:',
      'sources:',
      'egress:',
      'model:',
      'budget:',
      'call_max_tokens',
      'build_max_tokens',
      'daily_max_tokens',
    ]) {
      expect(t).toContain(section);
    }
    expect(t).not.toMatch(/(sk-|Bearer|password:)/i);
  });
  it('名称不合规 -> E_INIT_NAME(退出码 2),且不写任何文件', async () => {
    for (const name of ['', 'Bad Name', 'a/b', '-x', 'UPPER', '..', 'x'.repeat(64)]) {
      const e = env();
      expect(await exitOf(runInit({ name, fixture: true, force: false }, e.deps))).toBe(2);
      expect((await codeOf(runInit({ name, fixture: true, force: false }, e.deps))).code).toBe(
        'E_INIT_NAME',
      );
      expect(e.mem.exists('/home/u/.kw')).toBe(false);
    }
  });
  it('目标已存在且无 --force -> E_INIT_TARGET_EXISTS(退出码 2),原文件不变;--force 覆盖', async () => {
    const e = env();
    const first = await runInit({ name: 'demo', fixture: true, force: false }, e.deps);
    e.mem.overwrite(first.path, 'user edited\n');
    expect(
      (await codeOf(runInit({ name: 'demo', fixture: true, force: false }, e.deps))).code,
    ).toBe('E_INIT_TARGET_EXISTS');
    expect(await exitOf(runInit({ name: 'demo', fixture: true, force: false }, e.deps))).toBe(2);
    expect(e.mem.readText(first.path)).toBe('user edited\n');
    await runInit({ name: 'demo', fixture: false, force: true }, e.deps);
    expect(e.mem.readText(first.path)).toContain('TODO');
  });
  it('--force 也过叶子检查:已有目标是符号链接 -> 指向外部 E_PATH_SYMLINK / 指向同目录 E_PATH_LEAF(均退出码 3),链接目标不被改动', async () => {
    const e = env();
    await runInit({ name: 'demo', fixture: true, force: false }, e.deps);
    e.mem.writeFile('/home/u/elsewhere.txt', 'precious', 0o600);
    e.mem.removeTree('/home/u/.kw/demo/kw.yaml');
    e.mem.symlink('/home/u/elsewhere.txt', '/home/u/.kw/demo/kw.yaml');
    const out = await codeOf(runInit({ name: 'demo', fixture: true, force: true }, e.deps));
    expect(out.code).toBe('E_PATH_SYMLINK');
    expect(e.mem.readText('/home/u/elsewhere.txt')).toBe('precious');
    e.mem.removeTree('/home/u/.kw/demo/kw.yaml');
    e.mem.writeFile('/home/u/.kw/demo/real.txt', 'precious2', 0o600);
    e.mem.symlink('/home/u/.kw/demo/real.txt', '/home/u/.kw/demo/kw.yaml');
    const inner = await codeOf(runInit({ name: 'demo', fixture: true, force: true }, e.deps));
    expect(inner.code).toBe('E_PATH_LEAF');
    expect(e.mem.readText('/home/u/.kw/demo/real.txt')).toBe('precious2');
    expect(new KwError('E_PATH_LEAF').exitCode).toBe(3);
    expect(new KwError('E_PATH_SYMLINK').exitCode).toBe(3);
  });
  it('--out 位于工具仓库树 -> E_PATH_IN_TOOL_REPO(退出码 3);位于 git 树 -> E_PATH_IN_GIT_TREE(退出码 3);均未写入', async () => {
    const e = env();
    e.mem.mkdirp('/work/proj/.git');
    expect(
      await exitOf(
        runInit({ name: 'demo', out: '/repo/sub/kw.yaml', fixture: true, force: false }, e.deps),
      ),
    ).toBe(3);
    expect(
      (
        await codeOf(
          runInit({ name: 'demo', out: '/repo/sub/kw.yaml', fixture: true, force: false }, e.deps),
        )
      ).code,
    ).toBe('E_PATH_IN_TOOL_REPO');
    expect(
      (
        await codeOf(
          runInit({ name: 'demo', out: '/work/proj/kw.yaml', fixture: true, force: false }, e.deps),
        )
      ).code,
    ).toBe('E_PATH_IN_GIT_TREE');
    expect(e.mem.exists('/repo/sub')).toBe(false);
    expect(e.mem.exists('/work/proj/kw.yaml')).toBe(false);
  });
  it('--out 经符号链接指到工具仓库内 -> 同样拒绝(realpath 后判定)', async () => {
    const e = env();
    e.mem.mkdirp('/home/u/links');
    e.mem.symlink('/repo/examples', '/home/u/links/inrepo');
    const r = await codeOf(
      runInit(
        { name: 'demo', out: '/home/u/links/inrepo/kw.yaml', fixture: true, force: false },
        e.deps,
      ),
    );
    expect(r.code).toBe('E_PATH_SYMLINK'); // 链接指向父目录之外:先于「工具仓库树」判定被拒
    expect(e.mem.exists('/repo/examples/kw.yaml')).toBe(false);
  });
  it('已有输出目录权限过宽(0755)-> E_PATH_PERMS(退出码 3),不写文件', async () => {
    const e = env();
    e.mem.mkdirp('/home/u/.kw/demo', 0o755);
    expect(
      (await codeOf(runInit({ name: 'demo', fixture: true, force: false }, e.deps))).code,
    ).toBe('E_PATH_PERMS');
    expect(e.mem.exists('/home/u/.kw/demo/kw.yaml')).toBe(false);
  });
  it('不联网、不读语料:只触碰输出路径;fixture 根(语料)下没有任何文件操作', async () => {
    const e = env();
    e.rec.clear();
    await runInit({ name: 'demo', fixture: true, force: false }, e.deps);
    expect(e.rec.touching(FIXTURE_ROOT)).toEqual([]);
    expect(e.rec.ops('read').every((ev) => ev.path.startsWith('/home/u/.kw/demo'))).toBe(true);
    expect(e.rec.ops('open').every((ev) => ev.path === '/home/u/.kw/demo/kw.yaml')).toBe(true);
  });
});

describe('kw init 追加', () => {
  it('--force 时父目录权限不合规:旧配置原样保留(先检查后删除)', async () => {
    const e = env();
    const first = await runInit({ name: 'demo', fixture: true, force: false }, e.deps);
    e.mem.overwrite(first.path, 'keep me\n');
    e.mem.setMode('/home/u/.kw/demo', 0o755);
    expect((await codeOf(runInit({ name: 'demo', fixture: true, force: true }, e.deps))).code).toBe(
      'E_PATH_PERMS',
    );
    expect(e.mem.readText(first.path)).toBe('keep me\n');
  });
  it('项目名带引号序列化:`true` / `123` 这类合法名解析回来仍是字符串', async () => {
    for (const name of ['true', '123', 'null']) {
      const t = renderSkeleton(name, true, FIXTURE_ROOT);
      expect(t).toContain(`name: "${name}"`);
    }
  });
});
