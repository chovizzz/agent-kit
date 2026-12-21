import { describe, expect, it } from 'vitest';
import { BASE_YAML, patch } from '../helpers/cfg-env.js';
import type { FsPort } from '../../src/ports/fs.js';
import { cliEnv, CONFIG } from '../helpers/cli-env.js';

/**
 * §19.14:带 `egress.real_corpus` 块的 real 配置能通过**配置校验**,但在 S5.3 接上「闸通过物 -> 装配」之前,
 * 每个读配置的命令一律拒(恒拒,退出码 3,零写入、零工厂)。M-RC-CLI-DENY-REAL。
 */

const SHA = 'a'.repeat(64);
const BLOCK = `  real_corpus:
    scope: public_only
    lock:
      path: /safe/out/REALCORPUS.lock.json
    owner_grant:
      path: /safe/ctl/grant.json
    acceptance_record:
      path: /safe/ctl/acceptance.json
    budget_confirmation:
      path: /safe/ctl/budget.json
    judge_quality_report:
      path: /safe/ctl/quality.json
      sha256: ${SHA}
      tool_version: tool-1
      prompt_version: prompt-1
`;
/** 路径 + 内容的快照:覆盖写 / 写后删都会让它变化。 */
const snapshot = (e: ReturnType<typeof cliEnv>): string =>
  e.mem
    .walk('/')
    .map((p) =>
      p.endsWith('/') ? p : `${p}=${Buffer.from(e.mem.readBytes(`/${p}`)).toString('hex')}`,
    )
    .join('\n');
/** 文件系统的变更类操作(open 的 create_excl / append 模式也算);只读操作不记。 */
const MUTATING = [
  'write',
  'fsync',
  'ftruncate',
  'rename',
  'link',
  'unlink',
  'mkdir',
  'rmdir',
  'chmod',
  'fsyncDir',
] as const;
/** 包一层记录:变更操作与工厂调用各记一笔;快照比较抓不到「写后删 / 写后恢复」,这里抓。 */
function recording(): { ops: string[]; factories: string[]; host: Record<string, unknown> } {
  const ops: string[] = [];
  const factories: string[] = [];
  const spy = (n: string) => (): never => {
    factories.push(n);
    throw new Error(`factory called: ${n}`);
  };
  return {
    ops,
    factories,
    host: {
      adapterFactory: spy('adapterFactory'),
      httpTransportFactory: spy('httpTransportFactory'),
      processRunnerFactory: spy('processRunnerFactory'),
      httpAdapterFactories: { gateway: spy('gateway'), 'claude-api': spy('claude-api') },
    },
  };
}
function recordFs(inner: FsPort, ops: string[]): FsPort {
  return new Proxy(inner, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r) as unknown;
      if (typeof v !== 'function') return v;
      const name = String(k);
      return (...a: unknown[]) => {
        if ((MUTATING as readonly string[]).includes(name)) ops.push(name);
        if (name === 'open' && a[1] !== 'read') ops.push(`open:${String(a[1])}`);
        return (v as (...x: unknown[]) => unknown).apply(t, a);
      };
    },
  });
}
const realYaml = (withBlock: boolean): string =>
  patch('corpus: fixture', 'corpus: real').replace(
    'allow_categories: [docs]\n',
    `allow_categories: [docs]\n${withBlock ? BLOCK : ''}`,
  );

