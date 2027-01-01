/**
 * D3f / W0-41:`GateGlobalInputs` 与 `probeGateGlobals`。
 * 探针:每个全局读口各一条失败路径 → 对应封闭码;全过才 ok;畸形值 / 超时 / 失锁;fast-check:任何非 ok 路径都不得得到 `{ok:true}`。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { RsiFailClosedError } from '../../../src/rsi/types.js';
import {
  makeGateGlobalInputs,
  type GateGlobalInputs,
} from '../../../src/rsi/personal/facts/gate-globals.js';
import {
  GATE_PROBE_CODES,
  probeGateGlobals,
  type ProbeCode,
} from '../../../src/rsi/personal/gate-probe.js';

import { GOOD_ATOM, makeRepo, OWNER_LINE, stubRedactor } from '../../atoms/helpers.js';
import { KIT_TOML } from '../d3d/ed1-fixture.js';

const okInputs = (): GateGlobalInputs => ({
  kitRows: async () => [],
  budgetProfile: async () => 'lite',
  renderInputs: async () =>
    ({ config: {}, files: [], enabled: [] }) as unknown as Awaited<
      ReturnType<GateGlobalInputs['renderInputs']>
    >,
  indexProjectNames: async () => [],
  frameworkSkillIds: async () => [],
  stableCandidates: async () => [],
  residents: async () => [],
  ledger: async () => ({}),
});

type Member = keyof GateGlobalInputs;
const FAILS: readonly (readonly [Member, ProbeCode])[] = [
  ['kitRows', 'kit_rows'],
  ['budgetProfile', 'budget_profile'],
  ['renderInputs', 'budget_inputs'],
  ['indexProjectNames', 'index_unreadable'],
  ['frameworkSkillIds', 'presets_unreadable'],
  ['stableCandidates', 'records_unreadable'],
  ['residents', 'records_unreadable'],
  ['ledger', 'ledger_unreadable'],
];

describe('probeGateGlobals', () => {
  it('全部成员读成功 → ok(对照)', async () => {
    expect(await probeGateGlobals(okInputs())).toEqual({ ok: true });
  });
  it.each(FAILS)('成员 %s 抛错 → {ok:false, code:%s}(其余成员都好,单点)', async (m, code) => {
    const g = { ...okInputs(), [m]: async () => Promise.reject(new Error('x /abs/path')) };
    expect(await probeGateGlobals(g)).toEqual({ ok: false, code });
  });
  it.each(FAILS)('成员 %s 返回 undefined / null → 同码(畸形值不放行)', async (m, code) => {
    for (const bad of [undefined, null]) {
      const g = { ...okInputs(), [m]: async () => bad } as unknown as GateGlobalInputs;
      expect(await probeGateGlobals(g)).toEqual({ ok: false, code });
    }
  });
  it('列表型成员返回非数组 → 同码', async () => {
    for (const [m, code] of FAILS.filter(([x]) =>
      [
        'kitRows',
        'indexProjectNames',
        'frameworkSkillIds',
        'stableCandidates',
        'residents',
      ].includes(x),
    )) {
      const g = { ...okInputs(), [m]: async () => ({}) } as unknown as GateGlobalInputs;
      expect(await probeGateGlobals(g)).toEqual({ ok: false, code });
    }
  });
  it('超时 → probe_timeout;迟到的拒绝不成为 unhandledRejection', async () => {
    const g = {
      ...okInputs(),
      kitRows: () =>
        new Promise<never>((_, rej) => {
          setTimeout(() => rej(new Error('late')), 60);
        }),
    };
    expect(await probeGateGlobals(g, { timeoutMs: 15 })).toEqual({
      ok: false,
      code: 'probe_timeout',
    });
    await new Promise((r) => setTimeout(r, 120));
  });
  it('超时后不再启动后续读口(迟到的步骤收尾后不继续读盘 / 扫 lint)', async () => {
    let later = 0;
    const g = {
      ...okInputs(),
      kitRows: () => new Promise<never[]>((r) => setTimeout(() => r([]), 60)),
      budgetProfile: async () => {
        later += 1;
        return 'lite' as const;
      },
    };
    expect(await probeGateGlobals(g, { timeoutMs: 15 })).toEqual({
      ok: false,
      code: 'probe_timeout',
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(later).toBe(0);
  });
  it('永不返回的成员 → probe_timeout', async () => {
    const g = { ...okInputs(), ledger: () => new Promise<never>(() => undefined) };
    expect(await probeGateGlobals(g, { timeoutMs: 15 })).toEqual({
      ok: false,
      code: 'probe_timeout',
    });
  });
  it('失锁类错误原样上抛(不折成探针码)', async () => {
    const g = {
      ...okInputs(),
      indexProjectNames: async () => {
        throw new RsiLockError('lock_lost');
      },
    };
    await expect(probeGateGlobals(g)).rejects.toBeInstanceOf(RsiLockError);
  });
  it('不变量(fast-check):任一成员以任意方式失败 / 返回畸形值,结果都不是 ok,且码在封闭集合内', async () => {
    const members = FAILS.map(([m]) => m);
    const bad = fc.oneof(
      fc.constant(async () => {
        throw new Error('e');
      }),
      fc.constant(async () => {
        throw 'not an error';
      }),
      fc.constant(async () => undefined),
      fc.constant(async () => null),
      fc.constant(async () => 42),
    );
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...members), bad, async (m, b) => {
        const g = { ...okInputs(), [m]: b } as unknown as GateGlobalInputs;
        // 返回 42 的 `any` 型成员(budgetProfile / renderInputs / ledger)不是「畸形」:非 undefined / null 即读成功
        const r = await probeGateGlobals(g);
        const anyShaped =
          ['budgetProfile', 'renderInputs', 'ledger'].includes(m) &&
          (await b().catch(() => 'threw')) === 42;
        if (anyShaped) return r.ok === true;
        return !r.ok && (GATE_PROBE_CODES as readonly string[]).includes(r.code);
      }),
      { numRuns: 60 },
    );
  });
});

type Agent = 'claude' | 'pi' | 'codex';
const rec = (
  lifecycle: string,
  deploy = 'none',
  agent: Agent = 'claude',
): PersonalLifecycleRecord =>
  ({
    lifecycle,
    deploy: { claude: 'none', pi: 'none', codex: 'none', [agent]: deploy },
  }) as unknown as PersonalLifecycleRecord;

const depsOf = (over: Partial<Parameters<typeof makeGateGlobalInputs>[0]> = {}) => {
  const calls: string[] = [];
  const mark =
    <T>(n: string, v: T) =>
    async (): Promise<T> => {
      calls.push(n);
      return v;
    };
  const d: Parameters<typeof makeGateGlobalInputs>[0] = {
    repoRoot: path.join('/nonexistent-d3f-root', 'x'),
    redactor: { pass2: async () => ({ clean: true }) } as never,
    autoProfile: () => {
      calls.push('profile');
      return 'lite';
    },
    readIndex: mark('index', { kind: 'bad' as const }),
    presetIds: mark('presets', ['p1']),
    records: mark('records', [rec('shadow')]),
    ledger: mark('ledger', {}),
    atomText: mark('atomText', null),
    ...over,
  };
  return { d, calls };
};

describe('makeGateGlobalInputs', () => {
  it('惰性:构造不调用任何读口(W0-40 第 19 条①:只在到达闸时才读 / 复扫)', () => {
    const { d, calls } = depsOf();
    makeGateGlobalInputs(d);
    expect(calls).toEqual([]);
  });
  it('stable 候选 / 占用渲染预算的候选出现 → 抛;V1 合法记录(shadow、deploy 全 none)→ 空集合(对照)', async () => {
    const ok = makeGateGlobalInputs(depsOf().d);
    expect(await ok.stableCandidates()).toEqual([]);
    expect(await ok.residents()).toEqual([]);
    const stable = makeGateGlobalInputs(depsOf({ records: async () => [rec('stable')] }).d);
    await expect(stable.stableCandidates()).rejects.toThrow();
    const dep = makeGateGlobalInputs(depsOf({ records: async () => [rec('shadow', 'full')] }).d);
    await expect(dep.residents()).rejects.toThrow();
  });
  it.each(['claude', 'pi', 'codex'] as const)(
    '占用渲染预算逐项:只有 %s 一项 deploy 非 none → residents 抛 RSI_FAIL_CLOSED(其余两项 none);其余项不得掩盖这一项',
    async (agent) => {
      const g = makeGateGlobalInputs(
        depsOf({ records: async () => [rec('shadow', 'full', agent)] }).d,
      );
      await expect(g.residents()).rejects.toMatchObject({
        code: 'RSI_FAIL_CLOSED',
        reason: 'internal',
      });
      // 同一份记录对 stableCandidates 不构成致因(只看 lifecycle)
      expect(await g.stableCandidates()).toEqual([]);
    },
  );
  it('stable 候选的致因是 RSI_FAIL_CLOSED/internal,且与 deploy 无关', async () => {
    const g = makeGateGlobalInputs(depsOf({ records: async () => [rec('stable')] }).d);
    await expect(g.stableCandidates()).rejects.toMatchObject({
      code: 'RSI_FAIL_CLOSED',
      reason: 'internal',
    });
    expect(await g.residents()).toEqual([]);
  });
  it('档位不可用 → 抛;预置技能 id 在框架技能之后;索引 bad → 抛', async () => {
    const g = makeGateGlobalInputs(depsOf({ autoProfile: () => null }).d);
    await expect(g.budgetProfile()).rejects.toThrow();
    expect(await makeGateGlobalInputs(depsOf().d).frameworkSkillIds()).toEqual([
      'agent-kit-rsi',
      'agent-kit-capability',
      'p1',
    ]);
    await expect(makeGateGlobalInputs(depsOf().d).indexProjectNames()).rejects.toThrow();
  });
  it('kitRows 单点:kit.toml 缺失 → 抛(直测 kitRows 严格路径,不经 ED1 联合变异)', async () => {
    const g = makeGateGlobalInputs(depsOf().d);
    // 断言具体原因(不能只 rejects.toThrow:`config` 为 undefined 时若不先判,后续解引用的 TypeError 也会过)
    const err = await g.kitRows().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RsiFailClosedError);
    expect((err as RsiFailClosedError).reason).toBe('internal');
    expect((err as RsiFailClosedError).cause).toBe('kit rows: kit.toml unavailable');
  });
  it('kitRows 单点(合并分支):lint 通过、仅 overrides 指向不存在的 id(MERGE_TARGET_MISSING)→ 抛 RSI_FAIL_CLOSED(无 cause:不是 kit.toml / lint 分支);去掉 overrides 的对照 → 读成功', async () => {
    const base = { 'kit.toml': KIT_TOML, CODEOWNERS: OWNER_LINE, 'cases/x/case.yaml': 'name: x\n' };
    const withGhost = GOOD_ATOM.replace(
      'status: proposed\n',
      'status: proposed\noverrides:\n  - ghost-atom\n',
    );
    expect(withGhost).not.toBe(GOOD_ATOM);
    const bad = await makeRepo({ ...base, 'rules/team/good-atom.md': withGhost });
    const gb = makeGateGlobalInputs(depsOf({ repoRoot: bad.root, redactor: stubRedactor }).d);
    const err = await gb.kitRows().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RsiFailClosedError);
    expect((err as RsiFailClosedError).cause).toBeUndefined();
    const ok = await makeRepo({ ...base, 'rules/team/good-atom.md': GOOD_ATOM });
    const go = makeGateGlobalInputs(depsOf({ repoRoot: ok.root, redactor: stubRedactor }).d);
    expect(await go.kitRows()).toHaveLength(1);
  });
  it('kitRows 单点(lint error 分支,最小夹具):kit.toml 合法、仅 rules/ 下多一个散落文件(ATOM_PATH_LAYOUT)→ 抛(cause = lint error 分支);只删这个文件的对照 → 读成功(只差一个变量)', async () => {
    const base = { 'kit.toml': KIT_TOML, CODEOWNERS: OWNER_LINE, 'cases/x/case.yaml': 'name: x\n' };
    const dirty = await makeRepo({
      ...base,
      'rules/team/good-atom.md': GOOD_ATOM,
      'rules/stray.md': 'x\n',
    });
    const gd = makeGateGlobalInputs(depsOf({ repoRoot: dirty.root, redactor: stubRedactor }).d);
    const err = await gd.kitRows().then(
      () => undefined,
      (e: unknown) => e as { cause?: unknown },
    );
    expect(err, 'lint error → 抛').toBeDefined();
    expect(err?.cause, '抛在 lint error 分支(不是 kit.toml / 合并分支)').toBe(
      'kit rows lint error',
    );
    const clean = await makeRepo({ ...base, 'rules/team/good-atom.md': GOOD_ATOM });
    const gc = makeGateGlobalInputs(depsOf({ repoRoot: clean.root, redactor: stubRedactor }).d);
    expect(
      (await gc.kitRows()).map((r) => r.id),
      '对照:干净仓库读出该原子',
    ).toHaveLength(1);
  });
});
