import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli/main.js';
import { cmdEvalFake, evalArgsOf } from '../../src/cli/eval-run.js';
import type { EvalArgs } from '../../src/cli/eval-run.js';
import { identSha256 } from '../../src/budget/answer-row.js';
import { parseFakeScript } from '../../src/adapters/fake.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { finalRefuse } from '../helpers/answer-pipe-env.js';
import { cliEnv, CONFIG, FIXTURE_ROOT, HOME } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';
import {
  BODY_CANARY,
  CONFIG_PATH,
  estimateWorld,
  isWriteOp,
  strictEnv,
} from '../helpers/real-estimate-env.js';
import type { EnvLog } from '../helpers/real-estimate-env.js';
import { settled } from '../helpers/settled.js';
import { CTL } from '../real-corpus/env.js';

/**
 * KW5 S5.3b-3b:`kw eval`。全部离线:内存文件系统、夹具语料、fake / 回放适配器;real 路径只验证「恒不可达」。
 * 报告里 verdict 不通过时退出码 5(报告照写);拒绝类错误按各自退出码。
 */
afterEach(() => vi.restoreAllMocks());

const LOCK = `${FIXTURE_ROOT}/EVAL.lock.json`;
const SHA = `${FIXTURE_ROOT}/EVAL.lock.sha256`;
const QS = `${FIXTURE_ROOT}/questions.json`;
const CTRL = `${FIXTURE_ROOT}/control-script.json`;
const OUT = `${HOME}/.kw/demo-report.json`;
const MAX = '5000000';
const argv = (o: Record<string, string | undefined> = {}): string[] => {
  const base: Record<string, string | undefined> = {
    '--config': CONFIG,
    '--questions': QS,
    '--eval-lock': LOCK,
    '--eval-lock-sha256': SHA,
    '--control-script': CTRL,
    '--out': OUT,
    '--eval-max-tokens': MAX,
    ...o,
  };
  return [
    'eval',
    ...Object.entries(base).flatMap(([k, v]) => (v === undefined ? [] : [k, v])),
    '--json',
  ];
};
const errCode = (e: string): string => /^error: (\S+)/.exec(e)?.[1] ?? 'NONE';
const errText = (e: string): string => e.trim();

/** 建好夹具发布(init + build),再给配置加答题模型、给 fake 脚本加答题应答。 */
async function prepared(
  o: {
    answerModel?: string | null;
    answerSteps?: unknown[];
  } = {},
): Promise<CliEnv> {
  const e = cliEnv();
  const init = await e.run(['init', '--name', 'demo', '--fixture']);
  const b = await e.run(['build', '--config', CONFIG]);
  expect(`${init.code}|${b.code}|${init.err}${b.err}`).toBe('0|0|');
  if (o.answerModel !== null) {
    const y = e.mem.readText(CONFIG);
    expect(y).toContain('\n  fake:\n');
    e.mem.writeFile(
      CONFIG,
      new TextEncoder().encode(
        y.replace(
          '\n  fake:\n',
          `\n  models:\n    answer: ${o.answerModel ?? 'replay-fake-v1'}\n  fake:\n`,
        ),
      ),
    );
  }
  const sp = `${FIXTURE_ROOT}/fake-script.json`;
  const script = JSON.parse(e.mem.readText(sp)) as { responses: unknown[] };
  script.responses.push({
    match: { purpose: 'answer' },
    steps: o.answerSteps ?? [{ ok: { text: finalRefuse } }],
  });
  e.mem.writeFile(sp, new TextEncoder().encode(JSON.stringify(script)));
  return e;
}

