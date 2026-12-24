/**
 * KW6 6b3-2:真 R2 上一致性套件的作业拆分不许丢项(离线闸)。拆分的并集须等于对象后端的适用集合、两份不相交;
 * 子集选择与拆分模式 fail-closed;入口文件按模式选子集、以 object-real 名义只登记一次。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applicableIds, selectIds } from '../publish/conformance.js';
import { CONF_REAL_IDS, CONF_REAL_PARTS, CONF_REAL_TIMEOUT_MS } from '../object-real/conf-split.js';
import {
  CONF_PARTS,
  OBJ_REAL_CONF_VAR,
  ObjectRealConfigError,
  readConfMode,
} from '../object-real/env.js';

describe('M-CONF-IDS-SUBSET:子集须非空、无重复、都适用', () => {
  const all = ['CF01', 'CF02', 'FM08'];
  it('缺省 = 全部;合法子集按适用集合的顺序', () => {
    expect(selectIds(all, undefined)).toEqual(all);
    expect(selectIds(all, ['FM08', 'CF01'])).toEqual(['CF01', 'FM08']);
  });
  it('空、重复、含不适用 ID -> 抛', () => {
    for (const ids of [[], ['CF01', 'CF01'], ['CF05a'], ['CF01', 'FM12']])
      expect(() => selectIds(all, ids), JSON.stringify(ids)).toThrow(/non-empty subset/);
  });
  it('稀疏数组的空槽不当合法 ID(否则选出空集、元测拿空集核对)', () => {
    expect(() => selectIds(all, Array<string>(1))).toThrow(/non-empty subset/);
    expect(() => selectIds(all, ['CF01', , 'FM08'] as string[])).toThrow(/non-empty subset/);
  });
  it('消息带 harness 名与不适用的 ID(便于定位)', () => {
    expect(() => selectIds(all, ['CF01', 'FM8'], 'object-real')).toThrow(
      /\[object-real\].*not applicable: FM8/,
    );
  });
});

describe('真 R2 一致性的拆分:main + fm08 恰好覆盖对象后端的适用集合', () => {
  const all = applicableIds('base_bound', 'object');
  it('并集 = 适用集合,不相交;fm08 只有 FM08', () => {
    const { main, fm08 } = CONF_REAL_IDS;
    expect(fm08).toEqual(['FM08']);
    expect(main.filter((id) => fm08.includes(id))).toEqual([]);
    expect([...main, ...fm08].sort()).toEqual([...all].sort());
    expect(selectIds(all, main)).toEqual(main);
  });
  it('main 的集合固定(冻结表之外的独立钉)', () => {
    expect([...CONF_REAL_IDS.main].sort()).toEqual(
      [
        'CF01',
        'CF02',
        'CF03',
        'CF04',
        'CF05b',
        'CF06',
        'CF07',
        'CF08',
        'CF09',
        'CF10',
        'FM01',
        'FM02',
        'FM03',
        'FM04',
        'FM05',
        'FM06',
        'FM07',
        'FM09',
        'FM10',
        'FM11',
        'FM13',
        'FM14',
        'FM15',
        'FM16',
        'FM17',
        'FM18',
        'FM19',
      ].sort(),
    );
  });
  it('p1–p5 五份:各自非空、互不相交、并集 = main(作业逐份跑,不许丢项)', () => {
    expect(Object.keys(CONF_REAL_PARTS)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    const parts = CONF_PARTS.map((p) => CONF_REAL_PARTS[p]);
    for (const [i, ids] of parts.entries()) {
      expect(ids.length, CONF_PARTS[i]).toBeGreaterThan(0);
      expect(selectIds(all, ids), CONF_PARTS[i]).toEqual(ids);
      expect(CONF_REAL_IDS[CONF_PARTS[i]!]).toEqual(ids);
    }
    const flat = parts.flat();
    expect(new Set(flat).size).toBe(flat.length);
    expect([...flat].sort()).toEqual([...CONF_REAL_IDS.main].sort());
    expect(flat).not.toContain('FM08');
  });
  it('单条用例时限:都是正整数且不超过计时器上限;FM08 的不短于 main 的', () => {
    for (const v of Object.values(CONF_REAL_TIMEOUT_MS))
      expect(Number.isSafeInteger(v) && v > 0 && v <= 2_147_483_647).toBe(true);
    expect(CONF_REAL_TIMEOUT_MS.fm08).toBeGreaterThanOrEqual(CONF_REAL_TIMEOUT_MS.main);
  });
});

describe('M-OREAL-CONF-MODE / M-OREAL-CONF-PART:拆分模式只认未设 / 空(main)、fm08 与 p1–p5', () => {
  it('合法值', () => {
    expect(readConfMode({})).toBe('main');
    expect(readConfMode({ [OBJ_REAL_CONF_VAR]: '' })).toBe('main');
    expect(readConfMode({ [OBJ_REAL_CONF_VAR]: 'fm08' })).toBe('fm08');
    for (const p of ['p1', 'p2', 'p3', 'p4', 'p5'])
      expect(readConfMode({ [OBJ_REAL_CONF_VAR]: p })).toBe(p);
  });
  it('其余值加载即抛(不当 main 跑),消息只带变量名', () => {
    for (const v of ['FM08', 'main', 'all', ' fm08', 'fm08 ', '1', 'p0', 'p6', 'P1', 'p1 ', 'p']) {
      let e: unknown;
      try {
        readConfMode({ [OBJ_REAL_CONF_VAR]: v });
      } catch (x) {
        e = x;
      }
      expect(e, v).toBeInstanceOf(ObjectRealConfigError);
      expect((e as Error).message, v).toBe(`object-real: switch_value (${OBJ_REAL_CONF_VAR})`);
    }
  });
});

describe('真 R2 一致性入口按模式选子集,只登记一次', () => {
  it('入口文件', () => {
    const src = readFileSync(
      new URL('../object-real/conformance.test.ts', import.meta.url),
      'utf8',
    );
    expect(src.match(/describeObjectConformance\(/g)).toHaveLength(1);
    expect(src.match(/name: 'object-real'/g)).toHaveLength(1);
    expect(src.match(/ids: CONF_REAL_IDS\[mode\]/g)).toHaveLength(1);
    expect(src.match(/readConfMode\(process\.env\)/g)).toHaveLength(1);
    // 原语的错误在接线处投影(一致性套件把拒绝直接交给测试框架)
    expect(src).toMatch(/projectingStore\(prefixedStore\(run\.w\.publisherVersions\(\), space\)\)/);
    expect(src).not.toMatch(/'object-fake'|'object-emulated'/);
  });
});
