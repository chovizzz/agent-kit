import { describe, expect, it } from 'vitest';
import {
  createFileAnswerLedger,
  ANSWER_LEDGER_MAX_BYTES,
  createMemoryAnswerLedger,
  proveSameModel,
  replayAnswerText,
} from '../../src/budget/answer-ledger.js';
import type { AnswerLedgerTx, AnswerState } from '../../src/budget/answer-ledger.js';
import { prepareAnswerLedgerDir } from '../../src/budget/answer-ledger-path.js';
import { identSha256 } from '../../src/budget/answer-row.js';
import { replayText } from '../../src/budget/ledger-core.js';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import { PathGuard } from '../../src/paths/guard.js';
import type { FsPort } from '../../src/ports/fs.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { DATA, ManualClock, lockOptsFor } from '../helpers/budget-env.js';
import {
  A_OPEN,
  A_RESERVE,
  A_SETTLE,
  ANSWER_DIR,
  ANSWER_FILE,
  IDENT,
  IDENT_SHA,
  QUOTA,
  REQ,
  makeAnswerEnv,
  outcomeOf,
} from '../helpers/answer-env.js';
import { chainText } from '../helpers/ledger-chain.js';
import { MemFs } from '../helpers/mem-fs.js';
import { settled } from '../helpers/settled.js';

/**
 * KW5 S5.3b-3a:答题账本 `kw_answer_ledger:1`(CONTRACT §19.16 续)的行模式、重放、同模型证明与文件防线。
 * 全部合成数据;无网络、无真模型。拒绝原因取自源码里的实际 reason 串(`row_<行类型>_<字段>` 等)。
 */
const reasonOf = (text: string): unknown => {
  const o = outcomeOf(() => replayAnswerText(text, QUOTA));
  return o.ok ? 'OK' : `${o.code}:${String((o.detail as { reason?: string }).reason)}`;
};
const withRow = (patch: Record<string, unknown>, base = A_RESERVE): string =>
  chainText([A_OPEN, { ...base, ...patch }]);

describe('行模式与重放', () => {
  it('合法的 open / reserve / settle 三行:重放得到状态与已计额', () => {
    const r = replayAnswerText(chainText([A_OPEN, A_RESERVE, A_SETTLE]), QUOTA);
    expect(r.state.opened).toBe(true);
    expect(r.state.lastSeq).toBe(3);
    expect(r.state.res.size).toBe(1);
    expect([...r.state.res.values()][0]?.settle?.charged).toBe(50);
    expect(r.state.lastDay).toBe('2026-06-01');
  });

  it('逐字段负例:每个非法值都落成 E_LEDGER_CORRUPT 并点名字段(含 eval_judge 桶、未知键、身份摘要)', () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['桶=eval_judge(该桶在本契约下恒空)', { bucket: 'eval_judge' }, 'row_a_reserve_bucket'],
      ['桶缺失', { bucket: undefined }, 'row_a_reserve_bucket'],
      ['身份摘要不是 64 位十六进制', { ident_sha256: 'abc' }, 'row_a_reserve_ident_sha256'],
      ['身份摘要缺失', { ident_sha256: undefined }, 'row_a_reserve_ident_sha256'],
      ['tokens != input_upper + output_cap', { tokens: 101 }, 'row_a_reserve_tokens'],
      ['未知键(主账本字段混入)', { purpose: 'extract' }, 'row_a_reserve_purpose'],
      ['arm 不在 {wiki, control}', { arm: 'judge' }, 'row_a_reserve_arm'],
      ['day 不是真日期', { day: '2026-02-30' }, 'row_a_reserve_day'],
      ['deadline 不是规范 ISO', { deadline: '2026-06-01 08:02:00' }, 'row_a_reserve_deadline'],
      ['run_id 为空', { run_id: '' }, 'row_a_reserve_run_id'],
      // 标识形状(M-S53B3-ID-SHAPE):含 NUL / `|` / 控制字符的标识会让不同调用元组撞同一个键
      ['run_id 含 NUL', { run_id: 'a\0b' }, 'row_a_reserve_run_id'],
      ['call_id 含 |', { call_id: 'a|b' }, 'row_a_reserve_call_id'],
      ['run_id 含孤立代理项', { run_id: 'a\ud800' }, 'row_a_reserve_run_id'],
      ['call_id 含孤立低位代理', { call_id: '\udc01a' }, 'row_a_reserve_call_id'],
      ['call_id 含换行', { call_id: 'a\nb' }, 'row_a_reserve_call_id'],
      ['call_id 超 256', { call_id: 'x'.repeat(257) }, 'row_a_reserve_call_id'],
      ['attempt 为 0', { attempt: 0 }, 'row_a_reserve_attempt'],
      ['output_cap 为负', { output_cap: -1, tokens: 89 }, 'row_a_reserve_output_cap'],
    ];
    for (const [name, patch, field] of cases)
      expect(reasonOf(withRow(patch)), name).toBe(`E_LEDGER_CORRUPT:${field}`);
  });

  it('a_open 的约束:首行必须是 a_open、只能是首行、额度身份等于文件主名、版本串精确', () => {
    expect(reasonOf(chainText([A_RESERVE]))).toBe('E_LEDGER_CORRUPT:open_missing');
    expect(reasonOf(chainText([A_OPEN, A_OPEN]))).toBe('E_LEDGER_CORRUPT:open_misplaced');
    expect(reasonOf(chainText([{ ...A_OPEN, quota_id: sha256Hex('another') }]))).toBe(
      'E_LEDGER_CORRUPT:quota_mismatch',
    );
    expect(reasonOf(chainText([{ ...A_OPEN, ver: 'kw_answer_ledger:2' }]))).toBe(
      'E_LEDGER_CORRUPT:row_a_open_ver',
    );
    expect(reasonOf(chainText([{ ...A_OPEN, extra: 1 }]))).toBe(
      'E_LEDGER_CORRUPT:row_a_open_extra',
    );
    expect(reasonOf(chainText([A_OPEN]))).toBe('OK');
  });

  it('状态转移:重复预留 / 无预留的结算 / 重复结算 / 结算额与原因不符', () => {
    expect(reasonOf(chainText([A_OPEN, A_RESERVE, A_RESERVE]))).toBe(
      'E_LEDGER_CORRUPT:duplicate_reserve',
    );
    expect(reasonOf(chainText([A_OPEN, A_SETTLE]))).toBe('E_LEDGER_CORRUPT:settle_without_reserve');
    expect(reasonOf(chainText([A_OPEN, A_RESERVE, A_SETTLE, A_SETTLE]))).toBe(
      'E_LEDGER_CORRUPT:double_settle',
    );
    // exact 的结算额不得超过预留
    const big = { ...A_SETTLE, charged: 101, actual: { in: 100, out: 1 } };
    expect(reasonOf(chainText([A_OPEN, A_RESERVE, big]))).toBe(
      'E_LEDGER_CORRUPT:row_a_settle_charged',
    );
    // overrun 的结算额必须大于预留
    const lowOverrun = { ...A_SETTLE, reason: 'overrun' };
    expect(reasonOf(chainText([A_OPEN, A_RESERVE, lowOverrun]))).toBe(
      'E_LEDGER_CORRUPT:row_a_settle_charged',
    );
    // 未知用量必须按预留全额
    const unknownLow = {
      t: 'a_settle',
      run_id: 'run-1',
      call_id: 'c1',
      attempt: 1,
      charged: 5,
      reason: 'unknown_full',
    };
    expect(reasonOf(chainText([A_OPEN, A_RESERVE, unknownLow]))).toBe(
      'E_LEDGER_CORRUPT:row_a_settle_charged',
    );
  });

  it('哈希链:改动中间一行(仍是合法规范行)-> 下一行 chain_broken;不规范 JSON -> not_canonical', () => {
    const lines = chainText([A_OPEN, A_RESERVE, A_SETTLE]).split('\n');
    const row2 = JSON.parse(lines[1] as string) as Record<string, unknown>;
    row2['deadline'] = '2026-06-01T08:05:00.000Z';
    lines[1] = canonicalJson(row2);
    expect(reasonOf(lines.join('\n'))).toBe('E_LEDGER_CORRUPT:chain_broken');
    const spaced = chainText([A_OPEN]).replace('"quota_id":', '"quota_id": ');
    expect(reasonOf(spaced)).toBe('E_LEDGER_CORRUPT:not_canonical');
  });

  it('与主账本互不相容(隔离):主账本读取端遇答题行 -> 拒;答题读取端遇主账本行 -> 拒', () => {
    const mainRead = outcomeOf(() => replayText(chainText([A_OPEN])));
    expect(mainRead).toMatchObject({ ok: false, code: 'E_LEDGER_CORRUPT' });
    const answerRead = outcomeOf(() =>
      replayAnswerText(chainText([{ t: 'build_open', build_id: 'b' }]), QUOTA),
    );
    expect(answerRead).toMatchObject({ ok: false, code: 'E_LEDGER_CORRUPT' });
  });
});

