/**
 * D3d 第 7 轮 R2-2(口径 B):`state.json` 缺失 = 暂停状态不可知 → fail-closed。
 * 成对:同一世界、同一 `externalVetoOf` 读口,「确认读合法」之后只删 `state.json` 一个变量(RSI 目录与标记文件都不动):
 *   对照(文件在)→ 未否决;实验(文件被删)→ 否决;`readPauseDetail` 同样给 `valid: false`。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { externalVetoOf, readPauseDetail } from '../../../src/rsi/assemble-growth.js';
import { remove } from '../../../src/io/safe-fs.js';
import { baseState } from '../ro-fixture.js';
import { makeSvc, put } from '../services-fixture.js';

describe('R2-2 state.json 缺失 fail-closed', () => {
  it('external_veto_state_json_removed_after_confirm:确认读合法 → 删 state.json → 外部否决复读 = vetoed;对照世界(文件在)= 未否决', async () => {
    const s = await makeSvc('pause-detail-');
    const ctx = { sctx: s.ctx } as never;
    await put(s, path.join(s.rsi, 'state.json'), JSON.stringify(baseState()), 0o600);
    const veto = externalVetoOf(ctx);
    // 「确认读」:同一读口先读到合法状态
    expect(await readPauseDetail(ctx)).toEqual({
      valid: true,
      marker: false,
      autoPause: false,
      flags: false,
    });
    expect(await veto(), '对照:文件在、无标记 → 未否决').toEqual({ vetoed: false });
    await remove(s.f.fx, path.join(s.rsi, 'state.json'));
    const p = await readPauseDetail(ctx);
    expect(p.valid, '缺失 → 不可知').toBe(false);
    expect(await veto(), '实验:只删 state.json → 否决').toEqual({ vetoed: true, why: 'marker' });
  });
});
