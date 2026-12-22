import { describe, expect, it } from 'vitest';
import { NOT_SENT_STOP_STREAK } from '../../src/model/breaker.js';
import { cliEnv, CONFIG, FIXTURE_ROOT } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';

/**
 * KW5 网络护栏(CONTRACT §19.26-ng)经组合根的端到端:fake 脚本声明「未发出」的网络失败 ->
 * 连续 N 次尝试后整次构建停机,`E_BUILD_INCOMPLETE{stop:'unreachable'}`(退出码 5),不发布;未发出尝试账面为 0。
 */
const NOT_SENT_STEP = { retryable: { cause: 'network', usage: { kind: 'not_sent' } } };
type Row = { t: string; build_id?: string; reason?: string; charged?: number; purpose?: string };

async function baseline(): Promise<CliEnv> {
  const e = cliEnv();
  const i = await e.run(['init', '--name', 'demo', '--fixture']);
  expect(`${i.code}|${i.err}`).toBe('0|');
  const b = await e.run(['build', '--config', CONFIG]);
  expect(`${b.code}|${b.err}`).toBe('0|');
  return e;
}
async function lastBuildRows(e: CliEnv): Promise<Row[]> {
  const D = (await e.cfg()).paths.data_dir;
  const rows = e.mem
    .readText(`${D}/ledger/usage.jsonl`)
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Row);
  const opens = rows.filter((r) => r.t === 'build_open');
  const last = opens[opens.length - 1]?.build_id;
  return rows.filter((r) => r.build_id === last);
}
const currentOf = async (e: CliEnv): Promise<string | null> => {
  const p = `${(await e.cfg()).storage.local.root}/current`;
  return e.mem.exists(p) ? e.mem.readText(p) : null;
};
const scriptPath = `${FIXTURE_ROOT}/fake-script.json`;

describe('构建级熔断(M-NETGUARD-BUILD-STOP / -LATE-STOP)', () => {
  it(`抽取阶段:每次尝试都未发出 -> 恰 ${NOT_SENT_STOP_STREAK} 次预留后停机,退出码 5,stop=unreachable,current 不变,账面 0`, async () => {
    const e = await baseline();
    const before = await currentOf(e);
    e.mem.overwrite(
      scriptPath,
      JSON.stringify({ responses: [{ match: {}, steps: [NOT_SENT_STEP] }] }),
    );
    const r = await e.run(['build', '--config', CONFIG]);
    expect(r.code).toBe(5);
    expect(r.err).toContain('E_BUILD_INCOMPLETE');
    expect(r.err).toContain('"stop":"unreachable"');
    expect(await currentOf(e)).toBe(before);
    const rows = await lastBuildRows(e);
    expect(rows.filter((x) => x.t === 'reserve')).toHaveLength(NOT_SENT_STOP_STREAK);
    const settles = rows.filter((x) => x.t === 'settle');
    expect(settles).toHaveLength(NOT_SENT_STOP_STREAK);
    expect(settles.every((x) => x.reason === 'not_sent' && x.charged === 0)).toBe(true);
    expect(rows.some((x) => x.t === 'build_close')).toBe(true);
  });

  it('负例:同样的网络失败但未声明未发出(usage unknown)-> 不熔断,按既有闸停机(失败阈值或预算,stop 不是 unreachable),逐笔全额结算', async () => {
    const e = await baseline();
    e.mem.overwrite(
      scriptPath,
      JSON.stringify({ responses: [{ match: {}, steps: [{ retryable: { cause: 'network' } }] }] }),
    );
    const r = await e.run(['build', '--config', CONFIG]);
    expect([4, 5]).toContain(r.code);
    expect(r.err).not.toContain('unreachable');
    const rows = await lastBuildRows(e);
    expect(rows.filter((x) => x.t === 'reserve').length).toBeGreaterThan(NOT_SENT_STOP_STREAK);
    expect(rows.filter((x) => x.t === 'settle').every((x) => x.reason === 'unknown_full')).toBe(
      true,
    );
  });

  it('核对阶段:抽取正常、核对每次尝试都未发出 -> 熔断后核对 / 整理零新增预留,E_BUILD_INCOMPLETE{stop:unreachable, phase:verify},不发布', async () => {
    const e = await baseline();
    const before = await currentOf(e);
    const orig = JSON.parse(e.mem.readText(scriptPath)) as { responses: unknown[] };
    e.mem.overwrite(
      scriptPath,
      JSON.stringify({
        responses: [{ match: { purpose: 'verify' }, steps: [NOT_SENT_STEP] }, ...orig.responses],
      }),
    );
    const r = await e.run(['build', '--config', CONFIG]);
    expect(r.code).toBe(5);
    expect(r.err).toContain('"phase":"verify"');
    expect(r.err).toContain('"stop":"unreachable"');
    expect(await currentOf(e)).toBe(before);
    const rows = await lastBuildRows(e);
    const late = rows.filter((x) => x.t === 'reserve' && x.purpose !== 'extract');
    expect(late).toHaveLength(NOT_SENT_STOP_STREAK);
    expect(late.every((x) => x.purpose === 'verify')).toBe(true);
  });
});