describe('身份摘要 ident_sha256(M-S53B3-IDENT-FIELDS)', () => {
  it('四个字段各改一个 -> 五个摘要两两不同;顺序不影响', () => {
    const variants = [
      IDENT,
      { ...IDENT, adapter: 'other' },
      { ...IDENT, model: 'other' },
      { ...IDENT, wire_version: 'other' },
      { ...IDENT, endpoint_origin_sha256: sha256Hex('https://other.example.invalid') },
    ].map(identSha256);
    expect(new Set(variants).size).toBe(5);
    const reordered = {
      wire_version: IDENT.wire_version,
      model: IDENT.model,
      endpoint_origin_sha256: IDENT.endpoint_origin_sha256,
      adapter: IDENT.adapter,
    };
    expect(identSha256(reordered)).toBe(IDENT_SHA);
  });
  it('形状错误 -> E_INTERNAL(装配错误):缺字段 / 多字段 / 空串 / 端点摘要不是 64 位十六进制', () => {
    const bad: unknown[] = [
      { adapter: 'a', model: 'm', wire_version: 'w' },
      { ...IDENT, extra: 'x' },
      { ...IDENT, model: '' },
      { ...IDENT, endpoint_origin_sha256: 'https://example.invalid' },
      { ...IDENT, adapter: 7 },
    ];
    for (const [i, b] of bad.entries())
      expect(
        outcomeOf(() => identSha256(b as never)),
        `bad[${i}]`,
      ).toMatchObject({
        ok: false,
        code: 'E_INTERNAL',
      });
  });
});

