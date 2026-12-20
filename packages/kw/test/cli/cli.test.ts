import { describe, expect, it } from 'vitest';
import { FakeModelAdapter } from '../../src/adapters/fake.js';
import {
  approveAndConstruct,
  builtinFixtureApprovals,
  guardOf,
  sourceReaderOf,
  wirePipeline,
} from '../../src/cli/compose.js';
import { mkdirs } from '../../src/fs/util.js';
import { JUDGE_SYSTEM } from '../../src/model/judge.js';
import { runBuild } from '../../src/pipeline/pipeline.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { FaultFs } from '../helpers/fault-fs.js';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import type { FactRecord } from '../../src/render/types.js';
import { cliEnv, CONFIG, FIXTURE_ROOT, REPO } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';
import { FAKE_AWS_KEY, FAKE_GH_TOKEN } from '../helpers/world.js';

async function init(e: CliEnv): Promise<void> {
  const r = await e.run(['init', '--name', 'demo', '--fixture']);
  expect(`${r.code}|${r.err}`).toBe('0|');
}
async function build(
  e: CliEnv,
  ...extra: string[]
): Promise<{ code: number; out: string; err: string }> {
  return e.run(['build', '--config', CONFIG, ...extra]);
}
/** init + 一次成功构建。 */
async function baseline(e = cliEnv()): Promise<CliEnv> {
  await init(e);
  const b = await build(e);
  expect(`${b.code}|${b.err}`).toBe('0|');
  return e;
}
const editYaml = (e: CliEnv, f: (y: string) => string): void =>
  e.mem.overwrite(CONFIG, f(e.mem.readText(CONFIG)));
const editFile = (e: CliEnv, rel: string, f: (t: string) => string): void =>
  e.mem.overwrite(`${FIXTURE_ROOT}/${rel}`, f(e.mem.readText(`${FIXTURE_ROOT}/${rel}`)));
const store = async (e: CliEnv): Promise<string> => (await e.cfg()).storage.local.root;
const dataDir = async (e: CliEnv): Promise<string> => (await e.cfg()).paths.data_dir;
const currentOf = async (e: CliEnv): Promise<string | null> => {
  const p = `${await store(e)}/current`;
  return e.mem.exists(p) ? e.mem.readText(p) : null;
};
const releaseIdOf = async (e: CliEnv): Promise<string> =>
  (JSON.parse((await currentOf(e)) as string) as { release_id: string }).release_id;
/** 目录下全部文件的 路径 -> 字节(十六进制),用于「旧版本目录字节不变」。 */
function treeBytes(e: CliEnv, dir: string): string[] {
  return e.mem
    .walk(dir)
    .filter((p) => !p.endsWith('/'))
    .map((p) => `${p}=${Buffer.from(e.mem.readBytes(`${dir}/${p}`)).toString('hex')}`);
}
const relaxFailure = (y: string): string =>
  y.replace('model:\n', 'model:\n  failure:\n    max_rate: 1\n    policy_stop_streak: 99\n');
const factsOf = async (e: CliEnv): Promise<Record<string, FactRecord>> => {
  const h = await (await e.reader()).open();
  return (
    JSON.parse((await h.readPage('facts.json')).text) as { facts: Record<string, FactRecord> }
  ).facts;
};
const rowsOf = (
  facts: Record<string, FactRecord>,
  key: string,
  attr: string,
): FactRecord | undefined =>
  Object.values(facts).find((f) => f.entity.key === key && f.attribute === attr);

class BoomAdapter extends FakeModelAdapter {
  override async call(): Promise<never> {
    await Promise.resolve();
    throw new Error('boom');
  }
}

describe('init -> build -> status(§12)', () => {
  it('三步退出码 0/0/0;status 在构建前为 9', async () => {
    const e = cliEnv();
    await init(e);
    expect((await e.run(['status', '--config', CONFIG])).code).toBe(9);
    expect((await build(e)).code).toBe(0);
    const st = await e.run(['status', '--config', CONFIG, '--json']);
    expect(st.code).toBe(0);
    expect(JSON.parse(st.out)).toMatchObject({ config: 'valid' });
    expect(typeof (JSON.parse(st.out) as { generation: unknown }).generation).toBe('number');
  });

  it('--rebuild:复用已封存快照,新修订;旧修订目录逐字节不变;current 指向新修订', async () => {
    const e = await baseline();
    const oldId = await releaseIdOf(e);
    const S = await store(e);
    const before = treeBytes(e, `${S}/releases/${oldId}`);
    const st = JSON.parse((await e.run(['status', '--config', CONFIG, '--json'])).out) as {
      snapshot_id: string;
    };
    const r = await build(e, '--rebuild', st.snapshot_id, '--json');
    expect(`${r.code}|${r.err}`).toBe('0|');
    const out = JSON.parse(r.out) as { release_id: string; parse_params_drift: number };
    expect(out.release_id).not.toBe(oldId);
    expect(out.release_id.startsWith(st.snapshot_id)).toBe(true);
    expect(await releaseIdOf(e)).toBe(out.release_id);
    expect(treeBytes(e, `${S}/releases/${oldId}`)).toEqual(before);
    expect(out.parse_params_drift).toBe(0);
    // 重建的估算只能取自选定快照;当前源的估算与历史快照的实绩不是同一输入,不出偏差报告
    expect(out).not.toHaveProperty('deviation_report');
  });
});

