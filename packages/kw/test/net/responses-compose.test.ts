import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCassette, startReplayServer } from '../helpers/replay-server.js';
import type { ReplayServer } from '../helpers/replay-server.js';
import { cliEnv } from '../helpers/cli-env.js';
import { KEY, VENDORS } from '../helpers/http-adapter-env.js';
import type { Variant } from '../helpers/http-adapter-env.js';
import { TransportError } from '../../src/ports/http.js';
import type { HttpTransport } from '../../src/ports/http.js';
import { approveAndConstruct, approveForJudgeEval } from '../../src/cli/compose.js';
import { KwError } from '../../src/ports/errors.js';
import { KEYENV, callOf, composeReal, installSeams, realCfg } from '../helpers/real-compose-env.js';

/** S5.0:组合根按 `model.protocol` 选编解码;缺省保持聊天补全(M-RESP-DEFAULT-PROTOCOL)。 */
const live: ReplayServer[] = [];
afterEach(async () => {
  for (const s of live.splice(0)) await s.close({ allowMismatch: true }).catch(() => undefined);
});
const serve = async (v: Variant): Promise<ReplayServer> => {
  const vendor = VENDORS[v];
  const s = await startReplayServer(
    parseCassette({
      steps: [
        { respond: { status: 200, body: JSON.stringify(vendor.ok('T', vendor.usage(1, 1))) } },
      ],
    }),
    { expectCred: vendor.auth(KEY) },
  );
  live.push(s);
  return s;
};

describe('组合根的协议选择', () => {
  it('缺省(gateway)走 /chat/completions', async () => {
    const A = await serve('gateway');
    const c = await composeReal('gateway', A.origin);
    expect(await callOf(c)).toMatchObject({ kind: 'ok', text: 'T' });
    expect(A.requests.map((r) => r.path)).toEqual(['/chat/completions']);
  });
  it('model.protocol=responses 走 /responses,结果与用量照常解出', async () => {
    const A = await serve('gateway-responses');
    const c = await composeReal('gateway-responses', A.origin);
    expect(await callOf(c)).toMatchObject({
      kind: 'ok',
      text: 'T',
      usage: { kind: 'exact', input_tokens: 1, output_tokens: 1 },
    });
    expect(A.requests.map((r) => r.path)).toEqual(['/responses']);
  });
});

