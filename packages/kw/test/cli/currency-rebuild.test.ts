import { afterEach, describe, expect, it, vi } from 'vitest';
import { approveAndConstruct, guardOf, wirePipeline } from '../../src/cli/compose.js';
import { mkdirs } from '../../src/fs/util.js';
import { runBuild } from '../../src/pipeline/pipeline.js';
import type { BuildOptions } from '../../src/pipeline/pipeline.js';
import { KwError } from '../../src/ports/errors.js';
import type { Manifest } from '../../src/ports/types.js';
import type { FactRecord } from '../../src/render/types.js';
import { cliEnv, CONFIG, FIXTURE_ROOT } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';
import { codeOf } from '../helpers/cfg-env.js';

/**
 * KW5-CUR C1(CONTRACT §24 第 4、6、7 条):重建沿用封存口径并计漂移;配置与重建两处都接通;回滚到旧读取集合的两种行为。
 * 替身只在本文件存在:`old.on` 把清单读取集合换回旧工具的 {1,2,3}。
 */
const old = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/util/versions.js', async (orig) => {
  const actual = await orig<typeof import('../../src/util/versions.js')>();
  return {
    ...actual,
    isReadableManifestVersion: (v: unknown) =>
      old.on ? actual.isReadableContractVersion(v) : actual.isReadableManifestVersion(v),
  };
});
afterEach(() => {
  old.on = false;
});

const STATED = '    format: markdown\n    currency: stated\n';
const editYaml = (e: CliEnv, f: (y: string) => string): void =>
  e.mem.overwrite(CONFIG, f(e.mem.readText(CONFIG)));
const setStated = (e: CliEnv): void =>
  editYaml(e, (y) => {
    const out = y.replace('    format: markdown\n', STATED);
    expect(out).not.toBe(y);
    return out;
  });
const setExplicit = (e: CliEnv): void =>
  editYaml(e, (y) => {
    const out = y.replace(STATED, '    format: markdown\n');
    expect(out).not.toBe(y);
    return out;
  });
const build = (e: CliEnv, ...extra: string[]) =>
  e.run(['build', '--config', CONFIG, '--json', ...extra]);
async function okBuild(e: CliEnv, ...extra: string[]): Promise<Record<string, unknown>> {
  const r = await build(e, ...extra);
  expect(`${r.code}|${r.err}`).toBe('0|');
  return JSON.parse(r.out) as Record<string, unknown>;
}
const snapOf = (out: Record<string, unknown>): string =>
  String(out['release_id']).replace(/\.r\d+$/, '');
const DATA = async (e: CliEnv): Promise<string> => (await e.cfg()).paths.data_dir;
const manifestText = async (e: CliEnv, snap: string): Promise<string> =>
  e.mem.readText(`${await DATA(e)}/staged/${snap}/MANIFEST.json`);
const contractOf = (text: string): unknown =>
  (JSON.parse(text) as { kw_contract: unknown }).kw_contract;
const tree = (e: CliEnv, dir: string): string[] =>
  e.mem.walk(dir).map((p) => (p.endsWith('/') ? p : `${p}=${e.mem.readText(`${dir}/${p}`)}`));

async function fresh(stated: boolean): Promise<CliEnv> {
  const e = cliEnv();
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  if (stated) setStated(e);
  return e;
}

describe('重建只认封存口径,漂移只计数', () => {
  it('封存为 stated、配置改回 explicit:重建成功,清单不变(版本 4),输出 currency_drift = 1', async () => {
    const e = await fresh(true);
    const first = await okBuild(e);
    expect(first).not.toHaveProperty('currency_drift');
    const snap = snapOf(first);
    const before = await manifestText(e, snap);
    expect(contractOf(before)).toBe(4);
    setExplicit(e);
    const out = await okBuild(e, '--rebuild', snap);
    expect(snapOf(out)).toBe(snap);
    expect(out['currency_drift']).toBe(1);
    expect(await manifestText(e, snap)).toBe(before);
  });
  it('封存为 explicit、配置改成 stated:重建仍按版本 3 的清单,currency_drift = 1;无漂移时不出键', async () => {
    const e = await fresh(false);
    const snap = snapOf(await okBuild(e));
    expect(contractOf(await manifestText(e, snap))).toBe(3);
    expect(await okBuild(e, '--rebuild', snap)).not.toHaveProperty('currency_drift');
    setStated(e);
    expect((await okBuild(e, '--rebuild', snap))['currency_drift']).toBe(1);
    expect(contractOf(await manifestText(e, snap))).toBe(3);
  });
  it('发布物的版本不随清单变:版本 4 的快照渲染出的 RELEASE.json 仍为 3', async () => {
    const e = await fresh(true);
    const id = String((await okBuild(e))['release_id']);
    const root = (await e.cfg()).storage.local.root;
    expect(contractOf(e.mem.readText(`${root}/releases/${id}/RELEASE.json`))).toBe(3);
  });
});