describe('预算调小(§12.2 退出码 4)', () => {
  it('call/build 上限调小:构建停机退 4,current 字节不变', async () => {
    const e = await baseline();
    const cur = await currentOf(e);
    editYaml(e, (y) =>
      y
        .replace(/call_max_tokens: \d+/, 'call_max_tokens: 2048')
        .replace(/build_max_tokens: \d+/, 'build_max_tokens: 2048'),
    );
    const r = await build(e);
    expect(`${r.code}|${r.err.split(' ')[1] ?? ''}`).toBe('4|E_BUDGET_VETO');
    expect(await currentOf(e)).toBe(cur);
  });
});

describe('§12 每个退出码一条触发;非 0 退出 current 字节不变(E_COMMIT_UNKNOWN 例外)', () => {
  type Case = {
    name: string;
    code: number;
    err?: string;
    argv?: string[];
    setup: (e: CliEnv) => Promise<void> | void;
  };
  const buildCases: Case[] = [
    {
      name: 'build 1:未预期内部错误(适配器抛非 KwError)',
      code: 1,
      setup: (e) => {
        e.host.adapterFactory = (a) =>
          new BoomAdapter({
            script: a.script,
            verifier: a.verifier,
            vouchers: a.vouchers,
            onBypass: a.onBypass,
          });
      },
    },
    {
      name: 'build 2:配置无效(未知顶层键)',
      code: 2,
      err: 'E_CONFIG',
      setup: (e) => editYaml(e, (y) => `${y}\nunknown_top_level: 1\n`),
    },
    {
      name: 'build 3:夹具条件不满足(源根缺 .kw-fixture)',
      code: 3,
      err: 'E_FIXTURE_CONDITION',
      setup: (e) => e.mem.removeTree(`${FIXTURE_ROOT}/.kw-fixture`),
    },
    {
      name: 'build 4:预算(单次/构建上限调小)',
      code: 4,
      err: 'E_BUDGET_VETO',
      setup: (e) =>
        editYaml(e, (y) =>
          y
            .replace(/call_max_tokens: \d+/, 'call_max_tokens: 2048')
            .replace(/build_max_tokens: \d+/, 'build_max_tokens: 2048'),
        ),
    },
    {
      name: 'build 5:构建不完整(抽取全部失败超阈)',
      code: 5,
      err: 'E_BUILD_INCOMPLETE',
      setup: (e) =>
        e.mem.overwrite(
          `${FIXTURE_ROOT}/fake-script.json`,
          '{"responses":[{"match":{},"steps":[{"protocol_error":{"code":"bad"}}]}]}',
        ),
    },
    {
      name: 'build 6:完整性(--rebuild 的封存快照缺一个冻结文件)',
      code: 6,
      err: 'E_SNAPSHOT_MISSING_FILE',
      setup: async (e) => {
        const st = JSON.parse((await e.run(['status', '--config', CONFIG, '--json'])).out) as {
          snapshot_id: string;
        };
        e.mem.removeTree(`${await dataDir(e)}/staged/${st.snapshot_id}/files/docs/alpha.md`);
        cur.argv = ['--rebuild', st.snapshot_id];
      },
    },
    {
      name: 'build 7:发布(current 被写坏 -> E_STORE_CORRUPT,不当首次创建)',
      code: 7,
      err: 'E_STORE_CORRUPT',
      setup: async (e) => e.mem.overwrite(`${await store(e)}/current`, 'garbage'),
    },
    {
      name: 'build 8:另一个构建持有 build.lock',
      code: 8,
      err: 'E_BUILD_LOCKED',
      setup: async (e) =>
        e.mem.writeFile(
          `${await dataDir(e)}/state/build.lock`,
          JSON.stringify({ pid: 999, host: 'h', nonce: 'zz', ts: '2026-06-01T08:00:00.000Z' }),
          0o600,
        ),
    },
  ];
  const cur: { argv: string[] } = { argv: [] };

  for (const c of buildCases) {
    it(c.name, async () => {
      cur.argv = [];
      const e = await baseline();
      const cp = `${await store(e)}/current`;
      const raw = (): string | null => (e.mem.exists(cp) ? e.mem.readText(cp) : null);
      await c.setup(e);
      const before = raw(); // 「现场」在 setup 之后取:build 7 的 setup 本身改写了 current
      const r = await build(e, ...cur.argv);
      expect(r.code).toBe(c.code);
      expect(r.err.split(' ')[1] ?? '').toBe(c.err ?? 'E_INTERNAL');
      expect(raw()).toBe(before);
    });
  }

  it('build 7(例外):E_COMMIT_UNKNOWN —— 线性化点之后目录 fsync 失败;current 可能已是新版,以 status / inspect 为准', async () => {
    const e = await baseline();
    const S = await store(e);
    const oldId = await releaseIdOf(e);
    const ff = new FaultFs(e.mem);
    ff.failWhen((op, path) => {
      if (op !== 'fsyncDir' || path !== S) return false;
      const t = e.mem.exists(`${S}/current`) ? e.mem.readText(`${S}/current`) : '';
      return t !== '' && (JSON.parse(t) as { release_id: string }).release_id !== oldId;
    });
    e.host.fs = ff;
    const r = await build(e);
    expect(`${r.code}|${r.err.split(' ')[1] ?? ''}`).toBe('7|E_COMMIT_UNKNOWN');
    const newId = await releaseIdOf(e);
    expect(newId).not.toBe(oldId);
    e.host.fs = e.mem;
    const st = JSON.parse((await e.run(['status', '--config', CONFIG, '--json'])).out) as {
      release_id: string;
    };
    expect(st.release_id).toBe(newId);
  });

  it('init 2:名字非法;init 3:目标在工具仓库树内', async () => {
    const e = cliEnv();
    const a = await e.run(['init', '--name', 'Bad Name!', '--fixture']);
    expect(`${a.code}|${a.err.split(' ')[1]}`).toBe('2|E_INIT_NAME');
    const b = await e.run(['init', '--name', 'demo', '--fixture', '--out', `${REPO}/kw.yaml`]);
    expect(`${b.code}|${b.err.split(' ')[1]}`).toBe('3|E_PATH_IN_TOOL_REPO');
    expect(e.mem.exists(`${REPO}/kw.yaml`)).toBe(false);
  });

  it('status 0 / 2 / 7 / 9', async () => {
    const e = cliEnv();
    await init(e);
    expect((await e.run(['status', '--config', CONFIG])).code).toBe(9);
    expect((await build(e)).code).toBe(0);
    expect((await e.run(['status', '--config', CONFIG])).code).toBe(0);
    e.mem.overwrite(`${await store(e)}/current`, 'garbage');
    const bad = await e.run(['status', '--config', CONFIG, '--json']);
    expect(bad.code).toBe(7);
    expect(JSON.parse(bad.out)).toMatchObject({ store: 'corrupt' });
    editYaml(e, (y) => `${y}\nunknown_top_level: 1\n`);
    expect((await e.run(['status', '--config', CONFIG])).code).toBe(2);
  });

  it('eval / export 命令本块退出 3(E_REFUSED)', async () => {
    const e = await baseline();
    for (const cmd of ['eval', 'export']) {
      const r = await e.run([cmd, '--config', CONFIG]);
      expect(`${r.code}|${r.err.split(' ')[1]}`).toBe('3|E_REFUSED');
    }
  });
});