describe('同模型证明 proveSameModel:四种失败分开报,缺证明不放行', () => {
  const clock = new ManualClock();
  /** 经内存账本逐行追加(走写入端校验),返回重放状态。 */
  async function stateWith(
    rows: Array<{ run: string; arm: 'wiki' | 'control'; call: string; ident?: string }>,
  ): Promise<AnswerState> {
    const l = createMemoryAnswerLedger(clock, QUOTA);
    await l.withLock(async (tx) => {
      for (const r of rows)
        await tx.append({
          t: 'a_reserve',
          run_id: r.run,
          arm: r.arm,
          call_id: r.call,
          attempt: 1,
          bucket: 'eval_answer',
          ident_sha256: r.ident ?? IDENT_SHA,
          tokens: 100,
          input_upper: 90,
          output_cap: 10,
          day: '2026-06-01',
          deadline: '2026-06-01T08:02:00.000Z',
        });
    });
    return replayAnswerText(l.text(), QUOTA).state;
  }
  const obs = (w: [number, number], c: [number, number]) => ({
    wiki: { initiated: w[0], reserved: w[1] },
    control: { initiated: c[0], reserved: c[1] },
  });
  const proof = (st: AnswerState, observed: ReturnType<typeof obs>, run = 'run-1') =>
    outcomeOf(() =>
      proveSameModel(st, { run_id: run, expected_ident_sha256: IDENT_SHA, observed }),
    );

  it('两臂各有预留行、笔数对得上、身份全等 -> ok', async () => {
    const st = await stateWith([
      { run: 'run-1', arm: 'wiki', call: 'w1' },
      { run: 'run-1', arm: 'wiki', call: 'w2' },
      { run: 'run-1', arm: 'control', call: 'c1' },
    ]);
    expect(
      proveSameModel(st, {
        run_id: 'run-1',
        expected_ident_sha256: IDENT_SHA,
        observed: obs([2, 2], [1, 1]),
      }),
    ).toEqual({
      identity_proof: 'ok',
      rows: { wiki: 2, control: 1 },
    });
  });
  it('no_calls:某臂根本没有发起调用(即使另一臂有行)', async () => {
    const st = await stateWith([{ run: 'run-1', arm: 'wiki', call: 'w1' }]);
    expect(proof(st, obs([1, 1], [0, 0]))).toEqual({
      ok: false,
      code: 'E_EVAL_ARMS',
      detail: { reason: 'model', part: 'no_calls' },
    });
  });
  it('coverage:漏记的中间重试 / 多出的行 / 重复行 都对不上观测笔数', async () => {
    const st = await stateWith([
      { run: 'run-1', arm: 'wiki', call: 'w1' },
      { run: 'run-1', arm: 'control', call: 'c1' },
    ]);
    const fail = { ok: false, code: 'E_EVAL_ARMS', detail: { reason: 'model', part: 'coverage' } };
    expect(proof(st, obs([2, 2], [1, 1]))).toEqual(fail); // 观测到 2 次预留,账本只有 1 行
    expect(proof(st, obs([1, 0], [1, 1]))).toEqual(fail); // 账本多出观测之外的行
    const dup = await stateWith([
      { run: 'run-1', arm: 'wiki', call: 'w1' },
      { run: 'run-1', arm: 'wiki', call: 'w1-dup' },
      { run: 'run-1', arm: 'control', call: 'c1' },
    ]);
    expect(proof(dup, obs([1, 1], [1, 1]))).toEqual(fail); // 观测 1 次,账本 2 行(重复)
  });
  it('coverage:别的 run 的行不计入本 run;本 run 观测与行数相等时照常通过', async () => {
    const st = await stateWith([
      { run: 'run-1', arm: 'wiki', call: 'w1' },
      { run: 'run-1', arm: 'control', call: 'c1' },
      { run: 'run-2', arm: 'wiki', call: 'x1' },
    ]);
    expect(proof(st, obs([1, 1], [1, 1]))).toMatchObject({ ok: true });
    // 若把跨 run 的行也数进来(观测 2),就对不上
    expect(proof(st, obs([2, 2], [1, 1]))).toMatchObject({
      ok: false,
      detail: { part: 'coverage' },
    });
  });
  it('identity:链合法、字段合法,但某一行的身份摘要不等于期望值(换了模型 / 端点)', async () => {
    const other = identSha256({ ...IDENT, model: 'another-model' });
    const st = await stateWith([
      { run: 'run-1', arm: 'wiki', call: 'w1' },
      { run: 'run-1', arm: 'control', call: 'c1', ident: other },
    ]);
    expect(proof(st, obs([1, 1], [1, 1]))).toEqual({
      ok: false,
      code: 'E_EVAL_ARMS',
      detail: { reason: 'model', part: 'identity' },
    });
  });
  it('观测自身必须自洽(M-S53B3-IDENT-OBSERVATION):预留笔数多于发起笔数 -> coverage,即使与账本行数恰好相等', async () => {
    const st = await stateWith([
      { run: 'run-1', arm: 'wiki', call: 'w1' },
      { run: 'run-1', arm: 'wiki', call: 'w2' },
      { run: 'run-1', arm: 'control', call: 'c1' },
    ]);
    expect(proof(st, obs([2, 2], [1, 1]))).toMatchObject({ ok: true }); // 对照:自洽的观测通过
    expect(proof(st, obs([1, 2], [1, 1]))).toEqual({
      ok: false,
      code: 'E_EVAL_ARMS',
      detail: { reason: 'model', part: 'coverage' },
    });
  });
  it('观测计数不是非负安全整数 -> E_INTERNAL(编程错误,不是证明失败)', async () => {
    const st = await stateWith([
      { run: 'run-1', arm: 'wiki', call: 'w1' },
      { run: 'run-1', arm: 'control', call: 'c1' },
    ]);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(proof(st, obs([bad, 1], [1, 1])), String(bad)).toMatchObject({
        ok: false,
        code: 'E_INTERNAL',
      });
      expect(proof(st, obs([1, 1], [1, bad])), String(bad)).toMatchObject({
        ok: false,
        code: 'E_INTERNAL',
      });
    }
  });
  it('absent:有调用发起、某臂一行预留都没有(首笔就在预留前被拒)-> 不抛,但证明缺失,不是 ok', async () => {
    const st = await stateWith([{ run: 'run-1', arm: 'wiki', call: 'w1' }]);
    expect(
      proveSameModel(st, {
        run_id: 'run-1',
        expected_ident_sha256: IDENT_SHA,
        observed: obs([1, 1], [2, 0]),
      }),
    ).toEqual({ identity_proof: 'absent', rows: { wiki: 1, control: 0 } });
    const none = await stateWith([]);
    expect(
      proveSameModel(none, {
        run_id: 'run-1',
        expected_ident_sha256: IDENT_SHA,
        observed: obs([1, 0], [1, 0]),
      }).identity_proof,
    ).toBe('absent');
  });
});

