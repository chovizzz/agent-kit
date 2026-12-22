import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SETUP_PROVIDERS } from '../../src/cli/setup.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import { PKG_ROOT } from '../helpers/deps.js';

/** M-SETUP-DOC-SYNC(§20.11):每个 `setup` 目标的步骤号、锚点与 `docs/SETUP-<目标>.md` 一一对应。 */

type Step = { id: string; anchor: string };

const sorted = (xs: readonly string[]): string => [...xs].sort().join(',');
const all = (doc: string, re: RegExp, pick: (m: RegExpMatchArray) => string): string[] =>
  [...doc.matchAll(re)].map(pick);

function syncProblems(target: string, steps: readonly Step[], doc: string): string[] {
  const problems: string[] = [];
  const prefix = `docs/SETUP-${target}.md#`;
  for (const s of steps) if (!s.anchor.startsWith(prefix)) problems.push(`anchor_path ${s.id}`);
  const frags = steps.map((s) => s.anchor.slice(prefix.length));
  // 文档侧:锚点、步骤标题(`## <目标>.<步骤> …`)、以及两者的紧邻配对
  const anchors = all(doc, /<a id="([^"]*)"><\/a>/g, (m) => String(m[1]));
  const heading = String.raw`## (${target}\.[a-z0-9_]+)`;
  const headings = all(doc, new RegExp(`^${heading}`, 'gm'), (m) => String(m[1]));
  const pairs = all(
    doc,
    new RegExp(String.raw`<a id="([^"]*)"></a>\n+${heading}`, 'g'),
    (m) => `${m[1]}=${m[2]}`,
  );
  if (sorted(anchors) !== sorted(frags)) problems.push('anchors');
  if (sorted(headings) !== sorted(steps.map((s) => s.id))) problems.push('headings');
  if (sorted(pairs) !== sorted(steps.map((s, i) => `${frags[i]}=${s.id}`))) problems.push('pairs');
  return problems;
}

const stepsOf = (target: string): Step[] => {
  const provider = SETUP_PROVIDERS[target];
  if (provider === undefined) throw new Error('unknown target');
  return provider({ host: cliEnv().host, configPath: CONFIG }, []).steps;
};
const docOf = (target: string): string =>
  readFileSync(join(PKG_ROOT, 'docs', `SETUP-${target}.md`), 'utf8');

describe('setup 文档与代码同步(M-SETUP-DOC-SYNC)', () => {
  it.each(Object.keys(SETUP_PROVIDERS))('%s:步骤号与锚点一一对应', (target) => {
    const steps = stepsOf(target);
    expect(steps.length).toBeGreaterThan(0);
    expect(syncProblems(target, steps, docOf(target))).toEqual([]);
  });

  const steps = stepsOf('gateway');
  const doc = docOf('gateway');
  const section = '<a id="gateway-env"></a>\n\n## gateway.env';

  it.each([
    ['文档少一节', doc.replace(section, '## 环境变量'), ['anchors', 'headings', 'pairs']],
    ['文档少一个锚点', doc.replace('<a id="gateway-env"></a>', ''), ['anchors', 'pairs']],
    [
      '文档多一节',
      `${doc}\n<a id="gateway-extra"></a>\n\n## gateway.extra\n`,
      ['anchors', 'headings', 'pairs'],
    ],
    ['文档多一个标题', `${doc}\n## gateway.env\n`, ['headings']],
    [
      '锚点与步骤错配',
      doc
        .replace('id="gateway-env"', 'id="swap"')
        .replace('id="gateway-config"', 'id="gateway-env"')
        .replace('id="swap"', 'id="gateway-config"'),
      ['pairs'],
    ],
  ])('%s -> 红', (_n, mutated, want) => {
    expect(mutated).not.toBe(doc);
    expect(syncProblems('gateway', steps, mutated)).toEqual(want);
  });

  it('代码多一步 / 少一步 / 锚点指错文件 -> 红', () => {
    const extra = { id: 'gateway.more', anchor: 'docs/SETUP-gateway.md#gateway-more' };
    expect(syncProblems('gateway', [...steps, extra], doc)).toEqual([
      'anchors',
      'headings',
      'pairs',
    ]);
    expect(syncProblems('gateway', steps.slice(1), doc)).toEqual(['anchors', 'headings', 'pairs']);
    const moved = steps.map((s) => ({ ...s, anchor: s.anchor.replace('SETUP-', 'OTHER-') }));
    expect(syncProblems('gateway', moved, doc)).toContain(`anchor_path ${steps[0]?.id}`);
  });
});
