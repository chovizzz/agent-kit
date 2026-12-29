import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { BudgetConfirmation } from '../../src/realcorpus/records.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import {
  answerLedgerOf,
  baseWorld,
  codeOfRun,
  DATA,
  EVAL_CAP,
  runEval,
} from '../helpers/real-eval-env.js';
import type { Base, Ran } from '../helpers/real-eval-env.js';
import { CTL, sha } from '../real-corpus/env.js';

/**
 * KW5 C8(CONTRACT §26 第 1 条):批准绑定被测发布版,在真装配里的生效位置。
 * 每条都用真闸(真额度端口 + 真计划重算)签出的通过物;除了要测的那一处,其余全部合法。
 */
let made: Promise<Base> | undefined;
const world = (): Promise<Base> => (made ??= baseWorld());

/** 结果 + 对外事件 + 有没有认领 run_id + 有没有答题账本。全部为零时恰是 `<结果>||false|null`。 */
const tellOf = (r: Ran, b: Base): string =>
  [
    r.result,
    r.log.join(' '),
    String(r.mem.exists(`${DATA}/eval/answer-runs`)),
    String(answerLedgerOf(r.mem, b.pass)),
  ].join('|');
const refused = (part: string): string => `E_REAL_BUDGET_UNCONFIRMED:${part}||false|null`;

const runWith = async (b: Base, over: Partial<BudgetConfirmation>): Promise<Ran> =>
  runEval(b, { pass: await b.passWith({}, over) });

describe('批准的发布版与要测的不同:登记之前拒,零登记、零认领、零预留、零请求', () => {
  it('对照:批准写的就是被测发布版 -> 通过', async () => {
    const b = await world();
    const r = await runEval(b);
    expect(r.result).toBe('exit 0');
    expect(r.log[0]).toBe('register');
  });

  it('只有 id 不同(摘要写的是被测版的):打开任何发布版之前就拒,文件系统零触碰', async () => {
    const b = await world();
    const r = await runWith(b, { release_id: `${b.release_id.slice(0, -1)}2` });
    expect(`${tellOf(r, b)}|${r.touched.size}`).toBe(`${refused('release_id')}|0`);
  });

  it('只有摘要不同(id 写的是被测版的):登记之前拒;也没有读封存快照', async () => {
    const b = await world();
    const r = await runWith(b, { release_sha256: sha('3') });
    expect(tellOf(r, b)).toBe(refused('release_sha256'));
    expect([...r.touched].filter((p) => p.startsWith(`${DATA}/staged/`))).toEqual([]);
  });

  it('命令行换一个发布版 id(批准没变)-> release_id', async () => {
    const b = await world();
    const r = await runEval(b, { run: { release_id: `${b.release_id}9` } });
    expect(`${tellOf(r, b)}|${r.touched.size}`).toBe(`${refused('release_id')}|0`);
  });

  it('1 版确认(没有绑定字段):闸就拒 release_unbound,拿不到通过物', async () => {
    const b = await world();
    const { s } = b;
    const path = `${CTL}/budget.json`;
    const now = JSON.parse(s.mem.readText(path)) as Record<string, unknown>;
    for (const k of ['kw_budget_confirmation', 'release_id', 'release_sha256']) delete now[k];
    const bytes = utf8(canonicalJson(now) + '\n');
    s.mem.overwrite(path, bytes);
    s.pins.budget_confirmation = sha256Hex(bytes);
    const before = s.calls.budget.length;
    try {
      const got = await codeOfRun(s.run('eval', { evalBudgetTokens: EVAL_CAP }).then(() => 0));
      expect(got).toBe('E_REAL_BUDGET_UNCONFIRMED:release_unbound');
      expect(s.calls.budget.length).toBe(before);
    } finally {
      s.seal();
    }
  });

  it('属性:批准里的 id 或摘要改动任意一处,真装配必拒且零登记、零认领、零预留、零请求', async () => {
    const b = await world();
    const swap = (s: string, at: number, pool: string): string => {
      const i = at % s.length;
      const c = pool[(pool.indexOf(s[i] as string) + 1) % pool.length] as string;
      return s.slice(0, i) + c + s.slice(i + 1);
    };
    await holds(
      fc.asyncProperty(fc.boolean(), fc.nat(1000), async (byId, at) => {
        const over = byId
          ? { release_id: swap(b.release_id, at, '0123456789abcdefgr.-') }
          : { release_sha256: swap(b.release_sha256, at, '0123456789abcdef') };
        const pass = await b.passWith({}, over).catch((e: unknown) => e as Error);
        // 改坏了形状的 id 过不了闸(拿不到通过物);其余由装配拒
        if (pass instanceof Error) {
          expect(await codeOfRun(Promise.reject(pass))).toBe(
            'E_REAL_BUDGET_UNCONFIRMED:budget_shape',
          );
          return;
        }
        const r = await runEval(b, { pass });
        expect(tellOf(r, b)).toBe(refused(byId ? 'release_id' : 'release_sha256'));
      }),
      { numRuns: 20 },
    );
  });
});