describe('--estimate 与 status 零写(§7.7 / §12.3)', () => {
  it('status 与 --estimate 不产生任何变更类文件操作,且整棵树字节不变', async () => {
    const e = await baseline();
    editYaml(e, (y) => y); // 配置字节固定
    const snapshot = (): string =>
      e.mem.walk('/').join('\n') + '\n' + treeBytes(e, '/home').join('\n');
    const before = snapshot();
    const ff = new FaultFs(e.mem);
    e.host.fs = ff;
    const st = await e.run(['status', '--config', CONFIG]);
    expect(st.code).toBe(0);
    const est = await build(e, '--estimate', '--json');
    expect(`${est.code}|${est.err}`).toBe('0|');
    expect(JSON.parse(est.out)).toMatchObject({
      over: { call: false, build: false, daily: false },
    });
    expect(ff.count).toBe(0);
    expect(ff.trace).toEqual([]);
    expect(snapshot()).toBe(before);
  });

  it('--estimate:任一上限超限退 4(调小单次上限)', async () => {
    const e = await baseline();
    editYaml(e, (y) =>
      y
        .replace(/call_max_tokens: \d+/, 'call_max_tokens: 2048')
        .replace(/build_max_tokens: \d+/, 'build_max_tokens: 2048'),
    );
    const est = await build(e, '--estimate', '--json');
    expect(est.code).toBe(4);
    expect(JSON.parse(est.out)).toMatchObject({ over: { call: true } });
  });
});

