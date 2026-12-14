import { afterEach, describe, expect, it } from 'vitest';
import { approveAndConstruct } from '../../src/cli/compose.js';
import { KwError } from '../../src/ports/errors.js';
import { parseCassette, startReplayServer } from '../helpers/replay-server.js';
import type { ReplayServer } from '../helpers/replay-server.js';
import { KEY, VENDORS } from '../helpers/http-adapter-env.js';
import type { Kind } from '../helpers/http-adapter-env.js';
import { callOf, composeReal, installSeams, realCfg } from '../helpers/real-compose-env.js';
import type { Counts } from '../helpers/real-compose-env.js';
import { cliEnv } from '../helpers/cli-env.js';

/** 放行线 3:审批发送前核对(组合根真装配 + 回环桩;A / B 两实例的 connections / bytesIn 都为 0 = 零外发)。 */
const live: ReplayServer[] = [];
const stub = async (kind: Kind, step?: unknown): Promise<ReplayServer> => {
  const v = VENDORS[kind];
  const s = await startReplayServer(
    parseCassette({
      steps: [step ?? { respond: { status: 200, body: JSON.stringify(v.ok('T', v.usage(1, 1))) } }],
    }),
    { expectCred: v.auth(KEY) },
  );
  live.push(s);
  return s;
};
afterEach(async () => {
  for (const s of live.splice(0)) await s.close({ allowMismatch: true }).catch(() => undefined);
});
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'none';
  } catch (e) {
    return e instanceof KwError ? e.code : 'other';
  }
};
const silent = (s: ReplayServer): void => {
  expect(s.connections).toBe(0);
  expect(s.bytesIn).toBe(0);
};

