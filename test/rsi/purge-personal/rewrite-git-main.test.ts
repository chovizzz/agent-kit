/**
 * D3a 真 git:purge 改写私有仓库历史(R0–R7)—— rewrite-git-main(由 rewrite-git.test.ts 按主题拆分,用例标题与断言不变;共享夹具在 git-fixture.ts)。
 * 判据 a–e(外部可观测):a 新 tip 的树无 F 路径 b 历史任一提交无 F 路径 c 无 F 的 blob d 消息无 F 标记(id / sha)e 旧对象物理已清除。
 */
import { describe, expect, it } from 'vitest';
import { gitRaw, git, makeWorld, slowTests } from '../personal/repo-helpers.js';
import {
  allMessages,
  allPaths,
  BAD_RUN,
  commitFiles,
  drive,
  K,
  objectExists,
  pathsAtTip,
  realPort,
  recordJson,
  refsOf,
  seedHistory,
  SHA_X,
  SHA_Y,
  step,
  tipOf,
  X,
  Y,
} from './git-fixture.js';

slowTests();

describe('主路径:改写 + 清理', () => {
  it('完整驱动 → cleaned;判据 a–e 成立;保留候选与无关文件完好;旧对象物理消失', async () => {
    const w = await makeWorld('pg-main-');
    const { c2 } = await seedHistory(w);
    const oldBlobX = git(w, ['rev-parse', `${c2}:rules/${X}.md`]);
    const oldTip = tipOf(w);
    const infos: unknown[] = [];
    const out = await drive(
      realPort(w, (i) => infos.push(i)),
      null,
    );
    expect(out.stay).toBeNull();
    expect(out.rec?.state).toBe('cleaned');
    expect(out.trail).toEqual([
      'frozen',
      'reduced',
      'planned_rewrite',
      'rewritten',
      'verified',
      'cleaned',
    ]);
    const tip = tipOf(w);
    expect(tip).not.toBe(oldTip);
    // a / b
    expect(pathsAtTip(w).some((p) => p.includes(X))).toBe(false);
    expect(allPaths(w).some((p) => p.includes(X))).toBe(false);
    // d:提交消息里的 F id 已被整条替换
    expect(allMessages(w)).not.toContain(X);
    expect(allMessages(w)).toContain('rsi: purge_rewrite redacted');
    // 保留项
    expect(pathsAtTip(w)).toEqual(
      expect.arrayContaining([`lifecycle/${K}.json`, `rules/${K}.md`, 'rules/unrelated.md']),
    );
    // c / e:blob 与旧提交在 gc 之后不可达且已物理删除
    expect(objectExists(w, oldBlobX)).toBe(false);
    expect(objectExists(w, oldTip)).toBe(false);
    expect(gitRaw(w, ['status', '--porcelain']).stdout).toBe('');
    expect(refsOf(w)).toBe(`refs/heads/rsi ${tip}`);
  });

  it('rebuild_tip_identical_across_now:不同的「现在」时钟重复重建得同一 target_tip(重建不调 commit-tree、不依赖时钟;作者 / 提交者逐字复制)', async () => {
    const w = await makeWorld('pg-det-');
    await seedHistory(w);
    const p1 = realPort(w);
    const planned = await drive(p1, null, [BAD_RUN], 'planned_rewrite');
    if (planned.rec?.state !== 'planned_rewrite') throw new Error('夹具');
    const later = realPort(w, undefined, undefined, () => new Date('2031-06-01T12:34:56.000Z'));
    const again = await step(later, { ...planned.rec, state: 'reduced', target_tip: null });
    expect(again).toMatchObject({
      kind: 'edge',
      next: { state: 'planned_rewrite', target_tip: planned.rec.target_tip },
    });
  });

  it('作者 / 提交者 / 日期逐字保留:保留提交的身份信息在改写后不变', async () => {
    const w = await makeWorld('pg-ident-');
    await seedHistory(w);
    const before = git(w, ['log', '--format=%an|%ae|%aI|%cn|%ce|%cI|%s', 'refs/heads/rsi']).split(
      '\n',
    );
    await drive(realPort(w), null);
    const after = git(w, ['log', '--format=%an|%ae|%aI|%cn|%ce|%cI|%s', 'refs/heads/rsi']).split(
      '\n',
    );
    // 提交数不变(只重写,不丢提交);身份 / 日期逐项相同;主题只允许被整条替换为固定文案
    expect(after.length).toBe(before.length);
    for (let i = 0; i < before.length; i++) {
      const [b, a] = [before[i]!.split('|'), after[i]!.split('|')];
      expect(a.slice(0, 6)).toEqual(b.slice(0, 6));
    }
  });

  it('无命中的 taint run(F 为空)→ 不改历史:target_tip 与旧 tip 逐字相同,CAS 免做,仍走完到 cleaned', async () => {
    const w = await makeWorld('pg-empty-');
    await seedHistory(w);
    const old = tipOf(w);
    const out = await drive(realPort(w), null, ['run-nothing']);
    expect(out.rec?.state).toBe('cleaned');
    expect(tipOf(w)).toBe(old);
  });

  it('unknown_provenance:缺 source_proposal 的候选不纳入 F,只作为报告项给观察者', async () => {
    const w = await makeWorld('pg-unk-');
    await seedHistory(w);
    await commitFiles(w, [{ path: `lifecycle/${Y}.json`, content: recordJson(Y, null, SHA_Y) }]);
    const infos: { provenanceUnknown?: readonly string[] }[] = [];
    const out = await drive(
      realPort(w, (i) => infos.push(i)),
      null,
    );
    expect(out.rec?.state).toBe('cleaned');
    expect(infos.flatMap((i) => [...(i.provenanceUnknown ?? [])])).toContain(Y);
    expect(pathsAtTip(w)).toContain(`lifecycle/${Y}.json`);
    expect(pathsAtTip(w).some((p) => p.includes(X))).toBe(false);
  });
});

