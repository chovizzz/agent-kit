/** KW6 §20.14 第 1 条:条件令牌冻结、不透明,只认本实例签发(M-PORT-TOKEN-OWN)。 */
import { describe, expect, it } from 'vitest';
import type { Head } from '../../src/ports/remote.js';
import { createLocalPublishTarget } from '../../src/publish/local-target.js';
import { outcome } from '../helpers/outcome.js';
import { STORE, currentText, makePubEnv } from '../helpers/pub-env.js';

async function ready() {
  const e = makePubEnv();
  const deps = e.proc().deps;
  const target = createLocalPublishTarget(deps);
  const { rendered } = await e.req(1, 0);
  const rel = rendered.release;
  await target.repair();
  await target.writePrefix(rendered);
  const proof = await target.verify(rel.release_id, rel);
  const next = {
    v: 1 as const,
    release_id: rel.release_id,
    generation: rel.generation,
    revision: rel.revision,
    release_sha256: rel.release_sha256,
    commit_seq: 1,
  };
  return { e, deps, target, proof, next };
}

describe('条件令牌只认本实例签发', () => {
  it('read() 返回冻结的 Head 与冻结、无可读字段的令牌', async () => {
    const { target } = await ready();
    const head = await target.pointer.read();
    expect(Object.isFrozen(head)).toBe(true);
    expect(Object.isFrozen(head.cond)).toBe(true);
    expect(Object.keys(head.cond)).toEqual([]);
  });

  it.each([
    ['手造对象', () => ({ pointer: null, cond: { absent: true } }) as unknown as Head],
    ['展开复制令牌', (h: Head) => ({ pointer: h.pointer, cond: { ...h.cond } }) as unknown as Head],
  ])('%s -> E_INTERNAL{cond_token},存放端不变', async (_n, forge) => {
    const { e, target, proof, next } = await ready();
    const head = await target.pointer.read();
    expect(await outcome(target.pointer.commit(forge(head), next, proof))).toEqual({
      ok: false,
      code: 'E_INTERNAL',
      reason: 'cond_token',
    });
    expect(currentText(e.mem)).toBeNull();
    expect(e.mem.list(`${STORE}/releases`)).toEqual(['r-g1-v0']);
  });

  it('另一实例签发的令牌 -> E_INTERNAL;本实例令牌 -> applied;同一令牌再交回 -> not_applied', async () => {
    const { e, deps, target, proof, next } = await ready();
    const other = createLocalPublishTarget(deps);
    const foreign = await other.pointer.read();
    expect(await outcome(target.pointer.commit(foreign, next, proof))).toEqual({
      ok: false,
      code: 'E_INTERNAL',
      reason: 'cond_token',
    });
    expect(currentText(e.mem)).toBeNull();
    const head = await target.pointer.read();
    // Head 本身可以被展开,令牌身份不变即可
    expect(await target.pointer.commit({ ...head }, next, proof)).toEqual({ fact: 'applied' });
    expect(await target.pointer.commit(head, next, proof)).toEqual({ fact: 'not_applied' });
  });
});
