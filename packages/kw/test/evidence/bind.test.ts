import { describe, expect, it } from 'vitest';
import { MAX_QUOTE_CHARS, MAX_VALUE_CHARS, MIN_QUOTE_CHARS } from '../../src/evidence/bind.js';
import { VERIFIER_REJECT_CODES } from '../../src/evidence/codes.js';
import type { EvidenceLocator } from '../../src/ports/types.js';
import { sha256Hex } from '../../src/util/hash.js';
import { FAKE_AWS_KEY, fakeAwsKey } from '../helpers/world.js';
import type { World } from '../helpers/world.js';
import { buildPipe, issuedRecord } from '../helpers/pipe.js';
import type { Pipe } from '../helpers/pipe.js';

const dec = new TextDecoder();

function rejectedCode(o: { kind: string; code?: string }): string {
  return o.kind === 'rejected' ? (o.code as string) : `NOT_REJECTED:${o.kind}`;
}

const mdWorld = (w: World): void => {
  w.addSource('docs', '/c/docs');
  w.mem.writeFile(
    '/c/docs/a.md',
    [
      '# Alpha',
      'The status of Alpha is done. 状态:已完成。',
      '# Beta',
      'Beta status is open and open again.',
      '```',
      '# Fake heading Gamma',
      '```',
      '',
    ].join('\n'),
  );
};

describe('md 逐字校验与定位(§5.2)', () => {
  it('通过:locator 是块内的冻结字节区间,取回字节解码 == 引文(含多字节字符)', async () => {
    const p = await buildPipe(mdWorld);
    const c = p.chunkOf('docs/a.md', 0);
    const r = issuedRecord(await p.verify(c, { quote: '状态:已完成' }));
    const loc = r.evidence.locator as Extract<EvidenceLocator, { kind: 'md' }>;
    const bytes = await p.snap.readVerified('docs/a.md');
    expect(dec.decode(bytes.subarray(loc.start, loc.end))).toBe('状态:已完成');
    expect(loc.start).toBeGreaterThanOrEqual(c.span.start);
    expect(loc.end).toBeLessThanOrEqual(c.span.end);
    expect(r.evidence.file).toBe('docs/a.md');
    expect(r.evidence.file_sha256).toBe(p.snap.manifest.files[0]?.frozen_sha256);
    expect(r.evidence.quote_sha256).toBe(sha256Hex('状态:已完成'));
    expect(r.evidence.evidence_id).toMatch(/^[0-9a-f]{32}$/);
    expect(r.authority).toBe(50);
    expect(r.quote).toBe('状态:已完成');
  });
  it('T3.11a 引文跨两个块 -> quote_not_found', async () => {
    const p = await buildPipe(mdWorld);
    const c0 = p.chunkOf('docs/a.md', 0);
    const c1 = p.chunkOf('docs/a.md', 1);
    // 前一块末尾 + 后一块开头拼成的引文,只在整文件里连续存在
    const q = c0.text.slice(-6) + c1.text.slice(0, 6);
    expect(rejectedCode(await p.verify(c0, { quote: q }))).toBe('quote_not_found');
    expect(rejectedCode(await p.verify(c1, { quote: q }))).toBe('quote_not_found');
  });
  it('T3.11b 围栏代码块里的伪标题行不切块;其文本属于所在块', async () => {
    const p = await buildPipe(mdWorld);
    expect(p.chunks.map((c) => c.context.headings)).toEqual([['Alpha'], ['Beta']]);
    expect(p.chunkOf('docs/a.md', 1).text).toContain('# Fake heading Gamma');
  });
  it('引文只在另一个块里 -> quote_not_found(搜索域是块)', async () => {
    const p = await buildPipe(mdWorld);
    const o = await p.verify(p.chunkOf('docs/a.md', 0), { quote: 'Beta status is open' });
    expect(rejectedCode(o)).toBe('quote_not_found');
  });
  it('T3.9 同一块内引文出现两次 -> quote_ambiguous;重叠出现也算两次', async () => {
    const p = await buildPipe(mdWorld);
    expect(rejectedCode(await p.verify(p.chunkOf('docs/a.md', 1), { quote: 'open' }))).toBe(
      'quote_ambiguous',
    );
    const q = await buildPipe((w) => {
      w.addSource('docs', '/c/docs');
      w.mem.writeFile('/c/docs/o.md', '# T\naaaaa\n');
    });
    expect(rejectedCode(await q.verify(q.chunkOf('docs/o.md'), { quote: 'aaaa' }))).toBe(
      'quote_ambiguous',
    );
  });
  it('逐字:不做大小写 / 空白 / 换行 / Unicode 规范化', async () => {
    const p = await buildPipe((w) => {
      w.addSource('docs', '/c/docs');
      w.mem.writeFile('/c/docs/n.md', '# T\nHello  World\nline two\r\n\u00e9clair\n');
    });
    const c = p.chunkOf('docs/n.md');
    expect(issuedRecord(await p.verify(c, { quote: 'Hello  World' })).quote).toBe('Hello  World');
    expect(rejectedCode(await p.verify(c, { quote: 'hello  world' }))).toBe('quote_not_found');
    expect(rejectedCode(await p.verify(c, { quote: 'Hello World' }))).toBe('quote_not_found');
    expect(rejectedCode(await p.verify(c, { quote: 'two\n\u00e9clair' }))).toBe('quote_not_found'); // 文件里是 CRLF
    expect(issuedRecord(await p.verify(c, { quote: 'two\r\n\u00e9clair' })).quote).toBe(
      'two\r\n\u00e9clair',
    );
    expect(rejectedCode(await p.verify(c, { quote: 'e\u0301clair' }))).toBe('quote_not_found');
  });
  it('模型声明的区间 / 路径 / 哈希被忽略:证据身份由代码重算', async () => {
    const p = await buildPipe(mdWorld);
    const c = p.chunkOf('docs/a.md', 0);
    const forged = { start: 1, end: 5, file: '/etc/x', file_sha256: 'f'.repeat(64) };
    const r1 = issuedRecord(await p.verify(c, { quote: 'status of Alpha', ...forged } as never));
    const r2 = issuedRecord(await p.verify(c, { quote: 'status of Alpha' }));
    expect(r1.evidence).toEqual(r2.evidence);
    expect(r1.evidence.file).toBe('docs/a.md');
  });
});

