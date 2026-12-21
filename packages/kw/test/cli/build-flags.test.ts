import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli/args.js';
import { buildFlagsOf, hasBuildRegistryFlags } from '../../src/cli/build-flags.js';
import { KwError } from '../../src/ports/errors.js';
import { cliEnv, CONFIG } from '../helpers/cli-env.js';

/**
 * KW5 W9(CONTRACT §19.26-w9):`kw build` 的登记旗标。解析层只收值;真语料非估算 build 必带且形状合法;
 * `--estimate` 与它们互斥(参数错);夹具路径带它们 -> 拒(不静默忽略),且零写入。
 */
const build = (...a: string[]): ReturnType<typeof parseArgs>['command'] =>
  parseArgs(['build', ...a]).command;
const asBuild = (c: ReturnType<typeof build>): Parameters<typeof buildFlagsOf>[0] => {
  if (c.cmd !== 'build') throw new Error('not build');
  return c;
};
const refusal = (f: () => unknown): { code?: string; detail?: unknown } => {
  try {
    f();
  } catch (e) {
    const x = e as { code?: string; detail?: unknown };
    return { code: x.code, detail: x.detail };
  }
  return { code: 'NO_ERROR' };
};

describe('parseArgs:build 的登记旗标', () => {
  it('收值但不校验;缺省 undefined;hasBuildRegistryFlags 只看是否带任一', () => {
    const none = asBuild(build());
    expect([none.runId, none.registryRoot, hasBuildRegistryFlags(none)]).toEqual([
      undefined,
      undefined,
      false,
    ]);
    const both = asBuild(build('--run-id', 'r1', '--registry-root', '/reg'));
    expect([both.runId, both.registryRoot, hasBuildRegistryFlags(both)]).toEqual([
      'r1',
      '/reg',
      true,
    ]);
    // 解析层不判形状(形状由 buildFlagsOf 判)
    expect(asBuild(build('--run-id', 'Bad_ID')).runId).toBe('Bad_ID');
    expect(hasBuildRegistryFlags(asBuild(build('--registry-root', '/reg')))).toBe(true);
  });
  it('--estimate 带任一登记旗标 -> 参数错(E_CONFIG argv);缺值也是参数错', () => {
    for (const a of [
      ['--estimate', '--run-id', 'r1'],
      ['--estimate', '--registry-root', '/reg'],
      ['--estimate', '--write-report', '--run-id', 'r1'],
    ])
      expect(
        refusal(() => build(...a)),
        a.join(' '),
      ).toMatchObject({
        code: 'E_CONFIG',
        detail: { path: 'argv', reason: 'estimate_excludes_registry_flags' },
      });
    expect(() => build('--run-id')).toThrow(KwError);
    expect(() => build('--registry-root', '--json')).toThrow(KwError);
    // 对照:估算本身不受影响
    expect(asBuild(build('--estimate')).estimate).toBe(true);
  });
});

describe('buildFlagsOf', () => {
  it('两个都合法 -> 原样取回', () => {
    expect(buildFlagsOf(asBuild(build('--run-id', 'run-1', '--registry-root', '/reg/x')))).toEqual({
      run_id: 'run-1',
      registry_root: '/reg/x',
    });
  });
  it('缺 / 形状错 -> E_REFUSED,说出是哪一个旗标;--run-id 先于 --registry-root 判', () => {
    const rows: Array<[string[], string, string]> = [
      [[], 'build_args_missing', '--run-id'],
      [['--registry-root', '/reg'], 'build_args_missing', '--run-id'],
      [['--run-id', 'r1'], 'build_args_missing', '--registry-root'],
      [['--run-id', 'Bad_ID', '--registry-root', '/reg'], 'build_args_invalid', '--run-id'],
      [['--run-id', '-x', '--registry-root', '/reg'], 'build_args_invalid', '--run-id'],
      [['--run-id', 'r1', '--registry-root', 'rel/path'], 'build_args_invalid', '--registry-root'],
      [['--run-id', 'r1', '--registry-root', '/reg/'], 'build_args_invalid', '--registry-root'],
    ];
    for (const [argv, reason, flag] of rows)
      expect(
        refusal(() => buildFlagsOf(asBuild(build(...argv)))),
        argv.join(' '),
      ).toEqual({
        code: 'E_REFUSED',
        detail: { reason, flag },
      });
  });
});

describe('夹具路径带登记旗标:拒,零写入', () => {
  it('kw build --run-id / --registry-root(夹具配置)-> 退出码 3、registry_flags_gated_only、文件系统零变化、没有构建产物', async () => {
    for (const extra of [
      ['--run-id', 'r1'],
      ['--registry-root', '/reg'],
      ['--run-id', 'r1', '--registry-root', '/reg'],
    ]) {
      const e = cliEnv();
      const init = await e.run(['init', '--name', 'demo', '--fixture']);
      expect(init.code, init.err).toBe(0);
      const before = e.mem.walk('/').join('\n');
      const r = await e.run(['build', '--config', CONFIG, ...extra]);
      expect([r.code, r.out, r.err], extra.join(' ')).toEqual([
        3,
        '',
        'error: E_REFUSED {"reason":"registry_flags_gated_only"}\n',
      ]);
      expect(e.mem.walk('/').join('\n')).toBe(before);
    }
  });
  it('对照:同一夹具配置不带旗标照常构建(退出码 0)', async () => {
    const e = cliEnv();
    const init = await e.run(['init', '--name', 'demo', '--fixture']);
    expect(init.code, init.err).toBe(0);
    const r = await e.run(['build', '--config', CONFIG]);
    expect([r.code, r.err]).toEqual([0, '']);
  });
});