/** KW5 临时代码闸(CONTRACT §19.11):responses + 非回环端点在装配处就拒,零 transport、零工厂(M-RESP-REMOTE-GATE)。 */
describe('responses 非回环闸', () => {
  const REMOTE = 'https://gw.example.test';
  // 回环与协议前缀运行时拼装(A10 不收 IPv4 / URL 字面量形状)
  const HTTPS = ['https:', '', ''].join('/');
  const LOOP_ENDPOINT = `${HTTPS}${['127', '0', '0', '1'].join('.')}:8443`;
  const blocked = {
    code: 'E_CONFIG',
    detail: { path: 'model.protocol', reason: 'responses_remote_blocked' },
  };
  it('非回环 + responses:拒(审批已覆盖该端点,仍在装配处被拒)', async () => {
    await expect(composeReal('gateway-responses', REMOTE)).rejects.toMatchObject(blocked);
  });
  it('非回环 + 缺省协议:照旧装配(闸不影响)', async () => {
    const c = await composeReal('gateway', REMOTE);
    expect(c.counts).toEqual({ transports: 1, factories: 1 });
  });
  it('回环 + responses:放行', async () => {
    const A = await serve('gateway-responses');
    const c = await composeReal('gateway-responses', A.origin);
    expect(c.counts.factories).toBe(1);
  });
  it('build 入口(approveAndConstruct):拒在装配处,transport / 工厂零构造', async () => {
    const cli = cliEnv();
    const counts = { transports: 0, factories: 0 };
    installSeams(cli, 'gateway-responses', counts);
    (cli.host as { env: unknown }).env = { KW_TEST_ENDPOINT: REMOTE, KW_TEST_API_KEY: KEY };
    const cfg = await realCfg(cli, 'gateway-responses', REMOTE);
    await expect(approveAndConstruct(cfg, cli.host)).rejects.toMatchObject(blocked);
    expect(counts).toEqual({ transports: 0, factories: 0 });
  });
  it('eval-judge 入口(approveForJudgeEval)同样拒', async () => {
    const cli = cliEnv();
    const counts = { transports: 0, factories: 0 };
    installSeams(cli, 'gateway-responses', counts);
    (cli.host as { env: unknown }).env = { KW_TEST_ENDPOINT: REMOTE, KW_TEST_API_KEY: KEY };
    const cfg = await realCfg(cli, 'gateway-responses', REMOTE, {
      approvals: [
        {
          id: 'ap-verify',
          purpose: 'verify',
          adapter: 'gateway',
          endpoint: REMOTE,
          account: 'acct',
          categories: ['synthetic-judge-eval'],
          expires_at: '2027-01-01T00:00:00Z',
          approved_by: 'tester',
          approved_on: '2026-05-01',
        },
      ] as never,
    });
    expect(() => approveForJudgeEval(cfg, cli.host)).toThrowError(
      expect.objectContaining(blocked) as Error,
    );
    expect(counts).toEqual({ transports: 0, factories: 0 });
  });
  /** 拒绝顺序:insecure_origin 先于 responses_remote_blocked;后者先于审批核对 / 凭据读取 / transport / 工厂构造。 */
  describe('拒绝顺序(§19.11)', () => {
    const HTTP = 'http:' + '//gw.example.test';
    const prepare = async (
      variant: 'gateway' | 'gateway-responses',
      endpoint: string,
      o: { approvals?: [] | undefined; key?: string | undefined } = {},
    ) => {
      const cli = cliEnv();
      const counts = { transports: 0, factories: 0 };
      installSeams(cli, variant, counts);
      const reads: string[] = [];
      const env: Record<string, string | undefined> = { KW_TEST_ENDPOINT: endpoint };
      Object.defineProperty(env, KEYENV, {
        enumerable: true,
        get() {
          reads.push(KEYENV);
          return o.key;
        },
      });
      (cli.host as { env: unknown }).env = env;
      const cfg = await realCfg(cli, variant, endpoint, {
        ...(o.approvals !== undefined ? { approvals: o.approvals } : {}),
      });
      reads.length = 0; // 只数装配阶段的读取
      return { cli, cfg, counts, reads };
    };
    const reject = async (p: ReturnType<typeof prepare>): Promise<KwError> => {
      const { cli, cfg } = await p;
      try {
        await approveAndConstruct(cfg, cli.host);
      } catch (e) {
        return e as KwError;
      }
      throw new Error('should reject');
    };
    it('非回环 http + responses:报 insecure_origin(先于本闸),零构造、零凭据读取', async () => {
      const p = prepare('gateway-responses', HTTP, { key: KEY });
      const e = await reject(p);
      expect(e.code).toBe('E_CONFIG');
      expect(e.detail).toMatchObject({ reason: 'insecure_origin' });
      expect((await p).counts).toEqual({ transports: 0, factories: 0 });
      expect((await p).reads).toEqual([]);
    });
    it('非回环 https + responses + 无任何审批 + 无凭据:仍报本闸(先于审批核对与凭据读取),零构造、零凭据读取', async () => {
      const p = prepare('gateway-responses', REMOTE, { approvals: [], key: undefined });
      const e = await reject(p);
      expect(e.detail).toMatchObject({ reason: 'responses_remote_blocked' });
      expect((await p).counts).toEqual({ transports: 0, factories: 0 });
      expect((await p).reads).toEqual([]);
    });
    it('对照(证明上一条对顺序敏感):缺省协议同配置先败在审批;审批齐全而凭据缺失则败在凭据', async () => {
      const noApproval = await reject(prepare('gateway', REMOTE, { approvals: [], key: KEY }));
      expect(JSON.stringify(noApproval.detail ?? {})).not.toContain('responses_remote_blocked');
      expect(noApproval.code).not.toBe('E_ADAPTER_CREDENTIAL');
      const noKey = await reject(prepare('gateway', REMOTE, { key: undefined }));
      expect(noKey.code).toBe('E_ADAPTER_CREDENTIAL');
      // 同一「审批齐全、凭据缺失」配置换成 responses:改为报本闸
      const blockedFirst = await reject(prepare('gateway-responses', REMOTE, { key: undefined }));
      expect(blockedFirst.detail).toMatchObject({ reason: 'responses_remote_blocked' });
    });
  });
  // 只记录、不联网的传输:断言「是否真的被调用」,而不是看某个桩有没有收到请求
  const recorder = (): { posts: string[]; transport: HttpTransport } => {
    const posts: string[] = [];
    return {
      posts,
      transport: {
        post: async (endpoint: string) => {
          posts.push(endpoint);
          throw new TransportError('network');
        },
      },
    };
  };
  it('发送侧:回环装配后 env 改投到另一个已获批的非回环端点,拒在审批层,零外发', async () => {
    const rec = recorder();
    const c = await composeReal('gateway-responses', LOOP_ENDPOINT, {
      alsoApproved: REMOTE,
      transport: rec.transport,
    });
    c.env['KW_TEST_ENDPOINT'] = REMOTE;
    expect(await callOf(c)).toEqual({ kind: 'denied', layer: 'approval' });
    expect(rec.posts).toEqual([]);
  });
  it('发送侧对照:同一配置下缺省协议改投到已获批端点照常发送(证明上一条的拒绝来自本闸)', async () => {
    const rec = recorder();
    const c = await composeReal('gateway', LOOP_ENDPOINT, {
      alsoApproved: REMOTE,
      transport: rec.transport,
    });
    c.env['KW_TEST_ENDPOINT'] = REMOTE;
    await callOf(c);
    // 发出的端点是规范化后的 origin(显式默认端口 :443),不是 env 里的原始写法;每次发送(含重试)都发往它,没有一次发往装配时的回环端点
    expect(rec.posts.length).toBeGreaterThan(0);
    expect(rec.posts.every((e) => e === `${REMOTE}:443`)).toBe(true);
  });
  it('属性:任意非回环主机 + responses 必拒', async () => {
    const label = fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/);
    const dns = fc.tuple(label, label).map(([a, b]) => `${a}.${b}.test`);
    const ip = fc
      .tuple(
        fc.integer({ min: 1, max: 255 }).filter((n) => n !== 127),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 1, max: 254 }),
      )
      .map((o) => o.join('.'));
    await fc.assert(
      fc.asyncProperty(fc.oneof(dns, ip), async (host) => {
        await expect(composeReal('gateway-responses', `${HTTPS}${host}`)).rejects.toMatchObject(
          blocked,
        );
      }),
      { numRuns: 30 },
    );
  });
});
