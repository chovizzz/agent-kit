/**
 * D3d Seg D / 裁定 3:`makeRenderLevels` 吃**真实** `computeBudget` 的目标报告,经 `makeBudgetCollector` 得到闸输入。
 * 钉住:行键是 `agent`;level 取 ok / near / over;其它 agent 的行被滤掉;三个必需目标缺任一行 = 收集器抛(不给默认档位);inputs 读失败原样抛。
 */
import { describe, expect, it } from 'vitest';
import { makeBudgetCollector } from '../../../src/rsi/personal/facts/budget-collector.js';
import { makeRenderLevels } from '../../../src/rsi/personal/facts/render-levels.js';
import { draftOf } from '../personal/w3-fixture.js';
import { ascii, cfg, out } from '../../budget/helpers.js';

const T = (max: number) => ({ max_bytes: max, limit_source: 'documented' });
const ENABLED = ['claude', 'pi', 'codex'] as const;
const allThree = cfg({ claude: T(1000), pi: T(1000), codex: T(1000) });

const collector = (
  inputs: Parameters<typeof makeRenderLevels>[0]['inputs'],
): ReturnType<typeof makeBudgetCollector> =>
  makeBudgetCollector({
    profile: async () => 'lite',
    renderLevels: makeRenderLevels({ inputs }),
    residents: async () => [],
  });

describe('renderLevels ← 真实 computeBudget', () => {
  it('三个目标都在预算内 → renderLevelOk = true', async () => {
    const files = [
      out('claude', 'CLAUDE.md', ascii(10)),
      out('pi', 'p.md', ascii(10)),
      out('codex', 'AGENTS.md', ascii(10)),
    ];
    const b = await collector(async () => ({
      config: { budget: allThree },
      files,
      enabled: ENABLED,
    }))(draftOf());
    expect(b.renderLevelOk).toBe(true);
  });
  it('任一目标 near / over → renderLevelOk = false(负向)', async () => {
    for (const n of [950, 1500]) {
      const files = [
        out('claude', 'CLAUDE.md', ascii(10)),
        out('pi', 'p.md', ascii(n)),
        out('codex', 'AGENTS.md', ascii(10)),
      ];
      const b = await collector(async () => ({
        config: { budget: allThree },
        files,
        enabled: ENABLED,
      }))(draftOf());
      expect(b.renderLevelOk, `n=${n}`).toBe(false);
    }
  });
  it('其它 agent 的行(kimi)被滤掉,不触发 extra_target', async () => {
    const config = cfg({ claude: T(1000), pi: T(1000), codex: T(1000), kimi: T(1000) });
    const files = [
      out('claude', 'a.md', ascii(1)),
      out('pi', 'b.md', ascii(1)),
      out('codex', 'c.md', ascii(1)),
      out('kimi', 'd.md', ascii(1)),
    ];
    const b = await collector(async () => ({
      config: { budget: config },
      files,
      enabled: [...ENABLED, 'kimi'],
    }))(draftOf());
    expect(b.renderLevelOk).toBe(true);
  });
  it('kit.toml 缺某个必需目标的 [budget.<agent>] → 收集器抛 missing(不给默认档位;ED1 夹具必须配齐三个)', async () => {
    const config = cfg({ claude: T(1000), pi: T(1000) });
    const files = [
      out('claude', 'a.md', ascii(1)),
      out('pi', 'b.md', ascii(1)),
      out('codex', 'c.md', ascii(1)),
    ];
    await expect(
      collector(async () => ({ config: { budget: config }, files, enabled: ENABLED }))(draftOf()),
    ).rejects.toThrow(/missing:codex/);
  });
  it('必需目标有 [budget.<agent>] 但未启用(没被渲染)→ 收集器抛 missing,不把零占用的 ok 行当真;对照:同一世界启用后放行(只改 enabled 一个变量)', async () => {
    const files = [
      out('claude', 'a.md', ascii(1)),
      out('pi', 'b.md', ascii(1)),
      // codex 未启用:没有产物
    ];
    const run = (enabled: readonly string[]) =>
      collector(async () => ({ config: { budget: allThree }, files, enabled }))(draftOf());
    await expect(run(['claude', 'pi'])).rejects.toThrow(/missing:codex/);
    expect((await run(['claude', 'pi', 'codex'])).renderLevelOk).toBe(true);
  });
  it('inputs 读失败 → 原样抛(不返回默认档位)', async () => {
    await expect(
      collector(async () => {
        throw new Error('kit repo unreadable');
      })(draftOf()),
    ).rejects.toThrow('kit repo unreadable');
  });
});