describe('终态与不存在', () => {
  it('终态记录幂等回显;仓库不存在(CAS 之前)→ absent', async () => {
    const w = await makeWorld('pg-term-');
    const port = realPort(w);
    const r = await step(port, null);
    expect(r).toMatchObject({ kind: 'edge', next: { state: 'absent' } });
    if (r.kind !== 'edge') return;
    expect(await step(port, r.next)).toEqual({ kind: 'edge', next: r.next });
  });

  it('SHA_X 只作为内容摘要出现于记录;消息里含 content_sha256 的提交整条被替换(判据 d 的 sha 分支)', async () => {
    const w = await makeWorld('pg-sha-');
    await seedHistory(w);
    await commitFiles(w, [{ path: 'rules/note.md', content: 'n\n' }], { message: `note ${SHA_X}` });
    await drive(realPort(w), null);
    expect(allMessages(w)).not.toContain(SHA_X);
  });
});

describe('冻结路径是目录', () => {
  it('frozen_path_is_dir_unclassifiable:冻结路径 rules/<id>.md 在某个提交里是目录(其下有文件)→ history_unclassifiable,不删子树、不宣告完成', async () => {
    const w = await makeWorld('pg-dir-');
    await seedHistory(w);
    // 新候选 Z(来源 run-bad):它的目标路径只以「目录」形态出现
    const Z = 'ra_f6f6f6f6f6f6';
    await commitFiles(w, [
      { path: `lifecycle/${Z}.json`, content: recordJson(Z, BAD_RUN, 'f'.repeat(64)) },
      { path: `rules/${Z}.md/child.txt`, content: 'nested\n' },
    ]);
    const before = refsOf(w);
    const out = await drive(realPort(w), null);
    expect(out.stay?.code).toBe('history_unclassifiable');
    expect(refsOf(w)).toBe(before);
  });
});