describe('文件账本防线(§3.1「答题账本文件」行)', () => {
  const modeSpy = (mem: MemFs): { fs: FsPort; opens: string[] } => {
    const opens: string[] = [];
    const fs = new Proxy(mem, {
      get(t, k) {
        if (k === 'open')
          return async (p: string, mode: string, perm?: number) => {
            opens.push(`${mode}:${p}`);
            return t.open(p, mode as never, perm);
          };
        const v = Reflect.get(t, k) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    }) as unknown as FsPort;
    return { fs, opens };
  };
  const ledgerOver = (fs: FsPort, clock: ManualClock, checkLeaf?: (p: string) => Promise<void>) =>
    createFileAnswerLedger({
      fs,
      clock,
      dir: ANSWER_DIR,
      quotaId: QUOTA,
      lock: lockOptsFor(clock, 7),
      checkLeaf: checkLeaf ?? (async () => undefined),
    });
  const reserveOnce = async (env: ReturnType<typeof makeAnswerEnv>) =>
    settled(env.gate.reserve(REQ('c1')));

  it('创建:新文件走 create_excl、权限 0600、首行是 a_open;之后的追加走 append', async () => {
    const mem = new MemFs();
    mem.mkdirp(ANSWER_DIR, 0o700);
    const { fs, opens } = modeSpy(mem);
    const clock = new ManualClock();
    const l = ledgerOver(fs, clock);
    await l.withLock((tx) =>
      tx.append({ t: 'a_deny', run_id: 'run-1', arm: 'wiki', layer: 'call' }),
    );
    await l.withLock((tx) =>
      tx.append({ t: 'a_deny', run_id: 'run-1', arm: 'wiki', layer: 'run' }),
    );
    // 只看写入类打开(重放时的 read 打开不算):首次创建走 create_excl(同一次加锁里的第二行已是 append),之后全是 append
    const modes = opens.filter((o) => o.endsWith(`${QUOTA}.jsonl`) && !o.startsWith('read:'));
    expect(modes).toEqual([
      `create_excl:${ANSWER_FILE}`,
      `append:${ANSWER_FILE}`,
      `append:${ANSWER_FILE}`,
    ]);
    expect(mem.modeOf(ANSWER_FILE) & 0o777).toBe(0o600);
    const text = mem.readText(ANSWER_FILE);
    expect(text.split('\n')[0]).toContain('"t":"a_open"');
    expect(replayAnswerText(text, QUOTA).state.rows.map((r) => r.t)).toEqual([
      'a_open',
      'a_deny',
      'a_deny',
    ]);
  });

  it('硬链接:已存在的账本文件 nlink>1 -> 追加前拒(output_hardlink),字节不变;对照:解除链接后成功', async () => {
    const env = makeAnswerEnv();
    expect((await reserveOnce(env)).ok).toBe(true);
    const before = env.mem.readText(ANSWER_FILE);
    await env.mem.link(ANSWER_FILE, `${DATA}/other-name`);
    const r = await settled(env.gate.reserve(REQ('c2')));
    expect(r).toMatchObject({
      ok: false,
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'output_hardlink' },
    });
    expect(env.mem.readText(ANSWER_FILE)).toBe(before);
    await env.mem.unlink(`${DATA}/other-name`);
    expect((await settled(env.gate.reserve(REQ('c2')))).ok).toBe(true);
  });

  it('撕裂尾部 + 硬链接:修复分支在截断之前就拒,两个名字下的字节都不变', async () => {
    const env = makeAnswerEnv();
    expect((await reserveOnce(env)).ok).toBe(true);
    const torn = env.mem.readText(ANSWER_FILE) + '{"t":"a_reserve","run_i';
    env.mem.overwrite(ANSWER_FILE, torn);
    await env.mem.link(ANSWER_FILE, `${DATA}/other-name`);
    env.rec.clear();
    expect(await settled(env.gate.reserve(REQ('c2')))).toMatchObject({
      ok: false,
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'output_hardlink' },
    });
    expect(env.rec.touching(ANSWER_FILE).filter((e) => e.op === 'ftruncate')).toEqual([]);
    expect(env.mem.readText(ANSWER_FILE)).toBe(torn);
    expect(env.mem.readText(`${DATA}/other-name`)).toBe(torn);
  });

  it('同一事务内并发追加(M-S53B3-TX-SERIAL):逐条落盘,链完整;空账本也只写一行 a_open', async () => {
    const env = makeAnswerEnv();
    const row = (layer: 'call' | 'run' | 'daily') =>
      ({ t: 'a_deny', run_id: 'run-1', arm: 'wiki', layer }) as const;
    const r = await settled(
      env.answer.withLock(async (tx) => {
        await Promise.all([tx.append(row('call')), tx.append(row('run')), tx.append(row('daily'))]);
      }),
    );
    expect(r).toMatchObject({ ok: true });
    const text = env.mem.readText(ANSWER_FILE);
    expect(reasonOf(text)).toBe('OK');
    expect(
      replayAnswerText(text, QUOTA).state.rows.map((x) => ('layer' in x ? x.layer : x.t)),
    ).toEqual(['a_open', 'call', 'run', 'daily']);
  });

  it('事务结束即关闭(M-S53B3-TX-CLOSED):放锁期间 / 放锁之后用逸出的事务追加 -> 拒,零写入;漏等的追加在放锁前落完', async () => {
    const env = makeAnswerEnv();
    const row = { t: 'a_deny', run_id: 'run-1', arm: 'wiki', layer: 'call' } as const;
    let leaked: AnswerLedgerTx | undefined;
    let during: unknown;
    env.rec.setHook(async (h) => {
      if (h.phase === 'before' && h.op === 'unlink' && h.path === `${ANSWER_DIR}/${QUOTA}.lock`)
        during = leaked === undefined ? 'no tx' : await settled(leaked.append(row));
    });
    let unawaited: Promise<void> | undefined;
    const r = await settled(
      env.answer.withLock(async (tx) => {
        leaked = tx;
        unawaited = tx.append(row);
      }),
    );
    expect(r).toMatchObject({ ok: true });
    expect(await settled(unawaited as Promise<void>)).toMatchObject({ ok: true });
    const closed = { ok: false, code: 'E_INTERNAL', detail: { reason: 'answer_tx_closed' } };
    expect(during).toMatchObject(closed);
    expect(await settled((leaked as unknown as AnswerLedgerTx).append(row))).toMatchObject(closed);
    const kinds = replayAnswerText(env.mem.readText(ANSWER_FILE), QUOTA).state.rows.map((x) => x.t);
    expect(kinds).toEqual(['a_open', 'a_deny']);
    const tags = env.rec.events.map((e) => `${e.op}:${e.path}`);
    expect(tags.lastIndexOf(`write:${ANSWER_FILE}`)).toBeLessThan(
      tags.lastIndexOf(`unlink:${ANSWER_DIR}/${QUOTA}.lock`),
    );
  });

  it('nlink 未知(底层不报)-> 同样拒', async () => {
    const env = makeAnswerEnv();
    expect((await reserveOnce(env)).ok).toBe(true);
    const noNlink = new Proxy(env.mem, {
      get(t, k) {
        if (k === 'lstat')
          return async (p: string) => {
            const st = await t.lstat(p);
            return p === ANSWER_FILE ? { ...st, nlink: undefined } : st;
          };
        const v = Reflect.get(t, k) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    }) as unknown as FsPort;
    const l = ledgerOver(noNlink, env.clock);
    const r = await settled(
      l.withLock((tx) => tx.append({ t: 'a_deny', run_id: 'run-1', arm: 'wiki', layer: 'call' })),
    );
    expect(r).toMatchObject({
      ok: false,
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'output_hardlink' },
    });
  });

  it('叶子是符号链接 / FIFO / 目录:拒绝且不当作空账本,零写入', async () => {
    const shapes: Array<[string, (m: MemFs) => void]> = [
      ['符号链接', (m) => m.symlink(`${DATA}/elsewhere.jsonl`, ANSWER_FILE)],
      ['FIFO', (m) => m.mkfifo(ANSWER_FILE)],
      ['目录', (m) => m.mkdirp(ANSWER_FILE)],
    ];
    for (const [name, make] of shapes) {
      const env = makeAnswerEnv();
      make(env.mem);
      const r = await reserveOnce(env);
      expect(r, name).toMatchObject({
        ok: false,
        code: 'E_LEDGER_CORRUPT',
        detail: { reason: 'ledger_not_regular' },
      });
      // 只允许 lstat 探测叶子;不得打开 / 写 / 截断它(锁文件的写入不算)
      expect(
        env.rec.touching(ANSWER_FILE).filter((e) => e.op !== 'lstat'),
        name,
      ).toEqual([]);
    }
  });

  it('撕裂尾部:写到一半的末行 -> 尾部备份到 .torn-* 后截断,已完成的行与额度不变', async () => {
    const env = makeAnswerEnv();
    expect((await reserveOnce(env)).ok).toBe(true);
    const good = env.mem.readText(ANSWER_FILE);
    env.mem.overwrite(ANSWER_FILE, good + '{"t":"a_reserve","run_i');
    const second = await settled(env.gate.reserve(REQ('c2', 200)));
    expect(second.ok).toBe(true);
    const torn = env.mem.list(ANSWER_DIR).filter((n) => n.includes('.torn-'));
    expect(torn).toHaveLength(1);
    expect(env.mem.readText(`${ANSWER_DIR}/${torn[0] as string}`)).toBe('{"t":"a_reserve","run_i');
    const st = replayAnswerText(env.mem.readText(ANSWER_FILE), QUOTA).state;
    expect(st.res.size).toBe(2);
  });

  it('checkLeaf 在每次写入 / 追加前被调用(带文件路径);它抛错则零写入', async () => {
    const mem = new MemFs();
    mem.mkdirp(ANSWER_DIR, 0o700);
    const clock = new ManualClock();
    const seen: string[] = [];
    const l = ledgerOver(mem, clock, async (p) => {
      seen.push(p);
    });
    await l.withLock((tx) =>
      tx.append({ t: 'a_deny', run_id: 'run-1', arm: 'wiki', layer: 'call' }),
    );
    // a_open 与 a_deny 各一次写入 -> 各检查一次
    expect(seen).toEqual([ANSWER_FILE, ANSWER_FILE]);
    const mem2 = new MemFs();
    mem2.mkdirp(ANSWER_DIR, 0o700);
    const refuse = ledgerOver(mem2, clock, async () => {
      throw new Error('leaf refused');
    });
    const r = await settled(
      refuse.withLock((tx) =>
        tx.append({ t: 'a_deny', run_id: 'run-1', arm: 'wiki', layer: 'call' }),
      ),
    );
    expect(r).toMatchObject({ ok: false, message: 'leaf refused' });
    expect(mem2.exists(ANSWER_FILE)).toBe(false);
  });

  it('额度身份不符的文件(别的额度的账本被放到这个文件名下)-> quota_mismatch,不当作本额度的账本', async () => {
    const mem = new MemFs();
    mem.mkdirp(ANSWER_DIR, 0o700);
    mem.writeFile(ANSWER_FILE, chainText([{ ...A_OPEN, quota_id: sha256Hex('another') }]), 0o600);
    const l = ledgerOver(mem, new ManualClock());
    const r = await settled(l.withLock(async (tx) => tx.replay().lastSeq));
    expect(r).toMatchObject({
      ok: false,
      code: 'E_LEDGER_CORRUPT',
      detail: { reason: 'quota_mismatch' },
    });
  });

  it('额度身份不是 64 位十六进制 -> 构造即拒(文件名不能由调用方随意拼)', () => {
    for (const q of ['', 'abc', '../x'.padEnd(64, 'a'), QUOTA.toUpperCase()])
      expect(
        outcomeOf(() =>
          createFileAnswerLedger({
            fs: new MemFs(),
            clock: new ManualClock(),
            dir: ANSWER_DIR,
            quotaId: q,
            lock: lockOptsFor(new ManualClock(), 1),
            checkLeaf: async () => undefined,
          }),
        ),
        q,
      ).toMatchObject({ ok: false, code: 'E_INTERNAL' });
  });
});