describe('real 配置在 CLI 入口恒拒', () => {
  // S5.3b-1(§19.16):`build --estimate` 对 real 配置不再恒拒 cli_not_wired,而是经估算闸(带外锁摘要 + 零读取矩阵),
  // 行为见 test/cli/real-estimate.test.ts;本表其余命令仍恒拒(零写入、零工厂、退出码 3 的断言不变)
  it.each([
    ['status', ['status']],
    ['mcp', ['mcp']],
  ])(
    '带块且校验通过的 real 配置 + %s -> 退出码 3、E_REAL_CORPUS_GATE{cli_not_wired};文件系统零变化',
    async (_n, argv) => {
      const rec = recording();
      const e = cliEnv();
      e.mem.writeFile(CONFIG, realYaml(true));
      // 配置写好之后再换成记录用的包装(只记命令运行期间的操作)
      Object.assign(e.host, rec.host, { fs: recordFs(e.mem, rec.ops) });
      const before = snapshot(e);
      const r = await e.run([...argv, '--config', CONFIG]);
      expect(r.code).toBe(3);
      expect(r.err).toContain('E_REAL_CORPUS_GATE');
      expect(r.err).toContain('cli_not_wired');
      expect(snapshot(e)).toBe(before);
      expect(rec.ops).toEqual([]);
      expect(rec.factories).toEqual([]);
    },
  );
  // KW5 W6(§19.26-w6,契约订正):real 配置的非估算 eval-judge 不再是 `cli_not_wired`——无 `egress.synthetic_batch` 块时恒为
  // `E_REAL_BUDGET_UNCONFIRMED{synth_unconfigured}`(仍退出码 3、零写入、零工厂;不是削弱:拒绝形态更具体,且在读任何 env 之前)
  it('带块的 real 配置(无合成批块)+ eval-judge -> 退出码 3、E_REAL_BUDGET_UNCONFIRMED{synth_unconfigured};文件系统零变化、零工厂', async () => {
    const rec = recording();
    const e = cliEnv();
    e.mem.writeFile(CONFIG, realYaml(true));
    Object.assign(e.host, rec.host, { fs: recordFs(e.mem, rec.ops) });
    const before = snapshot(e);
    const r = await e.run(['eval-judge', '--config', CONFIG]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_REAL_BUDGET_UNCONFIRMED');
    expect(r.err).toContain('synth_unconfigured');
    expect(r.err).not.toContain('cli_not_wired');
    expect(snapshot(e)).toBe(before);
    expect(rec.ops).toEqual([]);
    expect(rec.factories).toEqual([]);
  });
  // S5.3(§19.15 第 6 条):`build`(非 --estimate)经闸接线,此处无带外摘要 -> 闸的实际 reason `pins`;
  // 退出码 3、零写入、零工厂的断言保留(闸在构造任何传输 / 适配器之前拒)
  it('带块的 real 配置 + build -> 退出码 3、E_REAL_CORPUS_GATE{pins}(经闸,不再是 cli_not_wired);零写入、零工厂', async () => {
    const rec = recording();
    const e = cliEnv();
    e.mem.writeFile(CONFIG, realYaml(true));
    Object.assign(e.host, rec.host, { fs: recordFs(e.mem, rec.ops) });
    const before = snapshot(e);
    const r = await e.run([
      'build',
      '--config',
      CONFIG,
      '--run-id',
      'run-deny',
      '--registry-root',
      '/reg-deny',
    ]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_REAL_CORPUS_GATE');
    expect(r.err).toContain('pins');
    expect(r.err).not.toContain('cli_not_wired');
    expect(snapshot(e)).toBe(before);
    expect(rec.ops).toEqual([]);
    expect(rec.factories).toEqual([]);
  });
  // S5.3b-1:`build --estimate` 经估算闸;无带外锁摘要 -> `pins`(不再是 cli_not_wired);零写入、零工厂
  it('带块的 real 配置 + build --estimate(无带外锁摘要)-> 退出码 3、E_REAL_CORPUS_GATE{pins};零写入、零工厂', async () => {
    const rec = recording();
    const e = cliEnv();
    e.mem.writeFile(CONFIG, realYaml(true));
    Object.assign(e.host, rec.host, { fs: recordFs(e.mem, rec.ops) });
    const before = snapshot(e);
    const r = await e.run(['build', '--estimate', '--config', CONFIG]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_REAL_CORPUS_GATE');
    expect(r.err).toContain('pins');
    expect(r.err).not.toContain('cli_not_wired');
    expect(snapshot(e)).toBe(before);
    expect(rec.ops).toEqual([]);
    expect(rec.factories).toEqual([]);
  });
  // 真路径不接受 `--rebuild`:历史 staged 快照的字节不经封存读取器,不受本次闸批准(§19.15 第 7 条)
  it('带块的 real 配置 + build --rebuild -> 退出码 3、E_REAL_CORPUS_GATE{rebuild};零写入、零工厂', async () => {
    const rec = recording();
    const e = cliEnv();
    e.mem.writeFile(CONFIG, realYaml(true));
    Object.assign(e.host, rec.host, { fs: recordFs(e.mem, rec.ops) });
    const before = snapshot(e);
    const r = await e.run(['build', '--rebuild', 'snap-1', '--config', CONFIG]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_REAL_CORPUS_GATE');
    expect(r.err).toContain('rebuild');
    expect(snapshot(e)).toBe(before);
    expect(rec.ops).toEqual([]);
    expect(rec.factories).toEqual([]);
  });
  it('无块的 real 配置仍是 E_CORPUS_REAL_UNAVAILABLE(退出码 3)', async () => {
    const e = cliEnv();
    e.mem.writeFile(CONFIG, realYaml(false));
    const r = await e.run(['build', '--config', CONFIG]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_CORPUS_REAL_UNAVAILABLE');
  });
  it('fixture 配置不受影响(loadConfig 仍放行)', async () => {
    const e = cliEnv();
    e.mem.writeFile(CONFIG, BASE_YAML);
    const c = await e.cfg();
    expect(c.project.corpus).toBe('fixture');
  });
});