describe('T7.11a 构建前审批核对:适配器未被构造(M-APPROVAL-BUILD)', () => {
  const approval = (
    o: Record<string, unknown> = {},
  ): ValidatedConfig['egress']['approvals'][number] =>
    ({
      id: 'a1',
      purpose: 'extract',
      adapter: 'fake',
      endpoint: 'none:',
      account: 'fixture',
      categories: ['docs'],
      expires_at: '2027-01-01T00:00:00Z',
      approved_by: 'tester',
      approved_on: '2026-05-01',
      ...o,
    }) as never;
  const withApprovals = async (
    e: CliEnv,
    approvals: ValidatedConfig['egress']['approvals'],
    corpus: 'fixture' | 'real' = 'real',
  ): Promise<ValidatedConfig> => {
    const cfg = await e.cfg();
    return {
      ...cfg,
      project: { ...cfg.project, corpus },
      egress: { ...cfg.egress, approvals },
    };
  };
  const counting = (e: CliEnv): { n: number } => {
    const c = { n: 0 };
    e.host.adapterFactory = (a) => {
      c.n++;
      return new FakeModelAdapter({
        script: a.script,
        verifier: a.verifier,
        vouchers: a.vouchers,
        onBypass: a.onBypass,
      });
    };
    return c;
  };
  const codeOfAsync = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return 'none';
    } catch (err) {
      return (err as { code?: string }).code ?? 'other';
    }
  };

  it('对照:夹具 + fake 的内置审批通过,工厂恰被调用一次', async () => {
    const e = cliEnv();
    await init(e);
    const c = counting(e);
    await approveAndConstruct(await e.cfg(), e.host);
    expect(c.n).toBe(1);
  });

  it('无审批记录(真语料):E_APPROVAL_MISSING,工厂 0 次', async () => {
    const e = cliEnv();
    await init(e);
    const c = counting(e);
    expect(await codeOfAsync(approveAndConstruct(await withApprovals(e, []), e.host))).toBe(
      'E_APPROVAL_MISSING',
    );
    expect(c.n).toBe(0);
  });

  it.each([
    ['批准 A 后配置改投 B(账户不符)', { account: 'other' }],
    ['端点不符', { endpoint: 'https://b.example:443' }],
    ['审批已过期', { expires_at: '2026-01-01T00:00:00Z' }],
    ['缺用途(只批 extract)', {}],
  ])('%s:E_APPROVAL_DESTINATION,工厂 0 次', async (_n, over) => {
    const e = cliEnv();
    await init(e);
    const c = counting(e);
    const cfg = await withApprovals(e, [approval(over)]);
    expect(await codeOfAsync(approveAndConstruct(cfg, e.host))).toBe('E_APPROVAL_DESTINATION');
    expect(c.n).toBe(0);
  });

  it('内置审批的两个条件各有负例:非夹具语料 / 非 fake 适配器 -> 无内置审批', async () => {
    const e = cliEnv();
    await init(e);
    const cfg = await e.cfg();
    const now = e.host.clock.now();
    expect(builtinFixtureApprovals(cfg, now)).toHaveLength(3);
    expect(
      builtinFixtureApprovals({ ...cfg, project: { ...cfg.project, corpus: 'real' } }, now),
    ).toEqual([]);
    expect(
      builtinFixtureApprovals({ ...cfg, model: { ...cfg.model, adapter: 'gateway' } }, now),
    ).toEqual([]);
    const c = counting(e);
    expect(
      await codeOfAsync(
        approveAndConstruct(
          { ...cfg, model: { ...cfg.model, adapter: 'gateway' } } as never,
          e.host,
        ),
      ),
    ).toBe('E_CONFIG_HALF'); // KW2 S2.3:gateway 已可运行,fake 配置缺 endpoint_env / account 等 = 一半配置;内置审批仍不对非 fake 生效,fake 工厂未被调用
    expect(c.n).toBe(0);
  });
});

describe('T2.5 端到端:封存中途失败(首 / 中 / 末)-> 留 *.partial,拒绝复用,退出 6,current 不变', () => {
  for (const [which, k] of [
    ['首', 1],
    ['中', 5],
    ['末', 9],
  ] as const) {
    it(`第 ${k} 个冻结文件写入时失败(${which})`, async () => {
      const e = await baseline();
      const before = await currentOf(e);
      const staged = `${await dataDir(e)}/staged`;
      const known = new Set(e.mem.list(staged));
      const rec = new RecordingFs(e.mem);
      let n = 0;
      rec.setHook((ev) => {
        if (ev.phase === 'before' && ev.op === 'write' && ev.path.includes('.partial/files/')) {
          n++;
          if (n === k) return Promise.reject(new Error('injected sync interruption'));
        }
        return Promise.resolve();
      });
      e.host.fs = rec;
      const r = await build(e);
      expect(r.code).toBe(1);
      expect(await currentOf(e)).toBe(before);
      const fresh = e.mem.list(staged).filter((x) => !known.has(x));
      expect(fresh).toHaveLength(1);
      const partial = fresh[0] as string;
      expect(partial.endsWith('.partial')).toBe(true);
      const id = partial.replace(/\.partial$/, '');
      expect(e.mem.exists(`${staged}/${id}`)).toBe(false);
      expect(e.mem.exists(`${staged}/${partial}/MANIFEST.json`)).toBe(false);
      e.host.fs = e.mem;
      const again = await build(e, '--rebuild', id);
      expect(`${again.code}|${again.err.split(' ')[1]}`).toBe('6|E_SNAPSHOT_UNSEALED');
      expect(await currentOf(e)).toBe(before);
    });
  }
});