describe('位置规则 prepareAnswerLedgerDir(R / PL / 工具仓库 / git 树 / 语料根别名)', () => {
  const REPO = '/repo';
  const mk = (): { mem: MemFs; guard: PathGuard } => {
    const mem = new MemFs(1000);
    mem.mkdirp('/home/u/.kw/demo', 0o700);
    mem.mkdirp(`${REPO}/.git`);
    mem.mkdirp('/corpus/root', 0o755);
    return {
      mem,
      guard: new PathGuard({ fs: mem, uid: 1000, toolRepoRoot: REPO, allowInsideGit: false }),
    };
  };
  const prep = (guard: PathGuard, dataDir: string, corpusRoots: string[] = ['/corpus/root']) =>
    settled(
      prepareAnswerLedgerDir({
        guard,
        fs: { fsyncDir: async () => undefined },
        dataDir,
        corpusRoots,
      }),
    );
  const noWrites = (mem: MemFs, dir: string): void => {
    expect(mem.exists(dir)).toBe(false);
  };

  it('A 成功对照:合法绝对规范路径 -> 建出 0700 目录并返回 realpath 化的目录', async () => {
    const { mem, guard } = mk();
    const r = await prep(guard, '/home/u/.kw/demo');
    expect(r).toEqual({ ok: true, value: '/home/u/.kw/demo/eval/answer-ledger' });
    expect(mem.modeOf('/home/u/.kw/demo/eval/answer-ledger') & 0o777).toBe(0o700);
  });
  it('新建的目录项要持久化(M-S53B3-ANSWER-PARENT-SYNC):建目录之后同步 eval 与 data_dir;同步失败则拒,重试(目录已存在)仍要同步', async () => {
    const D = '/home/u/.kw/demo';
    const { mem } = mk();
    const rec = new RecordingFs(mem);
    const guard = new PathGuard({ fs: rec, uid: 1000, toolRepoRoot: REPO, allowInsideGit: false });
    const run = () =>
      settled(
        prepareAnswerLedgerDir({ guard, fs: rec, dataDir: D, corpusRoots: ['/corpus/root'] }),
      );
    for (const fail of [`${D}/eval`, D]) {
      rec.setHook(async (h) => {
        if (h.phase === 'before' && h.op === 'fsyncDir' && h.path === fail)
          throw new Error('injected parent sync failure');
      });
      expect(await run(), fail).toMatchObject({
        ok: false,
        message: 'injected parent sync failure',
      });
    }
    rec.setHook(undefined);
    expect(mem.exists(`${D}/eval/answer-ledger`)).toBe(true);
    rec.clear();
    expect(await run()).toMatchObject({ ok: true });
    const synced = rec.events.filter((e) => e.op === 'fsyncDir').map((e) => e.path);
    expect(synced).toEqual([`${D}/eval`, D]);
  });
  it('R:相对 / 含 .. 段的 data_dir -> path_not_canonical,零写入', async () => {
    const { mem, guard } = mk();
    for (const d of ['home/u/.kw/demo', '/home/u/../u/.kw/demo', './x'])
      expect(await prep(guard, d), d).toMatchObject({
        ok: false,
        code: 'E_CONFIG',
        detail: { reason: 'path_not_canonical' },
      });
    noWrites(mem, '/home/u/.kw/demo/eval');
  });
  it('PL:父目录是指向树外的符号链接 -> E_PATH_SYMLINK;悬空链接同样拒;零写入', async () => {
    const { mem, guard } = mk();
    mem.mkdirp('/elsewhere', 0o755);
    mem.symlink('/elsewhere', '/home/u/.kw/demo/eval');
    expect(await prep(guard, '/home/u/.kw/demo')).toMatchObject({
      ok: false,
      code: 'E_PATH_SYMLINK',
    });
    expect(mem.exists('/elsewhere/answer-ledger')).toBe(false);
    const b = mk();
    b.mem.symlink('/does/not/exist', '/home/u/.kw/demo/eval');
    expect(await prep(b.guard, '/home/u/.kw/demo')).toMatchObject({
      ok: false,
      code: 'E_PATH_SYMLINK',
    });
  });
  it('工具仓库内 / git 工作树内 -> 拒', async () => {
    const { guard } = mk();
    expect(await prep(guard, '/repo/data')).toMatchObject({
      ok: false,
      code: 'E_PATH_IN_TOOL_REPO',
    });
    const g = mk();
    g.mem.mkdirp('/work/tree/.git');
    expect(await prep(g.guard, '/work/tree/data')).toMatchObject({
      ok: false,
      code: 'E_PATH_IN_GIT_TREE',
    });
  });
  it('语料根重叠:字面 / 大小写别名 / NFC 别名 / 符号链接别名 各自独立被拒,零写入', async () => {
    const lit = mk();
    expect(await prep(lit.guard, '/corpus/root/data')).toMatchObject({
      ok: false,
      code: 'E_PATH_OVERLAP',
    });
    const cs = mk();
    expect(await prep(cs.guard, '/corpus/root/data', ['/Corpus/ROOT'])).toMatchObject({
      ok: false,
      code: 'E_PATH_OVERLAP',
    });
    const nfc = mk();
    const nfd = '/corpus/café';
    nfc.mem.mkdirp('/corpus/café', 0o755);
    expect(await prep(nfc.guard, '/corpus/café/data', [nfd])).toMatchObject({
      ok: false,
      code: 'E_PATH_OVERLAP',
    });
    // 别名与目标同父目录(守卫允许解析的链接):只有 realpath 口径能看出重叠
    const sl = mk();
    sl.mem.symlink('/home/u/.kw/demo', '/home/u/.kw/alias');
    expect(await prep(sl.guard, '/home/u/.kw/demo', ['/home/u/.kw/alias'])).toMatchObject({
      ok: false,
      code: 'E_PATH_OVERLAP',
    });
    // 别名指向自己父目录之外:守卫先拒,到不了重叠比较
    const out = mk();
    out.mem.symlink('/home/u/.kw/demo', '/corpus/alias');
    expect(await prep(out.guard, '/home/u/.kw/demo', ['/corpus/alias'])).toMatchObject({
      ok: false,
      code: 'E_PATH_SYMLINK',
    });
    expect(out.mem.exists('/home/u/.kw/demo/eval')).toBe(false);
    // 每个用例检查自己目标目录下的 eval(而不是某个共用路径),零写入
    expect(lit.mem.exists('/corpus/root/data/eval')).toBe(false);
    expect(cs.mem.exists('/corpus/root/data/eval')).toBe(false);
    expect(nfc.mem.exists('/corpus/café/data/eval')).toBe(false);
    expect(sl.mem.exists('/home/u/.kw/demo/eval')).toBe(false);
  });
});

