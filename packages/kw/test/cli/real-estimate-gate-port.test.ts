import { describe, expect, it, vi } from 'vitest';
import { estimateRealCorpus } from '../../src/cli/real-estimate.js';
import { KwError } from '../../src/ports/errors.js';
import type { FsPort } from '../../src/ports/fs.js';
import type { RealEstimateGateInput } from '../../src/realcorpus/estimate-gate.js';
import { TOOL_REPO } from '../corpus/env.js';
import { CONFIG_PATH, estimateWorld, isWriteOp } from '../helpers/real-estimate-env.js';

/**
 * S5.3b-1:核心入口交给估算闸的端口拒写(之后的读取层都用同一个端口)。
 * 正常路径从不写,单看「零写类调用」验不到这一点;这里在闸的入口处截下它收到的端口,直接验它拒写。
 * 本用例只钉「端口拒写」,不区分入口包了几层只读。
 * 截取只是旁路记录,真函数照常执行。
 */
const seen = vi.hoisted(() => ({ fs: [] as unknown[] }));
vi.mock('../../src/realcorpus/estimate-gate.js', async (importOriginal) => {
  const m = (await importOriginal()) as {
    assertRealEstimateGate: (i: RealEstimateGateInput) => Promise<unknown>;
  };
  return {
    ...m,
    assertRealEstimateGate: (i: RealEstimateGateInput) => {
      seen.fs.push(i.fs);
      return m.assertRealEstimateGate(i);
    },
  };
});

describe('estimateRealCorpus:交给估算闸的端口', () => {
  it('调用方传进来的是带写方法的完整 fs,闸收到的端口仍拒绝一切写类调用且底层零变化(M-S53B-EST-GATE-PORT-READONLY)', async () => {
    seen.fs.length = 0;
    const w = await estimateWorld();
    const cfg = await w.loadCfg();
    const r = await estimateRealCorpus(
      {
        fs: w.host.fs, // 带写方法的完整 FsPort
        clock: w.host.clock,
        uid: 1000,
        toolRepoRoot: TOOL_REPO,
        lockPin: w.s.pins.lock,
      },
      cfg,
      CONFIG_PATH,
    );
    expect(r.exit).toBe(0);
    expect(seen.fs).toHaveLength(1);
    const port = seen.fs[0] as FsPort;
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ['mkdir', () => port.mkdir('/zz-new', 0o700)],
      ['open create_excl', () => port.open('/zz-file', 'create_excl', 0o600)],
      ['open append', () => port.open('/zz-file', 'append', 0o600)],
      ['rename', () => port.rename('/safe', '/zz-moved')],
      ['unlink', () => port.unlink(CONFIG_PATH)],
    ];
    for (const [n, call] of attempts) {
      let reason = 'NO_ERROR';
      try {
        await call();
      } catch (e) {
        if (!(e instanceof KwError)) throw e;
        reason = `${e.code}:${String(e.detail['reason'])}`;
      }
      expect(reason, n).toBe('E_REAL_CORPUS_GATE:read_only');
    }
    expect(w.fsLog.filter(isWriteOp)).toEqual([]);
    expect(w.mem.exists('/zz-new')).toBe(false);
    expect(w.mem.exists('/zz-file')).toBe(false);
    expect(w.mem.exists(CONFIG_PATH)).toBe(true);
  });
});