describe('账本只读读取 fail-closed:usage.jsonl 不可读(非常规文件)时 --estimate / status 不得当作 0', () => {
  it('--estimate 与 status 都不退 0', async () => {
    const e = await baseline();
    const p = `${await dataDir(e)}/ledger/usage.jsonl`;
    e.mem.removeTree(p);
    e.mem.mkdirp(p);
    expect((await e.run(['build', '--config', CONFIG, '--estimate'])).code).not.toBe(0);
    expect((await e.run(['status', '--config', CONFIG])).code).not.toBe(0);
  });
});

describe('账本只读读取按严格解码(G-ESTIMATE-DECODER):以 BOM 开头的账本 -> --estimate / status 退 4,不当 0 额度', () => {
  it('BOM 前缀的 usage.jsonl:E_LEDGER_CORRUPT 退出码 4', async () => {
    const e = await baseline();
    const p = `${await dataDir(e)}/ledger/usage.jsonl`;
    const body = new TextEncoder().encode(e.mem.readText(p));
    e.mem.overwrite(p, Uint8Array.from([0xef, 0xbb, 0xbf, ...body]));
    const est = await e.run(['build', '--config', CONFIG, '--estimate']);
    expect(`${est.code}|${est.err.split(' ')[1]}`).toBe('4|E_LEDGER_CORRUPT');
    const st = await e.run(['status', '--config', CONFIG]);
    expect(`${st.code}|${st.err.split(' ')[1]}`).toBe('4|E_LEDGER_CORRUPT');
  });
});

describe('T7.12 端到端:verify / curate 阶段的审批拒绝同样否决发布(M-VETO-APPROVAL-PHASE)', () => {
  /** 包一层适配器:统计各用途调用数;第 n 次 <purpose>(缺省 extract)返回后把时钟拨过审批有效期(内置审批 1 天)。 */
  const instrument = (
    e: CliEnv,
    expireAfterExtract: number | null,
    purpose = 'extract',
  ): { extract: number; verify: number; curate: number } => {
    const c = { extract: 0, verify: 0, curate: 0 };
    let offset = 0;
    e.host.clock = { now: () => new Date(Date.parse('2026-06-01T08:00:00Z') + offset) };
    e.host.adapterFactory = (a) => {
      const inner = new FakeModelAdapter({
        script: a.script,
        verifier: a.verifier,
        vouchers: a.vouchers,
        onBypass: a.onBypass,
        ...(a.judge ? { judge: a.judge } : {}),
      });
      return {
        id: inner.id,
        bound: inner.bound,
        inputUpperBound: (r) => inner.inputUpperBound(r),
        async call(req, signal) {
          const res = await inner.call(req, signal);
          if (req.purpose === 'extract' || req.purpose === 'verify' || req.purpose === 'curate') {
            c[req.purpose]++;
            if (req.purpose === purpose && c[purpose] === expireAfterExtract)
              offset = 2 * 24 * 3600 * 1000;
          }
          return res;
        },
      };
    };
    return c;
  };

  it('对照:审批未过期,同一语料构建成功(退 0)', async () => {
    const e = cliEnv();
    await init(e);
    const c = instrument(e, null);
    const r = await build(e);
    expect(`${r.code}|${r.err}`).toBe('0|');
    expect(c.extract).toBeGreaterThan(0);
  });

  it('抽取全部完成后审批过期:verify / curate 被拒 -> 退 4 E_BUDGET_VETO,current 不变(未发布)', async () => {
    const probe = cliEnv();
    await init(probe);
    const n = instrument(probe, null);
    expect((await build(probe)).code).toBe(0);

    const e = cliEnv();
    await init(e);
    instrument(e, n.extract);
    const before = await currentOf(e);
    const r = await build(e);
    expect(`${r.code}|${r.err.split(' ')[1]}`).toBe('4|E_BUDGET_VETO');
    expect(await currentOf(e)).toBe(before);
  });

  it('只在 curate 阶段被拒(verify 全部完成后审批过期)-> 退 4,current 不变(单阶段不得漏否决)', async () => {
    const probe = cliEnv();
    await init(probe);
    const n = instrument(probe, null);
    expect((await build(probe)).code).toBe(0);
    expect(n.verify).toBeGreaterThan(0);
    expect(n.curate).toBeGreaterThan(0);

    const e = cliEnv();
    await init(e);
    const c = instrument(e, n.verify, 'verify');
    const before = await currentOf(e);
    const r = await build(e);
    expect(`${r.code}|${r.err.split(' ')[1]}`).toBe('4|E_BUDGET_VETO');
    expect(r.err).toContain('approval_denied_in_curate');
    expect(c.verify).toBe(n.verify);
    expect(await currentOf(e)).toBe(before);
  });

  it('只在 verify 阶段被拒(抽取全部完成后审批过期)-> 退 4 且原因是 verify', async () => {
    const probe = cliEnv();
    await init(probe);
    const n = instrument(probe, null);
    expect((await build(probe)).code).toBe(0);
    const e = cliEnv();
    await init(e);
    instrument(e, n.extract);
    const r = await build(e);
    expect(`${r.code}|${r.err.split(' ')[1]}`).toBe('4|E_BUDGET_VETO');
    expect(r.err).toContain('approval_denied_in_verify');
  });

  it('否决后账本里本次构建以 stopped 收口(不留未关闭的构建)', async () => {
    const probe = cliEnv();
    await init(probe);
    const n = instrument(probe, null);
    expect((await build(probe)).code).toBe(0);
    const e = cliEnv();
    await init(e);
    instrument(e, n.extract);
    const ledger = `${await dataDir(e)}/ledger/usage.jsonl`;
    expect(e.mem.exists(ledger) ? e.mem.readText(ledger) : '').not.toContain('"stopped"');
    expect((await build(e)).code).toBe(4);
    expect(e.mem.readText(ledger)).toContain('"outcome":"stopped"');
  });
});