describe('旗标校验:读配置 / 读 env / 读文件之前', () => {
  const log: EnvLog = { gets: [], violations: [] };
  const strict = (): ReturnType<typeof strictEnv> => strictEnv({ KW_CONFIG: '/x' }, [], log);
  it('缺任何一个必填旗标 -> E_REFUSED eval_args_missing 并点名旗标 退出码 3,env 零读取 含不回退 KW_CONFIG', async () => {
    for (const flag of [
      '--config',
      '--questions',
      '--eval-lock',
      '--eval-lock-sha256',
      '--control-script',
      '--out',
      '--eval-max-tokens',
    ]) {
      const e = cliEnv({ host: { env: strict() } });
      const r = await e.run(argv({ [flag]: undefined }));
      expect(r.code, flag).toBe(3);
      expect(errCode(r.err), flag).toBe('E_REFUSED');
      expect(r.err, flag).toContain('eval_args_missing');
      expect(r.err, flag).toContain(flag);
    }
    expect(log.violations).toEqual([]);
  });
  it('相对路径 / 带 .. / 带尾斜杠 -> E_CONFIG path_not_canonical', async () => {
    for (const flag of [
      '--questions',
      '--eval-lock',
      '--eval-lock-sha256',
      '--control-script',
      '--out',
    ]) {
      for (const bad of ['rel/x.json', '/a/../b.json', '/a//b.json', '/a/b/', '/a/./b.json']) {
        const e = cliEnv({ host: { env: strict() } });
        const r = await e.run(argv({ [flag]: bad }));
        expect(errCode(r.err), `${flag} ${bad}`).toBe('E_CONFIG');
        expect(r.err, `${flag} ${bad}`).toContain('path_not_canonical');
      }
    }
    expect(log.violations).toEqual([]);
  });
  it('--config 相对路径 -> E_CONFIG path_not_canonical 先于读配置 不回退 KW_CONFIG', async () => {
    const e = cliEnv({ host: { env: strict() } });
    const r = await e.run(argv({ '--config': 'rel/kw.yaml' }));
    expect(errCode(r.err)).toBe('E_CONFIG');
    expect(r.err).toContain('path_not_canonical');
    expect(log.violations).toEqual([]);
  });
  it('--eval-max-tokens 必须是正安全整数:0 / 负 / 小数 / 非数字 / 前导零 / 过大 -> E_CONFIG bad_value', async () => {
    for (const bad of ['0', '-5', '1.5', 'abc', '007', '99999999999999999999', '1e3', ' 5']) {
      const e = cliEnv({ host: { env: strict() } });
      const r = await e.run(argv({ '--eval-max-tokens': bad }));
      expect(errCode(r.err), bad).toBe('E_CONFIG');
      expect(r.err, bad).toContain('bad_value');
    }
    expect(log.violations).toEqual([]);
  });
  it('evalArgsOf 的合法形:按原值返回 不改写路径', () => {
    const a = evalArgsOf(
      {
        cmd: 'eval',
        questions: QS,
        evalLock: LOCK,
        evalLockSha256: SHA,
        controlScript: CTRL,
        out: OUT,
        evalMaxTokens: '12',
      } as never,
      CONFIG,
    );
    expect(a).toEqual({
      questions: QS,
      evalLock: LOCK,
      evalLockSha256: SHA,
      controlScript: CTRL,
      out: OUT,
      evalMaxTokens: 12,
    });
  });
});

describe('只许夹具 加 fake:非 fake 适配器在读任何东西之前被拒', () => {
  it('配置的适配器不是 fake -> E_REFUSED eval_adapter_not_fake;零 env 读取、零 fs 读写、零工厂', async () => {
    const e = await prepared();
    const cfg = await e.cfg();
    const log: EnvLog = { gets: [], violations: [] };
    const fsOps: string[] = [];
    const factories: string[] = [];
    const host = {
      ...e.host,
      env: strictEnv({}, [], log),
      fs: new Proxy(e.host.fs, {
        get(t, k, r) {
          const v = Reflect.get(t, k, r) as unknown;
          if (typeof v !== 'function') return v;
          return (...a: unknown[]) => {
            fsOps.push(String(k));
            return (v as (...x: unknown[]) => unknown).apply(t, a);
          };
        },
      }),
      adapterFactory: () => {
        factories.push('adapterFactory');
        throw new Error('factory called');
      },
    } as typeof e.host;
    const a: EvalArgs = {
      questions: QS,
      evalLock: LOCK,
      evalLockSha256: SHA,
      controlScript: CTRL,
      out: OUT,
      evalMaxTokens: 5_000_000,
    };
    for (const adapter of ['gateway', 'claude-api', 'claude-cli'] as const) {
      const r = await settled(
        cmdEvalFake(host, { ...cfg, model: { ...cfg.model, adapter } }, a, () => undefined),
      );
      expect(r.ok, adapter).toBe(false);
      if (!r.ok) {
        expect(r.code, adapter).toBe('E_REFUSED');
        expect(r.detail, adapter).toEqual({ reason: 'eval_adapter_not_fake' });
      }
    }
    const real = await settled(
      cmdEvalFake(
        host,
        { ...cfg, project: { ...cfg.project, corpus: 'real' } },
        a,
        () => undefined,
      ),
    );
    expect(real.ok).toBe(false);
    expect(fsOps).toEqual([]);
    expect(factories).toEqual([]);
    expect(log.violations).toEqual([]);
  });
});

