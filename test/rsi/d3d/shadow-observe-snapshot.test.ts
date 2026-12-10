/**
 * D3d 第 7 轮 R1-1(口径 C;W0-40 第 17 条⑤ / 第 18 条②):单次 replay(= 一次 `observe()`)内只读一份索引快照;跨调用才重读。
 * 反例:两个会话 A、B;快照 1 排除 B(A→P、B→X);分类 A 之后「索引被换成」排除 A(B→P、A→X)。
 *  - 逐会话现读(旧口径)→ A 计(旧快照)+ B 计(新快照)= 2 个会话——任一快照都不会给出;
 *  - 单快照 → 只有 A 一个会话(快照 1 的结果),且工厂只被调用一次。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as safe from '../../../src/io/safe-fs.js';
import { makeShadowObserver } from '../../../src/rsi/personal/shadow-observe.js';
import { sessRef } from '../personal/w3-fixture.js';
import { makeCanaryWorld } from '../canary/w5-fixture.js';

const SINCE = '2026-11-02T00:00:00Z';
const stat = (i: number, project: string): string =>
  JSON.stringify({
    session_ref: sessRef(i),
    project_key: project,
    ts: '2026-11-03T10:00:00Z',
    external_content: false,
    counts: { user_messages: 1, tool_calls: 2, tool_failures: 1, unknown_event_types: {} },
  });

async function world(prefix: string) {
  const w = await makeCanaryWorld(prefix);
  await safe.mkdirp(w.io, path.join(w.io.stateDir, 'sessions', 'claude'), 0o700);
  await safe.mkdirp(w.io, path.join(w.io.stateDir, 'signals', 'claude'), 0o700);
  await safe.writeFile(
    w.io,
    path.join(w.io.stateDir, 'sessions', 'claude', '202611.jsonl'),
    `${[stat(1, 'pA'), stat(2, 'pB')].join('\n')}\n`,
    { mode: 0o600 },
  );
  await safe.writeFile(w.io, path.join(w.io.stateDir, 'signals', 'claude', '202611.jsonl'), '', {
    mode: 0o600,
  });
  return w;
}

/** 分类「读口」:每次建分类器时读一次当前排除项;第一次分类调用之后(模拟中途索引被换)排除项互换 */
function swappingSource() {
  const st = { excluded: 'pB', factoryCalls: 0, classifyCalls: 0 };
  const newClassifier = async (): Promise<(k: string) => Promise<'P' | 'X' | 'U'>> => {
    st.factoryCalls++;
    const snapshot = st.excluded; // 快照:建分类器时读一次
    return async (k) => {
      st.classifyCalls++;
      if (st.classifyCalls === 1) st.excluded = 'pA'; // 第一次分类之后,磁盘上的排除项被换
      return k === snapshot ? 'X' : 'P';
    };
  };
  return { st, newClassifier };
}

describe('replay 单快照(R1-1)', () => {
  it('replay_single_snapshot_per_observe:中途互换排除项 → 单快照只计 A;工厂每次 observe 恰调用一次', async () => {
    const w = await world('snap-ok-');
    const { st, newClassifier } = swappingSource();
    const obs = makeShadowObserver({
      io: w.io,
      classifier: newClassifier,
      redactor: { pass2: () => ({ clean: true, hits: [] }) },
      ledgerMarkers: async () => new Set(),
    });
    const o = await obs.observe(SINCE);
    expect(o.sessions.map((s) => s.session_ref)).toEqual([sessRef(1)]);
    expect(st.factoryCalls, '一次 observe 只建一次分类器(= 读一次索引)').toBe(1);
    // 跨调用才重读:第二次 observe 再建一次,看到互换后的排除项(只计 B)
    const o2 = await obs.observe(SINCE);
    expect(o2.sessions.map((s) => s.session_ref)).toEqual([sessRef(2)]);
    expect(st.factoryCalls).toBe(2);
  });

  it('对照(逐会话现读的旧口径):同一世界、同一互换,每个会话都现建分类器 → 拼出 2 个会话(任一快照都不会给)——证明上面的用例能区分两种口径', async () => {
    const w = await world('snap-ctl-');
    const { newClassifier } = swappingSource();
    const obs = makeShadowObserver({
      io: w.io,
      classifier: async () => perSession2(newClassifier),
      redactor: { pass2: () => ({ clean: true, hits: [] }) },
      ledgerMarkers: async () => new Set(),
    });
    const o = await obs.observe(SINCE);
    expect(o.sessions).toHaveLength(2);
  });
});

/** 旧口径:每次分类都现建分类器 */
function perSession2(
  newClassifier: () => Promise<(k: string) => Promise<'P' | 'X' | 'U'>>,
): (k: string) => Promise<'P' | 'X' | 'U'> {
  return async (k) => (await newClassifier())(k);
}
