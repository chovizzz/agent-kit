import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { OUT } from '../corpus/env.js';
import { settled } from '../helpers/settled.js';
import {
  assembleAfterGate,
  assertRealCorpusGate,
  isRealCorpusPass,
} from '../../src/realcorpus/gate.js';
import type { FsPort } from '../../src/ports/fs.js';
import { CTL, EVAL_MAX, GOOD_THRESHOLDS, outcome, scenario, sha } from './env.js';
import type { Scenario } from './env.js';

/** §19.2 G8 / G8b:仅 eval。题集锁 v2 的真调用前核对、grant.eval 绑定、问题文本扫描、评测预算。全部合成值。 */

const gh = (): string => ['gh', 'p_'].join('') + 'c'.repeat(36);

async function evalScenario(o: Parameters<Scenario['sealEval']>[0] = {}): Promise<Scenario> {
  const s = await scenario();
  s.sealEval(o);
  s.seal();
  return s;
}
/** 改题集锁正文并重算其摘要文件(攻击者同时控制锁与摘要文件的情形),随后重封 grant.eval 以保持绑定自洽。 */
function relockEval(s: Scenario, f: (l: Record<string, unknown>) => void): void {
  const p = s.evalPaths!;
  const lock = JSON.parse(s.mem.readText(p.lock)) as Record<string, unknown>;
  f(lock);
  const bytes = utf8(canonicalJson(lock) + '\n');
  s.mem.overwrite(p.lock, bytes);
  s.mem.overwrite(p.lockDigest, `${sha256Hex(bytes)}  EVAL.lock.json\n`);
  s.evalLockSha = sha256Hex(bytes);
  s.seal();
}
const expectCode = async (
  s: Scenario,
  code: string,
  detail: Record<string, unknown>,
  extra: Parameters<Scenario['run']>[1] = {},
): Promise<void> => {
  let factories = 0;
  const o = await outcome(assembleAfterGate(s.input('eval', extra), () => ++factories));
  expect(o.code, JSON.stringify(o.detail)).toBe(code);
  expect(o.detail).toMatchObject(detail);
  // 拒绝前零副作用:工厂、凭据检查、额度端口全为 0。本文件的拒绝都是本地校验失败(缺值 / 不等 / 形状),
  // 额度端口拒绝(approve 被调用后拒)在 gate.test.ts 的端口用例里单独断言「调用恰好一次」
  expect(factories).toBe(0);
  expect(s.calls.credential).toBe(0);
  expect(s.calls.budget).toHaveLength(0);
};

describe('G8 输入:入口一次性捕获 eval 四路径(M-RC-ENTRY-SNAPSHOT)', () => {
  it('第一次读文件之后把入参里的四条 eval 路径改成别处:仍只读入口值,新路径从未被打开,通过物成立', async () => {
    const s = await evalScenario();
    const live = s.evalPaths as unknown as Record<string, string>;
    const entry = { ...live };
    expect(Object.keys(entry).sort()).toEqual(['controlScript', 'lock', 'lockDigest', 'questions']);
    const opened: string[] = [];
    let first = true;
    const fs = new Proxy(s.mem as FsPort, {
      get(t, k) {
        const v = (t as unknown as Record<string | symbol, unknown>)[k];
        if (k !== 'open' || typeof v !== 'function') return v;
        return (p: string, ...rest: unknown[]): Promise<number> => {
          opened.push(p);
          const r = (v as (...a: unknown[]) => Promise<number>).call(t, p, ...rest);
          if (first) {
            first = false;
            for (const key of Object.keys(entry)) live[key] = `${CTL}/never/${key}.json`;
          }
          return r;
        };
      },
    });
    const got = await settled(assertRealCorpusGate(s.input('eval', { fs })));
    expect(got).toMatchObject({ ok: true });
    expect(got.ok && isRealCorpusPass(got.value)).toBe(true);
    expect(opened.filter((p) => p.includes('/never/'))).toEqual([]);
    for (const path of Object.values(entry)) expect(opened).toContain(path);
  });
});

describe('G8 输入', () => {
  it('缺 eval 路径 / 缺文件 -> eval_input', async () => {
    const s = await evalScenario();
    await expectCode(
      s,
      'E_REAL_CORPUS_GATE',
      { reason: 'eval_input', part: 'paths' },
      { eval: undefined },
    );
    for (const [k, part] of [
      ['lock', 'lock_missing'],
      ['lockDigest', 'lock_digest_missing'],
      ['questions', 'questions_missing'],
      ['controlScript', 'control_script_missing'],
    ] as const) {
      const t = await evalScenario();
      t.mem.removeTree(t.evalPaths![k]);
      await expectCode(t, 'E_REAL_CORPUS_GATE', { reason: 'eval_input', part });
    }
  });
  it('题集 / 锁放在语料根之内(含字面路径)-> control_in_root,先于读取', async () => {
    const s = await evalScenario();
    await expectCode(
      s,
      'E_REAL_CORPUS_GATE',
      { reason: 'control_in_root', part: 'questions' },
      { eval: { ...s.evalPaths!, questions: `${OUT}/corpus/questions.json` } },
    );
  });
});

