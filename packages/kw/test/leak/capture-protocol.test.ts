import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CREATED_NAMES,
  DIR_ENV_OF,
  NAME_OF,
  PROTOCOL_VERSION,
  RUN_ID_RE,
  encodeHelperConfig,
  encodeReport,
  isAbsCanonical,
  parseHelperConfig,
  parseReport,
  type CreatedIdent,
  type HelperConfig,
  type HelperReport,
} from '../../src/adapters/capture-protocol.js';
import { RUN_ID_RE as SEAL_RUN_ID_RE } from '../../src/leakscan/records.js';
import { CAPTURE_CHANNELS } from '../../src/ports/capture.js';

const ident = fc.nat({ max: 2 ** 31 }).map(String);
const created = (kind: 'file' | 'dir') =>
  fc.record({ dev: ident, ino: ident, kind: fc.constant(kind) });

const okReport: fc.Arbitrary<HelperReport> = fc
  .record({
    exit_code: fc.option(fc.integer({ min: 0, max: 255 }), { nil: null }),
    signal: fc.option(fc.constantFrom('SIGKILL', 'SIGTERM', 'SIGHUP'), { nil: null }),
    pgid: fc.integer({ min: 2, max: 4_000_000 }),
    run: fc.record({ dev: ident, ino: ident }),
    files: fc.tuple(created('file'), created('file')),
    dirs: fc.tuple(created('dir'), created('dir'), created('dir'), created('dir')),
  })
  .map((x) => {
    const all: CreatedIdent[] = [...x.files, ...x.dirs];
    const ids: Record<string, CreatedIdent> = {};
    CREATED_NAMES.forEach((n, i) => (ids[n] = all[i] as CreatedIdent));
    return {
      v: 1,
      ok: true,
      exit_code: x.exit_code,
      signal: x.signal,
      pgid: x.pgid,
      created: [...CREATED_NAMES],
      group_gone: true,
      run_dir: x.run,
      ids,
    } as HelperReport;
  });
const failReport: fc.Arbitrary<HelperReport> = fc.record({
  v: fc.constant(1 as const),
  ok: fc.constant(false as const),
  reason: fc.constantFrom(...(['launch_refused', 'aborted', 'capture_failed'] as const)),
  group_gone: fc.boolean(),
}) as fc.Arbitrary<HelperReport>;

describe('采集协议:常量与形状', () => {
  it('6 个相对名互异,顺序与频道序一致;4 个目录环境变量名固定', () => {
    expect(CREATED_NAMES).toEqual(CAPTURE_CHANNELS.map((c) => NAME_OF[c]));
    expect(new Set(CREATED_NAMES).size).toBe(6);
    expect(DIR_ENV_OF).toEqual({
      logs: 'KW_CAPTURE_LOGS',
      error_output: 'KW_CAPTURE_ERROR_OUTPUT',
      batch_artifacts: 'KW_CAPTURE_BATCH_ARTIFACTS',
      pr_draft: 'KW_CAPTURE_PR_DRAFT',
    });
    expect(PROTOCOL_VERSION).toBe(1);
  });
  it('run_id 正则与封存层(records.ts)同一口径(适配器不得引 leakscan/,由本用例钉住一致)', () => {
    expect(RUN_ID_RE.source).toBe(SEAL_RUN_ID_RE.source);
    fc.assert(
      fc.property(
        fc.string({ maxLength: 80 }),
        (s) => RUN_ID_RE.test(s) === SEAL_RUN_ID_RE.test(s),
      ),
      { numRuns: 300 },
    );
    for (const ok of ['a', 'a-b', '0', 'run-1', 'a'.repeat(64)])
      expect(RUN_ID_RE.test(ok), ok).toBe(true);
    for (const bad of ['', 'A', '-a', 'a_b', 'a/b', '../x', 'a b', 'a'.repeat(65), 'é', 'a\n'])
      expect(RUN_ID_RE.test(bad), JSON.stringify(bad)).toBe(false);
  });
  it('isAbsCanonical:绝对规范路径;相对 / 根 / 空分量 / . / .. / NUL 都拒', () => {
    expect(isAbsCanonical('/a/b')).toBe(true);
    for (const bad of [
      '',
      '/',
      'a/b',
      '/a//b',
      '/a/',
      '/a/./b',
      '/a/../b',
      '/a\0b',
      7,
      null,
      undefined,
    ])
      expect(isAbsCanonical(bad), String(bad)).toBe(false);
  });
});

