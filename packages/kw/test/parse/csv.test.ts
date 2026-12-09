import { describe, expect, it } from 'vitest';
import { ParseReject } from '../../src/parse/errors.js';
import { csvTable, parseCsv } from '../../src/parse/csv.js';
import { utf8 } from '../../src/util/hash.js';

function reason(s: string, hasHeader = true, delim = ','): string {
  try {
    csvTable(parseCsv(utf8(s), delim), hasHeader);
  } catch (e) {
    if (e instanceof ParseReject) return e.reason;
    throw e;
  }
  return 'ACCEPTED';
}

describe('严格 CSV(§4.4)', () => {
  it('正向控制:LF / CRLF / 末行无终止符 / 引号字段含分隔符与换行', () => {
    expect(reason('a,b\n1,2\n')).toBe('ACCEPTED');
    expect(reason('a,b\r\n1,2\r\n')).toBe('ACCEPTED');
    expect(reason('a,b\n1,2')).toBe('ACCEPTED');
    expect(reason('a,b\n"x,y","l1\nl2"\n')).toBe('ACCEPTED');
  });
  it('空文件 / 只有表头 -> 无记录,不是错误', () => {
    expect(csvTable(parseCsv(utf8(''), ','), true).records).toEqual([]);
    expect(csvTable(parseCsv(utf8('a,b\n'), ','), true).records).toEqual([]);
  });
  it.each([
    ['T3.7 重复表头', 'a,a\n1,2\n', 'csv_duplicate_header'],
    ['空列名', 'a,\n1,2\n', 'csv_empty_header'],
    ['行宽不一致(少)', 'a,b\n1\n', 'csv_ragged_row'],
    ['行宽不一致(多)', 'a,b\n1,2,3\n', 'csv_ragged_row'],
    ['同一文件混用 CRLF / LF', 'a,b\r\n1,2\n', 'csv_mixed_eol'],
    ['混用(LF 在前)', 'a,b\n1,2\r\n', 'csv_mixed_eol'],
    ['裸 CR', 'a,b\r1,2\r', 'csv_bare_cr'],
    ['未加引号字段里出现引号', 'a,b\n1,x"y\n', 'csv_quote_in_unquoted'],
    ['引号闭合后不是分隔符', 'a,b\n"x"y,2\n', 'csv_quote_garbage'],
    ['引号未闭合', 'a,b\n"x,2\n', 'csv_unterminated_quote'],
  ])('%s -> %s', (_n, src, code) => {
    expect(reason(src)).toBe(code);
  });
  it('csv.header=false:不查表头重复,第一行字段数定列数', () => {
    expect(reason('a,a\n1,2\n', false)).toBe('ACCEPTED');
    expect(reason('a,a\n1\n', false)).toBe('csv_ragged_row');
  });
  it('自定义分隔符', () => {
    expect(reason('a;b\n1;2\n', true, ';')).toBe('ACCEPTED');
    expect(reason('a;b\n1;"x"y\n', true, ';')).toBe('csv_quote_garbage');
  });
  it('记录身份 = 数据行 0 起序号(不是文本行号):跨行字段后的记录序号照常递增', () => {
    const t = csvTable(parseCsv(utf8('a,b\n1,"x\ny\nz"\n2,w\n'), ','), true);
    expect(t.records.map((r) => r.record_index)).toEqual([0, 1]);
    expect(t.records[1]?.fields[1]?.value).toBe('w');
  });
  it('字段区间:引号字段含两侧引号与翻倍引号;BOM 计入偏移;多字节按字节', () => {
    const src = '﻿id,note\n1,"a ""b"" c"\n2,值\n';
    const bytes = utf8(src);
    const doc = parseCsv(bytes, ',');
    const t = csvTable(doc, true);
    const dec = new TextDecoder();
    const f = t.records[0]?.fields[1];
    expect(dec.decode(bytes.subarray(f?.start, f?.end))).toBe('"a ""b"" c"');
    expect(f?.value).toBe('a "b" c');
    const g = t.records[1]?.fields[1];
    expect(dec.decode(bytes.subarray(g?.start, g?.end))).toBe('值');
  });
});
