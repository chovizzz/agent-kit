/**
 * W0-39(订正 R21-3.2 / R21-3.5 ④):`owner_repo_fp` 不再含磁盘设备号 `dev`。真 git;`dev` 一律用注入值(不依赖真的重启)。
 * 旧算法记录(含 `dev`)只在「当前 `dev` 下算出的旧值」等于记录时被接受,并在 ① 路径的同一次写入里升级成新值。
 */
import { readText, realpath, stat } from '../../../src/io/read-fs.js';
import { describe, expect, it } from 'vitest';
import { openPersonalRepo, rewritePersonalHead } from '../../../src/rsi/personal/commit.js';
import {
  legacyOwnerRepoFpOf,
  ownerRepoFingerprints,
  ownerRepoFpOf,
  readHead,
  writeHead,
} from '../../../src/rsi/personal/home-state.js';
import * as path from 'node:path';
import {
  git,
  makeWorld,
  READ_OPTS,
  repoDeps,
  setupRepo,
  slowTests,
  snapshot,
  withLock,
  type World,
} from './repo-helpers.js';

slowTests();

const open = (w: World, over: Parameters<typeof repoDeps>[1] = {}) =>
  withLock(w, (locks) => openPersonalRepo(repoDeps(w, over), locks, READ_OPTS));

const headFile = (w: World): string => path.join(w.h.stateDir, 'head.json');

async function identityOf(w: World): Promise<{ real: string; dev: number; ino: number }> {
  const real = await realpath(w.rsiRepo);
  const st = await stat(real);
  return { real, dev: st.dev, ino: st.ino };
}

async function recordLegacy(w: World, fp: string): Promise<string> {
  const head = git(w, ['rev-parse', 'HEAD']);
  await writeHead(w.h, { schema_version: 1, head, owner_repo_fp: fp });
  return head;
}