describe('quote 长度与空白(第 3 步)', () => {
  it('长度边界:[4, 1000] code point;全空白拒收;按 code point 计而非 UTF-16', async () => {
    const long = 'x'.repeat(MAX_QUOTE_CHARS);
    const p = await buildPipe((w) => {
      w.addSource('docs', '/c/docs');
      w.mem.writeFile('/c/docs/l.md', `# T\n${long}y\n  \n😀😀😀😀 and 😀 tail\n`);
    });
    const c = p.chunkOf('docs/l.md');
    expect(MIN_QUOTE_CHARS).toBe(4);
    expect(rejectedCode(await p.verify(c, { quote: 'xxx' }))).toBe('quote_length');
    expect(rejectedCode(await p.verify(c, { quote: '   ' }))).toBe('quote_length');
    expect(rejectedCode(await p.verify(c, { quote: '    ' }))).toBe('quote_length');
    expect(rejectedCode(await p.verify(c, { quote: '😀😀😀' }))).toBe('quote_length');
    expect(issuedRecord(await p.verify(c, { quote: '😀😀😀😀' })).quote).toBe('😀😀😀😀');
    expect(issuedRecord(await p.verify(c, { quote: long })).quote).toBe(long);
    expect(rejectedCode(await p.verify(c, { quote: long + 'y' }))).toBe('quote_length');
  });
});

