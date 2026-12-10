import { describe, expect, it } from 'vitest';
import { MAX_ENTITY_TYPE_CHARS, MAX_KEY_CHARS, MAX_SCOPE_CHARS } from '../../src/evidence/bind.js';
import { buildPipe, issuedRecord } from '../helpers/pipe.js';
import type { World } from '../helpers/world.js';

/** KW1h #9:判定请求 / 整理摘要里的字段有运行时上限(估算上界与之同源);超限 -> 候选级拒收 field_too_long。 */
const world = (w: World): void => {
  w.addSource('docs', '/c/docs');
  w.mem.writeFile('/c/docs/a.md', '# Alpha\nThe status of Alpha is done.\n');
  // 放宽键模式,使「键过长」能到达字段上限校验(默认模式自带 ≤120)
  const task = w.cfg.project.entity_types['task'];
  if (task) task.key.pattern = '^.+$';
  w.cfg.project.entity_types['t'.repeat(MAX_ENTITY_TYPE_CHARS + 1)] = {
    label: 'long',
    key: { pattern: '^.+$', normalize: 'none' },
    attributes: ['status'],
  };
};
const code = (o: { kind: string; code?: string }): string =>
  o.kind === 'rejected' ? (o.code as string) : `NOT_REJECTED:${o.kind}`;
const base = { quote: 'status of Alpha' };

describe('字段上限(field_too_long)', () => {
  it('实体键:规范化后 k: 前缀计入,恰 MAX_KEY_CHARS 通过,多一个拒收', async () => {
    const p = await buildPipe(world);
    const c = p.chunkOf('docs/a.md', 0);
    const ok = await p.verify(c, { ...base, entity_key: 'a'.repeat(MAX_KEY_CHARS - 2) });
    expect(issuedRecord(ok).claim.entity_key).toHaveLength(MAX_KEY_CHARS);
    expect(code(await p.verify(c, { ...base, entity_key: 'a'.repeat(MAX_KEY_CHARS - 1) }))).toBe(
      'field_too_long',
    );
  });
  it('实体键按 code point 计(代理对算一个)', async () => {
    const p = await buildPipe(world);
    const c = p.chunkOf('docs/a.md', 0);
    const o = await p.verify(c, { ...base, entity_key: '😀'.repeat(MAX_KEY_CHARS - 2) });
    expect(o.kind).toBe('issued');
  });
  it('模型自带 scope:恰上限通过,多一个拒收', async () => {
    const p = await buildPipe(world);
    const c = p.chunkOf('docs/a.md', 0);
    expect((await p.verify(c, { ...base, scope: 's'.repeat(MAX_SCOPE_CHARS) })).kind).toBe(
      'issued',
    );
    expect(code(await p.verify(c, { ...base, scope: 's'.repeat(MAX_SCOPE_CHARS + 1) }))).toBe(
      'field_too_long',
    );
  });
  it('实体类型名超限 -> 拒收', async () => {
    const p = await buildPipe(world);
    const c = p.chunkOf('docs/a.md', 0);
    expect(
      code(await p.verify(c, { ...base, entity_type: 't'.repeat(MAX_ENTITY_TYPE_CHARS + 1) })),
    ).toBe('field_too_long');
  });
});
