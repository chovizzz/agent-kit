import { describe, expect, it } from 'vitest';
import { FakeModelAdapter } from '../../src/adapters/fake.js';
import { approveAndConstruct } from '../../src/cli/compose.js';
import type { AdapterFactory } from '../../src/cli/host.js';
import { cliEnv, FIXTURE_ROOT } from '../helpers/cli-env.js';

type FactoryArgs = Parameters<AdapterFactory>[0];

describe('KW1h #3 CLI 装配:delay_ms 经 host.scheduler 真等待,不静默失效', () => {
  it('工厂拿到的 sleep 走 host.scheduler.sleep,且 abort 即返回', async () => {
    const slept: number[] = [];
    const e = cliEnv({
      host: {
        scheduler: {
          after: () => () => undefined,
          sleep: (ms) => {
            slept.push(ms);
            return new Promise<void>(() => undefined); // 永不到期
          },
        },
      },
    });
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    let got: FactoryArgs | undefined;
    e.host.adapterFactory = (a) => {
      got = a;
      return new FakeModelAdapter({
        script: a.script,
        verifier: a.verifier,
        vouchers: a.vouchers,
        onBypass: a.onBypass,
      });
    };
    await approveAndConstruct(await e.cfg(), e.host);
    expect(got?.sleep).toBeTypeOf('function');
    const ac = new AbortController();
    const p = (got as FactoryArgs).sleep(50, ac.signal);
    expect(slept).toEqual([50]);
    ac.abort();
    await p; // abort 即返回(不等调度器)
  });
  it('默认工厂:含 delay_ms 的脚本能构造(sleep 已注入),而不是静默跳过', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const p = `${FIXTURE_ROOT}/fake-script.json`;
    const j = JSON.parse(e.mem.readText(p)) as { responses: Array<{ steps: object[] }> };
    (j.responses[0] as { steps: object[] }).steps[0] = {
      delay_ms: 10,
      ...((j.responses[0] as { steps: object[] }).steps[0] as object),
    };
    e.mem.overwrite(p, JSON.stringify(j));
    const a = await approveAndConstruct(await e.cfg(), e.host);
    expect(a.adapter).toBeInstanceOf(FakeModelAdapter);
  });
});
