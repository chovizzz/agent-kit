import { describe, expect, it } from 'vitest';
import { runTool } from '../../src/mcp/tools.js';
import type { FactRecord } from '../../src/render/types.js';
import { cliEnv, CONFIG, FIXTURE_ROOT } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';

/**
 * KW5-CUR C3(CONTRACT §24 第 17 至 20 条):合成语料从抽取走到发布、再从读者一侧读回来。
 * 同一批候选与判定,只差来源开关;新文档只写 Kappa 的 `status`。
 */

type Json = Record<string, unknown>;
type Cand = { value: string; quote: string } & Json;
type Doc = { name: string; text: string; cands: Cand[] };
type Out = { gaps: Record<string, number> } & Json;

const doc = (name: string, text: string, ...cands: Cand[]): Doc => ({
  name,
  text: `# Kappa\n\n${text}\n`,
  cands,
});
const STEADY = doc('k-main.md', 'Kappa status: steady across regions.', {
  value: 'steady',
  quote: 'Kappa status: steady across regions.',
});

const edit = (e: CliEnv, path: string, f: (t: string) => string): void => {
  const was = e.mem.readText(path);
  const next = f(was);
  expect(next).not.toBe(was);
  e.mem.overwrite(path, next);
};
const SCRIPT = `${FIXTURE_ROOT}/fake-script.json`;
const responseOf = (d: Doc): Json => ({
  match: { purpose: 'extract', user_contains: `file: docs/${d.name}` },
  steps: [
    {
      ok: {
        text: JSON.stringify({
          candidates: d.cands.map((c) => ({
            statement_type: 'status',
            entity_type: 'task',
            entity_key: 'Kappa',
            attribute: 'status',
            statement: `Kappa ${c.value}`,
            ...c,
          })),
        }),
      },
    },
  ],
});
const write = (e: CliEnv, ...docs: Doc[]): void => {
  for (const d of docs) e.mem.writeFile(`${FIXTURE_ROOT}/${d.name}`, d.text);
  edit(e, SCRIPT, (t) => {
    const j = JSON.parse(t) as { responses: unknown[] };
    j.responses.unshift(...docs.map(responseOf));
    return JSON.stringify(j);
  });
};
/** 去掉脚本里全部明示生效标记:之后只有口径开关能让一个值现行。 */
const unclaim = (e: CliEnv): void =>
  edit(e, SCRIPT, (t) =>
    t.replace(/\\"effective_claimed\\":\s*true/g, '\\"effective_claimed\\":false'),
  );
const judge = (e: CliEnv, ...rules: Json[]): void =>
  e.mem.overwrite(`${FIXTURE_ROOT}/judge-script.json`, JSON.stringify({ rules }));

async function fresh(stated: boolean): Promise<CliEnv> {
  const e = cliEnv();
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  if (stated)
    edit(e, CONFIG, (y) =>
      y.replace('    format: markdown\n', '    format: markdown\n    currency: stated\n'),
    );
  return e;
}
async function build(e: CliEnv): Promise<Out> {
  const r = await e.run(['build', '--config', CONFIG, '--json']);
  expect(`${r.code}|${r.err}`).toBe('0|');
  return JSON.parse(r.out) as Out;
}
async function facts(e: CliEnv): Promise<Array<[string, FactRecord]>> {
  const h = await (await e.reader()).open();
  const j = JSON.parse((await h.readPage('facts.json')).text) as {
    facts: Record<string, FactRecord>;
  };
  return Object.entries(j.facts);
}
/** `实体/属性/作用域/值` -> `状态/原因`。 */
const rowsOf = (fs: Array<[string, FactRecord]>): Record<string, string> =>
  Object.fromEntries(
    fs.flatMap(([, f]) =>
      f.rows.map((r) => [
        [f.entity.key, f.attribute, f.scope, r.value].join('/'),
        `${r.status}/${r.reason}`,
      ]),
    ),
  );
const count = (rows: Record<string, string>, reason: string): number =>
  Object.values(rows).filter((v) => v.endsWith(`/${reason}`)).length;
const KAPPA = 'k:kappa/status/*';
const STATED = 'current/current_stated';
const SHADOWED = 'unconfirmed/shadowed_by_unverified';

describe('开关差分(PC6)', () => {
  const both = async (setup: (e: CliEnv) => void) => {
    const run = async (stated: boolean) => {
      const e = await fresh(stated);
      setup(e);
      const out = await build(e);
      return { out, rows: rowsOf(await facts(e)) };
    };
    const off = await run(false);
    const on = await run(true);
    expect(Object.keys(on.rows).sort()).toEqual(Object.keys(off.rows).sort());
    const diff = Object.entries(on.rows)
      .filter(([k, v]) => off.rows[k] !== v)
      .map(([k, v]) => `${k}: ${off.rows[k]} -> ${v}`)
      .sort();
    return { off, on, diff };
  };
  it('没有任何明示生效标记的合成语料:只有两行变成 current_stated,其余逐行不变', async () => {
    const { off, on, diff } = await both(unclaim);
    expect(diff).toEqual([
      'k:alpha/owner/*/Dana: unconfirmed/no_effective_statement -> current/current_stated',
      'k:alpha/status/*/in-progress: unconfirmed/no_effective_statement -> current/current_stated',
    ]);
    expect(count(off.rows, 'current')).toBe(0);
    expect(off.out).not.toHaveProperty('current_stated');
    expect(on.out['current_stated']).toBe(2);
  });
  it('脚本原样(都有明示生效标记):打开开关不改变任何一行', async () => {
    const { on, diff } = await both(() => undefined);
    expect(diff).toEqual([]);
    // 有现行行,但没有一行只凭陈述
    expect(count(on.rows, 'current')).toBeGreaterThan(0);
    expect(on.out['current_stated']).toBe(0);
  });
});

