import { describe, expect, it } from 'vitest';
import { cliEnv, CONFIG } from '../helpers/cli-env.js';

/**
 * KW5-CUR C2(CONTRACT §24):没有提升的条数与原因进构建输出、`gaps.md` 与 `kw status`。
 */

async function build(stated: boolean): Promise<{
  gaps: Record<string, number>;
  built: Record<string, number>;
  page: string;
}> {
  const e = cliEnv();
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  if (stated) {
    const y = e.mem.readText(CONFIG);
    const next = y.replace(
      '    format: markdown\n',
      '    format: markdown\n    currency: stated\n',
    );
    expect(next).not.toBe(y);
    e.mem.overwrite(CONFIG, next);
  }
  const r = await e.run(['build', '--config', CONFIG, '--json']);
  expect(`${r.code}|${r.err}`).toBe('0|');
  const st = await e.run(['status', '--config', CONFIG, '--json']);
  const page = (await (await (await e.reader()).open()).readPage('gaps.md')).text;
  return {
    gaps: (JSON.parse(st.out) as { gaps: Record<string, number> }).gaps,
    built: (JSON.parse(r.out) as { gaps: Record<string, number> }).gaps,
    page: page.replace(/\\/g, ''),
  };
}
const rejected = (g: Record<string, number>): Record<string, number> =>
  Object.fromEntries(Object.entries(g).filter(([k]) => k.startsWith('stated_')));

describe('不提升的计数', () => {
  it('stated 来源:总数 = 各主原因之和,只有计数,不带块 id', async () => {
    const { gaps, built, page } = await build(true);
    // MUTATION-ANCHOR: M-CUR-REJECT-WIRE
    // beta-a 写「last week」(相对时间),delta 写草案与未来日期(主原因取未来)
    const want = { stated_reject: 2, 'stated_reject.date': 1, 'stated_reject.future': 1 };
    expect(rejected(gaps)).toEqual(want);
    expect(rejected(built)).toEqual(want);
    for (const [k, n] of Object.entries(want)) expect(page.split('\n')).toContain(`- ${k}: ${n}`);
  });
  it('explicit 来源:没有任何新计数', async () => {
    const { gaps, built, page } = await build(false);
    expect(rejected(built)).toEqual({});
    expect(rejected(gaps)).toEqual({});
    expect(page).not.toContain('stated_');
  });
});