describe('第 7 步:字段校验(封闭码表逐个覆盖)', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['unknown_entity_type', { entity_type: 'ghost' }, 'unknown_entity_type'],
    ['unknown_attribute', { attribute: 'mood' }, 'unknown_attribute'],
    ['bad_entity_key(不匹配 key.pattern)', { entity_key: ' leading-space' }, 'bad_entity_key'],
    ['bad_entity_key(规范化后为空)', { entity_key: '   ' }, 'bad_entity_key'],
    ['reserved_key_prefix d:', { entity_key: 'd:abc:x#1' }, 'reserved_key_prefix'],
    ['reserved_key_prefix r:', { entity_key: 'r:abc:#0' }, 'reserved_key_prefix'],
    ['statement_type_not_allowed', { statement_type: 'gossip' }, 'statement_type_not_allowed'],
    ['bad_effective_date(格式)', { effective_date: '2026/01/02' }, 'bad_effective_date'],
    ['bad_effective_date(不存在的日期)', { effective_date: '2026-02-30' }, 'bad_effective_date'],
    ['value_invalid(空白)', { value: '   ' }, 'value_invalid'],
    ['value_invalid(过长)', { value: 'v'.repeat(MAX_VALUE_CHARS + 1) }, 'value_invalid'],
    ['statement_invalid(空白)', { statement: ' ' }, 'statement_invalid'],
    [
      'statement_invalid(过长)',
      { statement: 's'.repeat(MAX_VALUE_CHARS + 1) },
      'statement_invalid',
    ],
  ];
  it.each(cases)('%s', async (_n, over, code) => {
    const p = await buildPipe(mdWorld);
    const o = await p.verify(p.chunkOf('docs/a.md', 0), { quote: 'status of Alpha', ...over });
    expect(rejectedCode(o)).toBe(code);
  });
  it('value / statement 长度恰为上限时通过;合法日期通过', async () => {
    const p = await buildPipe(mdWorld);
    const o = await p.verify(p.chunkOf('docs/a.md', 0), {
      quote: 'status of Alpha',
      value: 'v'.repeat(MAX_VALUE_CHARS),
      statement: 's'.repeat(MAX_VALUE_CHARS),
      effective_date: '2024-02-29',
    });
    expect(o.kind).toBe('issued');
  });
  it('继承属性不是实体类型:`constructor` / `__proto__` / `toString` -> unknown_entity_type(不抛 TypeError)', async () => {
    const p = await buildPipe(mdWorld);
    for (const t of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const o = await p.verify(p.chunkOf('docs/a.md', 0), {
        quote: 'status of Alpha',
        entity_type: t,
      });
      expect(rejectedCode(o), t).toBe('unknown_entity_type');
    }
  });
  it('unknown_chunk:块 id 不存在于当前快照(chunk 为 undefined)', async () => {
    const p = await buildPipe(mdWorld);
    const o = await p.verifier.verify(
      {
        chunk_id: 'nope',
        quote: 'status of Alpha',
        statement_type: 'status',
        entity_type: 'task',
        entity_key: 'A',
        attribute: 'status',
        value: 'v',
        statement: 's',
      },
      undefined,
      p.snap,
    );
    expect(rejectedCode(o)).toBe('unknown_chunk');
  });
  it('封闭码表:每个 reject code 在本文件或 structured 用例里至少触发一次(覆盖清单与枚举同步)', () => {
    const covered = new Set([
      'unknown_chunk',
      'bad_field',
      'quote_length',
      'quote_not_found',
      'quote_ambiguous',
      'unknown_entity_type',
      'unknown_attribute',
      'bad_entity_key',
      'reserved_key_prefix',
      'statement_type_not_allowed',
      'bad_effective_date',
      'value_invalid',
      'statement_invalid',
      'field_too_long', // test/evidence/bind-caps.test.ts
      'derived_text_sensitive',
    ]);
    expect([...covered].sort()).toEqual([...VERIFIER_REJECT_CODES].sort());
  });
  it('derived_text_sensitive:模型派生文本(statement)含敏感串 -> 拒收,且不签发', async () => {
    const p = await buildPipe(mdWorld);
    const o = await p.verify(p.chunkOf('docs/a.md', 0), {
      quote: 'status of Alpha',
      statement: `Alpha uses ${FAKE_AWS_KEY}`,
    });
    expect(rejectedCode(o)).toBe('derived_text_sensitive');
  });
});

describe('取代边(第 6 步):失败只丢弃边', () => {
  it('取代引文找不到 -> 主声明照常签发,取代边丢弃并计数 supersede_edge_rejected', async () => {
    const p = await buildPipe(mdWorld);
    const c = p.chunkOf('docs/a.md', 0);
    const ok = await p.verify(c, {
      quote: 'status of Alpha',
      supersedes: { target_value: 'open', quote: 'status of Alpha' },
    });
    const good = issuedRecord(ok);
    expect(good.claim.supersedes?.target_value_norm).toBe('open');
    const bad = await p.verify(c, {
      quote: 'status of Alpha',
      supersedes: { target_value: 'open', quote: 'not in this block' },
    });
    const r = issuedRecord(bad);
    expect(r.claim.supersedes).toBeUndefined();
    expect(bad.kind === 'issued' && bad.notes.supersede_edge_rejected).toBe(true);
    expect(ok.kind === 'issued' && ok.notes.supersede_edge_rejected).toBe(false);
  });
  it('取代边 target_value 受 MAX_VALUE_CHARS 限制:恰好上限通过,超一个字符丢弃边(主声明照常)', async () => {
    const p = await buildPipe(mdWorld);
    const c = p.chunkOf('docs/a.md', 0);
    const atLimit = await p.verify(c, {
      quote: 'status of Alpha',
      supersedes: { target_value: 'v'.repeat(MAX_VALUE_CHARS), quote: 'status of Alpha' },
    });
    expect(issuedRecord(atLimit).claim.supersedes?.target_value_norm).toHaveLength(MAX_VALUE_CHARS);
    const over = await p.verify(c, {
      quote: 'status of Alpha',
      supersedes: { target_value: 'v'.repeat(MAX_VALUE_CHARS + 1), quote: 'status of Alpha' },
    });
    expect(issuedRecord(over).claim.supersedes).toBeUndefined();
    expect(over.kind === 'issued' && over.notes.supersede_edge_rejected).toBe(true);
  });
});

/* ---------------- 结构化(JSON / CSV) ---------------- */

