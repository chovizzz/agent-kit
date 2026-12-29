import { describe, expect, it } from 'vitest';
import { FakeModelAdapter } from '../../src/adapters/fake.js';
import { replayText } from '../../src/budget/ledger-core.js';
import { cliEnv } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';
import { CONFIG } from '../helpers/cli-env.js';

/** S2.7(fake 适配器):`kw build` 结束写 D/eval/estimate-deviation-<build_id>.json;抽取阶段耗尽 -> 退出码 4、current 不变、报告照写。 */
type Dev = {
  estimated: { extract: number; verify: number; curate: number; total: number };
  actual: { extract: number; verify: number; curate: number; total: number };
  ratio: number;
  overrun_count: number;
  unknown_count: number;
  cache_hits: number;
};
async function dirs(e: CliEnv): Promise<{ eval: string; ledger: string }> {
  const D = (await e.cfg()).paths.data_dir;
  return { eval: `${D}/eval`, ledger: `${D}/ledger/usage.jsonl` };
}
const devFiles = (e: CliEnv, dir: string): string[] =>
  e.mem.exists(dir) ? e.mem.list(dir).filter((n) => /^estimate-deviation-.*\.json$/.test(n)) : [];

/** 装计数工厂:包住默认 fake 适配器,数 `call` 被调用的次数(零调用必须由适配器侧见证,不能只靠零 settle 推断)。 */
function countAdapterCalls(e: CliEnv): { n: number } {
  const c = { n: 0 };
  e.host.adapterFactory = (a) => {
    const inner = new FakeModelAdapter({
      script: a.script,
      verifier: a.verifier,
      vouchers: a.vouchers,
      onBypass: a.onBypass,
      sleep: a.sleep,
      ...(a.judge ? { judge: a.judge } : {}),
    });
    return new Proxy(inner, {
      get(t, k) {
        if (k === 'call')
          return (...x: Parameters<typeof t.call>) => {
            c.n++;
            return t.call(...x);
          };
        const v = Reflect.get(t, k, t) as unknown;
        return typeof v === 'function' ? (v as (...y: unknown[]) => unknown).bind(t) : v;
      },
    });
  };
  return c;
}

