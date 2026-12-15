import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeFs } from '../../src/fs/node-fs.js';
import { GitObjectError } from '../../src/corpus/git-port.js';
import { createGitObjects, DENIED_LOCAL_CONFIG_KEYS } from '../../src/corpus/git-process.js';
import type { ProcessOutcome, ProcessRunner, ProcessSpec } from '../../src/ports/process.js';
import { KwError } from '../../src/ports/errors.js';
import { MemFs } from '../helpers/mem-fs.js';

const OID = 'a'.repeat(40);
/** 标准对象库布局(`<gitDir>/objects` 是目录,无 commondir / alternates)的内存文件系统,覆盖本文件用到的两个 gitDir。 */
function fsFor(): MemFs {
  const m = new MemFs(1000);
  for (const gd of ['/repos/x/.git', '/g/.git']) m.mkdirp(`${gd}/objects`);
  return m;
}

const NO_MATCH: ProcessOutcome = { kind: 'exited', code: 1, stdout: new Uint8Array() };
const isConfig = (s: ProcessSpec): boolean => s.args.includes('config');

/** 假 runner:`config` 探测(本地配置键检查)返回 `config`(缺省 = 退出码 1,无命中),其余(cat-file)返回 `outcome`。 */
function recorder(
  outcome: ProcessOutcome,
  config: ProcessOutcome = NO_MATCH,
): { runner: ProcessRunner; specs: ProcessSpec[]; cat: ProcessSpec[] } {
  const specs: ProcessSpec[] = [];
  return {
    specs,
    get cat() {
      return specs.filter((s) => !isConfig(s));
    },
    runner: {
      run: async (spec) => {
        specs.push(spec);
        return isConfig(spec) ? config : outcome;
      },
    },
  };
}
const kindOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    if (e instanceof GitObjectError) return e.kind;
    throw e;
  }
};

