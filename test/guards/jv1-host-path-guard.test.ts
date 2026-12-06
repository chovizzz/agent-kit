/**
 * JV-1(W0-37):`checkReflectorProposalOrigin` 对 `reflector.host_session` / `host_recorded` 的结构校验:
 * 只许出现在 session_declared 提案上、结构合法;非法 → `GUARD_PROPOSAL_CONFIRM_INVALID`(与 confirmed 同一码,CI 侧口径不比本地宽)。
 */
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { COMMON_FILES } from '../fixtures/guards/atoms.js';
import { baseProposal, sessionDeclared } from '../contracts/n4-fixtures.js';
import { withHostRecorded } from '../contracts/jv1-fixtures.js';
import { scenario, useRepoCleanup } from './helpers.js';

useRepoCleanup();
const CODE = 'GUARD_PROPOSAL_CONFIRM_INVALID';
const run = (doc: unknown) =>
  scenario(
    { ...COMMON_FILES },
    { 'proposals/n.yaml': stringify(JSON.parse(JSON.stringify(doc))) },
    { label: 'kit:reflector' },
  );
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 测试里按路径改写任意嵌套字段
const clone = (v: unknown): Record<string, any> => JSON.parse(JSON.stringify(v));

describe('JV-1 宿主记录的 CI 结构校验', () => {
  it('正向对照:session_declared + 有效 host_session / host_recorded → 绿', async () => {
    expect((await run(withHostRecorded(sessionDeclared()))).codes).toEqual([]);
  });

  it('host_session / host_recorded 出现在 spawned / 缺省 provenance 的提案上 → CONFIRM_INVALID', async () => {
    const good = clone(withHostRecorded(sessionDeclared()));
    for (const prov of ['spawned', undefined]) {
      const doc = clone(good);
      if (prov === undefined) delete doc.reflector.provenance;
      else doc.reflector.provenance = prov;
      const s = await run(doc);
      expect(s.codes, String(prov)).toEqual([CODE]);
    }
    const pointerOnly = clone(baseProposal());
    pointerOnly.reflector.host_session = clone(good).reflector.host_session;
    expect((await run(pointerOnly)).codes).toEqual([CODE]);
  });

  it('仅带 host_session 指针(无 host_recorded)的 session_declared:合法放行;结构非法 / 窗口倒置 → CONFIRM_INVALID', async () => {
    const base = clone(sessionDeclared());
    base.reflector.host_session = clone(withHostRecorded(sessionDeclared())).reflector.host_session;
    expect((await run(base)).codes).toEqual([]);
    const badId = clone(base);
    badId.reflector.host_session.session_id = 'NOT-HEX';
    expect((await run(badId)).codes).toEqual([CODE]);
    const reversed = clone(base);
    const w = reversed.reflector.host_session;
    [w.window_from, w.window_to] = [w.window_to, w.window_from];
    expect((await run(reversed)).codes).toEqual([CODE]);
  });

  it('结构非法(多余键 / 会话 id 形状不对 / 坏 binding / 缺 models)→ CONFIRM_INVALID', async () => {
    const good = clone(withHostRecorded(sessionDeclared()));
    const patches: [string, (d: ReturnType<typeof clone>) => void][] = [
      ['session extra', (d) => (d.reflector.host_session.extra = 1)],
      ['session id', (d) => (d.reflector.host_session.session_id = 'NOT-HEX')],
      ['recorded binding', (d) => (d.reflector.host_recorded.binding_sha256 = 'x')],
      ['recorded models', (d) => delete d.reflector.host_recorded.models],
      ['pointer missing', (d) => delete d.reflector.host_session],
      ['session mismatch', (d) => (d.reflector.host_recorded.session_id = 'a'.repeat(32))],
      [
        'window reversed',
        (d) => {
          const w = d.reflector.host_session;
          [w.window_from, w.window_to] = [w.window_to, w.window_from];
        },
      ],
      ['recorded method', (d) => (d.reflector.host_recorded.method = 'tty_typed_vendor')],
    ];
    for (const [name, patch] of patches) {
      const doc = clone(good);
      patch(doc);
      expect((await run(doc)).codes, name).toEqual([CODE]);
    }
  });
});