describe('配置与重建两处都已接通', () => {
  /** 首次构建一份脚本里没有明示生效标记的 stated 来源。 */
  const stated = async (): Promise<CliEnv> => {
    const e = await fresh(true);
    const f = `${FIXTURE_ROOT}/fake-script.json`;
    const text = e.mem.readText(f);
    // 只有 stated 来源的 Alpha 去掉明示标记:没有口径分支时它只会是 unconfirmed
    const j = JSON.parse(text) as { responses: Array<{ steps: Array<{ ok?: { text: string } }> }> };
    for (const r of j.responses)
      for (const s of r.steps)
        if (s.ok)
          s.ok.text = s.ok.text.replace(
            /"effective_claimed":\s*true/g,
            '"effective_claimed":false',
          );
    expect(JSON.stringify(j)).not.toBe(JSON.stringify(JSON.parse(text)));
    e.mem.overwrite(f, JSON.stringify(j));
    return e;
  };
  const factsOf = async (e: CliEnv): Promise<unknown> =>
    (
      JSON.parse((await (await (await e.reader()).open()).readPage('facts.json')).text) as {
        facts: Record<string, FactRecord>;
      }
    ).facts;

  it('配置写 stated:构建成功,清单是版本 4,输出带 current_stated 且大于零', async () => {
    const e = await stated();
    const out = await okBuild(e);
    expect(contractOf(await manifestText(e, snapOf(out)))).toBe(4);
    expect(out['current_stated']).toBeGreaterThan(0);
  });
  it('重建含 stated 的快照(当前配置是 explicit):仍按封存口径派生,行与条数同首次构建', async () => {
    const e = await stated();
    const first = await okBuild(e);
    const before = await factsOf(e);
    setExplicit(e);
    const again = await okBuild(e, '--rebuild', snapOf(first));
    expect(again['current_stated']).toBe(first['current_stated']);
    expect(await factsOf(e)).toEqual(before);
  });
});

/** 装配真流水线,只数修订号分配与抽取次数。 */
async function wireOf(e: CliEnv) {
  const cfg = await e.cfg();
  const approved = await approveAndConstruct(cfg, e.host);
  const guard = guardOf(cfg, e.host);
  await guard.createPrivateDir(cfg.paths.data_dir);
  await guard.createPrivateDir(cfg.storage.local.root);
  await mkdirs(e.host.fs, `${cfg.paths.data_dir}/ledger`);
  const stamp = e.host.clock.now().toISOString().replace(/\D/g, '').slice(0, 14);
  const { deps } = wirePipeline(cfg, e.host, approved, `b${stamp}-${e.host.proc.newNonce()}`);
  const spy = { extracts: 0, revisions: 0 };
  return {
    spy,
    run: (o: BuildOptions) =>
      runBuild(
        {
          ...deps,
          revisions: {
            allocate: (g) => {
              spy.revisions++;
              return deps.revisions.allocate(g);
            },
          },
          extractor: {
            extract: (c) => {
              spy.extracts++;
              return deps.extractor.extract(c);
            },
          },
        },
        o,
      ),
  };
}

describe('流水线对实际使用的封存清单再核一次(assertSealed)', () => {
  it('普通构建与重建都在分配修订号与抽取之前调用,抛错即停;不给时照旧', async () => {
    const e = await fresh(false);
    const snap = snapOf(await okBuild(e));
    for (const rebuild of [undefined, snap]) {
      const w = await wireOf(e);
      const seen: Manifest[] = [];
      const r = await codeOf(
        w.run({
          ...(rebuild === undefined ? {} : { rebuildSnapshotId: rebuild }),
          assertSealed: (m) => {
            seen.push(m);
            throw new KwError('E_REAL_CORPUS_GATE', { reason: 'sources_currency' });
          },
        }),
      );
      expect(r).toEqual({ code: 'E_REAL_CORPUS_GATE', detail: { reason: 'sources_currency' } });
      expect(seen).toHaveLength(1);
      if (rebuild !== undefined) expect(seen[0]?.snapshot_id).toBe(rebuild);
      expect(w.spy).toEqual({ extracts: 0, revisions: 0 });
    }
    const w = await wireOf(e);
    expect((await codeOf(w.run({ rebuildSnapshotId: snap }))).code).toBe('NO_ERROR');
    expect(w.spy.extracts).toBeGreaterThan(0);
  });
});

