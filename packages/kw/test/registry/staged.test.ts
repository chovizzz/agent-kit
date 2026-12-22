/**
 * KW6 6r1 登记的只增形状(CONTRACT §20.13a 第 4–6 条):build 暂存形状、eval 的 `release_sha256`、
 * 发布前置用的 `aggregateEvalForRelease` / `loadAttemptChain`、登记根钉住。
 */
import { describe, expect, it } from 'vitest';
import { aggregateEvalForRelease, loadAttemptChain } from '../../src/registry/aggregate.js';
import { recordResult, registerAttemptStart } from '../../src/registry/attempt.js';
import { parseResult, parseStart, renderResult, renderStart } from '../../src/registry/records.js';
import { registryRootPinned } from '../../src/realcorpus/records.js';
import { decodeStrict, sha256Hex } from '../../src/util/hash.js';
import {
  AT,
  buildOk,
  depsOf,
  h64,
  outcome,
  QUERY,
  REG,
  reseal,
  runAttempt,
  startInput,
  world,
} from './env.js';

const REL = h64('release');
const staged = {
  terminal: 'completed' as const,
  tokens_charged: 10,
  outcome: { staged: true, failed_ratio_ok: true },
  ended_at: AT,
  pending_sha256: h64('pending'),
};
const ctx = { kind: 'build' as const, run_id: 'r1', start_sha256: h64('start') };

describe('build 暂存形状(M-RC-BUILD-STAGED-SHAPE)', () => {
  it('暂存形状往返;已发布形状字节不变', async () => {
    const made = await outcome(Promise.resolve().then(() => renderResult(ctx, staged)));
    expect(made).toMatchObject({ ok: true });
    if (!made.ok) return;
    const r = made.value;
    expect(r.record).toMatchObject({ outcome: { staged: true }, pending_sha256: h64('pending') });
    expect(parseResult(r.bytes, ctx).pending_sha256).toBe(h64('pending'));
    const legacy = renderResult(ctx, buildOk);
    expect(Object.keys(JSON.parse(decodeStrict(legacy.bytes)) as object)).not.toContain(
      'pending_sha256',
    );
  });
  it('混用:暂存缺 pending_sha256、已发布带 pending_sha256、两个 outcome 键都带 -> 拒', async () => {
    const run = (f: () => unknown) => outcome(Promise.resolve().then(f));
    const { pending_sha256: _p, ...noPending } = staged;
    void _p;
    const got = [
      await run(() => renderResult(ctx, noPending)),
      await run(() => renderResult(ctx, { ...buildOk, pending_sha256: h64('pending') })),
      await run(() =>
        renderResult(ctx, {
          ...staged,
          outcome: { staged: true, published: true, failed_ratio_ok: true } as never,
        }),
      ),
    ];
    expect(got.map((g) => (g.ok ? ['ok'] : [g.code, g.reason]))).toEqual([
      ['E_REGISTRY', 'input'],
      ['E_REGISTRY', 'input'],
      ['E_REGISTRY', 'input'],
    ]);
    // 存盘记录被改成混用形状(自摘要重算自洽)-> 解析拒
    const made = await outcome(Promise.resolve().then(() => renderResult(ctx, staged)));
    expect(made).toMatchObject({ ok: true });
    if (!made.ok) return;
    const rec = JSON.parse(decodeStrict(made.value.bytes)) as Record<string, unknown>;
    const { pending_sha256: _q, ...rest } = rec;
    void _q;
    const parsed = await run(() => parseResult(reseal(rest), ctx));
    expect(parsed.ok ? 'ok' : parsed.code).toBe('E_REGISTRY');
  });
  it('只有 build 可用暂存形状:eval 结果带 staged -> 拒', async () => {
    const r = await outcome(
      Promise.resolve().then(() => renderResult({ ...ctx, kind: 'eval' }, staged)),
    );
    expect(r.ok ? 'ok' : r.code).toBe('E_REGISTRY');
  });
});

describe('eval start 的 release_sha256', () => {
  it('eval 可带、往返;build 带 -> 拒;非十六进制 -> 拒', async () => {
    const e = renderStart(startInput('r1', { release_sha256: REL }, 'eval'));
    expect(parseStart(e.bytes)).toMatchObject({ kind: 'eval', release_sha256: REL });
    const plain = renderStart(startInput('r1', {}, 'eval'));
    expect(Object.keys(parseStart(plain.bytes))).not.toContain('release_sha256');
    const run = (f: () => unknown) => outcome(Promise.resolve().then(f));
    const got = [
      await run(() => renderStart(startInput('r1', { release_sha256: REL }, 'build'))),
      await run(() => renderStart(startInput('r1', { release_sha256: 'xyz' }, 'eval'))),
    ];
    expect(got.map((g) => (g.ok ? 'ok' : g.code))).toEqual(['E_REGISTRY', 'E_REGISTRY']);
  });
});

