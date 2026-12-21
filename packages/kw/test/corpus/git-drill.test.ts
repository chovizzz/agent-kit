/**
 * 真 git 演练:临时仓库里制造「工作树 / 暂存区 / 后续提交 / 属性过滤 / replace 引用」都与目标提交不同的现场,
 * 经**真实**适配器 + 真 `git cat-file` 导出,断言导出字节 = 目标提交里的原始 blob。
 * 子进程经 real-process.ts 的受控出口(测试进程里 child_process 被打桩)。
 */
import {
  appendFileSync,
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createProcessRunner } from '../../src/adapters/cli-runner.js';
import { exportCorpus } from '../../src/corpus/export.js';
import { createGitObjects, DENIED_LOCAL_CONFIG_KEYS } from '../../src/corpus/git-process.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import { NodeFs } from '../../src/fs/node-fs.js';
import { KwError } from '../../src/ports/errors.js';
import type { ProcessRunner } from '../../src/ports/process.js';
import {
  allocDrillRoot,
  assertGitDrillArgs,
  DRILL_GIT_CANDIDATES,
  drillPath,
  drillRootPrefix,
  makeDrillSpawn,
  registerDrillRoot,
  resolveDrillGit,
  spawnGitForDrill,
} from '../helpers/real-process.js';
import { standardContent } from './repo-fake.js';

const runner = createProcessRunner(spawnGitForDrill);
const made: string[] = [];
const base = (): string => {
  const d = allocDrillRoot();
  made.push(d);
  return d;
};
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
/** 拒绝路径零输出:目标不存在(lstat 得 ENOENT,不跟随链接),且同级没有 `.kw-export-*` 暂存残留。 */
function expectNoOutput(out: string): void {
  let code: string | undefined;
  try {
    lstatSync(out);
  } catch (e) {
    code = (e as NodeJS.ErrnoException).code;
  }
  expect(code, out).toBe('ENOENT');
  const parent = dirname(out);
  expect(
    readdirSync(parent).filter((n) => n.startsWith('.kw-export-')),
    out,
  ).toEqual([]);
}