const jsonWorld = (w: World): void => {
  w.addSource('j', '/c/j', {
    include: ['*.json'],
    format: 'json',
    json: { records_pointer: '', key_pointer: '/id' },
  });
  // 26 字节 token(4 个 \uXXXX);另一个含代理对转义
  w.mem.writeFile(
    '/c/j/a.json',
    '[{"id":"T1","status":"\\u4e2d\\u6587\\u6d4b\\u8bd5","note":"ab\\ud83d\\ude00cd ok","n":42,"nul":null,"e":""},' +
      '{"id":"T2","status":"same same"}]',
  );
};

describe('JSON 证据:校验对象是解码值(T3.4)', () => {
  it('T3.2 JSON {"a":1,"a":2} -> 文件拒收 json_duplicate_member,零块(因此零事实)', async () => {
    const p = await buildPipe((w) => {
      w.addSource('j', '/c/j', { include: ['*.json'], format: 'json' });
      w.mem.writeFile('/c/j/a.json', '[{"a":1,"a":2}]');
      w.mem.writeFile('/c/j/ok.json', '[{"a":"fine value"}]');
    });
    expect(p.snap.manifest.rejected).toEqual([
      { path: 'j/a.json', reason: 'json_duplicate_member' },
    ]);
    expect(p.chunks.every((c) => c.file === 'j/ok.json')).toBe(true);
    expect(p.snap.manifest.files.map((f) => f.path)).toEqual(['j/ok.json']);
  });
  it('T3.4 引文 `中文测试` 通过:value_span 覆盖 26 字节 token,dec 为 4 个标量', async () => {
    const p = await buildPipe(jsonWorld);
    const c = p.chunkOf('j/a.json');
    const r = issuedRecord(
      await p.verify(c, {
        quote: '中文测试',
        field: { kind: 'json', record_index: 0, pointer: '/status' },
      }),
    );
    const loc = r.evidence.locator as Extract<EvidenceLocator, { kind: 'json' }>;
    expect(loc.value_span.end - loc.value_span.start).toBe(26);
    expect(loc.dec).toEqual({ start: 0, end: 4 });
    expect(loc.pointer).toBe('/status');
    expect(loc.record_index).toBe(0);
    const bytes = await p.snap.readVerified('j/a.json');
    expect(dec.decode(bytes.subarray(loc.value_span.start, loc.value_span.end))).toBe(
      '"\\u4e2d\\u6587\\u6d4b\\u8bd5"',
    );
  });
  it('T3.4 字面转义文本(原文里的反斜杠序列)-> quote_not_found', async () => {
    const p = await buildPipe(jsonWorld);
    const c = p.chunkOf('j/a.json');
    const o = await p.verify(c, {
      quote: '\\u4e2d\\u6587',
      field: { kind: 'json', record_index: 0, pointer: '/status' },
    });
    expect(rejectedCode(o)).toBe('quote_not_found');
  });
  it('T3.4 代理对转义:标量区间(dec)与字节区间(value_span)分别断言', async () => {
    const p = await buildPipe(jsonWorld);
    const c = p.chunkOf('j/a.json');
    const r = issuedRecord(
      await p.verify(c, {
        quote: 'b😀cd',
        field: { kind: 'json', record_index: 0, pointer: '/note' },
      }),
    );
    const loc = r.evidence.locator as Extract<EvidenceLocator, { kind: 'json' }>;
    expect(loc.dec).toEqual({ start: 1, end: 5 }); // a b 😀 c d:标量下标,不是 UTF-16 码元
    expect(loc.value_span.end - loc.value_span.start).toBe('"ab\\ud83d\\ude00cd ok"'.length);
  });
  it('数字 / 布尔的解码值 = 原始文本,可作证据', async () => {
    const p = await buildPipe((w) => {
      w.addSource('j', '/c/j', { include: ['*.json'], format: 'json' });
      w.mem.writeFile('/c/j/a.json', '[{"count":12345,"ratio":1.50,"flag":true}]');
    });
    const c = p.chunkOf('j/a.json');
    expect(
      issuedRecord(
        await p.verify(c, {
          quote: '12345',
          field: { kind: 'json', record_index: 0, pointer: '/count' },
        }),
      ).quote,
    ).toBe('12345');
    expect(
      issuedRecord(
        await p.verify(c, {
          quote: '1.50',
          field: { kind: 'json', record_index: 0, pointer: '/ratio' },
        }),
      ).quote,
    ).toBe('1.50');
    expect(
      issuedRecord(
        await p.verify(c, {
          quote: 'true',
          field: { kind: 'json', record_index: 0, pointer: '/flag' },
        }),
      ).quote,
    ).toBe('true');
  });
  it('bad_field:缺 field / 种类不符 / null / 空串 / 不存在的指针 / 非标量 / 不在块内的记录', async () => {
    const p = await buildPipe(jsonWorld);
    const c = p.chunkOf('j/a.json');
    const f = (pointer: string, record_index = 0) => ({
      kind: 'json' as const,
      record_index,
      pointer,
    });
    const q = { quote: 'same same' };
    expect(rejectedCode(await p.verify(c, { ...q }))).toBe('bad_field');
    expect(
      rejectedCode(await p.verify(c, { ...q, field: { kind: 'csv', record_index: 1, column: 0 } })),
    ).toBe('bad_field');
    expect(rejectedCode(await p.verify(c, { quote: 'null', field: f('/nul') }))).toBe('bad_field');
    expect(rejectedCode(await p.verify(c, { quote: 'xxxx', field: f('/e') }))).toBe('bad_field');
    expect(rejectedCode(await p.verify(c, { ...q, field: f('/missing', 1) }))).toBe('bad_field');
    expect(rejectedCode(await p.verify(c, { ...q, field: f('', 1) }))).toBe('bad_field');
    expect(rejectedCode(await p.verify(c, { ...q, field: f('/status', 9) }))).toBe('bad_field');
    // 正向控制:同一引文放在正确字段通过
    expect(issuedRecord(await p.verify(c, { ...q, field: f('/status', 1) })).quote).toBe(
      'same same',
    );
  });
  it('键名不是证据:引文等于成员名 `status` -> quote_not_found', async () => {
    const p = await buildPipe(jsonWorld);
    const c = p.chunkOf('j/a.json');
    const o = await p.verify(c, {
      quote: 'status',
      field: { kind: 'json', record_index: 1, pointer: '/status' },
    });
    expect(rejectedCode(o)).toBe('quote_not_found');
  });
  it('实体键由代码依据展示键派生:模型给的键被忽略;d:/r: 前缀也不触发 reserved_key_prefix', async () => {
    const p = await buildPipe(jsonWorld);
    const c = p.chunkOf('j/a.json');
    const f = { kind: 'json' as const, record_index: 1, pointer: '/status' };
    const r = issuedRecord(
      await p.verify(c, { quote: 'same same', field: f, entity_key: 'Totally-Other' }),
    );
    expect(r.claim.entity_key).toBe('k:t2');
    const r2 = issuedRecord(
      await p.verify(c, { quote: 'same same', field: f, entity_key: 'd:x:y#1' }),
    );
    expect(r2.claim.entity_key).toBe('k:t2');
  });
  it('evidence 的 source_block_id 是记录级(同块两条记录各自不同)', async () => {
    const p = await buildPipe(jsonWorld);
    const c = p.chunkOf('j/a.json');
    const a = issuedRecord(
      await p.verify(c, {
        quote: '中文测试',
        field: { kind: 'json', record_index: 0, pointer: '/status' },
      }),
    );
    const b = issuedRecord(
      await p.verify(c, {
        quote: 'same same',
        field: { kind: 'json', record_index: 1, pointer: '/status' },
      }),
    );
    expect(a.evidence.source_block_id).not.toBe(b.evidence.source_block_id);
    expect(a.evidence.chunk_id).toBe(b.evidence.chunk_id);
  });
});

