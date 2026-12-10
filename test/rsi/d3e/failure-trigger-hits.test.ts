/**
 * D3e W0-42:pitfall 候选的 `failureTriggerHits` 生产读口。期望值全部手写。
 * 口径:候选 cluster_signature(W0-2)在近 30 个 UTC 日「有观测会话」信号上的**命中信号数**(同一 sig_id 只计一次);自由文本 trigger 不参与。
 */
import { describe, expect, it } from 'vitest';
import type { LoadedSignal } from '../../../src/reflect/types.js';
import { tokenSet } from '../../../src/reflect/text.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { makeGateContextReader } from '../../../src/rsi/personal/facts/gate-context-reader.js';
import { PitfallUnwiredError } from '../../../src/rsi/personal/gate-types.js';
import type { ShadowObservation, ShadowObserver } from '../../../src/rsi/personal/shadow-count.js';
import { NOW, sessRef, sigId } from '../personal/w3-fixture.js';

let n = 0;
function ls(
  session: number,
  kind: 'user_message' | 'tool_call' | 'tool_result_failed',
  index: number,
  o: { tool?: string; cls?: string; text?: string; external?: boolean; id?: string } = {},
): LoadedSignal {
  n++;
  return {
    sig_id: o.id ?? sigId(n),
    agent: 'claude',
    agent_version: '2.1.0',
    agent_version_source: 'session_meta',
    session_ref: sessRef(session),
    project_key: 'p',
    ts: '2026-11-05T00:00:00Z',
    type: 'event',
    excerpt_redacted: o.text ?? '',
    external_content: o.external === true,
    confidence: 1,
    loaded_rule_ids: [],
    event_kind: kind,
    event_index: index,
    ...(o.tool !== undefined ? { tool_name: o.tool } : {}),
    ...(o.cls !== undefined ? { tool_error_class: o.cls } : {}),
  } as unknown as LoadedSignal;
}
/** 失败后重试 × k:call → (failed → call) × k;含 k 个重试对 */
const chain = (s: number, k: number, tool = 'Bash', cls?: string): LoadedSignal[] => {
  const out: LoadedSignal[] = [ls(s, 'tool_call', 0, { tool })];
  for (let i = 0; i < k; i++) {
    out.push(ls(s, 'tool_result_failed', 1 + 2 * i, cls === undefined ? {} : { cls }));
    out.push(ls(s, 'tool_call', 2 + 2 * i, { tool }));
  }
  return out;
};
const sess = (i: number, ts = '2026-11-05T00:00:00Z') => ({ session_ref: sessRef(i), ts });
const TOOL = { kind: 'tool', tool_name: 'Bash' } as const;

const base = {
  existing: async () => {
    throw new Error('unused');
  },
  budget: async () => {
    throw new Error('unused');
  },
  pass2: async () => ({ clean: true }),
  now: () => NOW,
};
const readerOf = (observe: ShadowObserver['observe']) =>
  makeGateContextReader({ ...base, observer: { observe } });
const fixed = (o: ShadowObservation) => readerOf(async () => o);