async function git(cwd: string, args: string[], stdin = ''): Promise<string> {
  const r = await runner.run(
    {
      file: 'git',
      args,
      cwd,
      env: {
        PATH: drillPath(),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_PROTOCOL_FROM_USER: '0',
        // 只有本地 clone 放行 file 传输,其余命令一个协议都不许
        GIT_ALLOW_PROTOCOL: args[0] === 'clone' ? 'file' : '',
        GIT_AUTHOR_NAME: 'drill',
        GIT_AUTHOR_EMAIL: ['drill', 'example.invalid'].join('@'),
        GIT_COMMITTER_NAME: 'drill',
        GIT_COMMITTER_EMAIL: ['drill', 'example.invalid'].join('@'),
        GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
      },
      stdin,
      maxStdoutBytes: 1 << 20,
    },
    AbortSignal.timeout(30_000),
  );
  if (r.kind !== 'exited' || r.code !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${r.kind}`);
  return new TextDecoder().decode(r.stdout).trim();
}

function writeCorpus(root: string, over: Record<string, string> = {}): void {
  for (const p of KW5_WHITELIST_V1) {
    mkdirSync(join(root, p, '..'), { recursive: true });
    writeFileSync(join(root, p), over[p] ?? standardContent(p));
  }
}

/**
 * 基线仓库(init + add + commit + rev-parse,四次真 git 子进程)按 `over` 只建一次,之后每次 `makeRepo` 复制目录树:
 * 提交时间 / 作者全固定,A 提交号恒定;每个用例仍各得一份独立的可写仓库(之后的改动互不影响)。
 * 原先每次都重建,一个文件里 15 次 × 4 个子进程,机器忙时子进程启动慢,累计就贴着 20s 上限。
 */
const templates = new Map<string, Promise<{ dir: string; commitA: string }>>();
afterAll(async () => {
  for (const r of await Promise.allSettled(templates.values()))
    if (r.status === 'fulfilled') rmSync(r.value.dir, { recursive: true, force: true });
});

async function buildTemplate(
  over: Record<string, string>,
): Promise<{ dir: string; commitA: string }> {
  const dir = allocDrillRoot();
  try {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    await git(repo, ['init', '-q', '.']);
    // 属性过滤:换行转换 + ident 展开,会在 checkout / archive 时改变字节;cat-file 取原始 blob 不受影响
    writeFileSync(join(repo, '.gitattributes'), '* text eol=crlf\n*.md ident\n');
    writeCorpus(repo, over);
    await git(repo, ['add', '.gitattributes', ...KW5_WHITELIST_V1]);
    await git(repo, ['commit', '-q', '-m', 'A']);
    return { dir, commitA: await git(repo, ['rev-parse', 'HEAD']) };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true }); // 建失败不缓存,目录也不留(afterAll 只清成功的模板)
    throw e;
  }
}

async function makeRepo(
  over: Record<string, string> = {},
): Promise<{ repo: string; commitA: string }> {
  const key = JSON.stringify(over);
  let t = templates.get(key);
  if (t === undefined) {
    t = buildTemplate(over);
    templates.set(key, t);
    t.catch(() => templates.delete(key)); // 建失败不缓存
  }
  const tpl = await t;
  const repo = join(base(), 'repo');
  cpSync(join(tpl.dir, 'repo'), repo, { recursive: true, preserveTimestamps: true });
  return { repo, commitA: tpl.commitA };
}

const exportFrom = async (
  repo: string,
  commit: string,
  out: string,
  r: ProcessRunner = runner,
  gitDir: string = join(repo, '.git'),
): ReturnType<typeof exportCorpus> =>
  exportCorpus(
    {
      git: createGitObjects({
        runner: r,
        fs: new NodeFs(),
        gitDir,
        pathEnv: drillPath(),
      }),
      fs: new NodeFs(),
      guard: { checkOutput: async (p: string) => p },
    },
    {
      commit,
      outDir: out,
      scope: 'public_only',
      repoId: 'example-org/example-repo',
      category: 'public_docs',
      namedBy: 'owner-label',
      namedOn: '2026-12-15',
      nonce: 'drill00000001',
    },
  );

const reasonOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'none';
  } catch (e) {
    return e instanceof KwError ? String(e.detail['reason'] ?? e.code) : `other:${String(e)}`;
  }
};

describe('真 git 演练(临时仓库)', () => {
  it('受限 spawn:按子命令正向校验完整 argv;越界(含 --filters / --textconv / 以 - 开头的位置参数 / 演练目录之外的路径)在 spawn 之前被拒,真实 spawn 一次都没调用', () => {
    const remote = ['https:', '', 'example.invalid', 'r'].join('/');
    const root = registerDrillRoot(`${drillRootPrefix()}abc`);
    const gd = `${root}/repo/.git`;
    const o = '1'.repeat(40);
    const calls: unknown[][] = [];
    const spy = makeDrillSpawn(((...a: unknown[]) => {
      calls.push(a);
      return {} as ReturnType<typeof spawnGitForDrill>;
    }) as unknown as typeof spawnGitForDrill);
    const okEnv = {
      PATH: drillPath(),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_PROTOCOL_FROM_USER: '0',
      GIT_ALLOW_PROTOCOL: '',
    };
    const cloneEnv = { ...okEnv, GIT_ALLOW_PROTOCOL: 'file' };
    const base0 = { cwd: root, env: okEnv };
    const denied: Array<[string[], object?]> = [
      [['push', 'origin']],
      [['fetch']],
      [['clone', remote, 'x']],
      [['clone', '-q', '--no-checkout', '--filter=blob:none', '/local/path', 'y']],
      [['clone', '-q', '--no-checkout', '--filter=blob:none', 'host:path', 'y']],
      [['clone', '-q', '--no-checkout', '--filter=blob:none', 'file:///etc/x', `${root}/y`]],
      [['clone', '-q', '--no-checkout', '--filter=blob:none', `file://${root}/s`, '-evil']],
      [['clone', '--upload-pack=/bin/sh', `file://${root}/s`, `${root}/y`]],
      [['--exec-path=/tmp/x', 'init']],
      [['-c', 'core.sshCommand=x', 'init', '-q', '.']],
      [['-c', 'core.hooksPath=/x', 'commit', '-q', '-m', 'm']],
      [['config', 'core.hooksPath', '/x']],
      [['config', 'uploadpack.allowFilter', 'false']],
      [['init', '--template=/x']],
      [['init', '-q', '-evil']],
      [['init', '-q', '/abs/elsewhere']],
      [['add', '--force', 'x']],
      [['add', '../x']],
      [['add', '-A']],
      [['rm', '-q', '-rf']],
      [['commit', '-q', '-m', '--amend']],
      [['commit', '-q', '-m', 'ok', '--no-verify']],
      [['rev-parse', '--git-dir']],
      [['rev-parse', `${o}:../x`]],
      [['rev-list', '--objects', '--missing=print', '--all']],
      [['hash-object', '-w', '--stdin', '--path=x']],
      [['update-index', '--add', '--cacheinfo', `100755,${o},x`]],
      [['update-index', '--add', '--cacheinfo', `100644,${o},-x`]],
      [['replace', o, '--edit']],
      [['count-objects', '-v', '--human']],
      [['--git-dir', gd, 'cat-file', '--filters', 'blob', o]],
      [['--git-dir', gd, 'cat-file', '--textconv', 'blob', o]],
      [['--git-dir', gd, 'cat-file', '-p', o]],
      [['--git-dir', gd, 'cat-file', 'blob', '--', o]],
      [['--git-dir', gd, 'cat-file', 'blob', 'HEAD']],
      [['--git-dir', gd, 'cat-file', 'blob', '-x']],
      [['--git-dir', '/elsewhere/.git', 'cat-file', 'blob', o]],
      [['--git-dir', `${root}/../x/.git`, 'cat-file', 'blob', o]],
      [['--git-dir', gd, '--git-dir', gd, 'cat-file', 'blob', o]],
      [['--git-dir', gd, 'config', '--get-regexp', '.*']],
      [['init', '-q', '.'], { cwd: '/etc', env: okEnv }],
      [['init', '-q', '.'], { env: okEnv }],
      [['init', '-q', '.'], { cwd: root }],
      [['init', '-q', '.'], {}],
      [['init', '-q', '.'], { cwd: root, env: null }],
      [['init', '-q', '.'], { cwd: root, env: { ...okEnv, GIT_EXEC_PATH: '/x' } }],
      [['init', '-q', '.'], { cwd: root, env: { ...okEnv, GIT_SSH_COMMAND: 'x' } }],
      [['init', '-q', '.'], { cwd: root, env: { ...okEnv, LD_PRELOAD: 'x' } }],
      [['init', '-q', '.'], { cwd: root, env: { ...okEnv, GIT_DIR: '/elsewhere' } }],
      [['init', '-q', '.'], { cwd: root, env: { ...okEnv, GIT_WORK_TREE: '/elsewhere' } }],
      [['init', '-q', '.'], { cwd: root, env: { ...okEnv, GIT_CONFIG_COUNT: '1' } }],
      [['init', '-q', '.'], { cwd: root, env: { ...okEnv, GIT_CONFIG: '/x' } }],
      [['init', '-q', '.'], { cwd: root, env: { ...okEnv, GIT_CONFIG_GLOBAL: '/x' } }],
      [['init', '-q', '.'], { cwd: root, env: { ...okEnv, GIT_CONFIG_NOSYSTEM: '0' } }],
      [['init', '-q', '.'], { cwd: root, env: { ...okEnv, PATH: 1 } }],
      [
        ['init', '-q', '.'],
        { cwd: root, env: Object.assign(Object.create({ GIT_DIR: '/x' }), okEnv) },
      ],
      [[]],
      // 前缀伪装:名字匹配 kw-drill- 前缀、但不在已登记的演练根之内
      [['--git-dir', `${root}-evil/.git`, 'cat-file', 'blob', o], { cwd: '/', env: okEnv }],
      [
        ['--git-dir', `${drillRootPrefix()}other/.git`, 'cat-file', 'blob', o],
        { cwd: '/', env: okEnv },
      ],
      [['init', '-q', '.'], { cwd: `${root}-evil`, env: okEnv }],
      [
        [
          'clone',
          '-q',
          '--no-checkout',
          '--filter=blob:none',
          `file://${root}-evil/s`,
          `${root}/y`,
        ],
        { cwd: root, env: cloneEnv },
      ],
      [
        [
          'clone',
          '-q',
          '--no-checkout',
          '--filter=blob:none',
          `file://${root}/s`,
          `${root}-evil/y`,
        ],
        { cwd: root, env: cloneEnv },
      ],
      // file:// 源按 URL 解释:百分号 / 查询 / 片段不放行
      [
        [
          'clone',
          '-q',
          '--no-checkout',
          '--filter=blob:none',
          `file://${root}/%2e%2e/x`,
          `${root}/y`,
        ],
        { cwd: root, env: cloneEnv },
      ],
      [
        ['clone', '-q', '--no-checkout', '--filter=blob:none', `file://${root}/s?x`, `${root}/y`],
        { cwd: root, env: cloneEnv },
      ],
      // 协议白名单按形状固定:clone 必须是 file、其它必须是空;缺失 / 其它值一律拒
      [
        ['clone', '-q', '--no-checkout', '--filter=blob:none', `file://${root}/s`, `${root}/y`],
        { cwd: root, env: okEnv },
      ],
      [['init', '-q', '.'], { cwd: root, env: cloneEnv }],
      [['init', '-q', '.'], { cwd: root, env: { ...okEnv, GIT_ALLOW_PROTOCOL: 'file:https' } }],
      [['init', '-q', '.'], { cwd: root, env: { ...okEnv, GIT_PROTOCOL_FROM_USER: '1' } }],
    ];
    expect(() => spy('node', ['-e', '0'], base0)).toThrow('only git');
    for (const [args, opts] of denied)
      expect(() => spy('git', args, opts ?? base0), args.join(' ')).toThrow('spawnGitForDrill');
    expect(calls).toEqual([]);
    const allowed: Array<[string[], object?]> = [
      [
        ['clone', '-q', '--no-checkout', '--filter=blob:none', `file://${root}/s`, `${root}/y`],
        { cwd: root, env: cloneEnv },
      ],
      [['config', 'uploadpack.allowFilter', 'true']],
      [['config', 'uploadpack.allowAnySHA1InWant', 'true']],
      [
        ['-c', 'protocol.allow=never', '--git-dir', gd, 'cat-file', 'blob', o],
        { cwd: '/', env: okEnv },
      ],
      [
        [
          '-c',
          'protocol.allow=never',
          '--git-dir',
          gd,
          'config',
          '--no-includes',
          '--local',
          '--get-regexp',
          DENIED_LOCAL_CONFIG_KEYS,
        ],
        { cwd: '/', env: okEnv },
      ],
      [['commit', '-q', '-m', 'A']],
      [['init', '-q', '.']],
      [['add', '.gitattributes', 'docs/deps.md']],
      [['rev-parse', `${o}:docs/deps.md`]],
      [['update-index', '--add', '--cacheinfo', `120000,${o},docs/deps.md`]],
    ];
    for (const [args, opts] of allowed) {
      expect(() => spy('git', args, opts ?? base0), args.join(' ')).not.toThrow();
    }
    expect(calls).toHaveLength(allowed.length);
    // 放行时强制 shell: false
    for (const c of calls) {
      const o = c[2] as { shell?: boolean; env?: object };
      expect(o.shell).toBe(false);
      // 交给 spawn 的是校验后新建的环境对象,不是调用方的原对象
      expect(o.env).not.toBe(okEnv);
    }
  });

  it('受限 spawn 的上下文闸:git 来源与隔离变量固定(缺失即拒);cwd 为 / 只配演练目录内 --git-dir 的只读适配器形状;「argv 合法、上下文不合法」时 inner 零调用', () => {
    const root = registerDrillRoot(`${drillRootPrefix()}ctx`);
    const gd = `${root}/repo/.git`;
    const o = '2'.repeat(40);
    const calls: unknown[][] = [];
    const spy = makeDrillSpawn(((...a: unknown[]) => {
      calls.push(a);
      return {} as ReturnType<typeof spawnGitForDrill>;
    }) as unknown as typeof spawnGitForDrill);
    const PATH = drillPath();
    const full = {
      PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_PROTOCOL_FROM_USER: '0',
      GIT_ALLOW_PROTOCOL: '',
    };
    const without = (e: Record<string, string>, k: string): Record<string, string> =>
      Object.fromEntries(Object.entries(e).filter(([n]) => n !== k));
    const catFile = ['--git-dir', gd, 'cat-file', 'blob', o];
    const probe = [
      '--git-dir',
      gd,
      'config',
      '--no-includes',
      '--local',
      '--get-regexp',
      DENIED_LOCAL_CONFIG_KEYS,
    ];
    const bads: Array<[string, string[], object]> = [
      // 隔离变量 / PATH 缺失或不是固定值
      ['env 为空', catFile, { cwd: '/', env: {} }],
      ['缺 GIT_CONFIG_GLOBAL', catFile, { cwd: '/', env: { PATH, GIT_CONFIG_NOSYSTEM: '1' } }],
      [
        '缺 GIT_CONFIG_NOSYSTEM',
        catFile,
        { cwd: '/', env: { PATH, GIT_CONFIG_GLOBAL: '/dev/null' } },
      ],
      [
        '缺 PATH',
        catFile,
        { cwd: '/', env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } },
      ],
      ['PATH 被换', catFile, { cwd: '/', env: { ...full, PATH: `${root}/bin:${PATH}` } }],
      ['PATH 为空', catFile, { cwd: '/', env: { ...full, PATH: '' } }],
      [
        '缺 GIT_PROTOCOL_FROM_USER',
        catFile,
        { cwd: '/', env: without(full, 'GIT_PROTOCOL_FROM_USER') },
      ],
      ['缺 GIT_ALLOW_PROTOCOL', catFile, { cwd: '/', env: without(full, 'GIT_ALLOW_PROTOCOL') }],
      [
        'GIT_EXEC_PATH 不继承也不允许给出',
        catFile,
        { cwd: '/', env: { ...full, GIT_EXEC_PATH: '/x' } },
      ],
      // cwd 与子命令的组合
      ['init 在 /', ['init', '-q', 'x'], { cwd: '/', env: full }],
      ['add 在 /', ['add', 'x'], { cwd: '/', env: full }],
      [
        'commit 在 /(带 --git-dir)',
        ['--git-dir', gd, 'commit', '-q', '-m', 'm'],
        { cwd: '/', env: full },
      ],
      [
        'clone 在 /',
        ['clone', '-q', '--no-checkout', '--filter=blob:none', `file://${root}/s`, `${root}/y`],
        { cwd: '/', env: full },
      ],
      [
        'config uploadpack 在 /',
        ['config', 'uploadpack.allowFilter', 'true'],
        { cwd: '/', env: full },
      ],
      ['cat-file 无 --git-dir 在 /', ['cat-file', 'blob', o], { cwd: '/', env: full }],
      [
        '探测无 --git-dir 在 /',
        ['config', '--no-includes', '--local', '--get-regexp', DENIED_LOCAL_CONFIG_KEYS],
        { cwd: '/', env: full },
      ],
      ['cwd 不在演练目录下', catFile, { cwd: '/etc', env: full }],
      ['cwd 含 ..', catFile, { cwd: `${root}/../x`, env: full }],
    ];
    for (const [name, args, opts] of bads)
      expect(() => spy('git', args, opts), name).toThrow('spawnGitForDrill');
    expect(calls).toEqual([]);
    // 放行:固定值齐全;cwd / 只读适配器 或 演练目录;交给 inner 的是解析好的绝对 git 路径(不是按 PATH 查找的裸命令)
    spy('git', catFile, { cwd: '/', env: full });
    spy('git', probe, { cwd: '/', env: full });
    spy('git', ['init', '-q', '.'], { cwd: root, env: full });
    spy('git', catFile, { cwd: root, env: full });
    expect(calls).toHaveLength(4);
    for (const c of calls) {
      expect(String(c[0]).startsWith('/'), String(c[0])).toBe(true);
      expect(String(c[0]).endsWith('/git'), String(c[0])).toBe(true);
      expect((c[2] as { env: Record<string, string> }).env['PATH']).toBe(PATH);
    }
  });

  it('真 git:<gitDir>/config 缺失(git 按空配置处理)时探测放行、导出成功;config 是指向库外的链接 -> repo_layout、无输出', async () => {
    const a = await makeRepo();
    rmSync(join(a.repo, '.git', 'config'));
    expect(await reasonOf(exportFrom(a.repo, a.commitA, join(base(), 'nocfg')))).toBe('none');
    const b = await makeRepo();
    const outside = join(base(), 'outside.cfg');
    writeFileSync(outside, '[core]\n');
    rmSync(join(b.repo, '.git', 'config'));
    symlinkSync(outside, join(b.repo, '.git', 'config'));
    const out = join(base(), 'lnkcfg');
    expect(await reasonOf(exportFrom(b.repo, b.commitA, out))).toBe('repo_layout');
    expectNoOutput(out);
  });

  it('校验与 spawn 用同一份输入:file / args / cwd / env 各只读一次并冻结,第二次读取变值也不影响;首次读取非法则拒绝,inner 零调用', () => {
    const root = registerDrillRoot(`${drillRootPrefix()}snap`);
    const PATH = drillPath();
    const calls: unknown[][] = [];
    const spy = makeDrillSpawn(((...a: unknown[]) => {
      calls.push(a);
      return {} as ReturnType<typeof spawnGitForDrill>;
    }) as unknown as typeof spawnGitForDrill);
    const base = {
      PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_PROTOCOL_FROM_USER: '0',
      GIT_ALLOW_PROTOCOL: '',
    };
    const good = ['init', '-q', '.'];
    // args:Proxy 在「超过一次读取」之后返回恶意值
    let argReads = 0;
    const args = new Proxy([...good], {
      get(t, k, r) {
        const v = Reflect.get(t, k, r);
        if (typeof k === 'string' && /^\d+$/.test(k)) {
          argReads++;
          return argReads > good.length ? '--upload-pack=/bin/sh' : v;
        }
        return v;
      },
    });
    // cwd / env:访问器第二次读取返回越界值;env 的单个值同理
    let cwdReads = 0;
    let envReads = 0;
    let valReads = 0;
    const env = { ...base };
    Object.defineProperty(env, 'GIT_CONFIG_GLOBAL', {
      enumerable: true,
      get: () => (valReads++ === 0 ? '/dev/null' : '/x'),
    });
    const opts = {
      get cwd() {
        return cwdReads++ === 0 ? root : '/etc';
      },
      get env() {
        return envReads++ === 0 ? env : { GIT_DIR: '/elsewhere' };
      },
    };
    spy('git', args as unknown as string[], opts);
    expect(calls).toHaveLength(1);
    const c = calls[0] as [string, string[], { cwd: string; env: Record<string, string> }];
    expect(c[1]).toEqual(good);
    expect(c[2].cwd).toBe(root);
    expect(c[2].env).toEqual(base);
    expect([argReads, cwdReads, envReads, valReads]).toEqual([good.length, 1, 1, 1]);
    expect(Object.isFrozen(c[1])).toBe(true);
    expect(Object.isFrozen(c[2].env)).toBe(true);
    // 首次读取非法(之后才变合法)-> 拒绝,不会因为后来的值合法而放行
    let n = 0;
    const flip = {
      get cwd() {
        return n++ === 0 ? '/etc' : root;
      },
      env: base,
    };
    expect(() => spy('git', good, flip)).toThrow('spawnGitForDrill');
    let m = 0;
    const flipArgs = new Proxy([...good], {
      get(t, k, r) {
        const v = Reflect.get(t, k, r);
        return typeof k === 'string' && /^\d+$/.test(k) && m++ === 0 ? '--exec-path=/x' : v;
      },
    });
    expect(() => spy('git', flipArgs as unknown as string[], { cwd: root, env: base })).toThrow(
      'spawnGitForDrill',
    );
    expect(calls).toHaveLength(1);
    // 直接用校验函数:返回的是冻结快照
    const snap = assertGitDrillArgs('git', good, { cwd: root, env: base });
    expect(Object.isFrozen(snap)).toBe(true);
    expect(snap.argv).toEqual(good);
  });

  it('git 来源固定为可信候选表:改变继承的 PATH(前置假 git、相对项、空项)前后选中的可执行文件与固定 PATH 不变,且从不探测 PATH 里的目录', () => {
    const fake = allocDrillRoot();
    made.push(fake);
    writeFileSync(join(fake, 'git'), '#!/bin/sh\nexit 99\n');
    chmodSync(join(fake, 'git'), 0o755);
    // 候选表顺序:取第一个「存在」的;探测的全是候选表里的路径,且按序停在第一个命中处
    const probed: string[] = [];
    const only2nd = (p: string): boolean => {
      probed.push(p);
      return p === DRILL_GIT_CANDIDATES[1];
    };
    expect(resolveDrillGit(only2nd)).toBe(DRILL_GIT_CANDIDATES[1]);
    expect(probed).toEqual(DRILL_GIT_CANDIDATES.slice(0, 2));
    expect(() => resolveDrillGit(() => false)).toThrow('spawnGitForDrill');
    // 继承 PATH 改变前后
    const before = resolveDrillGit();
    const pathBefore = drillPath();
    expect(DRILL_GIT_CANDIDATES).toContain(before);
    const calls: unknown[][] = [];
    const spy = makeDrillSpawn(((...a: unknown[]) => {
      calls.push(a);
      return {} as ReturnType<typeof spawnGitForDrill>;
    }) as unknown as typeof spawnGitForDrill);
    vi.stubEnv('PATH', `${fake}:relative/bin::${process.env['PATH'] ?? ''}`);
    try {
      const seen: string[] = [];
      expect(
        resolveDrillGit((p) => {
          seen.push(p);
          return true;
        }),
      ).toBe(DRILL_GIT_CANDIDATES[0]);
      expect(seen).toEqual([DRILL_GIT_CANDIDATES[0]]);
      expect(resolveDrillGit()).toBe(before);
      expect(drillPath()).toBe(pathBefore);
      expect(
        drillPath()
          .split(':')
          .every((d) => d.startsWith('/')),
      ).toBe(true);
      expect(drillPath().split(':')).not.toContain(fake);
      spy('git', ['init', '-q', '.'], {
        cwd: fake,
        env: {
          PATH: drillPath(),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_PROTOCOL_FROM_USER: '0',
          GIT_ALLOW_PROTOCOL: '',
        },
      });
      expect(calls[0]?.[0]).toBe(before);
      // 调用方给的 PATH 若是继承的(含假 git 目录)-> 拒绝
      expect(() =>
        spy('git', ['init', '-q', '.'], {
          cwd: fake,
          env: {
            PATH: process.env['PATH'],
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_PROTOCOL_FROM_USER: '0',
            GIT_ALLOW_PROTOCOL: '',
          },
        }),
      ).toThrow('spawnGitForDrill');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('工作树 / 暂存区 / 后续提交 / 属性过滤 / replace 引用都不同于目标提交:导出仍等于目标提交的原始 blob', async () => {
    const { repo, commitA } = await makeRepo();
    // 工作树改动 + 暂存区改动 + 后续提交 B
    writeFileSync(join(repo, 'README.md'), 'WORKTREE VERSION\n');
    // 先提交 B(只含 block-boundaries.md),再暂存 docs/deps.md,最后改写其工作树副本:三种状态各自独立
    writeFileSync(join(repo, 'docs/block-boundaries.md'), 'COMMIT B\n');
    await git(repo, ['add', 'docs/block-boundaries.md']);
    await git(repo, ['commit', '-q', '-m', 'B']);
    // B 没有带上 docs/deps.md 的改动:它在 B 里与 A 里是同一个 blob(暂存区状态是之后才建立的)
    const commitB = await git(repo, ['rev-parse', 'HEAD']);
    expect(await git(repo, ['rev-parse', `${commitB}:docs/deps.md`])).toBe(
      await git(repo, ['rev-parse', `${commitA}:docs/deps.md`]),
    );
    writeFileSync(join(repo, 'docs/deps.md'), 'STAGED VERSION\n');
    await git(repo, ['add', 'docs/deps.md']);
    writeFileSync(join(repo, 'docs/deps.md'), 'STAGED THEN WORKTREE\n');
    // replace 引用:把 A 里的 architecture blob 换成另一份(若适配器没关 replace,字节会被换掉)
    const archOid = await git(repo, ['rev-parse', `${commitA}:docs/architecture-p0.md`]);
    const other = await git(repo, ['hash-object', '-w', '--stdin'], 'REPLACED\n');
    await git(repo, ['replace', archOid, other]);
    const out = join(base(), 'out');
    const r = await exportFrom(repo, commitA, out);
    expect(r.written).toBe(true);
    for (const p of KW5_WHITELIST_V1)
      expect(readFileSync(join(out, 'corpus', p), 'utf8'), p).toBe(standardContent(p));
    expect(readdirSync(out).sort()).toEqual([
      'REALCORPUS.lock.json',
      'REALCORPUS.lock.sha256',
      'corpus',
    ]);
    // 幂等(真文件系统):第二次零写入
    expect((await exportFrom(repo, commitA, out)).written).toBe(false);
    expect(statSync(join(out, 'corpus', 'README.md')).mode & 0o777).toBe(0o600);
  });

  it('提交不存在 -> object;白名单位置是符号链接 / 可执行 / 子模块 -> entry_kind;缺失 -> entry_missing;零输出', async () => {
    const { repo, commitA } = await makeRepo();
    const out1 = join(base(), 'o1');
    expect(await reasonOf(exportFrom(repo, '0'.repeat(40), out1))).toBe('object');
    expectNoOutput(out1);
    // 符号链接
    const sym = await makeRepo();
    // 直接写 120000 条目(符号链接 blob = 目标路径文本)
    const linkBlob = await git(sym.repo, ['hash-object', '-w', '--stdin'], 'README.md');
    await git(sym.repo, [
      'update-index',
      '--add',
      '--cacheinfo',
      `120000,${linkBlob},docs/deps.md`,
    ]);
    await git(sym.repo, ['commit', '-q', '-m', 'S']);
    const symCommit = await git(sym.repo, ['rev-parse', 'HEAD']);
    const out2 = join(base(), 'o2');
    expect(await reasonOf(exportFrom(sym.repo, symCommit, out2))).toBe('entry_kind');
    expectNoOutput(out2);
    // 可执行位
    const ex = await makeRepo();
    chmodSync(join(ex.repo, 'docs/deps.md'), 0o755);
    await git(ex.repo, ['update-index', '--chmod=+x', 'docs/deps.md']);
    await git(ex.repo, ['commit', '-q', '-m', 'X']);
    const out3 = join(base(), 'o3');
    expect(
      await reasonOf(exportFrom(ex.repo, await git(ex.repo, ['rev-parse', 'HEAD']), out3)),
    ).toBe('entry_kind');
    expectNoOutput(out3);
    // 子模块(160000)
    const sm = await makeRepo();
    await git(sm.repo, ['update-index', '--force-remove', 'docs/deps.md']);
    await git(sm.repo, [
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${sm.commitA},docs/deps.md`,
    ]);
    await git(sm.repo, ['commit', '-q', '-m', 'M']);
    const out4 = join(base(), 'o4');
    expect(
      await reasonOf(exportFrom(sm.repo, await git(sm.repo, ['rev-parse', 'HEAD']), out4)),
    ).toBe('entry_kind');
    expectNoOutput(out4);
    // 缺失
    const ms = await makeRepo();
    await git(ms.repo, ['rm', '-q', 'README.md']);
    await git(ms.repo, ['commit', '-q', '-m', 'R']);
    const out5 = join(base(), 'o5');
    expect(
      await reasonOf(exportFrom(ms.repo, await git(ms.repo, ['rev-parse', 'HEAD']), out5)),
    ).toBe('entry_missing');
    expectNoOutput(out5);
    void commitA;
  });

  it('零联网:部分克隆(缺 blob 的 promisor 仓库)导出得 object,且克隆侧对象库不增加(不触发懒取)', async () => {
    const src = await makeRepo();
    await git(src.repo, ['config', 'uploadpack.allowFilter', 'true']);
    await git(src.repo, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
    const work = base();
    const clone = join(work, 'clone');
    await git(work, [
      'clone',
      '-q',
      '--no-checkout',
      '--filter=blob:none',
      `file://${src.repo}`,
      clone,
    ]);
    // 前提:克隆里确实缺 blob(rev-list 把缺失对象以 `?` 前缀列出;count-objects 不触发懒取)
    const missing = await git(clone, ['rev-list', '--objects', '--missing=print', src.commitA]);
    expect(missing.split('\n').some((l) => l.startsWith('?'))).toBe(true);
    const before = await git(clone, ['count-objects', '-v']);
    expect(await reasonOf(exportFrom(clone, src.commitA, join(base(), 'pc')))).toBe('object');
    expect(await git(clone, ['count-objects', '-v'])).toBe(before);
  });

  it('超过单文件上限(真 cat-file 输出被截停)-> too_large;非 UTF-8 -> content;大小写变体 -> case_variant', async () => {
    const big = await makeRepo({ 'docs/deps.md': 'a'.repeat(256 * 1024 + 10) });
    expect(await reasonOf(exportFrom(big.repo, big.commitA, join(base(), 'b1')))).toBe('too_large');
    const bin = await makeRepo();
    writeFileSync(join(bin.repo, 'README.md'), Buffer.from([0xff, 0xfe, 0x41]));
    await git(bin.repo, ['add', 'README.md']);
    await git(bin.repo, ['commit', '-q', '-m', 'bin']);
    expect(
      await reasonOf(
        exportFrom(bin.repo, await git(bin.repo, ['rev-parse', 'HEAD']), join(base(), 'b2')),
      ),
    ).toBe('content');
    const cs = await makeRepo();
    // 用底层命令加入索引条目(验证机可能是大小写不敏感的文件系统:写工作树文件会覆盖 README.md)
    const variantBlob = await git(cs.repo, ['hash-object', '-w', '--stdin'], 'v');
    await git(cs.repo, ['update-index', '--add', '--cacheinfo', `100644,${variantBlob},readme.MD`]);
    await git(cs.repo, ['commit', '-q', '-m', 'case']);
    expect(
      await reasonOf(
        exportFrom(cs.repo, await git(cs.repo, ['rev-parse', 'HEAD']), join(base(), 'b3')),
      ),
    ).toBe('case_variant');
  });

  it('仓库本地配置含 include / 外部程序类键 -> repo_config,零 cat-file、零输出;普通本地配置(remote.* 等)照常导出', async () => {
    const seen: string[][] = [];
    const recording: ProcessRunner = {
      run: (spec, signal) => {
        seen.push([...spec.args]);
        return runner.run(spec, signal);
      },
    };
    const poisons = [
      '[include]\n\tpath = ../README.md\n',
      '[includeIf "gitdir:/"]\n\tpath = ../README.md\n',
      '[filter "x"]\n\tclean = false\n',
      '[core]\n\tfsmonitor = false\n',
      '[core]\n\thooksPath = hooks\n',
    ];
    for (const extra of poisons) {
      const { repo, commitA } = await makeRepo();
      // 工作树里放一个会被 include 读到的文件(内容不重要:拒绝发生在任何读取之前)
      appendFileSync(join(repo, '.git', 'config'), extra);
      seen.length = 0;
      const out = join(base(), 'out');
      expect(await reasonOf(exportFrom(repo, commitA, out, recording)), extra).toBe('repo_config');
      expect(
        seen.some((a) => a.includes('cat-file')),
        extra,
      ).toBe(false);
      expectNoOutput(out);
    }
    // 对照:同一仓库加普通本地配置键 -> 正常导出
    const ok = await makeRepo();
    appendFileSync(
      join(ok.repo, '.git', 'config'),
      '[remote "origin"]\n\turl = file:///nonexistent\n[user]\n\tname = x\n',
    );
    expect((await exportFrom(ok.repo, ok.commitA, join(base(), 'out'))).written).toBe(true);
  });

  it('真文件系统:--out 的父路径是普通文件(lstat 得 ENOTDIR)-> out_parent,零 cat-file、零输出', async () => {
    const { repo, commitA } = await makeRepo();
    const seen: string[][] = [];
    const recording: ProcessRunner = {
      run: (spec, signal) => {
        seen.push([...spec.args]);
        return runner.run(spec, signal);
      },
    };
    const dir = base();
    writeFileSync(join(dir, 'afile'), 'x');
    for (const out of [join(dir, 'afile', 'out'), join(dir, 'afile', 'deeper', 'out')]) {
      expect(await reasonOf(exportFrom(repo, commitA, out, recording)), out).toBe('out_parent');
      expect(seen, out).toEqual([]);
      expect(readdirSync(dir)).toEqual(['afile']);
    }
  });

  it('对象库布局(真 git):alternates 指向外部库 / commondir 布局 -> repo_layout,git 一个进程都没启动、零输出;对照:去掉重定向后得 object', async () => {
    const seen: string[][] = [];
    const recording: ProcessRunner = {
      run: (spec, signal) => {
        seen.push([...spec.args]);
        return runner.run(spec, signal);
      },
    };
    const src = await makeRepo();
    // alternates:一个空仓库,对象库经 alternates 指向 src 的对象库;git 本身能经它读到 src 的提交
    const alt = join(base(), 'alt');
    mkdirSync(alt);
    await git(alt, ['init', '-q', '.']);
    expect(await reasonOf(exportFrom(alt, src.commitA, join(base(), 'o0')))).toBe('object');
    mkdirSync(join(alt, '.git', 'objects', 'info'), { recursive: true });
    writeFileSync(join(alt, '.git', 'objects', 'info', 'alternates'), `${src.repo}/.git/objects\n`);
    const out1 = join(base(), 'o1');
    expect(await reasonOf(exportFrom(alt, src.commitA, out1, recording)), 'alternates').toBe(
      'repo_layout',
    );
    expect(seen, 'alternates').toEqual([]);
    expectNoOutput(out1);
    // commondir:一个只有 HEAD / objects / refs / commondir 的目录,公共目录指向 src 的 .git
    const link = join(base(), 'link.git');
    mkdirSync(join(link, 'objects'), { recursive: true });
    mkdirSync(join(link, 'refs'));
    writeFileSync(join(link, 'HEAD'), 'ref: refs/heads/main\n');
    const out2 = join(base(), 'o2');
    expect(
      await reasonOf(exportFrom(src.repo, src.commitA, out2, runner, link)),
      'no commondir',
    ).toBe('object');
    writeFileSync(join(link, 'commondir'), `${src.repo}/.git\n`);
    expect(
      await reasonOf(exportFrom(src.repo, src.commitA, out2, recording, link)),
      'commondir',
    ).toBe('repo_layout');
    expect(seen, 'commondir').toEqual([]);
    expectNoOutput(out2);
  });
});
