import { describe, expect, it } from 'vitest';
import { ParseReject } from '../../src/parse/errors.js';
import { JSON_MAX_DEPTH, jsonLeaves, jsonRecords, parseJson } from '../../src/parse/json.js';
import { utf8 } from '../../src/util/hash.js';

function reason(s: string | Uint8Array): string {
  try {
    parseJson(typeof s === 'string' ? utf8(s) : s);
  } catch (e) {
    if (e instanceof ParseReject) return e.reason;
    throw e;
  }
  return 'ACCEPTED';
}

describe('严格 JSON(§4.3):要么唯一解析要么拒绝', () => {
  it('正向控制:合法文档被接受', () => {
    expect(reason('{"a":[1,-2.5e3,true,false,null,"x"],"b":{"c":""}}')).toBe('ACCEPTED');
    expect(reason('  [ ]  \n')).toBe('ACCEPTED');
  });
  it.each([
    ['T3.2 重复成员名', '{"a":1,"a":2}', 'json_duplicate_member'],
    ['转义后相同的重复成员名', '{"a":1,"\\u0061":2}', 'json_duplicate_member'],
    ['嵌套对象内重复', '{"o":{"k":1,"k":2}}', 'json_duplicate_member'],
    ['注释', '{"a":1 /* c */}', 'json_syntax'],
    ['行注释', '{"a":1} // c', 'json_trailing_content'],
    ['尾逗号(对象)', '{"a":1,}', 'json_syntax'],
    ['尾逗号(数组)', '[1,]', 'json_syntax'],
    ['单引号', "{'a':1}", 'json_syntax'],
    ['NaN', '{"a":NaN}', 'json_syntax'],
    ['Infinity', '{"a":Infinity}', 'json_syntax'],
    ['前导零', '{"a":01}', 'json_syntax'],
    ['未转义控制字符', '{"a":"x\ty"}', 'json_syntax'],
    ['孤立高代理项', '{"a":"\\ud800"}', 'json_lone_surrogate'],
    ['孤立低代理项', '{"a":"\\udc00x"}', 'json_lone_surrogate'],
    ['根后多余内容', '{"a":1} x', 'json_trailing_content'],
    ['空输入', '', 'json_syntax'],
    ['非法转义', '{"a":"\\q"}', 'json_syntax'],
    ['\\u 不足四位', '{"a":"\\u12"}', 'json_syntax'],
  ])('%s -> %s', (_n, src, code) => {
    expect(reason(src as string)).toBe(code);
  });
  it('深度 > 64 拒绝,恰为 64 接受', () => {
    const nest = (d: number): string => '['.repeat(d) + ']'.repeat(d);
    expect(reason(nest(JSON_MAX_DEPTH))).toBe('ACCEPTED');
    expect(reason(nest(JSON_MAX_DEPTH + 1))).toBe('json_too_deep');
  });
  it('合法代理对转义被接受并解码为一个标量', () => {
    const d = parseJson(utf8('{"a":"\\ud83d\\ude00"}'));
    const leaf = jsonLeaves(d.root)[0];
    expect(leaf?.decoded).toBe('😀');
  });
});

describe('区间保留', () => {
  it('BOM 允许且计入偏移:value token 区间切出原始 token(含引号)', () => {
    const body = '{"k":"v1"}';
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(body)]);
    const doc = parseJson(bytes);
    const leaf = jsonLeaves(doc.root)[0];
    expect(new TextDecoder().decode(bytes.subarray(leaf?.start, leaf?.end))).toBe('"v1"');
    expect(leaf?.start).toBe(3 + body.indexOf('"v1"'));
  });
  it('多字节字符之后的值:区间是字节偏移而非字符偏移', () => {
    const bytes = utf8('{"名":"值值","n":12}');
    const leaves = jsonLeaves(parseJson(bytes).root);
    const dec = new TextDecoder();
    expect(leaves.map((l) => dec.decode(bytes.subarray(l.start, l.end)))).toEqual(['"值值"', '12']);
  });
  it('字段路径是 RFC 6901 指针(~ 与 / 转义;数组下标);null 与空串不可作证据;数字 / 布尔保留原文', () => {
    const doc = parseJson(utf8('{"a/b":{"c~d":[7,"x",null,""]},"t":true,"n":1.50}'));
    const l = jsonLeaves(doc.root);
    expect(l.map((x) => [x.pointer, x.decoded, x.evidenceOk])).toEqual([
      ['/a~1b/c~0d/0', '7', true],
      ['/a~1b/c~0d/1', 'x', true],
      ['/a~1b/c~0d/2', 'null', false],
      ['/a~1b/c~0d/3', '', false],
      ['/t', 'true', true],
      ['/n', '1.50', true],
    ]);
  });
});

describe('记录划分', () => {
  it('根数组 / records_pointer 指向数组 / 根对象单记录', () => {
    expect(
      jsonRecords(parseJson(utf8('[{"a":1},{"a":2}]')).root, '').map((r) => r.record_index),
    ).toEqual([0, 1]);
    expect(jsonRecords(parseJson(utf8('{"items":[{"a":1}]}')).root, '/items')).toHaveLength(1);
    expect(jsonRecords(parseJson(utf8('{"a":1}')).root, '')).toHaveLength(1);
  });
  it.each([
    ['元素不是对象', '[{"a":1}, 2]', '', 'json_record_not_object'],
    ['根是标量', '3', '', 'json_record_not_object'],
    ['指针指向非数组', '{"items":{}}', '/items', 'json_records_not_array'],
    ['指针不存在', '{"a":[]}', '/nope', 'json_records_pointer_unresolved'],
  ])('%s -> %s', (_n, src, ptr, code) => {
    let got = 'ACCEPTED';
    try {
      jsonRecords(parseJson(utf8(src)).root, ptr);
    } catch (e) {
      if (e instanceof ParseReject) got = e.reason;
    }
    expect(got).toBe(code);
  });
});

describe('长数字', () => {
  it('超过 400 字符的合法数字完整解析(无隐含上限)', () => {
    const n = '1' + '0'.repeat(600);
    const leaf = jsonLeaves(parseJson(utf8(`{"n":${n}}`)).root)[0];
    expect(leaf?.decoded).toBe(n);
  });
});
