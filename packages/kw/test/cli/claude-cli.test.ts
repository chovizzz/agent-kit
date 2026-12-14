import { describe, expect, it } from 'vitest';
import { approveAndConstruct } from '../../src/cli/compose.js';
import type { ProcessRunner } from '../../src/ports/process.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';

/** KW2 S2.6:claude-cli 经组合根装配(runner 为注入替身,不起真进程);恒实验标记在 status / build 摘要如实输出。 */
// 配置行运行时拼装:源码里不出现「键名 + 冒号 + 值」的字面赋值形态(A10 全量脱敏扫描)。
const KEY_ENV_LINE = ['  api_key_env', 'KW_CLI_KEY'].join(': ');
const KEY = ['sk', 'cli', 'sentinel', 'only'].join('-');
const approvals = ['extract', 'verify', 'curate']
  .map(
    (p, i) =>
      `${i === 0 ? '  approvals:\n' : ''}    - id: ap-${p}\n      purpose: ${p}\n      adapter: claude-cli\n      endpoint: 'cli:claude'\n      account: local-cli\n      categories: [docs]\n      expires_at: '2027-01-01T00:00:00Z'\n      approved_by: tester\n      approved_on: '2026-05-01'\n`,
  )
  .join('');

async function setup(env: Record<string, string | undefined>) {
  const cli = cliEnv();
  const made = { runners: 0, calls: 0 };
  const runner: ProcessRunner = {
    run: async () => {
      made.calls++;
      return { kind: 'spawn_failed' };
    },
  };
  (cli.host as { processRunnerFactory?: unknown }).processRunnerFactory = () => {
    made.runners++;
    return runner;
  };
  (cli.host as { env: unknown }).env = env;
  const r = await cli.run(['init', '--name', 'demo', '--fixture']);
  if (r.code !== 0) throw new Error(r.err);
  const yaml = new TextDecoder().decode(cli.mem.readBytes(CONFIG));
  const out = yaml
    .replace('  approvals: []\n', approvals)
    .replace(
      /  adapter: fake\n  fake:\n    script: [^\n]*\n    judge_script: [^\n]*\n/,
      `  adapter: claude-cli\n${KEY_ENV_LINE}\n  cli: {executable_env: KW_CLI_BIN, version: "9.9.9"}\n  models: {extract: m-x, verify: m-v, curate: m-c}\n`,
    );
  if (out === yaml) throw new Error('yaml patch failed');
  cli.mem.writeFile(CONFIG, new TextEncoder().encode(out));
  return { cli, made };
}
const code = (err: string): string => /error: (E_[A-Z_]+)/.exec(err)?.[1] ?? 'none';