describe('createGitObjects(经 ProcessRunner;真 git 见 git-drill.test.ts)', () => {
  it('argv / env / cwd / stdin / 输出上限:固定、完整给出、不继承环境、不碰工作树', async () => {
    const stdout = Uint8Array.from([1, 2, 3]);
    const r = recorder({ kind: 'exited', code: 0, stdout });
    const g = createGitObjects({
      fs: fsFor(),
      runner: r.runner,
      gitDir: '/repos/x/.git',
      pathEnv: '/usr/bin',
    });
    expect(await g.readObject('blob', OID, 1024)).toEqual(stdout);
    expect(r.cat).toHaveLength(1);
    const s = r.cat[0] as ProcessSpec;
    expect(s.file).toBe('git');
    expect(s.args).toEqual([
      '-c',
      'protocol.allow=never',
      '--git-dir',
      '/repos/x/.git',
      'cat-file',
      'blob',
      OID,
    ]);
    expect(s.stdin).toBe('');
    expect(s.maxStdoutBytes).toBe(1024);
    expect(s.cwd).toBe('/');
    expect(Object.keys(s.env).sort()).toEqual(
      [
        'GIT_ALLOW_PROTOCOL',
        'GIT_CONFIG_GLOBAL',
        'GIT_CONFIG_NOSYSTEM',
        'GIT_NO_LAZY_FETCH',
        'GIT_NO_REPLACE_OBJECTS',
        'GIT_OPTIONAL_LOCKS',
        'GIT_PROTOCOL_FROM_USER',
        'GIT_TERMINAL_PROMPT',
        'PATH',
      ].sort(),
    );
    expect(s.env['PATH']).toBe('/usr/bin');
    expect(s.env['GIT_CONFIG_GLOBAL']).toBe('/dev/null');
    expect(s.env['GIT_NO_REPLACE_OBJECTS']).toBe('1');
    expect(s.env['GIT_NO_LAZY_FETCH']).toBe('1');
    expect(s.env['GIT_TERMINAL_PROMPT']).toBe('0');
    expect(s.env['GIT_ALLOW_PROTOCOL']).toBe('');
  });
  it('三种类型都只走 cat-file <type>;不出现 archive / show / checkout / ls-tree / --textconv / --filters', async () => {
    const r = recorder({ kind: 'exited', code: 0, stdout: new Uint8Array() });
    const g = createGitObjects({ fs: fsFor(), runner: r.runner, gitDir: '/g/.git', pathEnv: '' });
    for (const t of ['commit', 'tree', 'blob'] as const) await g.readObject(t, OID, 10);
    expect(r.cat.map((x) => x.args.slice(4, 6))).toEqual([
      ['cat-file', 'commit'],
      ['cat-file', 'tree'],
      ['cat-file', 'blob'],
    ]);
    for (const s of r.cat)
      for (const bad of ['archive', 'show', 'checkout', 'ls-tree', '--textconv', '--filters', '-p'])
        expect(s.args).not.toContain(bad);
  });
  it('本地配置探测:先于第一次 cat-file、只跑一次;argv 固定(--no-includes --local --get-regexp <键集>),环境与读取同一份', async () => {
    const r = recorder({ kind: 'exited', code: 0, stdout: new Uint8Array() });
    const g = createGitObjects({
      fs: fsFor(),
      runner: r.runner,
      gitDir: '/g/.git',
      pathEnv: '/usr/bin',
    });
    await g.readObject('blob', OID, 10);
    await g.readObject('tree', OID, 10);
    expect(r.specs.map(isConfig)).toEqual([true, false, false]);
    const c = r.specs[0] as ProcessSpec;
    expect(c.args).toEqual([
      '-c',
      'protocol.allow=never',
      '--git-dir',
      '/g/.git',
      'config',
      '--no-includes',
      '--local',
      '--get-regexp',
      DENIED_LOCAL_CONFIG_KEYS,
    ]);
    expect(c.env).toEqual((r.specs[1] as ProcessSpec).env);
    expect(c.cwd).toBe('/');
    // 键集覆盖 include / includeIf / filter / core.fsmonitor / core.hooksPath 等
    for (const k of [
      'include.path',
      'includeif.gitdir:/x/.path',
      'filter.x.smudge',
      'core.fsmonitor',
      'core.hookspath',
      'core.worktree',
      'extensions.worktreeconfig',
      'diff.x.textconv',
    ])
      expect(new RegExp(DENIED_LOCAL_CONFIG_KEYS).test(k), k).toBe(true);
    // 普通仓库 / 部分克隆的本地配置键不在键集里
    for (const k of ['core.bare', 'core.filemode', 'remote.origin.url', 'remote.origin.promisor'])
      expect(new RegExp(DENIED_LOCAL_CONFIG_KEYS).test(k), k).toBe(false);
  });
  it('本地配置有命中 / 读取失败 / 超限 / 中止 / 无法启动 / 非 1 退出码 -> repo_config,且零 cat-file(fail-closed)', async () => {
    const hit = new TextEncoder().encode('include.path /work/tree/file\n');
    const outcomes: ProcessOutcome[] = [
      { kind: 'exited', code: 0, stdout: hit },
      { kind: 'exited', code: 0, stdout: new Uint8Array() },
      { kind: 'exited', code: 1, stdout: hit },
      { kind: 'exited', code: 128, stdout: new Uint8Array() },
      { kind: 'exited', code: 2, stdout: new Uint8Array() },
      { kind: 'output_too_large' },
      { kind: 'aborted' },
      { kind: 'spawn_failed' },
    ];
    for (const cfg of outcomes) {
      const r = recorder({ kind: 'exited', code: 0, stdout: new Uint8Array() }, cfg);
      const g = createGitObjects({ fs: fsFor(), runner: r.runner, gitDir: '/g/.git', pathEnv: '' });
      for (let k = 0; k < 2; k++) {
        const e = await g.readObject('blob', OID, 10).then(
          () => null,
          (x: unknown) => x,
        );
        expect(e instanceof KwError && e.detail['reason'], JSON.stringify(cfg)).toBe('repo_config');
      }
      expect(r.cat, JSON.stringify(cfg)).toEqual([]);
    }
  });
  it('结果映射:非 0 退出 -> missing;超限 -> too_large;中止 / 无法启动 -> failed', async () => {
    const mk = (o: ProcessOutcome) =>
      createGitObjects({ fs: fsFor(), runner: recorder(o).runner, gitDir: '/g/.git', pathEnv: '' });
    expect(
      await kindOf(
        mk({ kind: 'exited', code: 128, stdout: new Uint8Array() }).readObject('blob', OID, 5),
      ),
    ).toBe('missing');
    expect(await kindOf(mk({ kind: 'output_too_large' }).readObject('blob', OID, 5))).toBe(
      'too_large',
    );
    expect(await kindOf(mk({ kind: 'aborted' }).readObject('blob', OID, 5))).toBe('failed');
    expect(await kindOf(mk({ kind: 'spawn_failed' }).readObject('blob', OID, 5))).toBe('failed');
  });
  it('对象号不是 40 位小写 hex(含以 - 开头的参数注入)-> failed,且子进程从未启动', async () => {
    const r = recorder({ kind: 'exited', code: 0, stdout: new Uint8Array() });
    const g = createGitObjects({ fs: fsFor(), runner: r.runner, gitDir: '/g/.git', pathEnv: '' });
    for (const oid of [
      '--help',
      '-p',
      'HEAD',
      OID.toUpperCase(),
      OID.slice(1),
      OID + 'a',
      '',
      'main:README.md',
    ])
      expect(await kindOf(g.readObject('blob', oid, 10)), oid).toBe('failed');
    expect(r.specs).toEqual([]);
  });
  it('gitDir 必须是绝对规范路径,否则构造即拒', () => {
    const r = recorder({ kind: 'aborted' });
    for (const gitDir of ['', 'rel/.git', '/a/../b/.git', '/a/./b', '.git'])
      expect(
        () => createGitObjects({ fs: fsFor(), runner: r.runner, gitDir, pathEnv: '' }),
        gitDir,
      ).toThrow(KwError);
  });
  it('有超时:信号在超时后触发(传给 runner 的 AbortSignal)', async () => {
    let sig: AbortSignal | undefined;
    const runner: ProcessRunner = {
      run: async (spec, signal) => {
        if (isConfig(spec)) return NO_MATCH;
        sig = signal;
        return { kind: 'aborted' };
      },
    };
    const g = createGitObjects({
      fs: fsFor(),
      runner,
      gitDir: '/g/.git',
      pathEnv: '',
      timeoutMs: 5,
    });
    await kindOf(g.readObject('blob', OID, 10));
    expect(sig).toBeDefined();
    await new Promise((r) => setTimeout(r, 30));
    expect(sig?.aborted).toBe(true);
  });
});