describe('W0-39 owner_repo_fp 不含 dev', () => {
  it('W0-39 指纹函数:新值只依赖 realpath 与 ino,16 位十六进制,且与旧算法值不同', async () => {
    expect(ownerRepoFpOf('/r', 5)).toMatch(/^[0-9a-f]{16}$/);
    expect(ownerRepoFpOf('/r', 5)).toBe(ownerRepoFpOf('/r', 5));
    expect(ownerRepoFpOf('/r', 5)).not.toBe(ownerRepoFpOf('/r', 6));
    expect(ownerRepoFpOf('/r', 5)).not.toBe(ownerRepoFpOf('/s', 5));
    expect(legacyOwnerRepoFpOf('/r', 1, 5)).not.toBe(legacyOwnerRepoFpOf('/r', 2, 5));
    expect(ownerRepoFpOf('/r', 5)).not.toBe(legacyOwnerRepoFpOf('/r', 1, 5));
    const w = await makeWorld('fp39-pure-');
    const id = await identityOf(w);
    expect(await ownerRepoFingerprints(w.rsiRepo)).toEqual({
      current: ownerRepoFpOf(id.real, id.ino),
      legacy: legacyOwnerRepoFpOf(id.real, id.dev, id.ino),
    });
  });

  it('W0-39 新值记录 + 只有 dev 变(重启换号):仍同一属主,ready', async () => {
    const w = await makeWorld('fp39-newrec-');
    await setupRepo(w);
    const id = await identityOf(w);
    const legacyAfterReboot = legacyOwnerRepoFpOf(id.real, id.dev + 7, id.ino);
    expect(await open(w, { ownerRepoFpLegacy: legacyAfterReboot })).toMatchObject({
      kind: 'ready',
    });
  });

  it('W0-39 旧值记录且当前 dev 未变:接受,并在同一次写入里升级成新值', async () => {
    const w = await makeWorld('fp39-upgrade-');
    await setupRepo(w);
    const id = await identityOf(w);
    const head = await recordLegacy(w, legacyOwnerRepoFpOf(id.real, id.dev, id.ino));
    const o = await open(w, { ownerRepoFpLegacy: legacyOwnerRepoFpOf(id.real, id.dev, id.ino) });
    expect(o).toMatchObject({ kind: 'ready', head });
    expect(await readHead(w.h)).toMatchObject({
      kind: 'ok',
      value: { head, owner_repo_fp: w.ownerFp },
    });
    // 升级后换号(重启)不再失配:不给旧值也 ready
    expect(await open(w)).toMatchObject({ kind: 'ready', head });
  });

  it('W0-39 旧值记录 + 记录之后 dev 已变(升级前已重启过):仍判 ④,记录原样不动(已知残余)', async () => {
    const w = await makeWorld('fp39-residual-');
    await setupRepo(w);
    const id = await identityOf(w);
    await recordLegacy(w, legacyOwnerRepoFpOf(id.real, id.dev + 7, id.ino));
    const before = await snapshot(w);
    const headBefore = await readText(headFile(w));
    const o = await open(w, { ownerRepoFpLegacy: legacyOwnerRepoFpOf(id.real, id.dev, id.ino) });
    expect(o).toMatchObject({ kind: 'deferred', reason: 'personal_owner_changed' });
    expect(await snapshot(w)).toEqual(before);
    expect(await readText(headFile(w))).toBe(headBefore); // ④ 零写入:head.json 逐字节不动
  });

  it('W0-39 真换目录仍判 ④:旧值记录 ino 不同 / realpath 不同 / dev 与 ino 同变 / 新值记录 ino 或 realpath 不同', async () => {
    const w = await makeWorld('fp39-neg-');
    await setupRepo(w);
    const id = await identityOf(w);
    const legacyNow = legacyOwnerRepoFpOf(id.real, id.dev, id.ino);
    const recorded = [
      legacyOwnerRepoFpOf(id.real, id.dev, id.ino + 1),
      legacyOwnerRepoFpOf(`${id.real}-x`, id.dev, id.ino),
      legacyOwnerRepoFpOf(id.real, id.dev + 7, id.ino + 1),
      ownerRepoFpOf(id.real, id.ino + 1),
      ownerRepoFpOf(`${id.real}-x`, id.ino),
    ];
    for (const fp of recorded) {
      await recordLegacy(w, fp);
      const before = await snapshot(w);
      const headBefore = await readText(headFile(w));
      expect(await open(w, { ownerRepoFpLegacy: legacyNow }), fp).toMatchObject({
        kind: 'deferred',
        reason: 'personal_owner_changed',
      });
      expect(await snapshot(w)).toEqual(before);
      expect(await readText(headFile(w)), fp).toBe(headBefore); // ④ 零写入:head.json 逐字节不动
    }
  });

  it('W0-39 没有注入旧值时旧值记录不被接受(旧值只在装配处按当前 dev 算出)', async () => {
    const w = await makeWorld('fp39-nolegacy-');
    await setupRepo(w);
    const id = await identityOf(w);
    await recordLegacy(w, legacyOwnerRepoFpOf(id.real, id.dev, id.ino));
    expect(await open(w)).toMatchObject({ kind: 'deferred', reason: 'personal_owner_changed' });
  });

  it('W0-39 rebase-baseline(baseline)改写:旧值且当前 dev 未变的记录顺手升级成新值;已对不上的旧值 / 别的属主不被换主', async () => {
    const w = await makeWorld('fp39-rebase-');
    await setupRepo(w);
    const id = await identityOf(w);
    const legacyNow = legacyOwnerRepoFpOf(id.real, id.dev, id.ino);
    git(w, ['commit', '-q', '--allow-empty', '-m', 'human']);
    const human = git(w, ['rev-parse', 'HEAD']);
    const rewrite = (): Promise<void> =>
      withLock(w, (locks) =>
        rewritePersonalHead(
          repoDeps(w, { ownerRepoFpLegacy: legacyNow }),
          locks,
          'baseline',
          human,
        ),
      );
    await recordLegacy(w, legacyNow);
    await rewrite();
    expect(await readHead(w.h)).toMatchObject({
      kind: 'ok',
      value: { head: human, owner_repo_fp: w.ownerFp },
    });
    const stale = legacyOwnerRepoFpOf(id.real, id.dev + 7, id.ino); // 记录时的 dev 已不是现在的
    await recordLegacy(w, stale);
    await rewrite();
    expect(await readHead(w.h)).toMatchObject({ kind: 'ok', value: { owner_repo_fp: stale } });
  });
});