describe('G8 题集锁 v2', () => {
  it('来源标注 draft -> E_EVAL_FREEZE{questions_unconfirmed}(draft 不得用于真调用)', async () => {
    const s = await evalScenario({ provenance: 'draft' });
    await expectCode(s, 'E_EVAL_FREEZE', { reason: 'questions_unconfirmed' });
  });
  it('语料锁摘要与已验证的不符 -> corpus_lock_mismatch', async () => {
    const s = await evalScenario({ corpusLockSha256: sha('f') });
    await expectCode(s, 'E_EVAL_FREEZE', { reason: 'corpus_lock_mismatch' });
  });
  it('版本 1 的题集锁(无来源标注 / 语料锁绑定,其余自洽)-> questions_unconfirmed', async () => {
    const s = await evalScenario();
    relockEval(s, (l) => {
      l['kw_eval_lock'] = 1;
      delete l['provenance'];
      delete l['corpus_lock_sha256'];
    });
    await expectCode(s, 'E_EVAL_FREEZE', { reason: 'questions_unconfirmed' });
  });
  it('门槛仍有 null(手工改出的锁)-> threshold_unset;缺值不取缺省', async () => {
    const s = await evalScenario({
      provenance: 'draft',
      thresholds: { ...GOOD_THRESHOLDS, answer_rate_min: null },
    });
    relockEval(s, (l) => (l['provenance'] = 'owner_confirmed_real'));
    await expectCode(s, 'E_EVAL_FREEZE', { reason: 'threshold_unset' });
  });
  it('种类低于下限(手工改出的锁)-> kind_empty', async () => {
    const s = await evalScenario({
      provenance: 'draft',
      questions: [
        { id: 'a0', question: 'q', kind: 'answer' },
        { id: 'r0', question: 'q', kind: 'refuse' },
        { id: 'c0', question: 'q', kind: 'conflict' },
      ],
    });
    relockEval(s, (l) => (l['provenance'] = 'owner_confirmed_real'));
    await expectCode(s, 'E_EVAL_FREEZE', { reason: 'kind_empty' });
  });
  it('各种类都达下限但总样本量低于下限(1 答 + 3 拒 + 1 冲突 = 5 < 10)-> sample_floor', async () => {
    const s = await evalScenario({
      provenance: 'draft',
      questions: [
        { id: 'a0', question: 'q', kind: 'answer' },
        { id: 'r0', question: 'q', kind: 'refuse' },
        { id: 'r1', question: 'q', kind: 'refuse' },
        { id: 'r2', question: 'q', kind: 'refuse' },
        { id: 'c0', question: 'q', kind: 'conflict' },
      ],
    });
    relockEval(s, (l) => (l['provenance'] = 'owner_confirmed_real'));
    await expectCode(s, 'E_EVAL_FREEZE', { reason: 'sample_floor' });
  });
  it('题集被改一个字符 -> questions_digest;语料清单与锁不等 -> corpus_mismatch(沿用 §18.2)', async () => {
    const s = await evalScenario();
    s.mem.flipByte(s.evalPaths!.questions, 20);
    await expectCode(s, 'E_EVAL_FREEZE', { reason: 'questions_digest' });
    const t = await evalScenario();
    relockEval(t, (l) => ((l['corpus'] as Array<{ sha256: string }>)[0]!.sha256 = sha('1')));
    await expectCode(t, 'E_EVAL_FREEZE', { reason: 'corpus_mismatch' });
  });
});