const GD = '/g/.git';
/** 内存对象库布局:`.git/objects/{info,pack}` 都是目录,没有 commondir / alternates。 */
function layoutFs(): MemFs {
  const m = new MemFs(1000);
  m.mkdirp(`${GD}/objects/info`);
  m.mkdirp(`${GD}/objects/pack`);
  return m;
}

describe('createGitObjects:对象库布局(首次启动 git 之前;CONTRACT §19.13)', () => {
  const reasonOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return 'none';
    } catch (e) {
      return e instanceof KwError ? String(e.detail['reason']) : `other:${String(e)}`;
    }
  };
  const bad: Array<[string, (m: MemFs) => void]> = [
    ['commondir 文件', (m) => m.writeFile(`${GD}/commondir`, '../..\n')],
    ['commondir 是目录', (m) => m.mkdirp(`${GD}/commondir`)],
    ['commondir 是悬空符号链接', (m) => m.symlink('/nonexistent', `${GD}/commondir`)],
    [
      'alternates 文件',
      (m) => m.writeFile(`${GD}/objects/info/alternates`, '/elsewhere/objects\n'),
    ],
    ['alternates 是目录', (m) => m.mkdirp(`${GD}/objects/info/alternates`)],
    [
      'alternates 是悬空符号链接',
      (m) => m.symlink('/nonexistent', `${GD}/objects/info/alternates`),
    ],
    [
      'http-alternates 文件',
      (m) => m.writeFile(`${GD}/objects/info/http-alternates`, 'https://example.invalid/o\n'),
    ],
    [
      'objects 是符号链接',
      (m) => {
        m.mkdirp('/elsewhere/objects');
        m.removeTree(`${GD}/objects`);
        m.symlink('/elsewhere/objects', `${GD}/objects`);
      },
    ],
    [
      'gitDir 是符号链接',
      (m) => {
        m.mkdirp('/elsewhere/real/objects');
        m.removeTree(GD);
        m.symlink('/elsewhere/real', GD);
      },
    ],
    [
      'objects/pack 是符号链接',
      (m) => {
        m.mkdirp('/elsewhere/pack');
        m.removeTree(`${GD}/objects/pack`);
        m.symlink('/elsewhere/pack', `${GD}/objects/pack`);
      },
    ],
    [
      'objects/info 是符号链接',
      (m) => {
        m.mkdirp('/elsewhere/info');
        m.removeTree(`${GD}/objects/info`);
        m.symlink('/elsewhere/info', `${GD}/objects/info`);
      },
    ],
    [
      'objects/pack 是普通文件',
      (m) => {
        m.removeTree(`${GD}/objects/pack`);
        m.writeFile(`${GD}/objects/pack`, 'x');
      },
    ],
    ['objects 缺失', (m) => m.removeTree(`${GD}/objects`)],
    [
      'objects 是普通文件',
      (m) => {
        m.removeTree(`${GD}/objects`);
        m.writeFile(`${GD}/objects`, 'x');
      },
    ],
  ];
  it('commondir / alternates / http-alternates 存在(lstat 不跟随,悬空链接也算)或 gitDir / objects 是符号链接 / 缺失 -> repo_layout,runner 零调用(连配置探测都没有);同一实例重复读取同样拒绝', async () => {
    for (const [name, mutate] of bad) {
      const fs = layoutFs();
      mutate(fs);
      const r = recorder({ kind: 'exited', code: 0, stdout: new Uint8Array([1]) });
      const g = createGitObjects({ runner: r.runner, fs, gitDir: GD, pathEnv: '' });
      expect(await reasonOf(g.readObject('blob', OID, 10)), name).toBe('repo_layout');
      expect(r.specs, name).toEqual([]);
      expect(await reasonOf(g.readObject('blob', OID, 10)), `${name} 再次`).toBe('repo_layout');
      expect(r.specs, `${name} 再次`).toEqual([]);
    }
  });
  it('拒绝不被缓存:首次因布局被拒后修复布局,同一实例即可读取(runner 此前零调用)', async () => {
    for (const [name, rel] of [
      ['commondir', 'commondir'],
      ['alternates', 'objects/info/alternates'],
      ['config 链接', 'config'],
    ] as const) {
      const fs = layoutFs();
      if (rel === 'config') fs.symlink('/nonexistent', `${GD}/${rel}`);
      else fs.writeFile(`${GD}/${rel}`, 'x\n');
      const r = recorder({ kind: 'exited', code: 0, stdout: new Uint8Array([9]) });
      const g = createGitObjects({ runner: r.runner, fs, gitDir: GD, pathEnv: '' });
      expect(await reasonOf(g.readObject('blob', OID, 10)), name).toBe('repo_layout');
      expect(r.specs, name).toEqual([]);
      fs.removeTree(`${GD}/${rel}`);
      expect(await g.readObject('blob', OID, 10), `${name} 修复后`).toEqual(new Uint8Array([9]));
      expect(r.specs.length, name).toBeGreaterThan(0);
    }
  });
  it('lstat 出现非「缺失」错误 -> repo_layout(fail-closed),runner 零调用', async () => {
    const fs = layoutFs();
    const boom = new Proxy(fs, {
      get: (t, k) =>
        k === 'lstat'
          ? async (p: string) => {
              if (p.endsWith('/commondir')) throw new Error('EACCES');
              return t.lstat(p);
            }
          : (t as never as Record<string | symbol, unknown>)[k],
    });
    const r = recorder({ kind: 'exited', code: 0, stdout: new Uint8Array([1]) });
    const g = createGitObjects({ runner: r.runner, fs: boom, gitDir: GD, pathEnv: '' });
    expect(await reasonOf(g.readObject('blob', OID, 10))).toBe('repo_layout');
    expect(r.specs).toEqual([]);
  });
  it('正对照:标准布局放行,先配置探测再 cat-file;子进程环境不带对象库 / 公共目录重定向变量', async () => {
    const r = recorder({ kind: 'exited', code: 0, stdout: new Uint8Array([7]) });
    const g = createGitObjects({
      runner: r.runner,
      fs: layoutFs(),
      gitDir: GD,
      pathEnv: '/usr/bin',
    });
    expect(await g.readObject('blob', OID, 10)).toEqual(new Uint8Array([7]));
    expect(r.specs.map((s) => s.args.includes('config'))).toEqual([true, false]);
    for (const s of r.specs)
      for (const k of [
        'GIT_OBJECT_DIRECTORY',
        'GIT_ALTERNATE_OBJECT_DIRECTORIES',
        'GIT_COMMON_DIR',
        'GIT_DIR',
        'GIT_WORK_TREE',
        'GIT_INDEX_FILE',
      ])
        expect(Object.keys(s.env), k).not.toContain(k);
  });
});