describe('aggregateEvalForRelease(M-RC-JUDGED-BIND)', () => {
  it('只数本版本:不带键 / 别的版本 / fail / 未完成不计;聚合规则不变', async () => {
    const fs = world();
    const d = depsOf(fs);
    await runAttempt(d, 'r1', 'scan', { start: { release_sha256: REL } });
    await runAttempt(d, 'r2', 'scan', { start: { release_sha256: REL } });
    await runAttempt(d, 'r3', 'scan', {});
    await runAttempt(d, 'r4', 'scan', { start: { release_sha256: h64('other') } });
    const a = await aggregateEvalForRelease(d, QUERY.eval, REL);
    expect([a.aggregate.worst, a.release_passes]).toEqual(['pass', 2]);
    await runAttempt(d, 'r5', 'scan', { start: { release_sha256: REL } });
    expect((await aggregateEvalForRelease(d, QUERY.eval, REL)).release_passes).toBe(3);
    await runAttempt(d, 'r6', 'start', { start: { release_sha256: REL } });
    const b = await aggregateEvalForRelease(d, QUERY.eval, REL);
    expect([b.aggregate.worst, b.release_passes]).toEqual(['fail', 3]);
  });
  it('别的冻结身份(题集锁)不计入本版本;非法摘要 -> E_REGISTRY{current}', async () => {
    const fs = world();
    const d = depsOf(fs);
    for (const id of ['r1', 'r2', 'r3'])
      await runAttempt(d, id, 'scan', {
        start: { release_sha256: REL, eval_lock_sha256: h64('lock-2') },
      });
    const a = await aggregateEvalForRelease(d, QUERY.eval, REL);
    expect(a.release_passes).toBe(0);
    const r = await outcome(aggregateEvalForRelease(d, QUERY.eval, 'nothex'));
    expect(r.ok ? ['ok'] : [r.code, r.reason]).toEqual(['E_REGISTRY', 'current']);
  });
});

describe('loadAttemptChain', () => {
  it('缺 / 只有 start / 全链;链断 -> E_REGISTRY', async () => {
    const fs = world();
    const d = depsOf(fs);
    expect(await loadAttemptChain(d, 'r9')).toEqual({ start: null, result: null, scan: null });
    const cap = await registerAttemptStart(d, startInput('r1', {}, 'build'));
    const c1 = await loadAttemptChain(d, 'r1');
    expect([c1.start?.kind, c1.result, c1.scan]).toEqual(['build', null, null]);
    expect(await outcome(recordResult(d, cap, staged))).toMatchObject({ ok: true });
    const c2 = await loadAttemptChain(d, 'r1');
    expect(c2.result?.pending_sha256).toBe(h64('pending'));
    // 结果记录被换成另一份自洽记录(start 摘要不接)-> chain
    const rec = JSON.parse(decodeStrict(fs.bytes(`${REG}/r1/result.json`))) as Record<
      string,
      unknown
    >;
    fs.overwrite(`${REG}/r1/result.json`, reseal({ ...rec, start_sha256: h64('x') }));
    const r = await outcome(loadAttemptChain(d, 'r1'));
    expect(r.ok ? 'ok' : r.code).toBe('E_REGISTRY');
    const bad = await outcome(loadAttemptChain(d, '../x'));
    expect(bad.ok ? 'ok' : bad.code).toBe('E_REGISTRY');
  });
});

describe('登记根钉住(M-RC-REGISTRY-PIN)', () => {
  it('required:缺键即拒;optional:缺键放行;带键时摘要相等才过', () => {
    const pin = sha256Hex('/reg');
    expect([
      registryRootPinned(undefined, '/reg', 'required'),
      registryRootPinned(null, '/reg', 'required'),
      registryRootPinned(undefined, '/reg', 'optional'),
      registryRootPinned(pin, '/reg', 'optional'),
      registryRootPinned(pin, '/reg2', 'optional'),
      registryRootPinned(pin, '/reg', 'required'),
      registryRootPinned('nothex', '/reg', 'required'),
    ]).toEqual([false, false, true, true, false, true, false]);
  });
});
