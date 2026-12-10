import { describe, expect, it } from 'vitest';
import {
  MAX_ENTITY_TYPE_BYTES,
  MAX_KEY_BYTES,
  MAX_LONG_BYTES,
  MAX_QUOTE_BYTES,
  MAX_SCOPE_BYTES,
} from '../../src/evidence/bind.js';
import { buildPipe, issuedRecord } from '../helpers/pipe.js';
import type { World } from '../helpers/world.js';

/**
 * KW1h #9:判定请求 / 整理摘要里的字段有运行时字节上限(序列化字节,含转义;估算上界与之同源)。
 * 超限候选在绑定阶段整条拒收;合法字符(含控制字符、引号)不被禁止,只受字节预算约束。
 */
const CTRL = '\u0001'; // JSON 里 6 字节
const VT = '\u000b'; // 同上;md 正文里可出现
const world = (w: World): void => {
  w.addSource('docs', '/c/docs');
  w.mem.writeFile(
    '/c/docs/a.md',
    `# Alpha\nThe status of Alpha is done.\n# Beta\n${VT.repeat(700)} marker line\n`,
  );
  // 放宽键模式,使「键过长」能到达字段上限校验(默认模式自带 ≤120)
  const task = w.cfg.project.entity_types['task'];
  if (task) task.key.pattern = '^.+$';
  w.cfg.project.entity_types['t'.repeat(MAX_ENTITY_TYPE_BYTES + 1)] = {
    label: 'long',
    key: { pattern: '^.+$', normalize: 'none' },
    attributes: ['status'],
  };
};
const code = (o: { kind: string; code?: string }): string =>
  o.kind === 'rejected' ? (o.code as string) : `NOT_REJECTED:${o.kind}`;
const base = { quote: 'status of Alpha' };

describe('字段上限(field_too_long)', () => {
  it('实体键:k: 前缀计入,恰 MAX_KEY_BYTES 通过,多一个字节拒收', async () => {
    const p = await buildPipe(world);
    const c = p.chunkOf('docs/a.md', 0);
    const ok = await p.verify(c, { ...base, entity_key: 'a'.repeat(MAX_KEY_BYTES - 2) });
    expect(issuedRecord(ok).claim.entity_key).toHaveLength(MAX_KEY_BYTES);
    expect(code(await p.verify(c, { ...base, entity_key: 'a'.repeat(MAX_KEY_BYTES - 1) }))).toBe(
      'field_too_long',
    );
  });
  it('按序列化字节而非字符数:短短几十个控制字符就超限;同样字符数的 ASCII 通过', async () => {
    const p = await buildPipe(world);
    const c = p.chunkOf('docs/a.md', 0);
    // 43 个控制字符 = 258 字节 > 254(256 减去 k: 前缀)
    expect(code(await p.verify(c, { ...base, entity_key: CTRL.repeat(43) }))).toBe(
      'field_too_long',
    );
    expect((await p.verify(c, { ...base, entity_key: 'a'.repeat(43) })).kind).toBe('issued');
    // 控制字符本身不被禁止:预算内通过
    expect((await p.verify(c, { ...base, entity_key: CTRL.repeat(41) })).kind).toBe('issued');
  });
  it('模型自带 scope:恰上限通过,多一个字节拒收', async () => {
    const p = await buildPipe(world);
    const c = p.chunkOf('docs/a.md', 0);
    expect((await p.verify(c, { ...base, scope: 's'.repeat(MAX_SCOPE_BYTES) })).kind).toBe(
      'issued',
    );
    expect(code(await p.verify(c, { ...base, scope: 's'.repeat(MAX_SCOPE_BYTES + 1) }))).toBe(
      'field_too_long',
    );
    expect(code(await p.verify(c, { ...base, scope: CTRL.repeat(43) }))).toBe('field_too_long');
  });
  it('实体类型名超限 -> 拒收', async () => {
    const p = await buildPipe(world);
    const c = p.chunkOf('docs/a.md', 0);
    expect(
      code(await p.verify(c, { ...base, entity_type: 't'.repeat(MAX_ENTITY_TYPE_BYTES + 1) })),
    ).toBe('field_too_long');
  });
  it('value / statement / 取代目标按序列化字节限 MAX_LONG_BYTES(字符数在 400 内也会超)', async () => {
    const p = await buildPipe(world);
    const c = p.chunkOf('docs/a.md', 0);
    const over = CTRL.repeat(Math.floor(MAX_LONG_BYTES / 6) + 1); // 267 个,1602 字节
    const fit = CTRL.repeat(Math.floor(MAX_LONG_BYTES / 6)); // 266 个,1596 字节
    expect(code(await p.verify(c, { ...base, value: over }))).toBe('value_invalid');
    expect(code(await p.verify(c, { ...base, statement: over }))).toBe('statement_invalid');
    expect((await p.verify(c, { ...base, value: fit, statement: fit })).kind).toBe('issued');
    const sup = (target_value: string) => ({
      ...base,
      supersedes: { target_value, quote: 'The status of Alpha' },
    });
    const rej = await p.verify(c, sup(over));
    const okEdge = await p.verify(c, sup(fit));
    expect(issuedRecord(rej).claim.supersedes).toBeUndefined();
    expect(issuedRecord(okEdge).claim.supersedes).toBeDefined();
  });
  it('引文序列化超 MAX_QUOTE_BYTES -> quote_length(字符数在 1000 内也会超)', async () => {
    const p = await buildPipe(world);
    const c = p.chunkOf('docs/a.md', 1);
    // ' marker' 占 7 字节:666 个 VT = 3996 + 7 = 4003 > 4000;665 个 = 3990 + 7 = 3997
    expect(MAX_QUOTE_BYTES).toBe(4000);
    expect(code(await p.verify(c, { quote: VT.repeat(666) + ' marker' }))).toBe('quote_length');
    expect((await p.verify(c, { quote: VT.repeat(665) + ' marker' })).kind).toBe('issued');
  });
});