describe('createGitObjects:<gitDir>/config 与路径形状(r5;CONTRACT §19.13)', () => {
  const reasonOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return 'none';
    } catch (e) {
      return e instanceof KwError ? String(e.detail['reason']) : `other:${String(e)}`;
    }
  };
  const okOut: ProcessOutcome = { kind: 'exited', code: 0, stdout: new Uint8Array([1]) };
  it('config 存在但不是普通文件(库外链接、悬空链接、目录)-> repo_layout,runner 零调用;config 缺失与普通文件放行', async () => {
    const cases: Array<[string, (m: MemFs) => void, string]> = [
      [
        '库外链接',
        (m) => {
          m.writeFile('/elsewhere/cfg', '[core]\n');
          m.symlink('/elsewhere/cfg', `${GD}/config`);
        },
        'repo_layout',
      ],
      ['悬空链接', (m) => m.symlink('/nonexistent', `${GD}/config`), 'repo_layout'],
      ['目录', (m) => m.mkdirp(`${GD}/config`), 'repo_layout'],
      ['普通文件(正对照)', (m) => m.writeFile(`${GD}/config`, '[core]\n'), 'none'],
      ['缺失(正对照:git 按空配置处理)', () => undefined, 'none'],
    ];
    for (const [name, mutate, want] of cases) {
      const fs = layoutFs();
      mutate(fs);
      const r = recorder(okOut);
      const g = createGitObjects({ runner: r.runner, fs, gitDir: GD, pathEnv: '' });
      expect(await reasonOf(g.readObject('blob', OID, 10)), name).toBe(want);
      if (want !== 'none') expect(r.specs, name).toEqual([]);
    }
  });
  describe('真文件系统:尾斜杠不能让 lstat 跟随目录链接', () => {
    const made: string[] = [];
    afterEach(() => {
      for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
    });
    it('裸仓库目录链接 + 尾斜杠 -> repo(形状拒绝)、零 spawn;同一链接无尾斜杠 -> repo_layout', async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'kw-gp-')));
      made.push(root);
      const real = join(root, 'real.git');
      mkdirSync(join(real, 'objects'), { recursive: true });
      writeFileSync(join(real, 'HEAD'), 'ref: refs/heads/main\n');
      const link = join(root, 'link.git');
      symlinkSync(real, link);
      const r = recorder(okOut);
      const make = (gitDir: string) =>
        createGitObjects({ runner: r.runner, fs: new NodeFs(), gitDir, pathEnv: '' });
      expect(await reasonOf(make(link).readObject('blob', OID, 10)), '无尾斜杠').toBe(
        'repo_layout',
      );
      expect(() => make(`${link}/`)).toThrow(KwError);
      expect(r.specs).toEqual([]);
      for (const bad of [`${real}/`, `${root}//real.git`, `${root}/./real.git`])
        expect(() => make(bad), bad).toThrow(KwError);
    });
  });
});
