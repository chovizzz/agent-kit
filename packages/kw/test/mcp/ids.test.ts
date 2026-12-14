import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  checkCursor,
  checkFactId,
  checkLimit,
  checkPageId,
  checkQuery,
  checkReleaseId,
} from '../../src/mcp/ids.js';
import { NON_LOGICAL_IDS, relId } from '../helpers/mcp-env.js';

describe('KW3 ids:逻辑 ID 文法(L1 第一道闸)', () => {
  it('正:登记形态的页面 id / 事实 id / 版本 id 通过', () => {
    for (const p of [
      'index.md',
      'SKILL.md',
      'conflicts.md',
      'conflicts.p2.md',
      'entities/task/a-1111.md',
      'entities/task/foo-1a2b3c4d.p2.md',
    ])
      expect(checkPageId(p), p).toEqual({ ok: true, value: p });
    for (const f of ['f-1', 'f-t000', 'f-' + 'a'.repeat(24)])
      expect(checkFactId(f), f).toEqual({ ok: true, value: f });
    for (const r of ['r-g1-v0', 'r1', 'abc.def_1-2'])
      expect(checkReleaseId(r), r).toEqual({ ok: true, value: r });
  });

  it('负:路径穿越 / URL / 对象 key / 控制字符 / 全角 / 超长等一律拒(页面 id)', () => {
    // 「对象 key」形态 releases/<id>/index.md 文法上是合法的逻辑 id 形状,由「已登记集合」那一道拒(见 tools.test)
    const grammarOnly = NON_LOGICAL_IDS.filter((s) => !s.startsWith('releases/'));
    for (const s of [...grammarOnly, 'a./b.md', 'a..b.md', 'x.md.md/', '.md', 'a/.md'])
      expect(checkPageId(s).ok, JSON.stringify(s)).toBe(false);
    expect(checkPageId(`releases/${relId(1)}/index.md`).ok).toBe(true);
  });

  it('负:非字符串输入(数字 / null / 对象 / 数组 / 布尔)一律拒', () => {
    for (const v of [
      1,
      null,
      undefined,
      {},
      [],
      ['index.md'],
      true,
      { toString: () => 'index.md' },
    ]) {
      expect(checkPageId(v).ok).toBe(false);
      expect(checkFactId(v).ok).toBe(false);
      expect(checkReleaseId(v).ok).toBe(false);
      expect(checkQuery(v).ok).toBe(false);
      expect(checkCursor(v).ok).toBe(false);
    }
  });

  it('负:事实 id 与版本 id 的畸形输入', () => {
    for (const f of [
      'f-',
      'F-1',
      'f-1/../x',
      'f-1 ',
      'f-' + 'a'.repeat(65),
      'facts.json',
      '../f-1',
    ])
      expect(checkFactId(f).ok, f).toBe(false);
    for (const r of [
      '',
      '.',
      '..',
      '.quarantine-x-1',
      'a/b',
      'a\\b',
      'a..b',
      'a.',
      '../x',
      'x'.repeat(129),
      'r 1',
    ])
      expect(checkReleaseId(r).ok, r).toBe(false);
  });

  it('limit:1..20 整数;越界 / 小数 / 字符串 / NaN 一律拒', () => {
    for (const n of [1, 10, 20]) expect(checkLimit(n)).toEqual({ ok: true, value: n });
    for (const v of [0, -1, 21, 1.5, '5', null, NaN, Infinity, -Infinity, 1e9, true, [], {}])
      expect(checkLimit(v).ok, String(v)).toBe(false);
  });

  it('cursor:规范十进制(无前导零,<= 6 位);其余拒', () => {
    expect(checkCursor('0')).toEqual({ ok: true, value: 0 });
    expect(checkCursor('123456')).toEqual({ ok: true, value: 123456 });
    for (const v of ['00001', '01', '-1', '1.5', '1e3', '', ' 1', '1234567', 'a', 5, null])
      expect(checkCursor(v).ok, String(v)).toBe(false);
  });

  it('query:trim 后非空、无控制字符(含 DEL / C1 / U+2028)、<= 256 字符、<= 8 词', () => {
    const ok = checkQuery('  Hello World  ');
    expect(ok).toEqual({ ok: true, value: { text: 'hello world', terms: ['hello', 'world'] } });
    for (const v of [
      '',
      '   ',
      'a\u0000b',
      'a\nb',
      'a\tb',
      'a\u007fb',
      'a\u0085b',
      'a\u2028b',
      'x'.repeat(257),
      'a b c d e f g h i',
    ])
      expect(checkQuery(v).ok, JSON.stringify(v)).toBe(false);
    expect(checkQuery('x'.repeat(256)).ok).toBe(true);
    // NFKC 会把连字展开(1 -> 3 字符):归一化后超长同样拒
    expect(checkQuery('\ufb03'.repeat(100)).ok).toBe(false);
    expect(checkQuery('\ufb03'.repeat(80)).ok).toBe(true);
    expect(checkQuery('a b c d e f g h').ok).toBe(true);
  });

  it('拒绝原因是固定短码,不回显输入', () => {
    const probe = 'PROBE-' + 'z'.repeat(20) + '../';
    for (const r of [
      checkPageId(probe),
      checkFactId(probe),
      checkReleaseId(probe),
      checkCursor(probe),
    ]) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/^[a-z_]{1,20}$/);
    }
  });
});

describe('KW3 ids 属性(fast-check)', () => {
  it('任意字符串:checkPageId 不抛;通过 => 无 .. / 反斜杠 / 冒号 / 百分号 / 前导斜杠 / 控制字符,以 .md 结尾', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (s) => {
        const r = checkPageId(s);
        if (!r.ok) return true;
        const hasBad = /[\\:%\u0000-\u001f\u007f]/.test(s);
        return (
          !s.includes('..') &&
          !hasBad &&
          !s.startsWith('/') &&
          !s.includes('//') &&
          s.endsWith('.md') &&
          s.length <= 256
        );
      }),
      { numRuns: 500 },
    );
  });

  it('任意字符串:checkReleaseId / checkFactId 通过 => 只含 [A-Za-z0-9._-],无斜杠', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (s) => {
        const a = checkReleaseId(s);
        const b = checkFactId(s);
        return (
          (!a.ok || (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s) && !s.includes('..'))) &&
          (!b.ok || /^f-[A-Za-z0-9]+$/.test(s))
        );
      }),
      { numRuns: 500 },
    );
  });

  it('任意 JSON 值作各校验器的输入:从不抛', () => {
    fc.assert(
      fc.property(fc.anything(), (v) => {
        for (const f of [
          checkPageId,
          checkFactId,
          checkReleaseId,
          checkLimit,
          checkCursor,
          checkQuery,
        ])
          f(v);
        return true;
      }),
      { numRuns: 300 },
    );
  });
});