describe('T5.2 端到端:第二次构建中贡献块所在文件 (a) 被拒 (b) 被删 (c) 抽取失败 (d) 策略拒绝 -> unconfirmed(lost_source)', () => {
  // Beta status 由 beta-a(shipped)与 beta-b(blocked)两个文件共同贡献;丢 beta-b 后,剩下的 shipped 因「曾有来源丢失」降为 unconfirmed(R7)
  const BETA = ['k:beta', 'status'] as const;
  const BETA_B = 'beta-b.md';
  const scriptFor =
    (file: string, step: Record<string, unknown>) =>
    (t: string): string => {
      const j = JSON.parse(t) as { responses: unknown[] };
      j.responses.unshift({
        match: { purpose: 'extract', user_contains: `file: docs/${file}` },
        steps: [step],
      });
      return JSON.stringify(j);
    };
  const cases: Array<[string, (e: CliEnv) => void]> = [
    [
      '(a) 被拒(文件无效 UTF-8,整文件拒收)',
      (e) => e.mem.overwrite(`${FIXTURE_ROOT}/${BETA_B}`, new Uint8Array([0xff, 0xfe, 0xfd, 0x0a])),
    ],
    ['(b) 被删', (e) => e.mem.removeTree(`${FIXTURE_ROOT}/${BETA_B}`)],
    [
      '(c) 抽取失败(协议错误)',
      (e) =>
        editFile(e, 'fake-script.json', scriptFor(BETA_B, { protocol_error: { code: 'bad' } })),
    ],
    [
      '(d) 策略拒绝',
      (e) =>
        editFile(e, 'fake-script.json', scriptFor(BETA_B, { policy_refusal: { code: 'refused' } })),
    ],
  ];
  it('对照:第一次构建中 Beta status 是同权威冲突(conflict),两个文件都在贡献', async () => {
    const e = await baseline();
    expect(rowsOf(await factsOf(e), ...BETA)?.outcome).toBe('conflict');
  });
  for (const [name, mutate] of cases) {
    it(name, async () => {
      const e = await baseline();
      editYaml(e, relaxFailure);
      mutate(e);
      const r = await build(e);
      expect(`${r.code}|${r.err}`).toBe('0|');
      const f = rowsOf(await factsOf(e), ...BETA);
      expect(f?.outcome).toBe('unconfirmed');
      expect(f?.rows.some((x) => x.status === 'current')).toBe(false);
      expect(f?.rows.some((x) => x.status === 'unconfirmed' && x.reason === 'lost_source')).toBe(
        true,
      );
    });
  }
});

describe('T5.2 端到端(重复键变体):JSON 源出现重复业务键 -> 整文件拒收 -> 其余贡献降为 unconfirmed(lost_source)', () => {
  const keyJson = (y: string): string =>
    y.replace('    format: json\n', '    format: json\n    json:\n      key_pointer: /name\n');
  const EXTRA_QUOTE = 'Zeta status: blocked pending sign-off.';
  const withExtraSource = (t: string): string => {
    const j = JSON.parse(t) as { responses: unknown[] };
    const cand = {
      quote: EXTRA_QUOTE,
      statement_type: 'status',
      entity_type: 'task',
      entity_key: 'Zeta',
      attribute: 'status',
      value: 'blocked',
      statement: 'Zeta is blocked',
      effective_claimed: true,
    };
    j.responses.unshift({
      match: { purpose: 'extract', user_contains: 'file: docs/zeta-extra.md' },
      steps: [{ ok: { text: JSON.stringify({ candidates: [cand] }) } }],
    });
    return JSON.stringify(j);
  };
  const ZETA = ['k:zeta', 'status'] as const;
  const setup = async (): Promise<CliEnv> => {
    const e = cliEnv();
    await init(e);
    editYaml(e, keyJson);
    e.mem.writeFile(`${FIXTURE_ROOT}/zeta-extra.md`, `${EXTRA_QUOTE}\n`);
    editFile(e, 'fake-script.json', withExtraSource);
    const b = await build(e);
    expect(`${b.code}|${b.err}`).toBe('0|');
    return e;
  };
  it('对照:第一次构建中 Zeta status 由 JSON 源与 md 源共同贡献(conflict)', async () => {
    const e = await setup();
    expect(rowsOf(await factsOf(e), ...ZETA)?.outcome).toBe('conflict');
  });
  it('第二次构建 tasks.json 含重复业务键:整文件拒收,剩余 md 贡献为 unconfirmed(lost_source)', async () => {
    const e = await setup();
    editYaml(e, relaxFailure);
    editFile(e, 'records/tasks.json', () =>
      JSON.stringify([
        { name: 'Zeta', status: 'released' },
        { name: 'Zeta', status: 'released' },
      ]),
    );
    const r = await build(e);
    expect(`${r.code}|${r.err}`).toBe('0|');
    const f = rowsOf(await factsOf(e), ...ZETA);
    expect(f?.outcome).toBe('unconfirmed');
    expect(f?.rows.some((x) => x.status === 'current')).toBe(false);
    expect(f?.rows.some((x) => x.status === 'unconfirmed' && x.reason === 'lost_source')).toBe(
      true,
    );
  });
});