describe('采集协议:报告行(严格解析,重新构造)', () => {
  it('属性:合法报告编码后再解析得到同一份;恰一行、以换行结尾', () => {
    fc.assert(
      fc.property(fc.oneof(okReport, failReport), (r) => {
        const text = encodeReport(r);
        expect(text.endsWith('\n') && text.indexOf('\n') === text.length - 1).toBe(true);
        expect(parseReport(text)).toEqual(r);
      }),
      { numRuns: 200 },
    );
  });
  it('属性:任意字符串都不会被当成报告(乱码 / 缺换行 / 多行)', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => parseReport(s) === null),
      {
        numRuns: 300,
      },
    );
  });
  it('属性(负例):在合法报告上加键 / 删键 / 改版本 / 去换行 / 尾随内容 / 插入第二行,都解析为 null', () => {
    fc.assert(
      fc.property(fc.oneof(okReport, failReport), fc.nat({ max: 5 }), (r, which) => {
        const text = encodeReport(r);
        const obj = JSON.parse(text) as Record<string, unknown>;
        const keys = Object.keys(obj);
        const mutated = [
          JSON.stringify({ ...obj, extra: 1 }) + '\n',
          JSON.stringify(Object.fromEntries(keys.slice(1).map((k) => [k, obj[k]]))) + '\n',
          JSON.stringify({ ...obj, v: 2 }) + '\n',
          text.slice(0, -1),
          text + 'x',
          text + text,
        ][which] as string;
        expect(parseReport(mutated), `case ${which}`).toBeNull();
      }),
      { numRuns: 200 },
    );
  });
  it('逐字段负例:ok:true 的每个字段被改坏即拒;group_gone 必须为 true', () => {
    const good = JSON.parse(
      encodeReport({
        v: 1,
        ok: true,
        exit_code: 0,
        signal: null,
        pgid: 4242,
        created: [...CREATED_NAMES],
        group_gone: true,
        run_dir: { dev: '1', ino: '2' },
        ids: Object.fromEntries(
          CREATED_NAMES.map((n, i) => [
            n,
            { dev: '1', ino: String(10 + i), kind: i < 2 ? 'file' : 'dir' },
          ]),
        ),
      }),
    ) as Record<string, unknown>;
    expect(parseReport(JSON.stringify(good) + '\n')).not.toBeNull();
    const bads: Array<Record<string, unknown>> = [
      { group_gone: false },
      { pgid: 1 },
      { pgid: 0 },
      { pgid: -5 },
      { pgid: 1.5 },
      { exit_code: '0' },
      { exit_code: 1.5 },
      { signal: 'sigkill' },
      { signal: 'KILL' },
      { created: [...CREATED_NAMES].reverse() },
      { created: CREATED_NAMES.slice(1) },
      { run_dir: { dev: 'x', ino: '2' } },
      { run_dir: { dev: '1', ino: '2', extra: 1 } },
      { ids: {} },
      { ids: { ...(good['ids'] as object), extra: { dev: '1', ino: '1', kind: 'dir' } } },
      { ids: { ...(good['ids'] as object), 'stdout.cap': { dev: '1', ino: '1', kind: 'link' } } },
    ];
    for (const b of bads)
      expect(parseReport(JSON.stringify({ ...good, ...b }) + '\n'), JSON.stringify(b)).toBeNull();
  });
  it('过长的报告被拒', () => {
    expect(parseReport('x'.repeat(20000) + '\n')).toBeNull();
  });
});

const GOOD_CFG: HelperConfig = {
  v: 1,
  run_id: 'run-1',
  run_dir: '/c/run-1',
  run_dev: '12',
  run_ino: '34',
  expect_real: '/c/run-1',
  tool_repo_root: '/repo',
  child_file: '/bin/node',
  child_args: ['a', 'b'],
  child_cwd: '/w',
  group_wait_ms: 1000,
  kill_wait_ms: 1000,
};

describe('采集协议:助手配置', () => {
  it('编码后可解析回同一份', () => {
    expect(parseHelperConfig(encodeHelperConfig(GOOD_CFG))).toEqual(GOOD_CFG);
  });
  it('逐字段负例:缺键 / 多键 / 非绝对规范路径 / 非数字身份 / 越界上限 / 非字符串参数 / 非字符串输入', () => {
    const obj = JSON.parse(encodeHelperConfig(GOOD_CFG)) as Record<string, unknown>;
    const mut = (o: Record<string, unknown>): string => JSON.stringify({ ...obj, ...o });
    expect(parseHelperConfig(mut({}))).not.toBeNull();
    const bads: Array<Record<string, unknown>> = [
      { v: 2 },
      { run_id: 'Bad_Id' },
      { run_id: 'other' },
      { run_id: 7 },
      { run_dir: 'rel' },
      { run_dir: '/a/../b' },
      { expect_real: '/a//b' },
      { tool_repo_root: '/' },
      { child_cwd: 'w' },
      { run_dev: '-1' },
      { run_ino: 'x1' },
      { child_file: '' },
      { child_file: 'a\0b' },
      { child_args: ['a', 1] },
      { child_args: 'a' },
      { child_args: Array.from({ length: 513 }, () => 'x') },
      { group_wait_ms: 0 },
      { group_wait_ms: 3_600_001 },
      { kill_wait_ms: 1.5 },
      { extra: 1 },
    ];
    for (const b of bads) expect(parseHelperConfig(mut(b)), JSON.stringify(b)).toBeNull();
    const dropped = { ...obj };
    delete dropped['kill_wait_ms'];
    expect(parseHelperConfig(JSON.stringify(dropped))).toBeNull();
    for (const x of [undefined, null, 7, '', 'not json', '[]', 'null'])
      expect(parseHelperConfig(x)).toBeNull();
  });
});
