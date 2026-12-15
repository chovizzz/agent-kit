import { describe, expect, it } from 'vitest';
import { GitObjectError } from '../../src/corpus/git-port.js';
import { createGitObjects } from '../../src/corpus/git-process.js';
import type { ProcessOutcome, ProcessRunner, ProcessSpec } from '../../src/ports/process.js';
import { KwError } from '../../src/ports/errors.js';

const OID = 'a'.repeat(40);

function recorder(outcome: ProcessOutcome): { runner: ProcessRunner; specs: ProcessSpec[] } {
  const specs: ProcessSpec[] = [];
  return {
    specs,
    runner: {
      run: async (spec) => {
        specs.push(spec);
        return outcome;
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
    const g = createGitObjects({ runner: r.runner, gitDir: '/repos/x/.git', pathEnv: '/usr/bin' });
    expect(await g.readObject('blob', OID, 1024)).toEqual(stdout);
    expect(r.specs).toHaveLength(1);
    const s = r.specs[0] as ProcessSpec;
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
    expect(s.env['GIT_ALLOW_PROTOCOL']).toBe('none');
  });
  it('三种类型都只走 cat-file <type>;不出现 archive / show / checkout / ls-tree / --textconv / --filters', async () => {
    const r = recorder({ kind: 'exited', code: 0, stdout: new Uint8Array() });
    const g = createGitObjects({ runner: r.runner, gitDir: '/g/.git', pathEnv: '' });
    for (const t of ['commit', 'tree', 'blob'] as const) await g.readObject(t, OID, 10);
    expect(r.specs.map((x) => x.args.slice(4, 6))).toEqual([
      ['cat-file', 'commit'],
      ['cat-file', 'tree'],
      ['cat-file', 'blob'],
    ]);
    for (const s of r.specs)
      for (const bad of ['archive', 'show', 'checkout', 'ls-tree', '--textconv', '--filters', '-p'])
        expect(s.args).not.toContain(bad);
  });
  it('结果映射:非 0 退出 -> missing;超限 -> too_large;中止 / 无法启动 -> failed', async () => {
    const mk = (o: ProcessOutcome) =>
      createGitObjects({ runner: recorder(o).runner, gitDir: '/g/.git', pathEnv: '' });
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
    const g = createGitObjects({ runner: r.runner, gitDir: '/g/.git', pathEnv: '' });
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
      expect(() => createGitObjects({ runner: r.runner, gitDir, pathEnv: '' }), gitDir).toThrow(
        KwError,
      );
  });
  it('有超时:信号在超时后触发(传给 runner 的 AbortSignal)', async () => {
    let sig: AbortSignal | undefined;
    const runner: ProcessRunner = {
      run: async (_s, signal) => {
        sig = signal;
        return { kind: 'aborted' };
      },
    };
    const g = createGitObjects({ runner, gitDir: '/g/.git', pathEnv: '', timeoutMs: 5 });
    await kindOf(g.readObject('blob', OID, 10));
    expect(sig).toBeDefined();
    await new Promise((r) => setTimeout(r, 30));
    expect(sig?.aborted).toBe(true);
  });
});