describe('夹具 加 fake 的端到端', () => {
  it('跑完:两臂各 12 题、账本两臂各 12 行、同模型证明 ok;应答全是拒答 -> 判定不通过,退出码 5,报告照写', async () => {
    const e = await prepared();
    const r = await e.run(argv());
    expect(`${r.code}|${errText(r.err)}`).toBe('5|');
    const f = JSON.parse(r.out) as Record<string, unknown>;
    expect(f['passed']).toBe(false);
    expect(f['identity_proof']).toBe('ok');
    expect(f['identity_source']).toBe('fake');
    expect(f['model_failures']).toBe(0);
    const rep = JSON.parse(e.mem.readText(OUT)) as Record<string, unknown>;
    expect(rep['kw_eval_report']).toBe(1);
    expect(rep['scope']).toBe('single_attempt_not_k3');
    expect(rep['prompt_version']).toBe('kw-answer-prompt:1');
    expect(rep['identity_proof']).toBe('ok');
    expect(rep['ledger_rows']).toEqual({ wiki: 12, control: 12 });
    expect(rep['sample_size']).toBe(12);
    expect(rep['model_failures']).toEqual([]);
    expect(rep['verdict']).toMatchObject({ passed: false, identity_blocked: false });
    // 临时文件已改名,不残留
    const tmpLeft = e.mem.list(`${HOME}/.kw`).filter((n) => n.includes('.tmp-'));
    expect(tmpLeft).toEqual([]);
  });
  it('确定性:同样的输入两次独立运行,报告字节相同', async () => {
    const a = await prepared();
    const b = await prepared();
    await a.run(argv());
    await b.run(argv());
    expect(a.mem.readText(OUT)).toBe(b.mem.readText(OUT));
  });
  it('答题模型调用全部失败 协议错误 403:按错记 12 加 12 次、分母不变、退出码 5;报告记失败原因而不是拒答', async () => {
    const e = await prepared({ answerSteps: [{ protocol_error: { code: 'http_403' } }] });
    const r = await e.run(argv());
    expect(r.code).toBe(5);
    const rep = JSON.parse(e.mem.readText(OUT)) as {
      model_failures: Array<{ arm: string; id: string; why: string }>;
      sample_size: number;
      verdict: { passed: boolean };
    };
    expect(rep.model_failures).toHaveLength(24);
    expect(rep.model_failures.every((x) => x.why === 'protocol_error:http_403')).toBe(true);
    expect(rep.sample_size).toBe(12);
    expect(rep.verdict.passed).toBe(false);
  });
  it('首次可重试失败 随后成功:两笔都结算,同模型证明 ok,报告照写 不被对账误拒', async () => {
    const e = await prepared({
      answerSteps: [{ retryable: { cause: 'server_error' } }, { ok: { text: finalRefuse } }],
    });
    const r = await e.run(argv());
    expect(`${r.code}|${errText(r.err)}`).toBe('5|');
    const rep = JSON.parse(e.mem.readText(OUT)) as Record<string, unknown>;
    expect(rep['identity_proof']).toBe('ok');
    expect(rep['ledger_rows']).toEqual({ wiki: 13, control: 12 });
    expect(rep['model_failures']).toEqual([]);
  });
  it('报告目标已存在 -> E_REFUSED eval_out_exists:评测输入与旧报告都不被覆盖', async () => {
    const e = await prepared();
    // 题集放在允许写报告的位置(不在语料根 / 状态目录里):只有「已存在」这道检查能拦
    const input = `${HOME}/.kw/questions-copy.json`;
    e.mem.writeFile(input, new TextEncoder().encode(e.mem.readText(QS)));
    e.mem.writeFile(OUT, new TextEncoder().encode('old'));
    for (const target of [input, OUT]) {
      const before = e.mem.readText(target);
      const r = await e.run(argv({ '--questions': input, '--out': target }));
      expect(r.code, target).toBe(3);
      expect(r.err, target).toContain('eval_out_exists');
      expect(e.mem.readText(target)).toBe(before);
      // 早拒:评测还没开跑(不是跑完提交时才发现)
      expect(e.mem.exists(`${HOME}/.kw/demo/eval/answer-ledger`), target).toBe(false);
    }
  });
  it('检查之后才出现的报告目标 并发运行:不替换,eval_out_exists,临时文件不残留', async () => {
    const e = await prepared();
    const fs = e.host.fs;
    const racing = new Proxy(fs, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          if (k === 'open' && String(a[0]).startsWith(`${OUT}.tmp-`))
            e.mem.writeFile(OUT, new TextEncoder().encode('other run'));
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
    const err: string[] = [];
    const host = { ...e.host, fs: racing, stdout: () => undefined };
    const code = await runCli(argv(), { ...host, stderr: (t: string) => void err.push(t) });
    expect(code).toBe(3);
    expect(err.join('')).toContain('eval_out_exists');
    expect(e.mem.readText(OUT)).toBe('other run');
    expect(e.mem.list(`${HOME}/.kw`).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });
  it('清理临时文件失败:目标已存在仍报 eval_out_exists;已发布的报告仍按判定退出并标出残留', async () => {
    for (const race of [true, false]) {
      const e = await prepared();
      const out: string[] = [];
      const err: string[] = [];
      const fs = new Proxy(e.host.fs, {
        get(t, k, r) {
          const v = Reflect.get(t, k, r) as unknown;
          if (typeof v !== 'function') return v;
          return (...a: unknown[]) => {
            const tmp = String(a[0]).startsWith(`${OUT}.tmp-`);
            if (tmp && k === 'unlink') return Promise.reject(new Error('injected'));
            if (tmp && k === 'open' && race) e.mem.writeFile(OUT, new TextEncoder().encode('x'));
            return (v as (...x: unknown[]) => unknown).apply(t, a);
          };
        },
      });
      const code = await runCli(argv(), {
        ...e.host,
        fs,
        stdout: (t: string) => void out.push(t),
        stderr: (t: string) => void err.push(t),
      });
      expect(code, `race=${race}`).toBe(race ? 3 : 5);
      if (race) expect(err.join('')).toContain('eval_out_exists');
      else {
        expect(err.join('')).toBe('');
        expect(out.join('')).toContain('"tmp_cleanup":"failed"');
        expect(e.mem.exists(OUT)).toBe(true);
      }
    }
  });
  it('报告记下实际回放脚本的摘要:只换应答脚本 锁不变,摘要随之变', async () => {
    const digest = async (code: string): Promise<{ lock: unknown; script: unknown }> => {
      const e = await prepared({ answerSteps: [{ protocol_error: { code } }] });
      expect((await e.run(argv())).code).toBe(5);
      const rep = JSON.parse(e.mem.readText(OUT)) as Record<string, unknown>;
      const used = parseFakeScript(
        JSON.parse(e.mem.readText(`${FIXTURE_ROOT}/fake-script.json`)) as unknown,
      );
      expect(rep['replay_script_sha256']).toBe(sha256Hex(canonicalJson(used)));
      return { lock: rep['lock_sha256'], script: rep['replay_script_sha256'] };
    };
    const [a, b] = [await digest('http_400'), await digest('http_403')];
    expect(a.lock).toMatch(/^[0-9a-f]{64}$/);
    expect(b.lock).toBe(a.lock);
    expect(b.script).not.toBe(a.script);
  });
  it('答题账本文件名由项目与模型身份决定 与题集锁无关:重新冻结不会换出空账', async () => {
    const e = await prepared();
    expect((await e.run(argv())).code).toBe(5);
    const ident = identSha256({
      adapter: 'fake',
      model: 'replay-fake-v1',
      wire_version: 'fake-replay-1',
      endpoint_origin_sha256: sha256Hex('none:'),
    });
    const quota = sha256Hex(`kw-eval-fixture\ndemo\n${ident}`);
    expect(e.mem.exists(`${HOME}/.kw/demo/eval/answer-ledger/${quota}.jsonl`)).toBe(true);
  });
  it('配置缺答题模型 -> E_CONFIG_HALF;答题模型与锁里的模型不同 -> E_EVAL_ARMS 锁,都不写报告', async () => {
    const none = await prepared({ answerModel: null });
    const r1 = await none.run(argv());
    expect(errCode(r1.err)).toBe('E_CONFIG_HALF');
    const other = await prepared({ answerModel: 'some-other-model' });
    const r2 = await other.run(argv());
    expect(errCode(r2.err)).toBe('E_EVAL_ARMS');
    // 在开跑之前拒:没有建答题账本目录(`eval/` 本身由 build 的偏差报告建;靠跑完后的同模型证明兜底不算)
    expect(r2.err).toContain('"part":"lock"');
    expect(other.mem.exists(`${HOME}/.kw/demo/eval/answer-ledger`)).toBe(false);
    expect(other.mem.exists(OUT)).toBe(false);
    expect(none.mem.exists(OUT)).toBe(false);
  });
  it('输入文件缺失 / 摘要不符 -> 拒,不写报告', async () => {
    const e = await prepared();
    const r1 = await e.run(argv({ '--questions': `${FIXTURE_ROOT}/nope.json` }));
    expect(errCode(r1.err)).toBe('E_REFUSED');
    expect(r1.err).toContain('eval_input_missing');
    e.mem.writeFile(QS, new TextEncoder().encode('{"questions":[]}'));
    const r2 = await e.run(argv());
    expect(r2.code).not.toBe(0);
    expect(e.mem.exists(OUT)).toBe(false);
  });
  it('输出路径落在数据目录 / 发布存储根之内或与之重叠 -> 拒 不覆盖账本 不写报告', async () => {
    for (const bad of [
      `${HOME}/.kw/demo/ledger/usage.jsonl`,
      `${HOME}/.kw/demo/report.json`,
      `${HOME}/.kw/demo`,
    ]) {
      const e = await prepared();
      const r = await e.run(argv({ '--out': bad }));
      expect(r.code, bad).not.toBe(0);
      expect(r.code, bad).not.toBe(5);
      expect(r.err, bad).toContain('E_PATH_OVERLAP');
    }
  });
  it('输出路径落在语料根 / 工具仓库内 -> 拒,不写任何东西', async () => {
    for (const bad of [`${FIXTURE_ROOT}/report.json`, '/repo/report.json']) {
      const e = await prepared();
      const r = await e.run(argv({ '--out': bad }));
      expect(r.code, bad).not.toBe(0);
      expect(r.code, bad).not.toBe(5);
      expect(e.mem.exists(bad), bad).toBe(false);
    }
  });
});

describe('real 语料:同真 build 的完整闸,恒不可达发送', () => {
  it('real 配置跑 eval:哨兵 env 下停在带外摘要的名字枚举;零取值、零工厂、零 fetch、无写类 fs 调用', async () => {
    const w = await estimateWorld();
    const r = await w.run(
      argv({
        '--config': CONFIG_PATH,
        '--questions': `${CTL}/q.json`,
        '--eval-lock': `${CTL}/l.json`,
        '--eval-lock-sha256': `${CTL}/l.sha256`,
        '--control-script': `${CTL}/c.json`,
        '--out': '/out/report.json',
        // §26 第 3 条:真语料必带;缺了在读任何环境变量之前就拒,到不了本用例要看的那一步
        '--release': 'rel-1',
        '--run-id': 'ev-1',
        '--registry-root': '/registry',
      }),
    );
    expect(r.code, r.err).not.toBe(0);
    expect(r.code, r.err).not.toBe(5);
    expect(w.fsLog.filter(isWriteOp)).toEqual([]);
    expect(w.factories).toEqual([]);
    expect(w.fetchCalls()).toBe(0);
    // 闸的第一步枚举变量**名**查未知的带外摘要名(既有行为,S5.2a);哨兵在此抛,之前没有任何取值。
    // 走完全部闸、恰停在 port_not_wired 的用例在 real-build-wiring.test.ts
    expect(w.envLog.violations).toEqual(['ownKeys']);
    expect(w.envLog.gets).toEqual([]);
    expect(r.err).not.toContain('real_eval_unreachable');
    expect(`${r.out}${r.err}`).not.toContain(BODY_CANARY);
  });
});
