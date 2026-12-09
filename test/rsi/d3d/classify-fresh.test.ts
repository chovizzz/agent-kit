/**
 * D3d 中 5(W0-40 第 13 条「不缓存」;第 17 条⑤):`ReadAdapters.classifyFresh` 每次调用现读索引、新建分类器,不沿用先前的判定;
 * 对照:`classify`(暂存列表 / shadow 恢复用)在实例内记忆,索引在其后变化时仍沿用首次的分类器。
 * 同一世界、只改「索引内容」一个变量:第一阶段索引不含 KEY_A(两者都 U);第二阶段索引含 KEY_A 且其根在排除目录里 → fresh = X、记忆版 = U。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assembleReadAdapters } from '../../../src/rsi/assemble-read.js';
import {
  KEY_A,
  KEY_B,
  countsDoc,
  makeRoot,
  makeSvc,
  projPath,
  put,
  writeCountsRaw,
  writeIndex,
} from '../services-fixture.js';

describe('classifyFresh:无记忆', () => {
  it('classify_fresh_rereads_index_each_call:索引在两次调用之间变化 → fresh 立即反映;classify 仍沿用首次判定(对照)', async () => {
    const s = await makeSvc('classify-fresh-', {
      extraToml: (f) => `exclude_dirs = [${JSON.stringify(projPath(f, 'projA'))}]\n`,
    });
    const rootA = await makeRoot(s, 'projA');
    const rootB = await makeRoot(s, 'projB');
    await writeIndex(s, [{ key: KEY_B, root: rootB }]);
    await writeCountsRaw(s, countsDoc());
    const a = assembleReadAdapters({
      io: s.io,
      home: s.f.home,
      rsiDir: s.rsi,
      gitDir: `${s.f.home}/.local/share/agent-kit/personal/.git`,
      cfg: s.cfg,
      redactor: { pass2: () => Promise.reject(new Error('unused')) } as never,
      gitPath: async () => null,
      gitSpawn: () => {
        throw new Error('spawn must not be called');
      },
      payload: async () => ({ manifest: { files: [] }, contents: new Map() }),
    });
    expect(await a.classify(KEY_A), '阶段 1:不在索引 → U').toBe('U');
    expect(await a.classifyFresh(KEY_A), '阶段 1:fresh 同样 U').toBe('U');
    await writeIndex(s, [
      { key: KEY_A, root: rootA },
      { key: KEY_B, root: rootB },
    ]);
    expect(await a.classifyFresh(KEY_A), '阶段 2:索引变了,fresh 现读 → X').toBe('X');
    expect(await a.classify(KEY_A), '对照:记忆版沿用首次的分类器 → 仍 U').toBe('U');
  });

  it('replay_observer_unmemoized_across_calls(R7-3,行为):经真实 assembleReadAdapters,同一 observer 两次 observe 之间只改索引 → 第二次反映新索引(无跨调用记忆);单次 observe 内同一份索引', async () => {
    const s = await makeSvc('classify-fresh-obs-');
    const rootB = await makeRoot(s, 'projB');
    await writeCountsRaw(s, countsDoc());
    await writeIndex(s, [{ key: KEY_A, root: await makeRoot(s, 'projA') }]); // 阶段 1:KEY_B 不在索引 → U
    const row = JSON.stringify({
      session_ref: 's_0000000000000001',
      project_key: KEY_B,
      ts: '2026-11-03T10:00:00Z',
      external_content: false,
      counts: { user_messages: 1, tool_calls: 2, tool_failures: 1, unknown_event_types: {} },
    });
    await put(s, path.join(s.io.stateDir, 'sessions', 'claude', '202611.jsonl'), `${row}\n`);
    await put(s, path.join(s.io.stateDir, 'signals', 'claude', '202611.jsonl'), '');
    const a = assembleReadAdapters({
      io: s.io,
      home: s.f.home,
      rsiDir: s.rsi,
      gitDir: `${s.f.home}/.local/share/agent-kit/personal/.git`,
      cfg: s.cfg,
      redactor: { pass2: () => ({ clean: true, hits: [] }) } as never,
      gitPath: async () => null,
      gitSpawn: () => {
        throw new Error('spawn must not be called');
      },
      payload: async () => ({ manifest: { files: [] }, contents: new Map() }),
    });
    const SINCE = '2026-11-02T00:00:00Z';
    expect((await a.observer.observe(SINCE)).sessions, '阶段 1:U → 不计').toHaveLength(0);
    await writeIndex(s, [
      { key: KEY_A, root: await makeRoot(s, 'projA2') },
      { key: KEY_B, root: rootB },
    ]);
    expect((await a.observer.observe(SINCE)).sessions, '阶段 2:索引变了 → P → 计入').toHaveLength(
      1,
    );
  });
});