describe('T3.12 --rebuild 解析参数绑定清单(M-REBUILD-PARSE)', () => {
  const keyed = (y: string): string =>
    y
      .replace('    format: csv\n', '    format: csv\n    csv:\n      key_column: name\n')
      .replace('    format: json\n', '    format: json\n    json:\n      key_pointer: /name\n');
  const stable = (facts: Record<string, FactRecord>): string =>
    JSON.stringify(
      Object.entries(facts)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([id, f]) => [id, f.entity, f.rows.map((r) => [r.status, r.value, r.evidence])]),
    );

  it('改配置里的 key_column / key_pointer(字节不变)后 --rebuild:实体键 / locator 逐一相同,报告 parse_params_drift > 0', async () => {
    const e = cliEnv();
    await init(e);
    editYaml(e, keyed);
    expect((await build(e)).code).toBe(0);
    const first = await factsOf(e);
    expect(rowsOf(first, 'k:zeta', 'deadline')?.outcome).toBe('current');
    const snap = (
      JSON.parse((await e.run(['status', '--config', CONFIG, '--json'])).out) as {
        snapshot_id: string;
      }
    ).snapshot_id;
    editYaml(e, (y) =>
      y
        .replace('key_column: name', 'key_column: deadline')
        .replace('key_pointer: /name', 'key_pointer: /status'),
    );
    const r = await build(e, '--rebuild', snap, '--json');
    expect(`${r.code}|${r.err}`).toBe('0|');
    expect(
      (JSON.parse(r.out) as { parse_params_drift: number }).parse_params_drift,
    ).toBeGreaterThan(0);
    expect(stable(await factsOf(e))).toBe(stable(first));
  });

  it('改配置里的 delimiter / header / records_pointer(字节不变)后 --rebuild:证据复核仍按清单解析,事实逐一相同', async () => {
    const e = cliEnv();
    await init(e);
    editYaml(e, keyed);
    expect((await build(e)).code).toBe(0);
    const first = await factsOf(e);
    const snap = (
      JSON.parse((await e.run(['status', '--config', CONFIG, '--json'])).out) as {
        snapshot_id: string;
      }
    ).snapshot_id;
    editYaml(e, (y) =>
      y
        .replace('key_column: name', 'key_column: 0\n      delimiter: ";"\n      header: false')
        .replace('key_pointer: /name', 'key_pointer: /name\n      records_pointer: /nope'),
    );
    const r = await build(e, '--rebuild', snap, '--json');
    expect(`${r.code}|${r.err}`).toBe('0|');
    expect(
      (JSON.parse(r.out) as { parse_params_drift: number }).parse_params_drift,
    ).toBeGreaterThan(0);
    expect(stable(await factsOf(e))).toBe(stable(first));
  });

  it('缺 parse 的清单(1a 产物)--rebuild -> E_SNAPSHOT_MISMATCH(退 6),不静默按当前配置解析', async () => {
    const e = await baseline();
    const snap = (
      JSON.parse((await e.run(['status', '--config', CONFIG, '--json'])).out) as {
        snapshot_id: string;
      }
    ).snapshot_id;
    const mp = `${await dataDir(e)}/staged/${snap}/MANIFEST.json`;
    const m = JSON.parse(e.mem.readText(mp)) as { sources: Array<Record<string, unknown>> };
    for (const s of m.sources) delete s['parse'];
    e.mem.overwrite(mp, JSON.stringify(m));
    const before = await currentOf(e);
    const r = await build(e, '--rebuild', snap);
    expect(r.code).toBe(6);
    expect(r.err.split(' ')[1]).toBe('E_SNAPSHOT_MISMATCH');
    expect(await currentOf(e)).toBe(before);
  });
});

