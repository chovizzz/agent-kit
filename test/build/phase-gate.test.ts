/**
 * M13-8 发版闸纯函数(W0-44):scripts/lib/phase-gate.mjs 与 scripts/lib/tgz-digest.mjs。
 * 判据全部 fail-closed:读不到 / 不一致 / 未提供 = 拒;任何输入都不抛异常。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  extractPhaseSentinels,
  parseCanonicalPhase,
  phaseGateViolations,
  phaseStaticAssess,
  type PhaseGateInput,
} from '../../scripts/lib/phase-gate.mjs';
import { digestViolations, isSha256Hex, sha256Hex } from '../../scripts/lib/tgz-digest.mjs';

const buf = (s: string): Buffer => Buffer.from(s, 'utf8');
const sentinelText = (v: string): string => `const s = "@@RSI_AUTO_PHASE=${v}@@";\n`;
const codesOf = (v: readonly string[]): string[] => v.map((x) => x.split(':')[0] as string);
const ok = (phase: number): PhaseGateInput['runtime'] => ({ ok: true, phase });

describe('M13-8 parseCanonicalPhase:规范十进制非负整数', () => {
  it('合法', () => {
    expect(parseCanonicalPhase('0')).toBe(0);
    expect(parseCanonicalPhase('2')).toBe(2);
    expect(parseCanonicalPhase('9')).toBe(9);
    expect(parseCanonicalPhase('10')).toBe(10);
  });
  it('非法:前导零 / 负号 / 小数 / 空 / 空白 / 十六进制 / 超长 / 非字符串', () => {
    for (const bad of ['01', '-1', '1.5', '', ' 1', '1 ', '0x1', '１', '1234567890', '+1', 'NaN']) {
      expect(parseCanonicalPhase(bad), JSON.stringify(bad)).toBeUndefined();
    }
    for (const bad of [0, 1, null, undefined, {}, [], true]) {
      expect(parseCanonicalPhase(bad)).toBeUndefined();
    }
  });
});

describe('M13-8 extractPhaseSentinels:只数 dist 下的 js,不数 .map / .d.ts / 其它路径', () => {
  it('同一文件两处、不同 chunk 各一处:按出现次数全部计入', () => {
    const files = [
      { path: 'dist/main.js', bytes: buf(sentinelText('0') + sentinelText('0')) },
      { path: 'dist/chunks/a.js', bytes: buf(sentinelText('0')) },
      { path: 'dist/chunks/b.mjs', bytes: buf(sentinelText('2')) },
      { path: 'dist/chunks/c.cjs', bytes: buf(sentinelText('3')) },
    ];
    expect(extractPhaseSentinels(files).sort()).toEqual(['0', '0', '0', '2', '3']);
  });
  it('.map / .d.ts / 包根其它文件 / 非 dist 目录里的同形文本不计', () => {
    const files = [
      { path: 'dist/main.js.map', bytes: buf(sentinelText('7')) },
      { path: 'dist/types.d.ts', bytes: buf(sentinelText('7')) },
      { path: 'README.md', bytes: buf(sentinelText('7')) },
      { path: 'payload/x.js', bytes: buf(sentinelText('7')) },
      { path: 'distx/main.js', bytes: buf(sentinelText('7')) },
      { path: 'dist/main.js', bytes: buf(sentinelText('0')) },
    ];
    expect(extractPhaseSentinels(files)).toEqual(['0']);
  });
  it('形态不全的同形文本(无结尾 / 含换行 / 过长)不是哨兵;非法值照样提取出来交给闸判 INVALID', () => {
    const files = [
      { path: 'dist/a.js', bytes: buf('@@RSI_AUTO_PHASE=1') },
      { path: 'dist/b.js', bytes: buf('@@RSI_AUTO_PHASE=1\n@@') },
      { path: 'dist/c.js', bytes: buf(`@@RSI_AUTO_PHASE=${'9'.repeat(40)}@@`) },
      { path: 'dist/d.js', bytes: buf(sentinelText('x1')) },
      { path: 'dist/e.js', bytes: buf(sentinelText('')) },
    ];
    expect(extractPhaseSentinels(files).sort()).toEqual(['', 'x1']);
  });
  it('路径含 U+2028 / U+2029 / 换行的 dist/*.js 也计入哨兵(不得因正则 `.` 不匹配行终止符而漏计 → MULTI)', () => {
    for (const name of ['dist/a\u2028b.js', 'dist/a\u2029b.js', 'dist/a\nb.js']) {
      const files = [
        { path: 'dist/main.js', bytes: buf(sentinelText('0')) },
        { path: name, bytes: buf(sentinelText('0')) },
      ];
      const got = extractPhaseSentinels(files);
      expect(got, JSON.stringify(name)).toEqual(['0', '0']);
      expect(
        codesOf(phaseGateViolations({ phaseCount: 10, expectedPhase: 0, sentinels: got })),
      ).toEqual(['REL_PHASE_MULTI']);
    }
  });
  it('入参缺失 / 非数组 / 条目畸形:不抛;畸形条目产出一个非法占位值(使闸拒绝而不是静默忽略)', () => {
    expect(extractPhaseSentinels(undefined)).toEqual([]);
    expect(extractPhaseSentinels(null as never)).toEqual([]);
    // 逐项把畸形条目与一个有效哨兵配对:有效哨兵本身可通过闸,畸形条目的占位值必须让下游拒绝(不得被静默跳过后放行)
    const valid = { path: 'dist/main.js', bytes: buf(sentinelText('0')) };
    expect(
      phaseGateViolations({
        phaseCount: 10,
        expectedPhase: 0,
        sentinels: extractPhaseSentinels([valid]),
      }),
    ).toEqual([]);
    const malformed: ReadonlyArray<readonly [string, unknown]> = [
      ['dist js 但 bytes 不是字节', { path: 'dist/other.js', bytes: 'not bytes' }],
      ['条目是 null', null],
      ['缺 path 的对象', { bytes: buf(sentinelText('0')) }],
      ['path 不是字符串', { path: 5, bytes: buf(sentinelText('0')) }],
    ];
    for (const [label, entry] of malformed) {
      const got = extractPhaseSentinels([valid, entry as never]);
      expect(got.length, label).toBeGreaterThan(1);
      const placeholders = got.slice(1);
      for (const w of placeholders) expect(parseCanonicalPhase(w), label).toBeUndefined();
      const v = phaseGateViolations({ phaseCount: 10, expectedPhase: 0, sentinels: got });
      expect(v.length, label).toBeGreaterThan(0);
    }
  });
});

describe('M13-8 phaseGateViolations:例表', () => {
  /** 预期相位(同一检出的构建期常量)缺省取与哨兵相同,各用例只改被测的那一处 */
  const gv = (
    sentinels: readonly string[],
    extra: Partial<PhaseGateInput> = {},
  ): readonly string[] =>
    phaseGateViolations({
      phaseCount: 10,
      expectedPhase: parseCanonicalPhase(sentinels[0]) ?? 0,
      sentinels,
      ...extra,
    });
  it('0 通过(V0 不读运行期,显式例外)', () => {
    expect(gv(['0'])).toEqual([]);
  });
  it('1 → 只 REL_PHASE_V1A(无论构建期常量是 0 还是 1)', () => {
    expect(codesOf(gv(['1'], { runtime: ok(1) }))).toEqual(['REL_PHASE_V1A']);
    expect(codesOf(gv(['1'], { expectedPhase: 0 }))).toEqual(['REL_PHASE_V1A']);
  });
  it('没有哨兵 → 只 REL_PHASE_UNREADABLE', () => {
    expect(codesOf(gv([], { expectedPhase: 0 }))).toEqual(['REL_PHASE_UNREADABLE']);
  });
  it('多个哨兵(含同值)→ 只 REL_PHASE_MULTI', () => {
    expect(codesOf(gv(['0', '0']))).toEqual(['REL_PHASE_MULTI']);
    expect(codesOf(gv(['0', '2']))).toEqual(['REL_PHASE_MULTI']);
  });
  it('非法值 / 越界 → 只 REL_PHASE_INVALID(合法下标取 ORDER 长度内)', () => {
    for (const s of ['99', '-1', '1.5', '01', '', 'x', '10']) {
      expect(codesOf(gv([s], { expectedPhase: 0 })), s).toEqual(['REL_PHASE_INVALID']);
    }
    // 非字符串元素(含 BigInt / Symbol / 对象):返回编码拒绝,不抛
    for (const odd of [1n, Symbol('s'), { a: 1 }, null, 7]) {
      expect(codesOf(gv([odd as never], { expectedPhase: 0 })), String(typeof odd)).toEqual([
        'REL_PHASE_INVALID',
      ]);
    }
  });
  it('构建期、运行期均为 10 时 `1e1` 仍拒(不得被读成 10;phaseCount 取 11 使 10 合法)', () => {
    const v = phaseGateViolations({
      phaseCount: 11,
      expectedPhase: 10,
      sentinels: ['1e1'],
      runtime: ok(10),
    });
    expect(codesOf(v)).toEqual(['REL_PHASE_INVALID']);
    // 对照:同样条件下规范写法 `10` 通过
    expect(
      phaseGateViolations({
        phaseCount: 11,
        expectedPhase: 10,
        sentinels: ['10'],
        runtime: ok(10),
      }),
    ).toEqual([]);
  });
  it('哨兵与同一检出的构建期常量不一致 → 只 REL_PHASE_MISMATCH(V0 例外不能借「哨兵为 0」绕过)', () => {
    expect(codesOf(gv(['0'], { expectedPhase: 2 }))).toEqual(['REL_PHASE_MISMATCH']);
    expect(codesOf(gv(['0'], { expectedPhase: 1 }))).toEqual(['REL_PHASE_MISMATCH']);
    expect(codesOf(gv(['2'], { expectedPhase: 0, runtime: ok(2) }))).toEqual([
      'REL_PHASE_MISMATCH',
    ]);
  });
  it('2 / 9:运行期一致才通过;不一致 → REL_PHASE_MISMATCH;读不到 → REL_PHASE_UNREADABLE', () => {
    for (const n of [2, 9]) {
      const s = String(n);
      expect(gv([s], { runtime: ok(n) })).toEqual([]);
      expect(codesOf(gv([s], { runtime: ok(n + 1) }))).toEqual(['REL_PHASE_MISMATCH']);
      expect(codesOf(gv([s]))).toEqual(['REL_PHASE_UNREADABLE']);
      // `ok:false` 时哪怕带着与哨兵相等 / 不等的 phase 也必须拒(只认 ok === true 的读数;变异 g8 曾因缺这两例存活)
      for (const rt of [
        { ok: false },
        { ok: false, phase: n },
        { ok: false, phase: n + 1 },
        { ok: true },
        { ok: true, phase: String(n) },
        {},
      ]) {
        expect(codesOf(gv([s], { runtime: rt as never })), JSON.stringify(rt)).toEqual([
          'REL_PHASE_UNREADABLE',
        ]);
      }
    }
  });
  it('phaseCount / expectedPhase 缺失或非法 → 只 REL_PHASE_ORDER_UNKNOWN(取不到构建期事实 = 拒)', () => {
    for (const pc of [undefined, 0, -1, 1.5, Number.NaN, '10' as never, null as never]) {
      expect(codesOf(gv(['0'], { phaseCount: pc })), String(pc)).toEqual([
        'REL_PHASE_ORDER_UNKNOWN',
      ]);
    }
    for (const ep of [undefined, -1, 1.5, 10, Number.NaN, '0' as never, null as never]) {
      expect(codesOf(gv(['0'], { expectedPhase: ep })), String(ep)).toEqual([
        'REL_PHASE_ORDER_UNKNOWN',
      ]);
    }
  });
  it('整个入参缺失 / 非对象 / 缺字段 / 字段类型错:拒且不抛', () => {
    for (const bad of [
      undefined,
      null,
      0,
      'x',
      [],
      {},
      { sentinels: ['0'] },
      { phaseCount: 10 },
      { phaseCount: 10, sentinels: ['0'] },
    ]) {
      const v = phaseGateViolations(bad as never);
      expect(v.length, JSON.stringify(bad)).toBeGreaterThan(0);
    }
    expect(
      phaseGateViolations({ phaseCount: 10, expectedPhase: 0, sentinels: 'abc' as never }).length,
    ).toBe(1);
  });
});

