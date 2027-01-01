/**
 * W10b M4b:常驻自动原子的占用(`GateGlobalInputs.residents`)从权威记录与原子文件内容算出;拿不准的任何一种情形都抛,不漏算。
 * 期望的占用由测试从夹具原文手写,不调用被测的累加。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import {
  makeGateGlobalInputs,
  type GateGlobalDeps,
} from '../../../src/rsi/personal/facts/gate-globals.js';
import { probeGateGlobals } from '../../../src/rsi/personal/gate-probe.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import { caught } from '../w10b-m3/fixture.js';
import { ATOM_TEXT, candidate } from './fixture.js';

const NONE = { claude: 'none', pi: 'none', codex: 'none' } as const;
const deployed = (over: Partial<PersonalLifecycleRecord> = {}): PersonalLifecycleRecord =>
  candidate({ deploy: { ...NONE, pi: 'injected' }, ...over });
const RESIDENT = {
  category: 'rule',
  title: '安装依赖后再跑测试',
  do: '运行测试之前先确认依赖已经安装。',
  why: '缺少依赖时测试会以难懂的方式失败。',
  verify: '看安装命令的退出码。',
};
/** 缺省 = 一条已部署记录、原子文件完好;每条用例只改一项 */
const inputs = (over: Partial<GateGlobalDeps> = {}) =>
  makeGateGlobalInputs({
    records: async () => [deployed()],
    atomText: async () => ATOM_TEXT,
    ...over,
  } as GateGlobalDeps);
const INTERNAL = { code: 'RSI_FAIL_CLOSED', reason: 'internal' };

describe('residents:已有已部署记录', () => {
  it('resident_counted:已部署且文件完好 → 该原子的分类、标题与三段正文', async () => {
    expect(await inputs().residents()).toEqual([RESIDENT]);
  });

  it('resident_only_deployed:没有部署的记录不计,也不读它的文件;每条已部署记录各计一次', async () => {
    const read: string[] = [];
    const pitfall = deployed({ id: 'c_000000000002', category: 'pitfall' });
    const got = await inputs({
      records: async () => [candidate({ deploy: NONE, id: 'c_000000000001' }), deployed(), pitfall],
      atomText: async (r) => {
        read.push(r.id);
        return ATOM_TEXT;
      },
    }).residents();
    expect(got).toEqual([RESIDENT, { ...RESIDENT, category: 'pitfall' }]);
    expect(read).toEqual([deployed().id, pitfall.id]);
  });

  it.each(['claude', 'pi', 'codex'] as const)(
    'resident_each_agent:只有 %s 的 deploy 不为 none → 该记录计入驻留',
    async (agent) => {
      for (const state of ['injected', 'static'] as const) {
        const records = async () => [deployed({ deploy: { ...NONE, [agent]: state } })];
        expect(await inputs({ records }).residents(), state).toEqual([RESIDENT]);
      }
    },
  );

  it.each<[string, Partial<GateGlobalDeps>]>([
    ['分类没有配额口径', { records: async () => [deployed({ category: 'method' })] }],
    ['文件不在', { atomText: async () => null }],
    [
      '文件读不出',
      {
        atomText: async () => {
          throw new Error('io');
        },
      },
    ],
    ['解析不了', { atomText: async () => 'not an atom' }],
    ['内容哈希与记录不符', { atomText: async () => `${ATOM_TEXT}多出一行\n` }],
    ['记录的哈希被改', { records: async () => [deployed({ content_sha256: 'a'.repeat(64) })] }],
    [
      '权威记录读不出',
      {
        records: async () => {
          throw Object.assign(new Error('x'), INTERNAL);
        },
      },
    ],
  ])('resident_fail_closed:%s → 抛 internal,不返回空', async (_n, over) => {
    expect(await caught(inputs(over).residents())).toMatchObject(INTERNAL);
  });

  it('resident_one_bad_of_two:两条已部署记录里只有一条读不出 → 整体抛,不返回读得出的那条', async () => {
    const other = deployed({ id: 'c_000000000002' });
    const g = inputs({
      records: async () => [deployed(), other],
      atomText: async (r) => (r.id === other.id ? null : ATOM_TEXT),
    });
    expect(await caught(g.residents())).toMatchObject(INTERNAL);
  });

  it('resident_lock_lost:读文件时失锁 → 原样上抛,不折成 internal', async () => {
    for (const e of [new RsiLockError('lock_lost'), new PersonalLockLost()]) {
      const g = inputs({
        atomText: async () => {
          throw e;
        },
      });
      expect(await caught(g.residents())).toBe(e);
    }
  });

  it('property:任意一组记录,返回条数恒等于已部署条数;其中任意一条的文件坏掉就抛', async () => {
    const agent = fc.constantFrom('none', 'claude', 'pi');
    await fc.assert(
      fc.asyncProperty(fc.array(agent, { maxLength: 6 }), fc.nat(5), async (agents, k) => {
        const all = agents.map((a, i) =>
          candidate({
            id: `c_00000000000${i}`,
            deploy: a === 'none' ? NONE : { ...NONE, [a]: 'injected' },
          }),
        );
        const live = all.filter((_, i) => agents[i] !== 'none');
        const records = async () => all;
        expect(await inputs({ records }).residents()).toHaveLength(live.length);
        const bad = live[k];
        if (bad === undefined) return;
        const atomText = async (r: PersonalLifecycleRecord) => (r.id === bad.id ? null : ATOM_TEXT);
        expect(await caught(inputs({ records, atomText }).residents())).toMatchObject(INTERNAL);
      }),
      { numRuns: 60 },
    );
  });
});

describe('重查探针与闸同一口径', () => {
  const others = {
    kitRows: async () => [],
    budgetProfile: async () => 'lite' as const,
    renderInputs: async () => ({}),
    indexProjectNames: async () => [],
    frameworkSkillIds: async () => [],
    stableCandidates: async () => [],
    ledger: async () => ({}),
  };
  it('probe_resident:已部署且文件完好 → 探针通过;只把文件拿掉 → records_unreadable', async () => {
    expect(await probeGateGlobals({ ...others, residents: inputs().residents })).toEqual({
      ok: true,
    });
    const gone = inputs({ atomText: async () => null });
    expect(await probeGateGlobals({ ...others, residents: gone.residents })).toEqual({
      ok: false,
      code: 'records_unreadable',
    });
  });
});