describe('G8b:grant.eval 与已验证的题集锁', () => {
  it('grant 无 eval 块 / 题集摘要不符 / 题集锁摘要不符 -> attestation', async () => {
    const s = await evalScenario();
    s.over.grant = { eval: undefined };
    s.seal();
    await expectCode(s, 'E_REAL_CORPUS_GATE', { reason: 'attestation', part: 'eval_missing' });
    const t = await evalScenario();
    t.over.grant = { eval: { questions_sha256: sha('0'), eval_lock_sha256: t.evalLockSha! } };
    t.seal();
    await expectCode(t, 'E_REAL_CORPUS_GATE', { reason: 'attestation', part: 'eval_questions' });
    const u = await evalScenario();
    u.over.grant = { eval: { questions_sha256: u.questionsSha!, eval_lock_sha256: sha('0') } };
    u.seal();
    await expectCode(u, 'E_REAL_CORPUS_GATE', { reason: 'attestation', part: 'eval_lock' });
  });
  it('顺序:题集锁自身不合格(draft)与 grant.eval 不符同时成立 -> 先报题集(G8 先于 G8b,比较的是已验证的锁)', async () => {
    const s = await evalScenario({ provenance: 'draft' });
    s.over.grant = { eval: { questions_sha256: sha('0'), eval_lock_sha256: sha('0') } };
    s.seal();
    await expectCode(s, 'E_EVAL_FREEZE', { reason: 'questions_unconfirmed' });
  });
  it('build 不读 eval:grant.eval 块格式非法、题集文件全部缺失,且把 eval 路径也交给 build,build 仍通过', async () => {
    const s = await evalScenario();
    const paths = s.evalPaths!;
    // 故意写入非法格式的 eval 块(类型断言绕过编译):build 路径不得读取它
    s.over.grant = {
      eval: { junk: 1 } as unknown as { questions_sha256: string; eval_lock_sha256: string },
    };
    s.evalPaths = undefined; // build 形状的预算确认(无 eval_max_tokens)
    s.seal();
    for (const k of ['lock', 'lockDigest', 'questions', 'controlScript'] as const)
      s.mem.removeTree(paths[k]);
    const pass = await s.run('build', { eval: paths });
    expect(pass.kind).toBe('build');
    expect(pass.frozen).toBeUndefined();
  });
  it('eval 对照:题集材料与 eval 预算都有效,只有 grant.eval 形状非法 -> 具体 reason/part,工厂零调用', async () => {
    // 对照:同样的 eval 材料与预算、grant.eval 合法 -> 通过
    expect(isRealCorpusPass(await (await evalScenario()).run('eval'))).toBe(true);
    const s = await evalScenario();
    s.over.grant = {
      eval: { junk: 1 } as unknown as { questions_sha256: string; eval_lock_sha256: string },
    };
    s.seal(); // 此时 evalPaths 已设置:预算确认含 eval_max_tokens,题集文件齐全
    await expectCode(s, 'E_REAL_CORPUS_GATE', { reason: 'attestation', part: 'grant_shape' });
  });
});

describe('题集问题文本的出站扫描', () => {
  it('问题文本含凭据形态 -> E_REAL_CORPUS_SCAN_HIT(冻结的题集也不例外);标准答案不扫', async () => {
    const secret = gh();
    const s = await evalScenario({
      questions: [
        ...Array.from({ length: 5 }, (_, i) => ({
          id: `a${i}`,
          question: `q${i}`,
          kind: 'answer' as const,
        })),
        { id: 'a5', question: `问 ${secret}`, kind: 'answer' as const },
        ...Array.from({ length: 3 }, (_, i) => ({
          id: `r${i}`,
          question: `r${i}`,
          kind: 'refuse' as const,
        })),
        ...Array.from({ length: 2 }, (_, i) => ({
          id: `c${i}`,
          question: `c${i}`,
          kind: 'conflict' as const,
        })),
      ],
    });
    const o = await outcome(s.run('eval'));
    expect(o.code).toBe('E_REAL_CORPUS_SCAN_HIT');
    expect(JSON.stringify(o.detail)).not.toContain(secret);
    expect(s.calls.budget).toHaveLength(0);
  });
});

describe('评测预算(G9,eval)', () => {
  it('评测预算缺值 / 与确认值不等 / 确认缺 eval_max_tokens(键集按 kind)-> E_REAL_BUDGET_UNCONFIRMED', async () => {
    const s = await evalScenario();
    await expectCode(
      s,
      'E_REAL_BUDGET_UNCONFIRMED',
      { part: 'eval_budget_unset' },
      { evalBudgetTokens: undefined },
    );
    await expectCode(
      s,
      'E_REAL_BUDGET_UNCONFIRMED',
      { part: 'eval_max_tokens' },
      { evalBudgetTokens: EVAL_MAX + 1 },
    );
    const t = await evalScenario();
    t.over.budget = { eval_max_tokens: EVAL_MAX + 1 };
    t.seal();
    await expectCode(t, 'E_REAL_BUDGET_UNCONFIRMED', { part: 'eval_max_tokens' });
    // build 形状的确认(无 eval_max_tokens)用于 eval -> 键集不符
    const u = await evalScenario();
    u.mem.writeFile(
      `${CTL}/budget.json`,
      utf8(
        canonicalJson({
          by: 'owner-label',
          on: '2026-12-15',
          plan_sha256: sha('9'),
          grant_sha256: u.pins.owner_grant,
          build_max_tokens: 100_000,
        }) + '\n',
      ),
    );
    u.pins.budget_confirmation = sha256Hex(u.mem.readBytes(`${CTL}/budget.json`));
    await expectCode(u, 'E_REAL_BUDGET_UNCONFIRMED', { part: 'budget_shape' });
  });
});