describe('current_stated 在读者一侧看得见(I17)', () => {
  it('构建输出的条数、facts.json、页面、kw_fact 都给出这个原因', async () => {
    const e = await fresh(true);
    write(e, STEADY);
    const out = await build(e);
    const fs = await facts(e);
    const rows = rowsOf(fs);
    expect(rows[`${KAPPA}/steady`]).toBe(STATED);
    // Alpha 等仍有明示生效标记:条数只数凭陈述现行的行
    expect(count(rows, 'current')).toBeGreaterThan(0);
    expect(out['current_stated']).toBe(1);
    const [id, fact] = fs.find(([, f]) => f.entity.key === 'k:kappa') as [string, FactRecord];
    const h = await (await e.reader()).open();
    expect((await h.readPage(fact.page)).text).toContain('来源设为陈述即现行');
    const body = await runTool(
      'kw_fact',
      { fact_id: id },
      { source: await e.reader(), pin: undefined },
    );
    expect(JSON.stringify(body)).toContain('"reason":"current_stated"');
  });
});

describe('核验的每种结果都把提示交给合并(M-CUR-HOLDS-WIRE)', () => {
  const PAUSED = 'Kappa status: paused in staging.';
  const run = async (text: string, cand: Cand, ...rules: Json[]) => {
    const e = await fresh(true);
    write(e, STEADY, doc('k-other.md', text, cand));
    judge(e, ...rules);
    const out = await build(e);
    return { gaps: out.gaps, rows: rowsOf(await facts(e)) };
  };
  it('对照:另一份文档没有产出候选 -> steady 现行', async () => {
    const e = await fresh(true);
    write(e, STEADY, doc('k-other.md', PAUSED));
    await build(e);
    expect(rowsOf(await facts(e))[`${KAPPA}/steady`]).toBe(STATED);
  });
  it('前置否定(没有签发)', async () => {
    const quote = 'Kappa status is not paused.';
    const { gaps, rows } = await run(quote, { value: 'paused', quote });
    expect(gaps['value_negated']).toBe(1);
    expect(Object.keys(rows)).not.toContain(`${KAPPA}/paused`);
    expect(rows[`${KAPPA}/steady`]).toBe(SHADOWED);
  });
  it('判定器拒绝与判定失败(两个分支都没有 RejectedHint)', async () => {
    for (const [fail, code] of [
      ['policy_refusal', 'judge_refused'],
      ['protocol_error', 'judge_failed'],
    ] as const) {
      const { gaps, rows } = await run(
        PAUSED,
        { value: 'paused', quote: PAUSED },
        { quote_contains: 'paused', fail },
      );
      expect(gaps[code], fail).toBe(1);
      expect(rows[`${KAPPA}/steady`], fail).toBe(SHADOWED);
    }
  });
  it('已签发、候选自带作用域:记录落在自己的键上,来源作用域的键仍被压住', async () => {
    const { gaps, rows } = await run(PAUSED, { value: 'paused', quote: PAUSED, scope: 'staging' });
    expect(gaps['stated_reject.scope']).toBe(1);
    expect(rows['k:kappa/status/staging/paused']).toBe('unconfirmed/no_effective_statement');
    expect(rows[`${KAPPA}/steady`]).toBe(SHADOWED);
  });
});

describe('去重先于丢源检查,走完整流水线(I23)', () => {
  const OLD = doc('k-old.md', 'Kappa status: steady in every zone.', {
    value: 'steady',
    quote: 'Kappa status: steady in every zone.',
    effective_claimed: true,
  });
  const quote = 'Kappa status: steady since launch.';
  const strong: Cand = { value: 'steady', quote, effective_claimed: true };
  const next = async (...cands: Cand[]) => {
    const e = await fresh(true);
    write(e, OLD);
    await build(e);
    expect(rowsOf(await facts(e))[`${KAPPA}/steady`]).toBe('current/current');
    e.mem.removeTree(`${FIXTURE_ROOT}/${OLD.name}`);
    write(e, STEADY, doc('k-new.md', quote, ...cands));
    const out = await build(e);
    return { gaps: out.gaps, row: rowsOf(await facts(e))[`${KAPPA}/steady`] };
  };
  it('新块只有一份明示生效 -> 解除并现行;同 id 另有一份不带标志 -> 仍为 lost_source,并计数', async () => {
    const one = await next(strong);
    expect(one.row).toBe('current/current');
    expect(one.gaps).not.toHaveProperty('stated_dup_mismatch');
    const weak: Cand = { value: 'steady', quote };
    for (const cands of [
      [strong, weak],
      [weak, strong],
    ]) {
      const two = await next(...cands);
      expect(two.row).toBe('unconfirmed/lost_source');
      expect(two.gaps['stated_dup_mismatch']).toBe(1);
    }
  });
});
