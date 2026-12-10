/**
 * D3d(验收评审中 3):`makeNearSourceFor` 的 `forVeto` 对 `fp.key` 只读一次,能力快照与实际哈希用的 key 绑定在同一次读
 * (不出现「快照 ready、哈希用另一份 key」的 TOCTOU)。无真 git:gitPath = null,走到读 HEAD 即 `deferred(head_absent)`(home 不存在)。
 */
import { describe, expect, it } from 'vitest';
import { makeNearSourceFor } from '../../../src/rsi/assemble-near.js';
import { productionGitSpawn } from '../../../src/rsi/auto/deps.js';
import type { FpKeyPort, FpKeyRead, NearAlgo } from '../../../src/rsi/personal/fp/fp-ports.js';
import { TEST_KEY } from '../d1a/d1a-fixture.js';
import { makeWorld as makeFactsWorld } from '../d1a/facts-world.js';

const FROZEN: NearAlgo = { version: 'rsi-near-v1', frozen: true, threshold: 0.5 } as NearAlgo;
const OK: FpKeyRead = { kind: 'ok', key: Uint8Array.from(TEST_KEY) };

function sourceWith(seq: (FpKeyRead | Error)[]): {
  calls: () => number;
  src: ReturnType<typeof makeNearSourceFor>;
} {
  let n = 0;
  const fpKey: FpKeyPort = {
    read: async () => {
      const x = seq[Math.min(n++, seq.length - 1)] as FpKeyRead | Error;
      if (x instanceof Error) throw x;
      return x;
    },
    ensure: async () => 'exists',
  };
  const src = makeNearSourceFor({
    io: {} as never,
    home: '/nonexistent-home',
    gitDir: '/nonexistent/.git',
    gitPath: async () => null,
    gitSpawn: productionGitSpawn,
    algo: FROZEN,
    fpKey,
  });
  return { calls: () => n, src };
}

describe('near_forveto_key_single_read(能力快照与哈希 key 同一次读)', () => {
  const rec = makeFactsWorld().rec;

  it('第一次读 ok、(假想的)第二次读 absent:只读一次,能力 ready,不因第二次读 deferred', async () => {
    const { calls, src } = sourceWith([OK, { kind: 'absent' }]);
    const v = await src.forVeto(rec);
    expect(calls()).toBe(1);
    // 越过能力判定(不是 capability_*),确切停在读 HEAD:夹具 home 不存在 → head.json absent → 读 HEAD 得 null → head_absent(夹具声明的唯一预期原因;
    // 不会走到 git,所以 gitPath = null 不起作用)
    expect(v).toEqual({ kind: 'deferred', why: 'head_absent' });
  });

  it('第一次读 absent、(假想的)第二次读 ok:只读一次,按 absent 拒绝(capability_key_unavailable)', async () => {
    const { calls, src } = sourceWith([{ kind: 'absent' }, OK]);
    const v = await src.forVeto(rec);
    expect(calls()).toBe(1);
    expect(v).toEqual({ kind: 'deferred', why: 'capability_key_unavailable' });
  });

  it('读抛错:deferred(capability_key_unavailable),且只读一次,不抛', async () => {
    const { calls, src } = sourceWith([new Error('io boom'), OK]);
    const v = await src.forVeto(rec);
    expect(calls()).toBe(1);
    expect(v).toEqual({ kind: 'deferred', why: 'capability_key_unavailable' });
  });
});
