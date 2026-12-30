import { describe, expect, it } from 'vitest';
import { buildPlanFromEstimate } from '../../src/cli/real-estimate.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { planDigest } from '../../src/realcorpus/run-plan.js';
import type { FactRecord } from '../../src/render/types.js';
import { BASE_YAML, cfgEnv, patch } from '../helpers/cfg-env.js';
import { cliEnv, CONFIG, FIXTURE_ROOT } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';

/** KW5-X(CONTRACT §29):合成语料端到端。正文不写主体名,候选只在请求头带着声明时才有。 */
type Json = Record<string, unknown>;
const FORMAT = '    format: markdown\n';
const line = (key: string): string => `    subject: ${JSON.stringify({ type: 'task', key })}\n`;
const QUOTE = 'It is open to trainees only.';

const edit = (e: CliEnv, path: string, f: (t: string) => string): void => {
  const was = e.mem.readText(path);
  const next = f(was);
  expect(next).not.toBe(was);
  e.mem.overwrite(path, next);
};
async function fresh(subject?: string): Promise<CliEnv> {
  const e = cliEnv();
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  if (subject !== undefined) edit(e, CONFIG, (y) => y.replace(FORMAT, FORMAT + line(subject)));
  e.mem.writeFile(`${FIXTURE_ROOT}/unnamed.md`, `# Notes\n\n${QUOTE}\n`);
  edit(e, `${FIXTURE_ROOT}/fake-script.json`, (t) => {
    const j = JSON.parse(t) as { responses: unknown[] };
    const respond = (user_contains: string, candidates: Json[]): Json => ({
      match: { purpose: 'extract', user_contains },
      steps: [{ ok: { text: JSON.stringify({ candidates }) } }],
    });
    j.responses.unshift(
      respond(
        'file: docs/unnamed.md\nformat: markdown\nsource_subject: {"key":"paper crane","type":"task"}\n---\n',
        [
          {
            quote: QUOTE,
            statement_type: 'status',
            entity_type: 'task',
            entity_key: 'Paper Crane',
            attribute: 'status',
            value: 'open to trainees only',
            statement: 'Paper Crane is open to trainees only',
          },
        ],
      ),
      respond('file: docs/unnamed.md', []),
    );
    return JSON.stringify(j);
  });
  return e;
}
const build = (e: CliEnv, ...extra: string[]) =>
  e.run(['build', '--config', CONFIG, '--json', ...extra]);
async function okBuild(e: CliEnv, ...extra: string[]): Promise<Json> {
  const r = await build(e, ...extra);
  expect(`${r.code}|${r.err}`).toBe('0|');
  return JSON.parse(r.out) as Json;
}
async function craneRows(e: CliEnv): Promise<string[]> {
  const h = await (await e.reader()).open();
  const j = JSON.parse((await h.readPage('facts.json')).text) as {
    facts: Record<string, FactRecord>;
  };
  return Object.values(j.facts)
    .filter((f) => f.entity.key === 'k:paper crane')
    .flatMap((f) => f.rows.map((r) => r.value));
}
const ledger = async (e: CliEnv): Promise<string> =>
  e.mem.readText(`${(await e.cfg()).paths.data_dir}/ledger/usage.jsonl`);

describe('主体声明端到端', () => {
  it('声明了主体:正文没写名字的事实挂到声明的主体;不声明:没有这条事实', async () => {
    const on = await fresh('Paper Crane');
    await okBuild(on);
    expect(await craneRows(on)).toEqual(['open to trainees only']);
    const off = await fresh();
    await okBuild(off);
    expect(await craneRows(off)).toEqual([]);
  });
  it('判定器说实体不支持:照样丢弃,没有这条事实', async () => {
    const e = await fresh('Paper Crane');
    e.mem.overwrite(
      `${FIXTURE_ROOT}/judge-script.json`,
      JSON.stringify({
        rules: [{ quote_contains: 'trainees', verdicts: { entity: 'unsupported' } }],
      }),
    );
    await okBuild(e);
    expect(await craneRows(e)).toEqual([]);
  });
  it('重建:声明没变可以重建;换了主体或删掉声明 -> 拒,只记构建开始,没有任何预留', async () => {
    const e = await fresh('Paper Crane');
    const snap = String((await okBuild(e))['release_id']).replace(/\.r\d+$/, '');
    await okBuild(e, '--rebuild', snap);
    for (const next of [line('Paper Boat'), '']) {
      const before = await ledger(e);
      edit(e, CONFIG, (y) => y.replace(/ {4}subject: .*\n/, next));
      const r = await build(e, '--rebuild', snap);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain('subject_drift');
      const after = await ledger(e);
      expect(after.startsWith(before)).toBe(true);
      const added = after
        .slice(before.length)
        .split('\n')
        .filter((l) => l !== '');
      // 与既有的重建拒绝同一个次序(下一条用例对照):开账一行,之后没有预留,也没有结算
      expect(added.map((l) => (JSON.parse(l) as { t: string }).t)).toEqual(['build_open']);
    }
  });
});

describe('对照:既有的重建拒绝', () => {
  it('快照不存在 -> 账本同样只多一行 build_open', async () => {
    const e = await fresh('Paper Crane');
    const snap = String((await okBuild(e))['release_id']).replace(/\.r\d+$/, '');
    const before = await ledger(e);
    const gone = snap.replace(/[0-9a-f]$/, (c) => (c === '0' ? '1' : '0'));
    expect((await build(e, '--rebuild', gone)).code).not.toBe(0);
    const added = (await ledger(e))
      .slice(before.length)
      .split('\n')
      .filter((l) => l !== '');
    expect(added.map((l) => (JSON.parse(l) as { t: string }).t)).toEqual(['build_open']);
  });
});

describe('运行计划', () => {
  const LOCK = 'a'.repeat(64);
  const EST = {
    calls: { extract: 3, verify: 5 },
    extract_tokens: 1000,
    verify_tokens: 2000,
  } as unknown as Parameters<typeof buildPlanFromEstimate>[4];
  const planOf = async (yaml: string) => {
    const c = await cfgEnv().validate(yaml);
    const models = { extract: 'm-x', verify: 'm-v', curate: 'm-c' };
    return buildPlanFromEstimate(
      { ...c, model: { ...c.model, models } } as ValidatedConfig,
      LOCK,
      'gateway',
      'w1',
      EST,
    );
  };
  it('声明主体后两个提示词版本、两份模板摘要与计划摘要都换(确认按计划摘要核,旧确认对不上)', async () => {
    const off = await planOf(BASE_YAML);
    const on = await planOf(patch(FORMAT, FORMAT + line('Paper Crane')));
    expect(off.prompt_versions).toEqual({ extract: 'kw-extract-3', verify: 'kw verify v1' });
    expect(on.prompt_versions).toEqual({ extract: 'kw-extract-4', verify: 'kw verify v2' });
    expect(on.templates_sha256.extract).not.toBe(off.templates_sha256.extract);
    expect(on.templates_sha256.verify).not.toBe(off.templates_sha256.verify);
    expect(planDigest(on)).not.toBe(planDigest(off));
  });
});