describe('failureTriggerHits:命中口径(W0-42)', () => {
  it('tool 签名:每个「失败后重试」对记 1 次——跨会话 2 个 = 2;单会话 2 个也 = 2(事件数,不是会话数)', async () => {
    expect(
      await fixed({
        sessions: [sess(1), sess(2)],
        signals: [...chain(1, 1), ...chain(2, 1)],
      }).failureTriggerHits(TOOL),
    ).toBe(2);
    expect(
      await fixed({ sessions: [sess(1)], signals: chain(1, 2) }).failureTriggerHits(TOOL),
    ).toBe(2);
    expect(
      await fixed({ sessions: [sess(1)], signals: chain(1, 1) }).failureTriggerHits(TOOL),
    ).toBe(1);
  });
  it('别的工具 / 没有重试 / 外部内容会话 → 0', async () => {
    const r = (o: ShadowObservation) => fixed(o).failureTriggerHits(TOOL);
    expect(await r({ sessions: [sess(1)], signals: chain(1, 2, 'Edit') })).toBe(0);
    expect(
      await r({
        sessions: [sess(1)],
        signals: [ls(1, 'tool_call', 0, { tool: 'Bash' }), ls(1, 'tool_result_failed', 1)],
      }),
    ).toBe(0);
    expect(
      await r({
        sessions: [sess(1)],
        signals: chain(1, 2).map((s) => ({ ...s, external_content: true })),
      }),
    ).toBe(0);
  });
  it('tool_error_class:签名带类只收窄;旧信号无类时带类签名不命中;不带类签名两者都命中', async () => {
    const narrow = { kind: 'tool', tool_name: 'Bash', tool_error_class: 'not_found' } as const;
    const hits = (sig: typeof narrow | typeof TOOL, cls?: string) =>
      fixed({ sessions: [sess(1)], signals: chain(1, 1, 'Bash', cls) }).failureTriggerHits(sig);
    expect(await hits(narrow, 'not_found')).toBe(1);
    expect(await hits(narrow, 'timeout')).toBe(0);
    expect(await hits(narrow)).toBe(0);
    expect(await hits(TOOL, 'timeout')).toBe(1);
    expect(await hits(TOOL)).toBe(1);
  });
  it('lesson 签名按 W0-2 字面:显式教训 token Jaccard ≥ 0.5 才计;无关 / 外部内容不计', async () => {
    const text = '以后不要再提交大文件到仓库里';
    const lesson = { kind: 'lesson', rep_tokens: [...tokenSet(text)].sort() } as const;
    const r = (signals: LoadedSignal[]) =>
      fixed({ sessions: [sess(1), sess(2)], signals }).failureTriggerHits(lesson);
    expect(await r([ls(1, 'user_message', 0, { text }), ls(2, 'user_message', 0, { text })])).toBe(
      2,
    );
    expect(
      await r([
        ls(1, 'user_message', 0, { text: '以后记得每次先运行完整测试套件再提交' }),
        ls(2, 'user_message', 0, { text, external: true }),
      ]),
    ).toBe(0);
  });
  it('同一信号记录(sig_id)重复出现只计一次;重复的会话行也不双算', async () => {
    const s = chain(1, 1);
    expect(
      await fixed({ sessions: [sess(1), sess(1)], signals: [...s, ...s] }).failureTriggerHits(TOOL),
    ).toBe(1);
  });
  it('只数「有观测会话」的信号:不在观测会话列表里的会话(X / U 项目、多标记等)信号不计', async () => {
    expect(
      await fixed({
        sessions: [sess(1)],
        signals: [...chain(1, 1), ...chain(2, 3)],
      }).failureTriggerHits(TOOL),
    ).toBe(1);
  });
  it('窗口与 replay 同一个:起点前 1ms 的会话不计,恰 00:00Z 的计,晚于 now / 未来的不计;不信任观测端口的下界', async () => {
    const at = (iso: string, i: number) => ({ session_ref: sessRef(i), ts: iso });
    const sessions = [
      at('2026-10-12T00:00:00.000Z', 1), // 起点(含)
      at('2026-10-11T23:59:59.999Z', 2), // 起点前 1ms
      at(new Date(NOW.getTime() + 1).toISOString(), 3), // 晚于 now
      at('2027-01-01T00:00:00.000Z', 4), // 未来
      at(NOW.toISOString(), 5), // now(含)
    ];
    const signals = [1, 2, 3, 4, 5].flatMap((i) => chain(i, 1));
    expect(await fixed({ sessions, signals }).failureTriggerHits(TOOL)).toBe(2);
    const asked: string[] = [];
    await readerOf(async (since) => {
      asked.push(since);
      return { sessions: [], signals: [] };
    }).failureTriggerHits(TOOL);
    expect(asked).toEqual(['2026-10-11T23:59:59.999Z']);
  });
  it('生产读口不再抛 PitfallUnwiredError;空观测 = 0(算出来的,不是默认值)', async () => {
    expect(await fixed({ sessions: [], signals: [] }).failureTriggerHits(TOOL)).toBe(0);
  });
});

describe('failureTriggerHits:失败语义(fail-closed)', () => {
  it('观测端口抛 → 读口原样抛(不是 0,不是 PitfallUnwiredError)', async () => {
    const boom = new Error('signal store corrupt');
    const p = readerOf(async () => {
      throw boom;
    }).failureTriggerHits(TOOL);
    await expect(p).rejects.toBe(boom);
    await expect(p).rejects.not.toBeInstanceOf(PitfallUnwiredError);
  });
  it('RsiLockError 原样透传(同一对象)', async () => {
    const e = new RsiLockError('lock_lost');
    await expect(
      readerOf(async () => {
        throw e;
      }).failureTriggerHits(TOOL),
    ).rejects.toBe(e);
  });
});
