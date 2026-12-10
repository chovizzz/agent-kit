import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import type { Manifest } from '../../src/ports/types.js';
import { parseParamsDrift, parseParamsOf } from '../../src/source/parse-params.js';

const manifestOf = (sources: unknown[]): Manifest => ({ sources }) as unknown as Manifest;

function errOf(f: () => unknown): { code: string; detail: unknown } {
  try {
    f();
  } catch (e) {
    if (e instanceof KwError) return { code: e.code, detail: e.detail };
    throw e;
  }
  return { code: 'NO_ERROR', detail: null };
}

describe('parseParamsOf:唯一读取点,逐项取清单里该源的 parse(M-REBUILD-PARSE 的函数级见证)', () => {
  it('csv 源:delimiter / header / key_column / duplicate_key 全部取自清单(取值都不同于缺省)', () => {
    const m = manifestOf([
      {
        id: 'c',
        format: 'csv',
        parse: { delimiter: ';', header: false, key_column: 2, duplicate_key: 'disambiguate' },
      },
    ]);
    expect(parseParamsOf(m, 'c')).toEqual({
      id: 'c',
      format: 'csv',
      duplicate_key: 'disambiguate',
      csv: { delimiter: ';', header: false, key_column: 2 },
      json: { records_pointer: '' },
    });
    const named = manifestOf([
      {
        id: 'c',
        format: 'csv',
        parse: { delimiter: '|', header: true, key_column: 'name', duplicate_key: 'reject' },
      },
    ]);
    expect(parseParamsOf(named, 'c').csv).toEqual({
      delimiter: '|',
      header: true,
      key_column: 'name',
    });
  });
  it('json 源:records_pointer / key_pointer / duplicate_key 全部取自清单(取值都不同于缺省)', () => {
    const m = manifestOf([
      {
        id: 'j',
        format: 'json',
        parse: { records_pointer: '/items', key_pointer: '/id', duplicate_key: 'disambiguate' },
      },
    ]);
    expect(parseParamsOf(m, 'j')).toEqual({
      id: 'j',
      format: 'json',
      duplicate_key: 'disambiguate',
      csv: { delimiter: ',', header: true },
      json: { records_pointer: '/items', key_pointer: '/id' },
    });
    const noKey = manifestOf([
      { id: 'j', format: 'json', parse: { records_pointer: '/a', duplicate_key: 'reject' } },
    ]);
    expect(parseParamsOf(noKey, 'j').json).toEqual({ records_pointer: '/a' });
  });
  it('json / csv 源缺 parse(1a 产物)-> E_SNAPSHOT_MISMATCH reason=parse_missing,不回落到缺省值', () => {
    for (const format of ['csv', 'json'])
      expect(errOf(() => parseParamsOf(manifestOf([{ id: 'x', format }]), 'x'))).toEqual({
        code: 'E_SNAPSHOT_MISMATCH',
        detail: { reason: 'parse_missing' },
      });
  });
  it('markdown / text 源不需要 parse(缺省参数);未知源 -> E_INTERNAL', () => {
    const m = manifestOf([{ id: 'd', format: 'markdown' }]);
    expect(parseParamsOf(m, 'd')).toMatchObject({
      id: 'd',
      format: 'markdown',
      duplicate_key: 'reject',
    });
    expect(errOf(() => parseParamsOf(m, 'nope')).code).toBe('E_INTERNAL');
  });
});

describe('parseParamsDrift:只比较 json / csv 源,返回排序后的 id', () => {
  const cfgOf = (over: Record<string, unknown>[]): Parameters<typeof parseParamsDrift>[1] =>
    over as unknown as Parameters<typeof parseParamsDrift>[1];
  it('配置与清单一致 -> 空;任一参数不同 -> 该源 id', () => {
    const m = manifestOf([
      { id: 'b', format: 'csv', parse: { delimiter: ',', header: true, duplicate_key: 'reject' } },
      { id: 'a', format: 'json', parse: { records_pointer: '', duplicate_key: 'reject' } },
      { id: 'd', format: 'markdown' },
    ]);
    const same = cfgOf([
      {
        id: 'b',
        format: 'csv',
        duplicate_key: 'reject',
        csv: { delimiter: ',', header: true },
        json: { records_pointer: '' },
      },
      {
        id: 'a',
        format: 'json',
        duplicate_key: 'reject',
        csv: { delimiter: ',', header: true },
        json: { records_pointer: '' },
      },
    ]);
    expect(parseParamsDrift(m, same)).toEqual([]);
    const changed = cfgOf([
      { ...(same[0] as object), csv: { delimiter: ';', header: true } },
      { ...(same[1] as object), duplicate_key: 'disambiguate' },
    ]);
    expect(parseParamsDrift(m, changed)).toEqual(['a', 'b']);
  });
});
