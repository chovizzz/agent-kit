import { afterEach, describe, expect, it, vi } from 'vitest';
import { testedReleaseAnchor } from '../../src/cli/release-anchor.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { readOnlyFsOf } from '../../src/fs/read-only.js';
import { estimated, evalEstimateArgv, freezeWorld } from '../helpers/freeze-world.js';
import type { MemFs } from '../helpers/mem-fs.js';
import { baseWorld, codeOfRun } from '../helpers/real-eval-env.js';
import type { Base } from '../helpers/real-eval-env.js';
import { DATA_DIR, isWriteOp, STORE_DIR } from '../helpers/real-estimate-env.js';

/**
 * KW5 C8(CONTRACT §26 第 1 条):`kw eval --estimate --release <id>` 给出确认记录要照抄的发布版 id 与摘要。只读,不写租约。
 */
afterEach(() => vi.restoreAllMocks());

let made: Promise<Base> | undefined;
const world = (): Promise<Base> => (made ??= baseWorld());
const anchorOf = (mem: MemFs, cfg: ValidatedConfig, id: string): Promise<string> =>
  codeOfRun(
    testedReleaseAnchor(readOnlyFsOf(mem), cfg, id).then((t) => {
      expect(t.release_id).toBe(id);
      return t.release_sha256 as unknown as number;
    }),
  );

describe('testedReleaseAnchor', () => {
  it('已提交的发布版 -> 与清单一致的摘要;文件系统不变', async () => {
    const b = await world();
    const before = b.s.mem.walk('/').join('\n');
    expect(await anchorOf(b.s.mem, b.cfg, b.release_id)).toBe(`exit ${b.release_sha256}`);
    expect(b.s.mem.walk('/').join('\n')).toBe(before);
  });
  it('没提交过的 id(哪怕目录在)/ -> 未发布;形状不对 -> 拒且不回显;清单被改 / 不在 -> 拒', async () => {
    const b = await world();
    const root = b.cfg.storage.local.root;
    const rel = `${root}/releases/${b.release_id}/RELEASE.json`;
    const other = `${b.release_id.slice(0, -1)}2`;
    const seen: string[] = [];
    {
      const mem = b.s.mem.clone();
      mem.mkdirp(`${root}/releases/${other}`, 0o700);
      mem.writeFile(`${root}/releases/${other}/RELEASE.json`, mem.readText(rel), 0o600);
      seen.push(await anchorOf(mem, b.cfg, other));
    }
    seen.push(await anchorOf(b.s.mem, b.cfg, '../x'));
    {
      const mem = b.s.mem.clone();
      const j = JSON.parse(mem.readText(rel)) as { release_sha256: string };
      mem.overwrite(rel, mem.readText(rel).replaceAll(j.release_sha256, 'a'.repeat(64)));
      seen.push(await anchorOf(mem, b.cfg, b.release_id));
    }
    {
      const mem = b.s.mem.clone();
      mem.removeTree(rel);
      seen.push(await anchorOf(mem, b.cfg, b.release_id));
    }
    expect(seen).toEqual([
      'E_RELEASE_UNPUBLISHED:',
      'E_REFUSED:eval_args_invalid',
      'E_RELEASE_TAMPERED:release_anchor',
      'E_RELEASE_TAMPERED:release_anchor',
    ]);
  });
  it('远端存放后端 -> 未开放', async () => {
    const b = await world();
    const cfg = structuredClone(b.cfg);
    Object.assign(cfg.storage, { backend: 'ssh' });
    expect(await anchorOf(b.s.mem, cfg, b.release_id)).toBe('E_BACKEND_UNAVAILABLE:real_corpus');
  });
});

describe('经 CLI', () => {
  it('带 --release:输出多出三项;不带:没有这三项;id 不对:先于估算拒,不落盘', async () => {
    const b = await world();
    const f = await freezeWorld();
    const plans = await estimated(f);
    const { mem } = f.w;
    for (const p of b.s.mem.walk(b.cfg.storage.local.root)) {
      const to = `${STORE_DIR}/${p}`;
      if (p.endsWith('/')) mem.mkdirp(to.slice(0, -1), 0o700);
      else mem.writeFile(to, b.s.mem.readText(`${b.cfg.storage.local.root}/${p}`), 0o600);
    }
    const argv = evalEstimateArgv(plans.build);
    f.w.fsLog.length = 0;
    const plain = await f.w.run(argv);
    expect(plain.code).toBe(0);
    const base = f.w.fields();
    for (const k of ['kw_budget_confirmation', 'release_id', 'release_sha256'])
      expect(Object.hasOwn(base, k), k).toBe(false);
    const r = await f.w.run([...argv, '--release', b.release_id]);
    expect(`${r.code}|${r.err}`).toBe('0|');
    expect(f.w.fields()).toEqual({
      ...base,
      kw_budget_confirmation: 2,
      release_id: b.release_id,
      release_sha256: b.release_sha256,
    });
    expect(f.w.fsLog.filter(isWriteOp)).toEqual([]);

    mem.removeTree(`${DATA_DIR}/eval/estimate-eval-${plans.eval}.json`);
    const bad = await f.w.run([...argv, '--write-report', '--release', `${b.release_id}9`]);
    expect(`${bad.out}|${bad.err.includes('E_RELEASE_UNPUBLISHED')}`).toBe('|true');
    expect(mem.exists(`${DATA_DIR}/eval/estimate-eval-${plans.eval}.json`)).toBe(false);
  });
});
