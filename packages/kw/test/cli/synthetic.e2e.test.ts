import { describe, expect, it } from 'vitest';
import { answerFromWiki } from '../../src/eval/answerer.js';
import type { SnapshotBytes, WikiView } from '../../src/eval/answerer.js';
import { parseQuestions } from '../../src/eval/questions.js';
import { runEval } from '../../src/eval/run.js';
import type { FactRecord } from '../../src/render/types.js';
import { cliEnv, CONFIG, readExamples } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';

const ex = readExamples();
const text = (rel: string): string => new TextDecoder().decode(ex.get(rel) as Uint8Array);
const questions = parseQuestions(ex.get('questions.json') as Uint8Array, text('QUESTIONS.sha256'));

/** 逻辑路径 `<源 id>/<相对路径>` -> 冻结文件(语料无脱敏,冻结字节 = 原字节)。 */
const bytesOf: SnapshotBytes = async (file) =>
  ex.get(file.startsWith('docs/') ? file.slice(5) : file) ?? null;
const corpus = new Map<string, string>(
  [...ex.keys()]
    .filter((k) => /\.(md|json|csv)$/.test(k) && !/^(questions|fake-script|judge-script)/.test(k))
    .map((k) => [k, text(k)]),
);

async function built(): Promise<{ e: CliEnv; view: WikiView & { release_id: string } }> {
  const e = cliEnv();
  const init = await e.run(['init', '--name', 'demo', '--fixture']);
  const b = await e.run(['build', '--config', CONFIG]);
  expect(`${init.code}|${b.code}|${init.err}${b.err}`).toBe('0|0|');
  const h = await (await e.reader()).open();
  return { e, view: h };
}

const rowsOf = (f: FactRecord): string =>
  f.rows
    .map((r) => `${r.status}:${r.value}`)
    .sort()
    .join(',');

describe('合成语料端到端:init --fixture -> build -> 事实表 -> 题集门槛(§13.4)', () => {
  it('发布的 facts.json 恰是期望事实表(逐键、逐行状态与值)', async () => {
    const { view } = await built();
    const idx = JSON.parse((await view.readPage('facts.json')).text) as {
      facts: Record<string, FactRecord>;
    };
    const got = Object.values(idx.facts)
      .map((f) => `${f.entity.key}/${f.attribute}=${f.outcome}[${rowsOf(f)}]`)
      .sort();
    const want = [
      'k:alpha/owner=current[current:Dana]',
      'k:alpha/status=current[current:in-progress]',
      'k:beta/status=conflict[conflict:blocked,conflict:shipped]',
      'k:delta/deadline=unconfirmed[unconfirmed:2026-09-30]',
      'k:eta/owner=current[current:Harold]',
      'k:gamma/owner=current[current:Frank,superseded:Erin]',
      'k:zeta/deadline=current[current:2026-12-01]',
      'k:zeta/status=current[current:released]',
    ];
    const diff = [
      ...got.filter((l) => !want.includes(l)).map((l) => `+${l}`),
      ...want.filter((l) => !got.includes(l)).map((l) => `-${l}`),
    ];
    expect(diff.join(' ; ')).toBe('');
  });

  it('题集全部通过分项门槛;读入字数如实记录(wiki 与基线)', async () => {
    const { view } = await built();
    const rep = await runEval(view, questions, corpus, bytesOf);
    const bad = rep.results
      .filter((r) => r.failure !== null)
      .map((r) => `${r.id}:${String(r.failure)}`);
    expect(bad.join(' ; ')).toBe('');
    expect(rep.passed).toBe(true);
    expect(questions).toHaveLength(12);
    expect(rep.wiki_chars).toBeGreaterThan(0);
    expect(rep.baseline_chars).toBeGreaterThan(0);
  });

  it('负例:wiki 被注入「现行=旧值」(Gamma owner: Frank -> Erin)-> 分类出 wrong_current 且门槛判红', async () => {
    const { view } = await built();
    const swap = (r: FactRecord): FactRecord =>
      r.attribute === 'owner' && r.entity.key === 'k:gamma'
        ? { ...r, rows: r.rows.map((x) => (x.status === 'current' ? { ...x, value: 'Erin' } : x)) }
        : r;
    const tampered: WikiView = {
      async readPage(id) {
        const p = await view.readPage(id);
        if (id !== 'facts.json') return p;
        const j = JSON.parse(p.text) as { facts: Record<string, FactRecord> };
        for (const k of Object.keys(j.facts)) j.facts[k] = swap(j.facts[k] as FactRecord);
        return { text: JSON.stringify(j) };
      },
      async readFact(id) {
        return swap(await view.readFact(id));
      },
    };
    const rep = await runEval(tampered, questions, corpus, bytesOf);
    expect(rep.counts.wrong_current).toBe(1);
    expect(rep.passed).toBe(false);
    expect(rep.breached).toContain('wrong_current');
  });

  it('负例:引用的证据区间不含声明值 -> citation_unsupported(重解析为准,不信记录自述)', async () => {
    const { view } = await built();
    const q = questions.find((x) => x.id === 'q01') as (typeof questions)[number];
    const a = await answerFromWiki(view, q, async () => new TextEncoder().encode('x'.repeat(4096)));
    expect(a).toMatchObject({ kind: 'answer', citationOk: false });
    const rep = await runEval(view, [q], corpus, async () => null);
    expect(rep.counts.citation_unsupported).toBe(1);
    expect(rep.passed).toBe(false);
  });

  it('负例:事实被丢弃(wiki 缺该键)-> key_fact_dropped 且门槛判红', async () => {
    const { view } = await built();
    const empty: WikiView = {
      readPage: async () => ({ text: '{"release_id":"x","facts":{}}' }),
      readFact: (id) => view.readFact(id),
    };
    const rep = await runEval(empty, questions, corpus, bytesOf);
    expect(rep.counts.key_fact_dropped).toBe(6);
    expect(rep.passed).toBe(false);
  });

  it('状态:build 之后 kw status 退出 0', async () => {
    const { e } = await built();
    const s = await e.run(['status', '--config', CONFIG]);
    expect(`${s.code}|${s.err}`).toBe('0|');
  });
});