describe('隐私扫描(ROADMAP 放行线 7):合成敏感标记不出现在工具仓库树 / 日志 / tmp / stdout / stderr', () => {
  it('语料含合成密钥标记:构建后整棵内存树(除植入的那一个源文件)与全部输出零命中', async () => {
    const e = cliEnv();
    await init(e);
    // 植入文件让 --estimate 的单次调用估算超过默认 call_max_tokens(estimate 保守:超限即退 4,
    // 见 main.ts);把单次上限放宽到仍低于 build 上限,使 estimate / build 都真正成功
    editYaml(e, (y) => relaxFailure(y).replace(/call_max_tokens: \d+/, 'call_max_tokens: 1000000'));
    const planted = `${FIXTURE_ROOT}/docs-secret.md`;
    e.mem.writeFile(
      planted,
      `Omega status: planted ${FAKE_AWS_KEY} and ${FAKE_GH_TOKEN} inside the corpus.\n`,
    );
    const outs: string[] = [];
    for (const argv of [
      ['build', '--config', CONFIG, '--estimate'],
      ['build', '--config', CONFIG],
      ['status', '--config', CONFIG],
      ['build', '--config', CONFIG, '--json'],
    ]) {
      const r = await e.run(argv);
      // 每次 run 都得真的成功:否则「零命中」可能只是命令提前失败、什么都没输出
      expect(`${argv[0]}|${r.code}|${r.err}`).toBe(`${argv[0]}|0|`);
      outs.push(r.out, r.err);
    }
    // 发布产物必须真的存在,并且下面的整树扫描覆盖到它(否则「零命中」可能是空转)
    const relDir = `${await store(e)}/releases/${await releaseIdOf(e)}`;
    const published = e.mem.walk(relDir).filter((x) => !x.endsWith('/'));
    expect(published.length).toBeGreaterThan(0);
    const scanned = new Set(
      e.mem
        .walk('/')
        .filter((x) => !x.endsWith('/'))
        .map((x) => `/${x}`),
    );
    for (const f of published) expect(scanned.has(`${relDir}/${f}`)).toBe(true);
    const markers = [
      FAKE_AWS_KEY,
      FAKE_GH_TOKEN,
      FAKE_AWS_KEY.slice(0, 12),
      FAKE_GH_TOKEN.slice(0, 20),
    ];
    const hits: string[] = [];
    for (const [i, o] of outs.entries())
      for (const m of markers) if (o.includes(m)) hits.push(`output#${i}:${m.slice(0, 6)}`);
    for (const p of e.mem.walk('/').filter((x) => !x.endsWith('/'))) {
      const abs = `/${p}`;
      if (abs === planted) continue;
      const text = Buffer.from(e.mem.readBytes(abs)).toString('latin1');
      for (const m of markers) if (text.includes(m)) hits.push(`${abs}:${m.slice(0, 6)}`);
    }
    expect(hits.join(' ; ')).toBe('');
    expect(e.mem.exists(planted)).toBe(true);
  });
});

describe('出站扫描拒绝的 verify 调用同样否决发布(M-S53-OUTBOUND-VETO)', () => {
  /** 与 `cmdBuild` 同序装配,只多注入一个出站扫描器:verify 请求的 system(JUDGE_SYSTEM)命中,其余不命中。 */
  const assemble = async (e: CliEnv, hitVerify: boolean) => {
    const cfg = await e.cfg();
    const approved = await approveAndConstruct(cfg, e.host);
    const guard = guardOf(cfg, e.host);
    await guard.createPrivateDir(cfg.paths.data_dir);
    await guard.createPrivateDir(cfg.storage.local.root);
    await mkdirs(e.host.fs, `${cfg.paths.data_dir}/ledger`);
    const stamp = e.host.clock.now().toISOString().replace(/\D/g, '').slice(0, 14);
    const marker = JUDGE_SYSTEM.slice(0, 24);
    const outbound = {
      scan: (t: string) =>
        hitVerify && t.includes(marker) ? [{ rule: 'synthetic', start: 0, end: 1 }] : [],
    };
    return wirePipeline(cfg, e.host, approved, `b${stamp}-${e.host.proc.newNonce()}`, {
      source: sourceReaderOf(e.host, false),
      outbound,
      provenance: null, // 本组只测扫描器否决;来源标签否决见 provenance-veto.test.ts
      attempt: null,
    });
  };
  it('对照:扫描器不命中 -> 构建成功', async () => {
    const e = cliEnv();
    await init(e);
    const { deps } = await assemble(e, false);
    await expect(runBuild(deps, {})).resolves.toBeDefined();
  });
  it('verify 阶段被 outbound_scan 拒绝 -> E_BUDGET_VETO(outbound_scan_in_verify),current 不变(未发布)', async () => {
    const e = cliEnv();
    await init(e);
    const before = await currentOf(e);
    const { deps } = await assemble(e, true);
    await expect(runBuild(deps, {})).rejects.toMatchObject({
      code: 'E_BUDGET_VETO',
      detail: { reason: 'outbound_scan_in_verify' },
    });
    expect(await currentOf(e)).toBe(before);
  });
});