const csvWorld = (w: World): void => {
  w.addSource('c', '/c/c', {
    include: ['*.csv'],
    format: 'csv',
    csv: { delimiter: ',', header: true, key_column: 'id' },
  });
  w.mem.writeFile(
    '/c/c/a.csv',
    'id,status,note\r\n' +
      'K1,pending,"a ""b"" c"\r\n' +
      'K2,"line one\r\nline two",plain note\r\n' +
      'K3,pending,"line two"\r\n',
  );
};

describe('CSV 证据', () => {
  it('T3.5 引文 `a "b" c` 通过且 value_span 含两侧引号与翻倍引号;`a ""b"" c` 拒收', async () => {
    const p = await buildPipe(csvWorld);
    const c = p.chunkOf('c/a.csv');
    const f = { kind: 'csv' as const, record_index: 0, column: 2 };
    const r = issuedRecord(await p.verify(c, { quote: 'a "b" c', field: f }));
    const loc = r.evidence.locator as Extract<EvidenceLocator, { kind: 'csv' }>;
    const bytes = await p.snap.readVerified('c/a.csv');
    expect(dec.decode(bytes.subarray(loc.value_span.start, loc.value_span.end))).toBe(
      '"a ""b"" c"',
    );
    expect(loc.dec).toEqual({ start: 0, end: 7 });
    expect(rejectedCode(await p.verify(c, { quote: 'a ""b"" c', field: f }))).toBe(
      'quote_not_found',
    );
  });
  it('T3.6 跨行字段(CRLF):record_index 以记录计;引文在跨行字段内通过,不会命中下一记录的同值', async () => {
    const p = await buildPipe(csvWorld);
    const c = p.chunkOf('c/a.csv');
    const rec1 = { kind: 'csv' as const, record_index: 1, column: 1 };
    const r = issuedRecord(await p.verify(c, { quote: 'line two', field: rec1 }));
    expect((r.evidence.locator as { record_index: number }).record_index).toBe(1);
    // 第 3 条记录(record_index=2,文本行号 5)同样含 `line two`,各自独立命中
    const r3 = issuedRecord(
      await p.verify(c, { quote: 'line two', field: { kind: 'csv', record_index: 2, column: 2 } }),
    );
    expect((r3.evidence.locator as { record_index: number }).record_index).toBe(2);
    expect(r.evidence.evidence_id).not.toBe(r3.evidence.evidence_id);
    // 引文跨越换行本身(CRLF)是逐字匹配
    expect(issuedRecord(await p.verify(c, { quote: 'one\r\nline', field: rec1 })).quote).toBe(
      'one\r\nline',
    );
    expect(rejectedCode(await p.verify(c, { quote: 'one\nline', field: rec1 }))).toBe(
      'quote_not_found',
    );
  });
  it('T3.6 跨行字段(LF)同样按记录计序', async () => {
    const p = await buildPipe((w) => {
      w.addSource('c', '/c/c', { include: ['*.csv'], format: 'csv' });
      w.mem.writeFile('/c/c/a.csv', 'a,b\n1,"x\ny\nz"\n2,w w w w\n');
    });
    const c = p.chunkOf('c/a.csv');
    const r = issuedRecord(
      await p.verify(c, { quote: 'w w w w', field: { kind: 'csv', record_index: 1, column: 1 } }),
    );
    expect((r.evidence.locator as { record_index: number }).record_index).toBe(1);
  });
  it('T3.6 同一文件混用 CRLF 与 LF -> 文件拒收 csv_mixed_eol(快照阶段)', async () => {
    const p = await buildPipe((w) => {
      w.addSource('c', '/c/c', { include: ['*.csv'], format: 'csv' });
      w.mem.writeFile('/c/c/a.csv', 'a,b\r\n1,2\n');
    });
    expect(p.snap.manifest.rejected).toEqual([{ path: 'c/a.csv', reason: 'csv_mixed_eol' }]);
    expect(p.chunks).toEqual([]);
  });
  it('T3.7 重复表头 -> 文件拒收 csv_duplicate_header;零块', async () => {
    const p = await buildPipe((w) => {
      w.addSource('c', '/c/c', { include: ['*.csv'], format: 'csv' });
      w.mem.writeFile('/c/c/a.csv', 'a,a\n1,2\n');
    });
    expect(p.snap.manifest.rejected).toEqual([{ path: 'c/a.csv', reason: 'csv_duplicate_header' }]);
    expect(p.chunks).toEqual([]);
  });
  it('T3.8 引文恰等于表头名而值中无此文本 -> quote_not_found;表头不可作证据', async () => {
    const p = await buildPipe((w) => {
      w.addSource('c', '/c/c', { include: ['*.csv'], format: 'csv' });
      w.mem.writeFile('/c/c/a.csv', 'id,status\n1,done now\n');
    });
    const c = p.chunkOf('c/a.csv');
    expect(
      rejectedCode(
        await p.verify(c, { quote: 'status', field: { kind: 'csv', record_index: 0, column: 1 } }),
      ),
    ).toBe('quote_not_found');
    // 表头行不是记录:record_index -1 / 不存在的列都是 bad_field
    expect(
      rejectedCode(
        await p.verify(c, { quote: 'status', field: { kind: 'csv', record_index: -1, column: 1 } }),
      ),
    ).toBe('bad_field');
    expect(
      rejectedCode(
        await p.verify(c, { quote: 'status', field: { kind: 'csv', record_index: 0, column: 9 } }),
      ),
    ).toBe('bad_field');
  });
  it('字段引用的 kind 必须与块格式一致:csv 块里 kind 非 csv 的字段(即使 record / column 命中)-> bad_field', async () => {
    const p = await buildPipe((w) => {
      w.addSource('c', '/c/c', { include: ['*.csv'], format: 'csv' });
      w.mem.writeFile('/c/c/a.csv', 'id,status\n1,done now\n');
    });
    const c = p.chunkOf('c/a.csv');
    // 正向控制:kind 正确时同一位置的引文通过
    issuedRecord(
      await p.verify(c, { quote: 'done', field: { kind: 'csv', record_index: 0, column: 1 } }),
    );
    // fieldKey 把「非 json」都归到 csv 键空间,所以只有显式的 kind 核对能拒掉它
    const forged = { kind: 'bogus', record_index: 0, column: 1 } as never;
    expect(rejectedCode(await p.verify(c, { quote: 'done', field: forged }))).toBe('bad_field');
    const asJson = { kind: 'json', record_index: 0, pointer: '/1' } as never;
    expect(rejectedCode(await p.verify(c, { quote: 'done', field: asJson }))).toBe('bad_field');
  });
  it('T3.9 同一字段值中引文出现两次 -> quote_ambiguous', async () => {
    const p = await buildPipe((w) => {
      w.addSource('c', '/c/c', { include: ['*.csv'], format: 'csv' });
      w.mem.writeFile('/c/c/a.csv', 'id,note\n1,abcd and abcd\n');
    });
    const c = p.chunkOf('c/a.csv');
    expect(
      rejectedCode(
        await p.verify(c, { quote: 'abcd', field: { kind: 'csv', record_index: 0, column: 1 } }),
      ),
    ).toBe('quote_ambiguous');
  });
  it('T3.1 重复展示键:reject(缺省)-> 文件拒收 duplicate_business_key,零块零事实', async () => {
    const p = await buildPipe((w) => {
      w.addSource('c', '/c/c', {
        include: ['*.csv'],
        format: 'csv',
        csv: { delimiter: ',', header: true, key_column: 'id' },
      });
      w.mem.writeFile('/c/c/a.csv', 'id,note\nK1,first note\nK1,second note\nK2,other\n');
    });
    expect(p.snap.manifest.rejected).toEqual([
      { path: 'c/a.csv', reason: 'duplicate_business_key' },
    ]);
    expect(p.chunks).toEqual([]);
  });
  it('T3.1 disambiguate:两条记录保留,实体键带 #record_index,证据区间不同', async () => {
    const q = await buildPipe((w) => {
      w.addSource('c', '/c/c', {
        include: ['*.csv'],
        format: 'csv',
        duplicate_key: 'disambiguate',
        csv: { delimiter: ',', header: true, key_column: 'id' },
      });
      w.mem.writeFile('/c/c/a.csv', 'id,note\nK1,first note\nK1,second note\n');
    });
    const c = q.chunkOf('c/a.csv');
    const a = issuedRecord(
      await q.verify(c, {
        quote: 'first note',
        field: { kind: 'csv', record_index: 0, column: 1 },
      }),
    );
    const b = issuedRecord(
      await q.verify(c, {
        quote: 'second note',
        field: { kind: 'csv', record_index: 1, column: 1 },
      }),
    );
    const fileId = sha256Hex('c/a.csv');
    expect(a.claim.entity_key).toBe(`d:${fileId}:k1#0`);
    expect(b.claim.entity_key).toBe(`d:${fileId}:k1#1`);
    expect(JSON.stringify(a.evidence.locator)).not.toBe(JSON.stringify(b.evidence.locator));
  });
  it('T3.3 两条记录展示键各被脱敏成同一占位:实体键 r:<file_id>:#<record_index>,互不相等,证据 locator 不同', async () => {
    const k1 = FAKE_AWS_KEY;
    const k2 = fakeAwsKey('QRSTUVWXYZ012345');
    const p = await buildPipe((w) => {
      w.addSource('c', '/c/c', {
        include: ['*.csv'],
        format: 'csv',
        duplicate_key: 'disambiguate',
        csv: { delimiter: ',', header: true, key_column: 'id' },
      });
      w.mem.writeFile('/c/c/a.csv', `id,note\n${k1},first note\n${k2},second note\n`);
    });
    expect(p.snap.manifest.files[0]?.redactions).toEqual([{ rule: 'aws_key', count: 2 }]);
    const c = p.chunkOf('c/a.csv');
    const a = issuedRecord(
      await p.verify(c, {
        quote: 'first note',
        field: { kind: 'csv', record_index: 0, column: 1 },
      }),
    );
    const b = issuedRecord(
      await p.verify(c, {
        quote: 'second note',
        field: { kind: 'csv', record_index: 1, column: 1 },
      }),
    );
    const fileId = sha256Hex('c/a.csv');
    expect(a.claim.entity_key).toBe(`r:${fileId}:#0`);
    expect(b.claim.entity_key).toBe(`r:${fileId}:#1`);
    expect(a.claim.entity_key).not.toBe(b.claim.entity_key);
    expect(JSON.stringify(a.evidence.locator)).not.toBe(JSON.stringify(b.evidence.locator));
    // 冻结文件里不含原键
    const frozen = dec.decode(await p.snap.readVerified('c/a.csv'));
    expect(frozen).not.toContain(k1);
    expect(frozen).not.toContain(k2);
  });
});

