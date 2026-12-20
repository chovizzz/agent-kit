import { describe, expect, it } from 'vitest';
import { registerAttemptStart } from '../../src/registry/attempt.js';
import type { AttemptStarted } from '../../src/registry/attempt.js';
import { mkdirs } from '../../src/fs/util.js';
import { depsOf, startInput, world } from '../registry/env.js';
import {
  approveAndConstruct,
  approveForJudgeEval,
  wireModel,
  sourceReaderOf,
  wirePipeline,
} from '../../src/cli/compose.js';
import { cliEnv } from '../helpers/cli-env.js';
import { KEY } from '../helpers/http-adapter-env.js';
import { installSeams, realCfg } from '../helpers/real-compose-env.js';

/**
 * KW5 W4(CONTRACT §19.26-w4):旧 eval-judge 路径封口——`egress: 'loopback_replay'` 的装配对非回环端点在装配处拒,
 * 其后各步(审批 / 凭据 / transport / 工厂)零执行。回环端点的既有行为由 test/net/eval-judge.test.ts 钉住。
 */
const REMOTE = 'https://gw.example.invalid';
const approvalsFor = (endpoint: string) =>
  [
    {
      id: 'ap-verify',
      purpose: 'verify',
      adapter: 'gateway',
      endpoint,
      account: 'acct',
      categories: ['synthetic-judge-eval'],
      expires_at: '2027-01-01T00:00:00Z',
      approved_by: 'tester',
      approved_on: '2026-05-01',
    },
  ] as never;

describe('approveForJudgeEval:非回环端点拒(M-WIRE-REMOTE-NEEDS-GATE)', () => {
  it('非回环 https + 缺省协议 + 审批已覆盖:仍拒 remote_requires_gate;transport / 工厂零构造;不读凭据变量', async () => {
    const cli = cliEnv();
    const counts = { transports: 0, factories: 0 };
    installSeams(cli, 'gateway', counts);
    const reads: string[] = [];
    const base: Record<string, string | undefined> = {
      KW_TEST_ENDPOINT: REMOTE,
      KW_TEST_API_KEY: KEY,
    };
    (cli.host as { env: unknown }).env = new Proxy(base, {
      get(t, k) {
        reads.push(String(k));
        return t[k as string];
      },
    });
    const cfg = await realCfg(cli, 'gateway', REMOTE, { approvals: approvalsFor(REMOTE) });
    expect(() => approveForJudgeEval(cfg, cli.host)).toThrowError(
      expect.objectContaining({
        code: 'E_CONFIG',
        detail: { path: 'model.endpoint_env', reason: 'remote_requires_gate' },
      }) as Error,
    );
    expect(counts).toEqual({ transports: 0, factories: 0 });
    expect(reads).not.toContain('KW_TEST_API_KEY');
  });
  it('responses + 非回环仍先报 responses_remote_blocked(既有原因不变,封口在其后)', async () => {
    const cli = cliEnv();
    const counts = { transports: 0, factories: 0 };
    installSeams(cli, 'gateway-responses', counts);
    (cli.host as { env: unknown }).env = { KW_TEST_ENDPOINT: REMOTE, KW_TEST_API_KEY: KEY };
    const cfg = await realCfg(cli, 'gateway-responses', REMOTE, {
      approvals: approvalsFor(REMOTE),
    });
    expect(() => approveForJudgeEval(cfg, cli.host)).toThrowError(
      expect.objectContaining({
        detail: { path: 'model.protocol', reason: 'responses_remote_blocked' },
      }) as Error,
    );
    expect(counts).toEqual({ transports: 0, factories: 0 });
  });
});

describe('wirePipeline:真装配漏传 attempt -> 拒绝装配(M-WIRE-ATTEMPT-REAL-REQUIRED)', () => {
  it('real 对象缺 attempt 键(绕过类型)-> E_CONFIG_HALF;显式 null 才是表态', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const cfg = await e.cfg();
    const approved = await approveAndConstruct(cfg, e.host);
    const real = {
      source: sourceReaderOf(e.host, false),
      outbound: { scan: () => [] },
      provenance: null,
    };
    expect(() => wirePipeline(cfg, e.host, approved, 'b-1', real as never)).toThrowError(
      expect.objectContaining({ code: 'E_CONFIG_HALF' }) as Error,
    );
    expect(() =>
      wirePipeline(cfg, e.host, approved, 'b-1', { ...real, attempt: null }),
    ).not.toThrow();
  });
});

describe('wireModel:真装配给了 real 绑定 -> 守卫真的接入管线(M-WIRE-ATTEMPT-GUARD-WIRED)', () => {
  const RUN = 'run-wire';
  const req = {
    purpose: 'extract',
    system: '',
    user: 'hello',
    max_output_tokens: 100,
    call_id: 'call-wire',
  } as never;
  const settle = <T>(p: Promise<T>): Promise<{ ok: T } | { threw: true }> =>
    p.then(
      (v) => ({ ok: v }),
      () => ({ threw: true as const }),
    );
  const modelOf = async (attempt: unknown, runId: string) => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const cfg = await e.cfg();
    await mkdirs(e.host.fs, `${cfg.paths.data_dir}/ledger`);
    const approved = await approveAndConstruct(cfg, e.host);
    const { model } = wireModel(
      cfg,
      e.host,
      approved,
      'b-1',
      undefined,
      undefined,
      undefined,
      undefined,
      {
        attempt: attempt as AttemptStarted,
        run_id: runId,
      },
    );
    return { model, categories: [...approved.categories] };
  };
  it('伪造能力 / 跨 run 的真能力 -> denied{attempt};真能力 + 同 run 不被 attempt 层拒', async () => {
    const cap = await registerAttemptStart(depsOf(world()), startInput(RUN));
    const forged = { run_id: RUN, kind: cap.kind, start_sha256: cap.start_sha256 };
    const denied = { ok: { kind: 'denied', layer: 'attempt' } };
    for (const [name, attempt, runId] of [
      ['forged', forged, RUN],
      ['cross-run', cap, 'run-other'],
    ] as const) {
      const m = await modelOf(attempt, runId);
      expect(
        await settle(m.model.call(req, { buildId: 'b-1', categories: m.categories })),
        name,
      ).toEqual(denied);
    }
    const ok = await modelOf(cap, RUN);
    const r = await settle(ok.model.call(req, { buildId: 'b-1', categories: ok.categories }));
    expect(r).not.toEqual(denied);
    expect(r).toHaveProperty('ok');
  });
});