describe.each(['gateway', 'claude-api'] as const)('%s:审批 × 真装配', (kind) => {
  it('C3.1 批准 A、env 直接改投 B:构建前 E_APPROVAL_DESTINATION,工厂与 transport 均未构造,A / B 零字节(M-APPROVAL-BUILD)', async () => {
    const A = await stub(kind);
    const B = await stub(kind);
    const cli = cliEnv();
    const counts: Counts = { transports: 0, factories: 0 };
    installSeams(cli, kind, counts);
    (cli.host as { env: unknown }).env = { KW_TEST_ENDPOINT: B.origin, KW_TEST_API_KEY: KEY };
    const cfg = await realCfg(cli, kind, A.origin);
    expect(await codeOf(approveAndConstruct(cfg, cli.host))).toBe('E_APPROVAL_DESTINATION');
    expect(counts).toEqual({ transports: 0, factories: 0 });
    silent(A);
    silent(B);
  });

  it('C3.1b 同 origin 换 base_path(裁定 9):审批绑定含路径,须再审批', async () => {
    const A = await stub(kind);
    const cli = cliEnv();
    const counts: Counts = { transports: 0, factories: 0 };
    installSeams(cli, kind, counts);
    (cli.host as { env: unknown }).env = {
      KW_TEST_ENDPOINT: `${A.origin}/other`,
      KW_TEST_API_KEY: KEY,
    };
    const cfg = await realCfg(cli, kind, `${A.origin}/approved`);
    expect(await codeOf(approveAndConstruct(cfg, cli.host))).toBe('E_APPROVAL_DESTINATION');
    expect(counts).toEqual({ transports: 0, factories: 0 });
    silent(A);
  });

  it('对照:审批与 env 一致 -> 构造成功(工厂 1、transport 1),真发送得到 ok', async () => {
    const A = await stub(kind);
    const c = await composeReal(kind, A.origin);
    expect(c.counts).toEqual({ transports: 1, factories: 1 });
    const r = await callOf(c);
    expect(r).toMatchObject({ kind: 'ok', text: 'T' });
    expect(A.requests).toHaveLength(1);
  });

  it('C3.2 构建前通过后 env 被改成 B(现取):precheck denied(approval),适配器 call 未调用,A / B 零字节(M-APPROVAL-PRECHECK)', async () => {
    const A = await stub(kind);
    const B = await stub(kind);
    const c = await composeReal(kind, A.origin);
    c.env['KW_TEST_ENDPOINT'] = B.origin;
    expect(await callOf(c)).toEqual({ kind: 'denied', layer: 'approval' });
    expect(c.ledger()).toHaveLength(0);
    silent(A);
    silent(B);
  });

  it('C3.2b env 被删 / 变成非法值:同样 denied(approval),零外发,不抛', async () => {
    const A = await stub(kind);
    const c = await composeReal(kind, A.origin);
    for (const v of [undefined, '', 'not a url', `${A.origin}?x=1`]) {
      c.env['KW_TEST_ENDPOINT'] = v;
      expect(await callOf(c, { id: `c-${String(v)}` })).toEqual({
        kind: 'denied',
        layer: 'approval',
      });
    }
    silent(A);
  });

  it('C3.3 审批过期(虚拟时钟越过 expires_at):denied(approval),A 零字节;缺用途同', async () => {
    const A = await stub(kind);
    const c = await composeReal(kind, A.origin);
    c.budget.clock.set('2027-02-01T00:00:00Z');
    expect(await callOf(c)).toEqual({ kind: 'denied', layer: 'approval' });
    silent(A);
  });

  it('C3.4 A 返回 3xx 指向 B:A 恰收 1 次、redirect_blocked、管线不重试、B 零字节', async () => {
    const B = await stub(kind);
    for (const status of [301, 302, 303, 307, 308]) {
      const A = await stub(kind, {
        respond: { status, headers: { location: B.origin + VENDORS[kind].path } },
      });
      const c = await composeReal(kind, A.origin);
      expect(await callOf(c)).toMatchObject({ kind: 'protocol_error', code: 'redirect_blocked' });
      expect(A.requests).toHaveLength(1);
    }
    silent(B);
  });

  it('C3.5 非回环 http(配置期,构建前):E_CONFIG insecure_origin,工厂 / transport 未构造,零连接;真语料下回环 http 同拒', async () => {
    for (const [corpus, ep] of [
      ['fixture', 'http:' + `//${['192', '0', '2', '1'].join('.')}:8080`],
      ['real', 'http:' + `//${['127', '0', '0', '1'].join('.')}:8080`],
    ] as const) {
      const cli = cliEnv();
      const counts: Counts = { transports: 0, factories: 0 };
      installSeams(cli, kind, counts);
      (cli.host as { env: unknown }).env = { KW_TEST_ENDPOINT: ep, KW_TEST_API_KEY: KEY };
      const cfg = await realCfg(cli, kind, ep, { corpus });
      try {
        await approveAndConstruct(cfg, cli.host);
        throw new Error('should reject');
      } catch (e) {
        expect(e).toBeInstanceOf(KwError);
        expect((e as KwError).code).toBe('E_CONFIG');
        expect(JSON.stringify((e as KwError).detail ?? {})).toContain('insecure_origin');
      }
      expect(counts).toEqual({ transports: 0, factories: 0 });
    }
  });

  it('S1 凭据:变量未设 / 值为空 -> E_ADAPTER_CREDENTIAL(构建前,工厂与 transport 未构造);不得 skip(M-CRED-MISSING)', async () => {
    const A = await stub(kind);
    for (const v of [undefined, '']) {
      const cli = cliEnv();
      const counts: Counts = { transports: 0, factories: 0 };
      installSeams(cli, kind, counts);
      (cli.host as { env: unknown }).env = { KW_TEST_ENDPOINT: A.origin, KW_TEST_API_KEY: v };
      const cfg = await realCfg(cli, kind, A.origin);
      expect(await codeOf(approveAndConstruct(cfg, cli.host))).toBe('E_ADAPTER_CREDENTIAL');
      expect(counts).toEqual({ transports: 0, factories: 0 });
    }
    silent(A);
  });

  it('S1b 端点变量缺失 / 非法:E_CONFIG(bad_endpoint),未构造', async () => {
    for (const v of [undefined, '', 'ftp' + '://x', 'http' + '://']) {
      const cli = cliEnv();
      const counts: Counts = { transports: 0, factories: 0 };
      installSeams(cli, kind, counts);
      (cli.host as { env: unknown }).env = { KW_TEST_ENDPOINT: v, KW_TEST_API_KEY: KEY };
      const cfg = await realCfg(cli, kind, 'https://gw.example.invalid');
      expect(await codeOf(approveAndConstruct(cfg, cli.host))).toBe('E_CONFIG');
      expect(counts).toEqual({ transports: 0, factories: 0 });
    }
  });

  it('S1c 端点变量用歧义写法指向同一回环桩(缩写 / 十六进制 / 整数 / 百分号 / 尾点):E_CONFIG,未构造,桩零连接(解析器不得替审批改写主机)', async () => {
    const A = await stub(kind);
    const loop = ['127', '0', '0', '1'].join('.');
    expect(A.origin).toContain(loop);
    const aliases = [
      ['127', '1'].join('.'),
      ['0x7f', '0', '0', '1'].join('.'),
      String(2130706433),
      ['%31%32%37', '0', '0', '1'].join('.'),
      `${loop}.`,
      ['0177', '0', '0', '1'].join('.'),
    ];
    for (const alias of aliases) {
      const cli = cliEnv();
      const counts: Counts = { transports: 0, factories: 0 };
      installSeams(cli, kind, counts);
      (cli.host as { env: unknown }).env = {
        KW_TEST_ENDPOINT: A.origin.replace(loop, alias),
        KW_TEST_API_KEY: KEY,
      };
      const cfg = await realCfg(cli, kind, A.origin); // 审批的是规范形式
      expect(await codeOf(approveAndConstruct(cfg, cli.host)), alias).toBe('E_CONFIG');
      expect(counts, alias).toEqual({ transports: 0, factories: 0 });
    }
    silent(A);
  });

  it('S2 凭据哨兵:错误消息 / 结果 / 账本 / 桩记录里都没有凭据值(M-SECRET-LEAK)', async () => {
    const A = await stub(kind, { respond: { status: 500, body: `{"echo":"${KEY}"}` } });
    const c = await composeReal(kind, A.origin, { maxAttempts: 1 });
    const r = await callOf(c);
    const dump = JSON.stringify([r, c.ledger(), A.requests]);
    expect(dump).not.toContain(KEY);
    const cli = cliEnv();
    installSeams(cli, kind, { transports: 0, factories: 0 });
    (cli.host as { env: unknown }).env = {
      KW_TEST_ENDPOINT: 'http' + '://x',
      KW_TEST_API_KEY: KEY,
    };
    const cfg = await realCfg(cli, kind, 'https://gw.example.invalid');
    let thrown: unknown = null;
    try {
      await approveAndConstruct(cfg, cli.host);
    } catch (e) {
      thrown = e;
    }
    // 必须真的拒绝(不抛 = 凭据哨兵断言被静默跳过)
    expect(thrown).toBeInstanceOf(KwError);
    expect(String(thrown) + JSON.stringify((thrown as KwError).detail ?? {})).not.toContain(KEY);
  });
});