describe('估算偏差报告', () => {
  it('C7.1 成功构建:报告存在、字段恰好六项、actual 等于账本 settle 之和(按用途独立重算)、stdout 带摘要与路径', async () => {
    const e = cliEnv();
    await e.run(['init', '--name', 'demo', '--fixture']);
    const r = await e.run(['--config', CONFIG, '--json', 'build']);
    expect(r.code).toBe(0);
    const d = await dirs(e);
    const files = devFiles(e, d.eval);
    expect(files).toHaveLength(1);
    const rep = JSON.parse(e.mem.readText(`${d.eval}/${files[0]}`)) as Dev;
    expect(Object.keys(rep).sort()).toEqual([
      'actual',
      'cache_hits',
      'estimated',
      'overrun_count',
      'ratio',
      'unknown_count',
    ]);
    expect(e.mem.modeOf(`${d.eval}/${files[0]}`) & 0o777).toBe(0o600);
    const rows = replayText(e.mem.readText(d.ledger)).state.rows;
    const purposeOf = new Map<string, string>();
    for (const x of rows)
      if (x.t === 'reserve') purposeOf.set(`${x.call_id}#${x.attempt}`, x.purpose);
    const sum = { extract: 0, verify: 0, curate: 0, total: 0 };
    for (const x of rows)
      if (x.t === 'settle') {
        const p = purposeOf.get(`${x.call_id}#${x.attempt}`) as 'extract' | 'verify' | 'curate';
        sum[p] += x.charged;
        sum.total += x.charged;
      }
    expect(rep.actual).toEqual(sum);
    expect(rep.actual.total).toBeGreaterThan(0);
    expect(rep.estimated.total).toBeGreaterThanOrEqual(rep.actual.total); // 估算是上界(ceiling)
    expect(rep.ratio).toBeCloseTo(rep.actual.total / rep.estimated.total, 10);
    expect(rep.cache_hits).toBe(0);
    const out = JSON.parse(r.out) as Record<string, unknown>; // --json 仍是单个 JSON
    // M-DEV-REPORT-RELPATH:只给相对 data_dir 的路径,接上 data_dir 即是落盘的那份
    expect(out['deviation_report']).toBe(`eval/${files[0]}`);
    expect(String(out['deviation_summary'])).toMatch(/^estimated=\d+ actual=\d+ ratio=[\d.]+$/);
  });
  it.each([['--json'], []])(
    'M-DEV-REPORT-RELPATH:build 的 stdout 不含本机目录(%s):带绝对路径会让真语料运行的收尾扫描判命中',
    async (...flag) => {
      const e = cliEnv();
      await e.run(['init', '--name', 'demo', '--fixture']);
      const r = await e.run(['--config', CONFIG, ...flag, 'build']);
      expect(r.code).toBe(0);
      expect(r.out).toContain('eval/estimate-deviation-');
      expect(r.out).not.toContain((await e.cfg()).paths.data_dir);
      // 任何以 / 开头的取值都算绝对路径,不只是 data_dir
      expect(r.out).not.toMatch(/(?:"|: )\/[^"\s]/);
    },
  );
  it('M-DEV-REPORT:不写报告 -> 本用例红;报告里不含语料 / 路径 / 引文(只有数值)', async () => {
    const e = cliEnv();
    await e.run(['init', '--name', 'demo', '--fixture']);
    await e.run(['--config', CONFIG, 'build']);
    const d = await dirs(e);
    const text = e.mem.readText(`${d.eval}/${devFiles(e, d.eval)[0]}`);
    expect(text).not.toMatch(/docs|alpha|\/home|\/repo/i);
  });
  it('C7.2 预算只够 0 次调用:抽取阶段耗尽 -> 退出码 4、current 不变、无新 release;报告照写且不盖掉原错误码', async () => {
    const e = cliEnv();
    const calls = countAdapterCalls(e);
    await e.run(['init', '--name', 'demo', '--fixture']);
    const y = new TextDecoder()
      .decode(e.mem.readBytes(CONFIG))
      .replace('call_max_tokens: 65536', 'call_max_tokens: 2048');
    e.mem.writeFile(CONFIG, new TextEncoder().encode(y));
    const r = await e.run(['--config', CONFIG, 'build']);
    expect(r.code).toBe(4);
    expect(calls.n).toBe(0); // 适配器侧见证:预算耗尽时一次也没被调用
    const d = await dirs(e);
    const cfg = await e.cfg();
    expect(e.mem.exists(`${cfg.storage.local.root}/current`)).toBe(false);
    const files = devFiles(e, d.eval);
    expect(files).toHaveLength(1);
    const rep = JSON.parse(e.mem.readText(`${d.eval}/${files[0]}`)) as Dev;
    expect(rep.actual.total).toBe(0);
    expect(rep.ratio).toBe(0);
  });
  it('C7.2b 先成功构建一次,再把预算调到 0 次调用:退出码 4,零新 settle,current 字节与 releases 集合都不变(没有半发布)', async () => {
    const e = cliEnv();
    const calls = countAdapterCalls(e);
    await e.run(['init', '--name', 'demo', '--fixture']);
    expect((await e.run(['--config', CONFIG, 'build'])).code).toBe(0);
    expect(calls.n).toBeGreaterThan(0); // 正向对照:计数器确实能数到调用
    calls.n = 0;
    const cfg = await e.cfg();
    const root = cfg.storage.local.root;
    const d = await dirs(e);
    const settles = (): number =>
      replayText(e.mem.readText(d.ledger)).state.rows.filter((r) => r.t === 'settle').length;
    const cur = e.mem.readText(`${root}/current`);
    const rels = e.mem.list(`${root}/releases`);
    const before = settles();
    const y = new TextDecoder()
      .decode(e.mem.readBytes(CONFIG))
      .replace('call_max_tokens: 65536', 'call_max_tokens: 2048');
    e.mem.writeFile(CONFIG, new TextEncoder().encode(y));
    const r = await e.run(['--config', CONFIG, 'build']);
    expect(r.code).toBe(4);
    expect(calls.n).toBe(0);
    expect(settles()).toBe(before);
    expect(e.mem.readText(`${root}/current`)).toBe(cur);
    expect(e.mem.list(`${root}/releases`)).toEqual(rels);
  });
});