const big = 'w'.repeat(3000);

describe('超长记录与打包', () => {
  const bigWorld = (w: World): void => {
    w.addSource('j', '/c/j', {
      include: ['*.json'],
      format: 'json',
      json: { records_pointer: '', key_pointer: '/id' },
    });
    w.mem.writeFile(
      '/c/j/a.json',
      JSON.stringify([
        { id: 'S1', f1: 'one short field', f2: 'two short field' },
        { id: 'BIG', a: big + 'A1', b: big + 'B1', c: big + 'C1', d: 'tail value here' },
        { id: 'S2', f1: 'again a short field' },
      ]),
    );
  };
  it('相邻记录打包 <= 6000 字;单条超长记录按字段拆成 partial 块,各带记录定位', async () => {
    const p = await buildPipe(bigWorld);
    const cs = p.chunks.filter((c) => c.file === 'j/a.json');
    for (const c of cs) expect(Array.from(c.text).length).toBeLessThanOrEqual(6000);
    const partial = cs.filter((c) => c.partial);
    expect(partial.length).toBeGreaterThanOrEqual(2);
    for (const c of partial) {
      expect(c.records?.map((r) => r.record_index)).toEqual([1]);
      expect(c.context.record_key).toBe('BIG');
    }
    // 不同 partial 块的 stable_key 不同
    expect(new Set(partial.map((c) => c.blocks[0]?.stable_key)).size).toBe(partial.length);
    // 非超长记录的块不是 partial
    expect(cs.filter((c) => !c.partial).length).toBeGreaterThanOrEqual(2);
  });
  it('partial 块跨块字段必拒:候选字段不在本块的 fields 里 -> bad_field', async () => {
    const p = await buildPipe(bigWorld);
    const partial = p.chunks.filter((c) => c.partial);
    const first = partial[0] as Pipe['chunks'][number];
    const last = partial[partial.length - 1] as Pipe['chunks'][number];
    const lastField = (last.fields ?? [])[0];
    expect(lastField).toBeDefined();
    const o = await p.verify(first, { quote: 'tail value here', field: lastField });
    expect(rejectedCode(o)).toBe('bad_field');
    const ok = await p.verify(last, {
      quote: 'tail value here',
      field: { kind: 'json', record_index: 1, pointer: '/d' },
    });
    expect(ok.kind).toBe('issued');
  });
  it('单条超长记录按顶层字段分组:可整体容纳的顶层字段不被拆开;单个顶层字段下的叶子同块', async () => {
    const p = await buildPipe((w) => {
      w.addSource('j', '/c/j', {
        include: ['*.json'],
        format: 'json',
        json: { records_pointer: '', key_pointer: '/id' },
      });
      w.mem.writeFile(
        '/c/j/a.json',
        JSON.stringify([
          {
            id: 'G',
            a: { x: big.slice(0, 2000), y: big.slice(0, 500) },
            b: big.slice(0, 2900),
            c: big.slice(0, 2900),
          },
        ]),
      );
    });
    const partial = p.chunks.filter((c) => c.partial);
    expect(partial.length).toBeGreaterThanOrEqual(2);
    const ptrs = partial.map((c) =>
      (c.fields ?? []).map((f) => (f.kind === 'json' ? f.pointer.split('/')[1] : '')),
    );
    for (const g of ptrs) {
      // 同一块里 a 的两个叶子要么都在要么都不在
      const nA = g.filter((x) => x === 'a').length;
      expect([0, 2]).toContain(nA);
    }
  });
  it('展示键 `a#p0` 的普通记录与键 `a` 的第 0 个 partial 块:source_block_id 不碰撞', async () => {
    const p = await buildPipe((w) => {
      w.addSource('j', '/c/j', {
        include: ['*.json'],
        format: 'json',
        json: { records_pointer: '', key_pointer: '/id' },
      });
      w.mem.writeFile(
        '/c/j/a.json',
        JSON.stringify([
          { id: 'a', f1: big.slice(0, 2900), f2: big.slice(0, 2900), f3: big.slice(0, 2900) },
          { id: 'a#p0', f1: 'short value here' },
        ]),
      );
    });
    const ids = p.chunks.flatMap((c) => c.blocks.map((b) => b.source_block_id));
    expect(new Set(ids).size).toBe(ids.length);
    const keys = p.chunks.flatMap((c) => c.blocks.map((b) => b.stable_key));
    expect(keys).toContain('key:a%23p0');
    expect(keys).toContain('key:a#p0');
  });
  it('块顺序 = 清单文件序 + 块序号;结构化 span 覆盖块内记录原文', async () => {
    const p = await buildPipe(bigWorld);
    const bytes = await p.snap.readVerified('j/a.json');
    const c0 = p.chunks[0] as Pipe['chunks'][number];
    const s = dec.decode(bytes.subarray(c0.span.start, c0.span.end));
    expect(s).toContain('one short field');
  });
});