describe('M13-8 phaseGateViolations:属性', () => {
  // 样本自带独立的期望分类(canon:规范相位值,非规范 = undefined),预言机不调用生产解析器
  interface Sample {
    raw: string;
    canon: number | undefined;
  }
  const sampleArb: fc.Arbitrary<Sample> = fc.oneof(
    fc.integer({ min: 0, max: 14 }).map((n): Sample => ({ raw: String(n), canon: n })),
    fc
      .constantFrom('', '01', '-1', '1.5', 'x', '00', '1e1', ' 2')
      .map((raw): Sample => ({ raw, canon: undefined })),
  );
  const runtimeArb = fc.oneof(
    fc.constant(undefined),
    fc.constant({ ok: false }),
    fc.record({ ok: fc.constant(true), phase: fc.integer({ min: -2, max: 14 }) }),
    fc.record({ ok: fc.constant(true), phase: fc.constantFrom('2', null, 2.5) }),
  );
  const passes = (
    s: readonly Sample[],
    phaseCount: number,
    expected: number,
    rt: { ok?: boolean; phase?: unknown } | undefined,
  ): boolean => {
    if (expected < 0 || expected >= phaseCount) return false;
    if (s.length !== 1) return false;
    const v = s[0]?.canon;
    if (v === undefined || v >= phaseCount || v === 1) return false;
    if (v !== expected) return false;
    if (v === 0) return true;
    return rt?.ok === true && rt.phase === v;
  };
  const expectedArb = fc.integer({ min: -1, max: 13 });

  it('通过当且仅当:恰一个、规范、在 ORDER 内、≠1、等于构建期常量、(≥2 时)运行期读到且相等', () => {
    fc.assert(
      fc.property(
        fc.array(sampleArb, { maxLength: 3 }),
        fc.integer({ min: 1, max: 12 }),
        expectedArb,
        runtimeArb,
        (s, phaseCount, expectedPhase, rt) => {
          const v = phaseGateViolations({
            sentinels: s.map((x) => x.raw),
            phaseCount,
            expectedPhase,
            runtime: rt,
          });
          expect(v.length === 0).toBe(passes(s, phaseCount, expectedPhase, rt));
        },
      ),
      { numRuns: 800 },
    );
  });

  it('违规必有稳定码前缀,且恰一个码(分类互斥)', () => {
    fc.assert(
      fc.property(
        fc.array(sampleArb, { maxLength: 3 }),
        fc.integer({ min: 1, max: 12 }),
        expectedArb,
        runtimeArb,
        (s, phaseCount, expectedPhase, rt) => {
          const v = phaseGateViolations({
            sentinels: s.map((x) => x.raw),
            phaseCount,
            expectedPhase,
            runtime: rt,
          });
          for (const line of v) expect(line).toMatch(/^REL_PHASE_[A-Z0-9_]+: /);
          expect(v.length).toBeLessThanOrEqual(1);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('同值重复一定被拒(取第一个值的变异不得存活)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 9 }), fc.integer({ min: 2, max: 5 }), (n, k) => {
        const s = Array.from({ length: k }, () => String(n));
        const v = phaseGateViolations({
          sentinels: s,
          phaseCount: 10,
          expectedPhase: n,
          runtime: ok(n),
        });
        expect(codesOf(v)).toEqual(['REL_PHASE_MULTI']);
      }),
    );
  });

  it('任意垃圾入参都不抛、都拒', () => {
    fc.assert(
      fc.property(fc.anything(), (x) => {
        const v = phaseGateViolations(x as never);
        expect(Array.isArray(v)).toBe(true);
        expect(v.length).toBeGreaterThan(0);
      }),
      { numRuns: 300 },
    );
  });
});

describe('M13-8 摘要:tgz-digest', () => {
  it('sha256Hex 与已知向量一致;isSha256Hex 只认 64 位小写十六进制', () => {
    expect(sha256Hex(buf('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(isSha256Hex(sha256Hex(buf('x')))).toBe(true);
    for (const bad of [
      '',
      'A'.repeat(64),
      'a'.repeat(63),
      'a'.repeat(65),
      'g'.repeat(64),
      null,
      1,
    ]) {
      expect(isSha256Hex(bad), String(bad)).toBe(false);
    }
  });
  it('属性:同字节通过;任意一位翻转 / 期望缺失 / 格式错 / 字节读不到 → 恰一条 REL_DIGEST_MISMATCH', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 64 }), fc.nat(), (arr, i) => {
        const bytes = Buffer.from(arr);
        const good = sha256Hex(bytes);
        expect(digestViolations(good, bytes)).toEqual([]);
        const flipped = Buffer.from(arr);
        const at = i % flipped.length;
        flipped[at] = (flipped[at] as number) ^ 1;
        expect(codesOf(digestViolations(good, flipped))).toEqual(['REL_DIGEST_MISMATCH']);
        for (const exp of [undefined, '', good.toUpperCase(), good.slice(1), `${good}0`, 5]) {
          expect(codesOf(digestViolations(exp, bytes)), String(exp)).toEqual([
            'REL_DIGEST_MISMATCH',
          ]);
        }
        expect(codesOf(digestViolations(good, undefined))).toEqual(['REL_DIGEST_MISMATCH']);
        expect(codesOf(digestViolations(good, 'text'))).toEqual(['REL_DIGEST_MISMATCH']);
      }),
      { numRuns: 100 },
    );
  });
});

