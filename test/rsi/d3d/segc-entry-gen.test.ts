/**
 * D3d Seg C:`readEntryGen`(`EnvReader.marks.resetGen` 的真实来源,W0-40 第 6 条)。只替换底层固定文件读取;缺失 = 0,不合规一律抛(不当 0)。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IoContext } from '../../../src/io/paths.js';

const state = vi.hoisted(() => ({ next: null as unknown }));
vi.mock('../../../src/rsi/services/attribution.js', () => ({
  readRsiFixed: async () => {
    if (state.next instanceof Error) throw state.next;
    return state.next;
  },
}));

import { readEntryGen } from '../../../src/rsi/personal/read/entry-gen-read.js';

const io = {} as IoContext;
const ok = (o: unknown) => ({
  kind: 'ok',
  bytes: Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)),
});

describe('readEntryGen', () => {
  beforeEach(() => {
    state.next = null;
  });
  it('缺失 = 0;合法 = gen', async () => {
    state.next = { kind: 'missing' };
    expect(await readEntryGen(io)).toBe(0);
    state.next = ok({ schema_version: 1, gen: 7 });
    expect(await readEntryGen(io)).toBe(7);
  });
  it('entry_gen_invalid_throws:损坏 / 多余键 / 负数 / 版本不符 → 抛 state_invalid', async () => {
    for (const bad of [
      'not json',
      { schema_version: 1, gen: -1 },
      { schema_version: 2, gen: 1 },
      { schema_version: 1, gen: 1, extra: 1 },
      { schema_version: 1, gen: 1.5 },
    ]) {
      state.next = ok(bad);
      await expect(readEntryGen(io)).rejects.toMatchObject({ reason: 'state_invalid' });
    }
  });
  it('底层读失败原样抛', async () => {
    state.next = new Error('io');
    await expect(readEntryGen(io)).rejects.toThrow('io');
  });
});
