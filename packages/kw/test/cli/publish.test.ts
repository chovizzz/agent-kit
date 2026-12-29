/**
 * KW6 6r1 生产 `kw publish`(CONTRACT §20.13a A 与拒绝次序):旗标 → 配置 → 语料类别 → 后端开门表 → 真语料开门表(初始为空)
 * → 证据端口未接线。生产恒拒,零连接零读写。
 */
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli/args.js';
import {
  assertRealCorpusOpen,
  OPEN_BACKENDS,
  REAL_CORPUS_OPEN_BACKENDS,
} from '../../src/cli/backends.js';
import { cmdPublish, publishFlagsOf } from '../../src/cli/publish.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { outcome } from '../helpers/outcome.js';
import { cliEnv } from '../helpers/cli-env.js';
import { baseConfig } from '../helpers/world.js';

const SEAL = '0'.repeat(31) + '1';
const ARGV = [
  '--run-id',
  'run-a1',
  '--seal-id',
  SEAL,
  '--registry-root',
  '/reg',
  '--control-root',
  '/ctrl',
  '--capture-root',
  '/cap',
  '--tool-worktree',
  '/repo',
  '--external-out',
  '/w/out',
];
const rawOf = (argv: string[]) => {
  const p = parseArgs(['publish', ...argv]);
  if (p.command.cmd !== 'publish') throw new Error('not publish');
  return p.command.flags;
};
const sync = (f: () => unknown) => outcome(Promise.resolve().then(f));

describe('kw publish 旗标(§20.13a A)', () => {
  it('七个旗标齐全且合法 -> 解析出冻结的旗标', () => {
    const f = publishFlagsOf(rawOf(ARGV));
    expect(f).toEqual({
      run_id: 'run-a1',
      seal_id: SEAL,
      registry_root: '/reg',
      control_root: '/ctrl',
      capture_root: '/cap',
      tool_worktree: '/repo',
      external_out: '/w/out',
    });
    expect(Object.isFrozen(f)).toBe(true);
  });
  it('缺任一 / 相对路径 / 非规范路径 / id 形状不符 -> E_CONFIG{argv, publish_usage}', async () => {
    const without = (k: string) => {
      const i = ARGV.indexOf(k);
      return [...ARGV.slice(0, i), ...ARGV.slice(i + 2)];
    };
    const swap = (k: string, v: string) => ARGV.map((x, i) => (ARGV[i - 1] === k ? v : x));
    const variants = [
      ...['--run-id', '--seal-id', '--capture-root', '--tool-worktree', '--external-out'].map(
        without,
      ),
      swap('--capture-root', 'cap'),
      swap('--tool-worktree', '/repo/'),
      swap('--external-out', '/w/../out'),
      swap('--seal-id', 'xyz'),
      swap('--run-id', '../r'),
    ];
    const got = [];
    for (const v of variants) got.push(await sync(() => publishFlagsOf(rawOf(v))));
    expect(got).toEqual(
      variants.map(() => ({ ok: false, code: 'E_CONFIG', reason: 'publish_usage' })),
    );
  });
  it('命令行缺旗标 -> 退出码 2,零读配置', async () => {
    const e = cliEnv();
    const r = await e.run(['publish', '--run-id', 'run-a1']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('E_CONFIG');
  });
});

describe('生产拒绝次序(M-RC-OPEN-TABLE)', () => {
  // `nas`:测试装配的假后端名(6b3 开门后三个真后端都在开门表里,表外后端只能这样构造)
  const cfgOf = (corpus: 'fixture' | 'real', backend: 'local' | 'ssh' | 'cloudflare' | 'nas') => {
    const c = baseConfig();
    return {
      project: { ...c.project, corpus },
      storage: { ...c.storage, backend },
    } as unknown as Pick<ValidatedConfig, 'storage' | 'project'>;
  };
  const flags = publishFlagsOf(rawOf(ARGV));
  it('真语料开门表初始为空且冻结', () => {
    expect([...REAL_CORPUS_OPEN_BACKENDS]).toEqual([]);
    expect(Object.isFrozen(REAL_CORPUS_OPEN_BACKENDS)).toBe(true);
    expect(OPEN_BACKENDS).toContain('local');
    expect(OPEN_BACKENDS).toContain('cloudflare');
  });
  it('合成语料 -> not_for_corpus;后端未开门 -> 无 reason;已开门后端不在真语料表 -> real_corpus', async () => {
    const got = [
      await outcome(cmdPublish(cfgOf('fixture', 'local'), flags)),
      await outcome(cmdPublish(cfgOf('real', 'nas'), flags)),
      await outcome(cmdPublish(cfgOf('real', 'local'), flags)),
      await outcome(cmdPublish(cfgOf('real', 'ssh'), flags)),
      await outcome(cmdPublish(cfgOf('real', 'cloudflare'), flags)),
    ];
    expect(got).toEqual([
      { ok: false, code: 'E_CONFIG', reason: 'not_for_corpus' },
      { ok: false, code: 'E_BACKEND_UNAVAILABLE', reason: undefined },
      { ok: false, code: 'E_BACKEND_UNAVAILABLE', reason: 'real_corpus' },
      { ok: false, code: 'E_BACKEND_UNAVAILABLE', reason: 'real_corpus' },
      { ok: false, code: 'E_BACKEND_UNAVAILABLE', reason: 'real_corpus' },
    ]);
    for (const b of ['local', 'ssh', 'cloudflare'] as const)
      expect((await sync(() => assertRealCorpusOpen(b))).reason).toBe('real_corpus');
  });
});