describe('M13-8 phaseStaticAssess:静态三态(不执行包内代码就能定的)', () => {
  const facts = { phaseCount: 10, expectedPhase: 0 };
  it('哨兵 0 且等于构建期:通过且无需运行期', () => {
    expect(phaseStaticAssess({ ...facts, sentinels: ['0'] })).toEqual({
      violations: [],
      needsRuntime: false,
    });
  });
  it('哨兵 ≥ 2 且等于构建期:静态通过、需要运行期;与 phaseGateViolations(无 runtime)的 UNREADABLE 区分开', () => {
    for (const n of [2, 9]) {
      const input = { phaseCount: 10, expectedPhase: n, sentinels: [String(n)] };
      expect(phaseStaticAssess(input)).toEqual({ violations: [], needsRuntime: true });
      expect(codesOf(phaseGateViolations(input))).toEqual(['REL_PHASE_UNREADABLE']);
    }
  });
  it('静态违规 = 已足以拒绝(needsRuntime 恒假):缺哨兵 / 多个 / 非法 / 1 / 与构建期不等 / 构建期事实缺失 / 非对象输入', () => {
    const cases: [string, unknown, string][] = [
      ['缺哨兵(同码 UNREADABLE 也是静态)', { ...facts, sentinels: [] }, 'REL_PHASE_UNREADABLE'],
      ['多个', { ...facts, sentinels: ['0', '0'] }, 'REL_PHASE_MULTI'],
      ['非法', { ...facts, sentinels: ['01'] }, 'REL_PHASE_INVALID'],
      ['1', { ...facts, sentinels: ['1'] }, 'REL_PHASE_V1A'],
      ['不等', { phaseCount: 10, expectedPhase: 3, sentinels: ['2'] }, 'REL_PHASE_MISMATCH'],
      ['事实缺失', { sentinels: ['2'] }, 'REL_PHASE_ORDER_UNKNOWN'],
      ['null', null, 'REL_PHASE_ORDER_UNKNOWN'],
    ];
    for (const [name, input, code] of cases) {
      const r = phaseStaticAssess(input as never);
      expect(codesOf(r.violations), name).toEqual([code]);
      expect(r.needsRuntime, name).toBe(false);
    }
  });
  it('取值会抛异常的输入(getter / Proxy / 展开抛错)= 静态拒绝,不抛给调用方,needsRuntime 为假', () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const getterInput = { phaseCount: 10, expectedPhase: 0 };
    Object.defineProperty(getterInput, 'sentinels', { enumerable: true, get: boom });
    const proxyInput = new Proxy({}, { get: boom, ownKeys: boom });
    const throwsOnSpread = { ...facts, sentinels: ['0'] };
    Object.defineProperty(throwsOnSpread, 'extra', { enumerable: true, get: boom });
    for (const input of [getterInput, proxyInput, throwsOnSpread]) {
      const r = phaseStaticAssess(input as never);
      expect(codesOf(r.violations)).toEqual(['REL_PHASE_ORDER_UNKNOWN']);
      expect(r.needsRuntime).toBe(false);
    }
    // phaseGateViolations 只解构四个已知键:读键抛错的输入必拒;
    // 仅在「展开」时才抛的多余键不会被它读到(不是异常路径),故不对 throwsOnSpread 断言它
    for (const input of [getterInput, proxyInput]) {
      expect(codesOf(phaseGateViolations(input as never))).toEqual(['REL_PHASE_ORDER_UNKNOWN']);
    }
  });
});