describe('持久化顺序、故障注入与读取上限(评审加固)', () => {
  /** 实际用量 7(低于预留额):结算若没落盘,已计额仍是预留全额,断言就会红。 */
  const USED_7 = {
    kind: 'ok',
    text: '{}',
    usage: { kind: 'exact', input_tokens: 4, output_tokens: 3 },
  } as const;
  const settlesOf = (env: ReturnType<typeof makeAnswerEnv>): Array<[string, number]> =>
    replayAnswerText(env.mem.readText(ANSWER_FILE), QUOTA).state.rows.flatMap((r) =>
      r.t === 'a_settle' ? [[r.call_id, r.charged] as [string, number]] : [],
    );
  it('每次预留:先 write 再 fsync 答题文件,fsync 之后才返回(预留行落盘先于派发)', async () => {
    const env = makeAnswerEnv();
    env.rec.clear();
    const r = await settled(env.gate.reserve(REQ('c1')));
    expect(r.ok).toBe(true);
    const ev = env.rec.events;
    const lastWrite = ev.map((e) => `${e.op}:${e.path}`).lastIndexOf(`write:${ANSWER_FILE}`);
    const lastSync = ev.map((e) => `${e.op}:${e.path}`).lastIndexOf(`fsync:${ANSWER_FILE}`);
    expect(lastWrite).toBeGreaterThanOrEqual(0);
    expect(lastSync).toBeGreaterThan(lastWrite);
  });

  it('预留行的 fsync 失败 -> 预留整体拒绝,不返回可派发的预留(先成功建账,故障打在 a_reserve 上)', async () => {
    const env = makeAnswerEnv();
    expect((await settled(env.gate.reserve(REQ('c1')))).ok).toBe(true); // a_open + 第一笔预留已落盘
    env.rec.setHook(async (h) => {
      if (h.phase === 'before' && h.op === 'fsync' && h.path === ANSWER_FILE)
        throw new Error('injected fsync failure');
    });
    const r = await settled(env.gate.reserve(REQ('c2')));
    expect(r).toMatchObject({ ok: false, message: 'injected fsync failure' });
  });

  it('写入结果不确定后同一事务不得继续追加(M-S53B3-TX-POISON):回调捕获同步错误再追加 -> E_INTERNAL,文件里没有重复链头', async () => {
    const env = makeAnswerEnv();
    expect((await settled(env.gate.reserve(REQ('c1')))).ok).toBe(true);
    env.rec.setHook(async (h) => {
      if (h.phase === 'before' && h.op === 'fsync' && h.path === ANSWER_FILE)
        throw new Error('injected fsync failure');
    });
    const second = await settled(
      env.answer.withLock(async (tx) => {
        const row = {
          t: 'a_deny' as const,
          run_id: 'run-1',
          arm: 'wiki' as const,
          layer: 'call' as const,
        };
        const first = await settled(tx.append(row));
        env.rec.setHook(undefined);
        const again = await settled(tx.append(row));
        return { first, again };
      }),
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.first).toMatchObject({ ok: false, message: 'injected fsync failure' });
    expect(second.value.again).toMatchObject({ ok: false, code: 'E_INTERNAL' });
    // 文件仍能被重放(没有同一链头写两次)
    expect(outcomeOf(() => replayAnswerText(env.mem.readText(ANSWER_FILE), QUOTA)).ok).toBe(true);
  });

  it('a_deny 不得吃掉留给未结算预留的结算空间:拒绝记录写到触顶后,原预留仍能结算', async () => {
    const env = makeAnswerEnv({ maxBytes: 3000, budget: { call_max_tokens: 50 } });
    const held = await settled(env.gate.reserve(REQ('c1', 40)));
    expect(held).toMatchObject({ ok: true, value: { kind: 'reserved' } });
    if (!held.ok || held.value.kind !== 'reserved') return;
    let refused: unknown = null;
    for (let i = 0; i < 60 && refused === null; i++) {
      const r = await settled(env.gate.reserve(REQ(`d${i}`, 100))); // 超单笔上限:落 a_deny
      if (!r.ok) refused = r;
    }
    expect(refused).toMatchObject({
      ok: false,
      code: 'E_LEDGER_CORRUPT',
      detail: { reason: 'ledger_too_large' },
    });
    expect(await settled(env.gate.settle(held.value, USED_7))).toMatchObject({ ok: true });
    expect(env.mem.readText(ANSWER_FILE).length).toBeLessThanOrEqual(3000);
    expect(settlesOf(env)).toEqual([['c1', 7]]);
    expect((await env.gate.usage('run-1')).run_charged).toBe(7);
  });

  it('撕裂尾部修复的次序:备份写入并 fsync 目录之后,才截断账本文件', async () => {
    const env = makeAnswerEnv();
    expect((await settled(env.gate.reserve(REQ('c1')))).ok).toBe(true);
    env.mem.overwrite(ANSWER_FILE, env.mem.readText(ANSWER_FILE) + '{"t":"a_reserve","run_i');
    env.rec.clear();
    expect((await settled(env.gate.reserve(REQ('c2', 200)))).ok).toBe(true);
    const tags = env.rec.events.map((e) => `${e.op}:${e.path}`);
    const trunc = tags.indexOf(`ftruncate:${ANSWER_FILE}`);
    const backupWrite = tags.findIndex(
      (t) => t.startsWith(`write:${ANSWER_DIR}/`) && t.includes('.torn-'),
    );
    const dirSync = tags.indexOf(`fsyncDir:${ANSWER_DIR}`);
    expect(backupWrite).toBeGreaterThanOrEqual(0);
    expect(dirSync).toBeGreaterThan(backupWrite);
    expect(trunc).toBeGreaterThan(dirSync);
  });

  const failDirSyncAfterWrite = (env: ReturnType<typeof makeAnswerEnv>): void => {
    let wrote = false;
    env.rec.setHook(async (h) => {
      if (h.phase === 'before' && h.op === 'write' && h.path === ANSWER_FILE) wrote = true;
      if (h.phase === 'before' && h.op === 'fsyncDir' && h.path === ANSWER_DIR && wrote)
        throw new Error('injected dir sync failure');
    });
  };
  it('目录同步连续失败两次(M-S53B3-ANSWER-DIR-SYNC):第三个进程用新键预留,返回前必须先完成目录同步', async () => {
    const e1 = makeAnswerEnv();
    failDirSyncAfterWrite(e1);
    expect(await settled(e1.gate.reserve(REQ('c1')))).toMatchObject({ ok: false });
    // 崩溃后新进程:文件里只有 a_open;它的第一次预留写完行后目录同步又失败
    const e2 = makeAnswerEnv({ mem: e1.mem, clock: e1.clock, pid: 300 });
    expect(replayAnswerText(e2.mem.readText(ANSWER_FILE), QUOTA).state.lastSeq).toBe(1);
    failDirSyncAfterWrite(e2);
    expect(await settled(e2.gate.reserve(REQ('c1')))).toMatchObject({ ok: false });
    // 第三个进程:账本里已有两行,但目录项仍未被证明持久化;新键预留必须自己完成目录同步
    const e3 = makeAnswerEnv({ mem: e1.mem, clock: e1.clock, pid: 500 });
    expect(replayAnswerText(e3.mem.readText(ANSWER_FILE), QUOTA).state.lastSeq).toBe(2);
    e3.rec.clear();
    expect((await settled(e3.gate.reserve(REQ('c2')))).ok).toBe(true);
    const tags = e3.rec.events.map((e) => `${e.op}:${e.path}`);
    const w = tags.lastIndexOf(`write:${ANSWER_FILE}`);
    expect(w).toBeGreaterThanOrEqual(0);
    expect(tags.lastIndexOf(`fsyncDir:${ANSWER_DIR}`)).toBeGreaterThan(w);
  });

  it('预留行的 fsync 未完成时 reserve 不得返回(异步屏障);放行后才返回', async () => {
    const env = makeAnswerEnv();
    expect((await settled(env.gate.reserve(REQ('c1')))).ok).toBe(true); // 先建账
    let release: () => void = () => undefined;
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    let hit = false;
    env.rec.setHook(async (h) => {
      if (h.phase === 'before' && h.op === 'fsync' && h.path === ANSWER_FILE) {
        hit = true;
        await barrier;
      }
    });
    let done = false;
    const p = settled(env.gate.reserve(REQ('c2'))).then((x) => {
      done = true;
      return x;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(hit).toBe(true);
    expect(done).toBe(false);
    release();
    expect((await p).ok).toBe(true);
  });

  it('撕裂尾部备份文件本身也要 fsync 后才截断账本;备份 fsync 失败 -> 账本字节不变、预留拒绝', async () => {
    const mk = async () => {
      const env = makeAnswerEnv();
      expect((await settled(env.gate.reserve(REQ('c1')))).ok).toBe(true);
      env.mem.overwrite(ANSWER_FILE, env.mem.readText(ANSWER_FILE) + '{"t":"a_reserve","run_i');
      return env;
    };
    const ok = await mk();
    ok.rec.clear();
    expect((await settled(ok.gate.reserve(REQ('c2', 200)))).ok).toBe(true);
    const tags = ok.rec.events.map((e) => `${e.op}:${e.path}`);
    const backupSync = tags.findIndex((t) => t.startsWith('fsync:') && t.includes('.torn-'));
    expect(backupSync).toBeGreaterThanOrEqual(0);
    expect(tags.indexOf(`ftruncate:${ANSWER_FILE}`)).toBeGreaterThan(backupSync);

    const bad = await mk();
    const before = bad.mem.readText(ANSWER_FILE);
    bad.rec.setHook(async (h) => {
      if (h.phase === 'before' && h.op === 'fsync' && h.path.includes('.torn-'))
        throw new Error('injected backup fsync failure');
    });
    expect(await settled(bad.gate.reserve(REQ('c2', 200)))).toMatchObject({ ok: false });
    expect(bad.mem.readText(ANSWER_FILE)).toBe(before);
  });

  it('写入侧上限(M-S53B3-ANSWER-WRITE-CAP):预留在会让账本越线(含未结算预留的结算空间)之前被拒;已发出的预留仍可结算,账本始终可读', async () => {
    const env = makeAnswerEnv({ maxBytes: 3000 });
    const granted: Array<Awaited<ReturnType<typeof env.gate.reserve>>> = [];
    let refused: unknown = null;
    for (let i = 0; i < 20 && refused === null; i++) {
      const r = await settled(env.gate.reserve(REQ(`c${i}`)));
      if (r.ok) granted.push(r.value);
      else refused = r;
    }
    expect(granted.length).toBeGreaterThanOrEqual(2);
    expect(refused).toMatchObject({
      ok: false,
      code: 'E_LEDGER_CORRUPT',
      detail: { reason: 'ledger_too_large' },
    });
    expect(env.mem.readText(ANSWER_FILE).length).toBeLessThanOrEqual(3000);
    for (const g of granted) {
      expect(g.kind).toBe('reserved');
      if (g.kind === 'reserved')
        expect(await settled(env.gate.settle(g, USED_7))).toMatchObject({ ok: true });
    }
    expect(settlesOf(env)).toEqual(granted.map((_, i) => [`c${i}`, 7]));
    expect(env.mem.readText(ANSWER_FILE).length).toBeLessThanOrEqual(3000);
    expect((await env.gate.usage('run-1')).run_charged).toBe(granted.length * 7);
  });

  it('构造期:checkLeaf 缺失 / maxBytes 非法 -> E_INTERNAL', () => {
    const base = {
      fs: new MemFs(),
      clock: new ManualClock(),
      dir: ANSWER_DIR,
      quotaId: QUOTA,
      lock: lockOptsFor(new ManualClock(), 1),
    };
    expect(outcomeOf(() => createFileAnswerLedger(base as never))).toMatchObject({
      ok: false,
      code: 'E_INTERNAL',
    });
    for (const maxBytes of [0, -1, 1.5, Number.NaN])
      expect(
        outcomeOf(() =>
          createFileAnswerLedger({ ...base, checkLeaf: async () => undefined, maxBytes }),
        ),
        String(maxBytes),
      ).toMatchObject({ ok: false, code: 'E_INTERNAL' });
  });

  it('未知行类型(含继承属性名 constructor)写入端同样拒绝,文件不变', async () => {
    const env = makeAnswerEnv();
    expect((await settled(env.gate.reserve(REQ('c1')))).ok).toBe(true);
    const before = env.mem.readText(ANSWER_FILE);
    for (const t of ['constructor', '__proto__', 'toString', 'a_unknown']) {
      const r = await settled(env.answer.withLock((tx) => tx.append({ t } as never)));
      expect(r, t).toMatchObject({ ok: false, code: 'E_INTERNAL' });
    }
    expect(env.mem.readText(ANSWER_FILE)).toBe(before);
  });

  it('读取上限(M-S53B3-ANSWER-READ-CAP):超过上限的账本文件 -> E_LEDGER_CORRUPT{ledger_too_large},不追加、不截断', async () => {
    const env = makeAnswerEnv();
    expect((await settled(env.gate.reserve(REQ('c1')))).ok).toBe(true);
    env.mem.overwrite(ANSWER_FILE, 'x'.repeat(ANSWER_LEDGER_MAX_BYTES + 1));
    env.rec.clear();
    expect(await settled(env.gate.reserve(REQ('c2')))).toMatchObject({
      ok: false,
      code: 'E_LEDGER_CORRUPT',
      detail: { reason: 'ledger_too_large' },
    });
    expect(env.mem.readText(ANSWER_FILE)).toHaveLength(ANSWER_LEDGER_MAX_BYTES + 1);
    expect(
      env.rec.touching(ANSWER_FILE).filter((e) => ['write', 'ftruncate'].includes(e.op)),
    ).toEqual([]);
    // 已知超限时连文件体都不读(不是读完再报)
    expect(env.rec.touching(ANSWER_FILE).filter((e) => e.op === 'read')).toEqual([]);
    // 上限取装配给的 maxBytes,不是缺省值
    env.mem.overwrite(ANSWER_FILE, 'x'.repeat(101));
    const small = makeAnswerEnv({ mem: env.mem, clock: env.clock, pid: 300, maxBytes: 100 });
    small.rec.clear();
    expect(await settled(small.gate.reserve(REQ('c1')))).toMatchObject({
      ok: false,
      code: 'E_LEDGER_CORRUPT',
      detail: { reason: 'ledger_too_large' },
    });
    expect(small.rec.touching(ANSWER_FILE).filter((e) => e.op === 'read')).toEqual([]);
  });
});

describe('身份摘要黄金值(独立算出,不由被测代码推导)', () => {
  it('端点摘要 / 身份摘要 / 额度身份与固定值一致', () => {
    expect(IDENT.endpoint_origin_sha256).toBe(
      '95bd8950c21c1294c6c0408521381453bde62be1df02df429f79791abb319f37',
    );
    expect(identSha256(IDENT)).toBe(
      'd5ba9e693589631c017b00b46be60db5370a5c00274de3d1bcbb0918d7232b2d',
    );
    expect(QUOTA).toBe('dc0b987364abf57cd0d168ccb112c21626d0a80c7c2baf92a3b2ccae9c5d24d7');
  });
});
