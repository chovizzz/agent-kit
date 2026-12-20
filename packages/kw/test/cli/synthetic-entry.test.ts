import { describe, expect, it } from 'vitest';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import { KEY_ENV_NAME, REG, syntheticWorld } from '../helpers/synthetic-world.js';

/**
 * KW5 W6(CONTRACT §19.26-w6):`kw eval-judge` 的分流与旗标顺序(§10-2 方案 b):先读配置(不读 api_key_env / endpoint_env、不触网)-> 分流 ->
 * 受闸路径才校验 `--kind` / `--run-id` / `--registry-root`。旗标校验之前环境变量读取次数为 0;旧路径(回环 + 夹具重放)带任一新旗标 -> 拒;
 * 生产装配(经 `runCli`)恒停 `port_not_wired`。
 */
const argv = (...rest: string[]): string[] => ['--config', CONFIG, 'eval-judge', ...rest];
const code = (err: string): string => /error: (E_[A-Z_]+)/.exec(err)?.[1] ?? 'none';

describe('受闸路径的旗标校验(读配置之后、读环境之前)', () => {
  it.each([
    [[], '--kind'],
    [['--kind', 'smoke'], '--run-id'],
    [['--kind', 'smoke', '--run-id', 'r1'], '--registry-root'],
    [['--run-id', 'r1', '--registry-root', REG], '--kind'],
  ] as const)(
    '缺旗标 %j -> eval_judge_args_missing{%s};环境变量读取次数为 0',
    async (flags, flag) => {
      const w = await syntheticWorld('smoke');
      const r = await w.cli.run(argv(...flags));
      expect(r.code).toBe(3);
      expect(code(r.err)).toBe('E_REFUSED');
      expect(r.err).toContain('eval_judge_args_missing');
      expect(r.err).toContain(flag);
      expect(w.gets).toEqual([]);
      expect(w.regDirs()).toEqual([]);
    },
  );

  it.each([
    [['--kind', 'bogus', '--run-id', 'r1', '--registry-root', REG], '--kind'],
    [['--kind', 'smoke', '--run-id', 'BAD ID', '--registry-root', REG], '--run-id'],
    [['--kind', 'smoke', '--run-id', 'r1', '--registry-root', 'rel/path'], '--registry-root'],
  ] as const)(
    '形状错 %j -> eval_judge_args_invalid{%s};环境变量读取次数为 0',
    async (flags, flag) => {
      const w = await syntheticWorld('smoke');
      const r = await w.cli.run(argv(...flags));
      expect(r.code).toBe(3);
      expect(r.err).toContain('eval_judge_args_invalid');
      expect(r.err).toContain(flag);
      expect(w.gets).toEqual([]);
    },
  );

  it('旗标合法 + 生产装配:停在 port_not_wired(退出码 3);只读了两个 pin 与端点变量,不读密钥,零写入', async () => {
    const w = await syntheticWorld('smoke');
    const before = JSON.stringify(w.cli.mem.walk('/'));
    const r = await w.cli.run(argv('--kind', 'smoke', '--run-id', 'run-1', '--registry-root', REG));
    expect(r.code).toBe(3);
    expect(code(r.err)).toBe('E_REAL_BUDGET_UNCONFIRMED');
    expect(r.err).toContain('port_not_wired');
    expect(w.gets).not.toContain(KEY_ENV_NAME);
    expect(new Set(w.gets)).toEqual(
      new Set(['KW_SYNTH_PIN_ACCEPTANCE', 'KW_SYNTH_PIN_BUDGET', 'KW_TEST_ENDPOINT']),
    );
    expect(w.counts).toEqual({ transports: 0, factories: 0 });
    expect(JSON.stringify(w.cli.mem.walk('/'))).toBe(before);
  });
});

describe('旧路径封口与互斥', () => {
  it.each([[['--kind', 'smoke']], [['--run-id', 'r1']], [['--registry-root', REG]]] as const)(
    '夹具 + 无合成批块的旧路径带新旗标 %j -> registry_flags_gated_only,不静默忽略',
    async (flags) => {
      const e = cliEnv();
      expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
      const r = await e.run(argv(...flags));
      expect(r.code).toBe(3);
      expect(code(r.err)).toBe('E_REFUSED');
      expect(r.err).toContain('registry_flags_gated_only');
    },
  );

  it('--estimate 与受闸旗标互斥:参数错(退出码 2),在读配置之前', async () => {
    const w = await syntheticWorld('smoke');
    const r = await w.cli.run(argv('--estimate', '--kind', 'smoke'));
    expect(r.code).toBe(2);
    expect(r.err).toContain('estimate_excludes_registry_flags');
    expect(w.gets).toEqual([]);
  });
});