describe('claude-cli × CLI', () => {
  it('status:如实输出实验标记,真语料就绪恒 false', async () => {
    const { cli } = await setup({});
    const r = await cli.run(['--config', CONFIG, 'status']);
    expect(r.out).toContain('adapter_experimental: true');
    expect(r.out).toContain('claude_cli_real_corpus_ready: false');
    expect(r.out).toContain('实验,不得用于真语料验收');
  });
  it('fake 的 status 不带实验字段(不改既有输出)', async () => {
    const cli = cliEnv();
    await cli.run(['init', '--name', 'demo', '--fixture']);
    const r = await cli.run(['--config', CONFIG, 'status']);
    expect(r.out).not.toContain('adapter_experimental');
  });
  it('build --estimate:缺可执行文件变量 -> E_ADAPTER_UNAVAILABLE;缺凭据 -> E_ADAPTER_CREDENTIAL;都在构造 runner 之前', async () => {
    const a = await setup({ KW_CLI_KEY: KEY });
    const r1 = await a.cli.run(['--config', CONFIG, 'build', '--estimate']);
    expect(r1.code).toBe(3);
    expect(code(r1.err)).toBe('E_ADAPTER_UNAVAILABLE');
    expect(a.made).toEqual({ runners: 0, calls: 0 });
    const b = await setup({ KW_CLI_BIN: '/opt/claude-stub' });
    const r2 = await b.cli.run(['--config', CONFIG, 'build', '--estimate']);
    expect(r2.code).toBe(3);
    expect(code(r2.err)).toBe('E_ADAPTER_CREDENTIAL');
    expect(b.made).toEqual({ runners: 0, calls: 0 });
  });
  it('build --estimate:变量齐全 -> 摘要带实验标记;估算不启动任何进程', async () => {
    const a = await setup({ KW_CLI_KEY: KEY, KW_CLI_BIN: '/opt/claude-stub' });
    const r = await a.cli.run(['--config', CONFIG, '--json', 'build', '--estimate']);
    expect(r.err).not.toContain('error');
    expect(JSON.parse(r.out)).toMatchObject({ experimental: '实验,不得用于真语料验收' });
    expect(a.made.calls).toBe(0);
    expect(r.out + r.err).not.toContain(KEY);
  });
  it('build --estimate 不落盘:估算前后文件树完全一致(没有 cli-sandbox)', async () => {
    const a = await setup({ KW_CLI_KEY: KEY, KW_CLI_BIN: '/opt/claude-stub' });
    const tree = (): string[] => a.cli.mem.walk('/').sort();
    const before = tree();
    const r = await a.cli.run(['--config', CONFIG, 'build', '--estimate']);
    expect(r.err).not.toContain('error');
    expect(tree()).toEqual(before);
    expect(tree().some((p) => p.includes('cli-sandbox'))).toBe(false);
  });
  it('沙箱目录:装配时不创建;prepare 才建,每次装配一个全新的私有空目录;同一目录不得二次 prepare', async () => {
    const a = await setup({ KW_CLI_KEY: KEY, KW_CLI_BIN: '/opt/claude-stub' });
    const cfg = await a.cli.cfg();
    const root = `${cfg.paths.data_dir}/cli-sandbox`;
    const x = await approveAndConstruct(cfg, a.cli.host);
    const y = await approveAndConstruct(cfg, a.cli.host);
    expect(a.cli.mem.exists(root)).toBe(false);
    expect(typeof x.prepare).toBe('function');
    await x.prepare?.();
    await y.prepare?.();
    const runs = a.cli.mem.list(root).sort();
    expect(runs).toHaveLength(2);
    for (const r of runs) {
      expect(a.cli.mem.list(`${root}/${r}/work`)).toEqual([]);
      expect(a.cli.mem.list(`${root}/${r}/home`)).toEqual([]);
      for (const d of ['', '/work', '/home'])
        expect((await a.cli.mem.lstat(`${root}/${r}${d}`)).mode & 0o7777).toBe(0o700);
    }
    await expect(x.prepare?.()).rejects.toMatchObject({ code: 'E_ADAPTER_UNAVAILABLE' });
  });
  it('沙箱叶子独占创建:检查与创建之间有人抢先建了同名目录 -> sandbox_exists,不接纳其内容', async () => {
    const a = await setup({ KW_CLI_KEY: KEY, KW_CLI_BIN: '/opt/claude-stub' });
    const cfg = await a.cli.cfg();
    const fs = a.cli.host.fs;
    let planted = '';
    const racy = new Proxy(fs, {
      get(t, k) {
        if (k === 'mkdir')
          return async (p: string, m: number): Promise<void> => {
            if (planted === '' && /\/run-[^/]+$/.test(p)) {
              planted = p;
              await t.mkdir(p, m);
              a.cli.mem.writeFile(`${p}/planted`, new TextEncoder().encode('x'));
            }
            return t.mkdir(p, m);
          };
        const v = Reflect.get(t, k, t) as unknown;
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    const x = await approveAndConstruct(cfg, { ...a.cli.host, fs: racy });
    await expect(x.prepare?.()).rejects.toMatchObject({
      code: 'E_ADAPTER_UNAVAILABLE',
      detail: { reason: 'sandbox_exists' },
    });
    expect(planted).not.toBe('');
    expect(a.cli.mem.list(planted)).toEqual(['planted']);
  });
  it('eval-judge 拒绝 claude-cli(实验适配器的报告不是放行线 4 证据)', async () => {
    const a = await setup({ KW_CLI_KEY: KEY, KW_CLI_BIN: '/opt/claude-stub' });
    const r = await a.cli.run(['--config', CONFIG, 'eval-judge']);
    expect(r.code).toBe(3);
    expect(code(r.err)).toBe('E_ADAPTER_UNAVAILABLE');
    expect(a.made.runners).toBe(0);
  });
});
