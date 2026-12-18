import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assertSameSource,
  isCanonicalAbsolute,
  parseRegistryFlags,
} from '../../src/registry/flags.js';
import { holds } from '../helpers/prop.js';

/** KW5 S5.2b-3(CONTRACT §19.23):`--run-id` / `--registry-root` 的纯解析与同源校验。不接任何现有 CLI。 */
const thrown = (f: () => unknown): { code?: string; reason?: string } | null => {
  try {
    f();
    return null;
  } catch (e) {
    const x = e as { code?: string; detail?: { reason?: string } };
    return { code: x.code, reason: x.detail?.reason };
  }
};
const reg = (reason: string): { code: string; reason: string } => ({ code: 'E_REGISTRY', reason });

const OK = ['build', '--run-id', 'run-a1', '--registry-root', '/regs/x', '--config', 'c.yaml'];

describe('parseRegistryFlags', () => {
  it('两个必带旗标取值;其它旗标原样忽略;结果冻结', () => {
    const f = parseRegistryFlags(OK);
    expect(f).toEqual({ run_id: 'run-a1', registry_root: '/regs/x' });
    expect(Object.isFrozen(f)).toBe(true);
    expect(parseRegistryFlags(['--registry-root', '/r', '--run-id', 'a'])).toEqual({
      run_id: 'a',
      registry_root: '/r',
    });
  });
  it.each([
    ['缺 --run-id', ['--registry-root', '/r'], 'flag_missing'],
    ['缺 --registry-root', ['--run-id', 'a'], 'flag_missing'],
    ['空命令行', [], 'flag_missing'],
    [
      '--run-id 重复',
      ['--run-id', 'a', '--run-id', 'a', '--registry-root', '/r'],
      'flag_duplicate',
    ],
    [
      '--registry-root 重复',
      ['--run-id', 'a', '--registry-root', '/r', '--registry-root', '/r'],
      'flag_duplicate',
    ],
    ['--run-id 缺值(末尾)', ['--registry-root', '/r', '--run-id'], 'flag_value'],
    ['--run-id 值是旗标', ['--run-id', '--registry-root', '/r'], 'flag_value'],
    ['等号形式 run-id', ['--run-id=a', '--registry-root', '/r'], 'flag_value'],
    ['等号形式 root', ['--run-id', 'a', '--registry-root=/r'], 'flag_value'],
    ['run_id 形状不符', ['--run-id', 'Bad_ID', '--registry-root', '/r'], 'flag_value'],
    ['run_id 过长', ['--run-id', 'a'.repeat(65), '--registry-root', '/r'], 'flag_value'],
    ['登记根相对路径', ['--run-id', 'a', '--registry-root', 'r/x'], 'flag_value'],
    ['登记根含 ..', ['--run-id', 'a', '--registry-root', '/r/../x'], 'flag_value'],
    ['登记根含空段', ['--run-id', 'a', '--registry-root', '/r//x'], 'flag_value'],
    ['登记根末尾斜杠', ['--run-id', 'a', '--registry-root', '/r/x/'], 'flag_value'],
    ['登记根是根目录', ['--run-id', 'a', '--registry-root', '/'], 'flag_value'],
    ['登记根含控制字符', ['--run-id', 'a', '--registry-root', '/r\u0001x'], 'flag_value'],
  ])('拒:%s', (_t, argv, reason) => {
    expect(thrown(() => parseRegistryFlags(argv as string[]))).toEqual(reg(reason as string));
  });
  it('isCanonicalAbsolute 边界', () => {
    for (const p of ['/a', '/a/b', '/a.b/c-d'] as const) expect(isCanonicalAbsolute(p)).toBe(true);
    for (const p of ['', '/', 'a', '/a/', '/./a', '/a/.', '/a/..', '//a', null, 3] as const)
      expect(isCanonicalAbsolute(p)).toBe(false);
  });
});

describe('assertSameSource(leak-scan run 外壳 vs 子命令行)', () => {
  const shell = { run_id: 'run-a1', registry_root: '/regs/x' };
  it('一致 -> 返回子命令行解析值;顺序 / 其它旗标不影响', () => {
    expect(assertSameSource(shell, OK)).toEqual(shell);
    expect(
      assertSameSource(shell, ['--registry-root', '/regs/x', 'eval', '--run-id', 'run-a1']),
    ).toEqual(shell);
  });
  it('--run-id 不等 -> run_id_mismatch;--registry-root 不等(字节)-> root_mismatch', () => {
    expect(
      thrown(() => assertSameSource(shell, ['--run-id', 'run-b2', '--registry-root', '/regs/x'])),
    ).toEqual(reg('run_id_mismatch'));
    expect(
      thrown(() => assertSameSource(shell, ['--run-id', 'run-a1', '--registry-root', '/regs/y'])),
    ).toEqual(reg('root_mismatch'));
    expect(
      thrown(() => assertSameSource(shell, ['--run-id', 'run-a1', '--registry-root', '/regs/X'])),
    ).toEqual(reg('root_mismatch'));
  });
  it('子命令行缺 / 重复 / 非规范 -> 对应 reason(不当作「不检查」放行)', () => {
    expect(thrown(() => assertSameSource(shell, ['--run-id', 'run-a1']))).toEqual(
      reg('flag_missing'),
    );
    expect(thrown(() => assertSameSource(shell, ['--registry-root', '/regs/x']))).toEqual(
      reg('flag_missing'),
    );
    expect(
      thrown(() =>
        assertSameSource(shell, [
          '--run-id',
          'run-a1',
          '--run-id',
          'run-a1',
          '--registry-root',
          '/regs/x',
        ]),
      ),
    ).toEqual(reg('flag_duplicate'));
    expect(
      thrown(() => assertSameSource(shell, ['--run-id', 'run-a1', '--registry-root', '/regs/x/'])),
    ).toEqual(reg('flag_value'));
  });
  it('外壳自己的值也过同一校验', () => {
    expect(thrown(() => assertSameSource({ run_id: 'Bad', registry_root: '/r' }, OK))).toEqual(
      reg('flag_value'),
    );
    expect(thrown(() => assertSameSource({ run_id: 'a', registry_root: 'r' }, OK))).toEqual(
      reg('flag_value'),
    );
    expect(thrown(() => assertSameSource(undefined as never, OK))?.code).toBe('E_REGISTRY');
  });
  it('属性:相同值恒通过;任一值变化恒拒', async () => {
    const ids = ['a', 'run-1', 'x-y-z', 'q9'];
    const roots = ['/a', '/a/b', '/regs/x', '/regs/y'];
    await holds(
      fc.property(
        fc.constantFrom(...ids),
        fc.constantFrom(...roots),
        fc.constantFrom(...ids),
        fc.constantFrom(...roots),
        (i1, r1, i2, r2) => {
          const t = thrown(() =>
            assertSameSource({ run_id: i1, registry_root: r1 }, [
              '--run-id',
              i2,
              '--registry-root',
              r2,
            ]),
          );
          if (i1 === i2 && r1 === r2) expect(t).toBeNull();
          else expect(t?.code).toBe('E_REGISTRY');
        },
      ),
    );
  });
});