describe('普通构建也把实际封存的清单交给复核', () => {
  it('封存出 stated 的清单:复核拿到的就是它,拒绝即停,零修订零抽取;放行则构建成功', async () => {
    const e = await fresh(true);
    const w = await wireOf(e);
    const seen: Manifest[] = [];
    const refused = await codeOf(
      w.run({
        assertSealed: (m) => {
          seen.push(m);
          throw new KwError('E_REAL_CORPUS_GATE', { reason: 'sources_currency' });
        },
      }),
    );
    expect(refused).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'sources_currency' },
    });
    expect(seen.map((m) => m.kw_contract)).toEqual([4]);
    expect(w.spy).toEqual({ extracts: 0, revisions: 0 });
    const ok = await wireOf(e);
    expect((await codeOf(ok.run({ assertSealed: () => undefined }))).code).toBe('NO_ERROR');
    expect(ok.spy.extracts).toBeGreaterThan(0);
  });
  it('assertSealed 异步拒绝同样停下:零修订零抽取', async () => {
    const e = await fresh(false);
    const snap = snapOf(await okBuild(e));
    for (const o of [{}, { rebuildSnapshotId: snap }]) {
      const w = await wireOf(e);
      const r = await codeOf(
        w.run({
          ...o,
          assertSealed: async () => {
            await Promise.resolve();
            throw new KwError('E_REAL_CORPUS_GATE', { reason: 'sources_currency' });
          },
        }),
      );
      expect(r.code).toBe('E_REAL_CORPUS_GATE');
      expect(w.spy).toEqual({ extracts: 0, revisions: 0 });
    }
  });
});

describe('回滚:旧读取集合 {1,2,3} 遇到版本 4 的快照', () => {
  const QUOTE = 'Alpha status: in-progress since the kickoff.';
  const COPY = `${QUOTE}\n\nSecond synthetic source for the same fact.\n`;
  /** 让 `docs/<name>` 也产出 Alpha 的 status(与 alpha.md 同键同值)。 */
  const script = (t: string): string => {
    const j = JSON.parse(t) as { responses: unknown[] };
    for (const name of ['alpha-copy.md', 'alpha-moved.md'])
      j.responses.unshift({
        match: { purpose: 'extract', user_contains: `file: docs/${name}` },
        steps: [
          {
            ok: {
              text: JSON.stringify({
                candidates: [
                  {
                    quote: QUOTE,
                    statement_type: 'status',
                    entity_type: 'task',
                    entity_key: 'Alpha',
                    attribute: 'status',
                    value: 'in-progress',
                    statement: 'Alpha is in progress',
                    effective_claimed: true,
                  },
                ],
              }),
            },
          },
        ],
      });
    return JSON.stringify(j);
  };
  const alphaStatus = async (e: CliEnv): Promise<FactRecord | undefined> => {
    const h = await (await e.reader()).open();
    const facts = (
      JSON.parse((await h.readPage('facts.json')).text) as { facts: Record<string, FactRecord> }
    ).facts;
    return Object.values(facts).find((f) => f.entity.key === 'k:alpha' && f.attribute === 'status');
  };
  /** 新工具先发布一版(快照版本 4),两份来源支持同一事实;随后删掉一份、把另一份改名,配置去掉 currency。 */
  async function published(): Promise<{ e: CliEnv; snap: string }> {
    const e = await fresh(true);
    const f = `${FIXTURE_ROOT}/fake-script.json`;
    e.mem.overwrite(f, script(e.mem.readText(f)));
    e.mem.writeFile(`${FIXTURE_ROOT}/alpha-copy.md`, COPY);
    const snap = snapOf(await okBuild(e));
    expect(contractOf(await manifestText(e, snap))).toBe(4);
    expect((await alphaStatus(e))?.outcome).toBe('current');
    setExplicit(e);
    return { e, snap };
  }
  const deleteAndRename = (e: CliEnv): void => {
    e.mem.removeTree(`${FIXTURE_ROOT}/alpha.md`);
    e.mem.removeTree(`${FIXTURE_ROOT}/alpha-copy.md`);
    e.mem.writeFile(`${FIXTURE_ROOT}/alpha-moved.md`, COPY);
  };

  it('旧工具 --rebuild 该快照 -> E_SNAPSHOT_MISMATCH{manifest_shape}(退出码 6),已发布版本仍可读', async () => {
    const { e, snap } = await published();
    old.on = true;
    const r = await build(e, '--rebuild', snap);
    expect(r.code).toBe(6);
    expect(r.err).toBe('error: E_SNAPSHOT_MISMATCH {"reason":"manifest_shape"}\n');
    expect((await alphaStatus(e))?.outcome).toBe('current');
    expect((await e.run(['status', '--config', CONFIG])).code).toBe(0);
  });
  it('对照(新工具):普通构建读得回上一版快照,改名被识别,被删来源的墓碑保留 -> lost_source', async () => {
    const { e } = await published();
    deleteAndRename(e);
    const snap = snapOf(await okBuild(e));
    expect(contractOf(await manifestText(e, snap))).toBe(3);
    const f = await alphaStatus(e);
    expect(f?.outcome).toBe('unconfirmed');
    expect(f?.rows.map((x) => x.reason)).toContain('lost_source');
  });
  it('旧工具再做一次普通构建:成功并写版本 3,但改名识别不了,墓碑被「新证据」清掉 -> 重新现行(契约写明的已知危险,故禁止续建)', async () => {
    const { e } = await published();
    deleteAndRename(e);
    old.on = true;
    const snap = snapOf(await okBuild(e));
    expect(contractOf(await manifestText(e, snap))).toBe(3);
    expect((await alphaStatus(e))?.outcome).toBe('current');
  });
});
