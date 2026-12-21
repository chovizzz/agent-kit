/**
 * W0-44 第 12 条:scripts/release-tag.mjs(打 tag 前核对与创建 tag)。
 * 分三层:① 核心编排的间谍测试(端口全是假件,断言拒绝时不触达 createTag / pushTag / deleteLocalTag,且短路);
 * ② 真实端口在临时 git 仓库 + 临时 bare 远端上的行为(测试里的真实 tag 写入只发生在这两个临时仓库);
 * ③ CLI 子进程:默认组装恒拒,且拒绝发生在任何 git 调用之前(PATH 指向空目录当探针)。
 * 本文件不触碰本仓库的 git 引用,不推送到任何真实远端。
 */
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { releaseTag, TAG_CODES } from '../../scripts/lib/release-tag-core.mjs';
import {
  createGateRunner,
  createGitPort,
  createLocalPorts,
  createWorktreePort,
  defaultExec,
  gitEnv,
  scrubEnv,
  type Exec,
  type ExecResult,
} from '../../scripts/lib/release-tag-ports.mjs';
import { readBound, verifyWorktreeBinding } from '../../scripts/lib/release-tree-binding.mjs';
import { runSync } from '../../src/io/exec.js';
import { existsSync, readTextSync } from '../../src/io/read-fs.js';
import * as safe from '../../src/io/safe-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import { makeSandbox, type Sandbox } from './helpers.js';
import { spawnTool } from './real-pack-helper.js';

const SHA = 'a'.repeat(40);
const TAG = 'v0.4.0';
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'release-tag.mjs');
const CORE = path.join(REPO_ROOT, 'scripts', 'lib', 'release-tag-core.mjs');
const PORTS = path.join(REPO_ROOT, 'scripts', 'lib', 'release-tag-ports.mjs');
const SAFE_PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`;

// ---------------------------------------------------------------------------
// ① 核心编排:间谍
// ---------------------------------------------------------------------------
type Fn = (...a: unknown[]) => unknown;
interface Rig {
  ports: Record<string, Record<string, Fn> | undefined>;
  calls: string[];
}
const PASS_REC = { sha: SHA, result: 'PASS', scope: 'full', job: 'full-1' };

function rig(
  over: {
    git?: Record<string, Fn | undefined>;
    worktree?: Record<string, Fn | undefined>;
    gate?: Record<string, Fn | undefined>;
    acceptance?: Record<string, Fn | undefined> | null;
  } = {},
): Rig {
  const calls: string[] = [];
  const wrap = (group: string, defs: Record<string, Fn | undefined>) => {
    const o: Record<string, Fn> = {};
    for (const [k, f] of Object.entries(defs)) {
      if (f === undefined) continue;
      o[k] = (...a) => {
        calls.push(`${group}.${k}`);
        return f(...a);
      };
    }
    return o;
  };
  const git = {
    resolveCommit: () => SHA,
    isAncestorOfMain: () => true,
    tagExists: () => false,
    createTag: () => 'obj-1',
    pushTag: () => undefined,
    deleteLocalTag: () => undefined,
    ...over.git,
  };
  const worktree = { add: () => '/wt/x', remove: () => undefined, ...over.worktree };
  const gate = { run: () => ({ stage: 'passed', headSha: SHA }), ...over.gate };
  const ports: Rig['ports'] = {
    git: wrap('git', git),
    worktree: wrap('worktree', worktree),
    gate: wrap('gate', gate),
  };
  if (over.acceptance !== null) {
    ports['acceptance'] = wrap('acceptance', {
      fetchAcceptance: () => PASS_REC,
      ...over.acceptance,
    });
  }
  return { ports, calls };
}
const SIDE = ['git.createTag', 'git.pushTag', 'git.deleteLocalTag'];
const noSide = (calls: string[]): void => {
  for (const s of SIDE) expect(calls, s).not.toContain(s);
};
const go = (r: Rig, extra: { dryRun?: boolean; tag?: unknown; sha?: unknown } = {}) =>
  releaseTag({ tag: TAG, sha: SHA, ports: r.ports, ...extra });
const count = (calls: string[], name: string): number => calls.filter((c) => c === name).length;

describe('M13-8 release-tag:无注入即拒(零 I/O)', () => {
  it('ports 缺失 / 非对象 → TAG_PORT_MISSING,不抛', async () => {
    for (const ports of [undefined, null, 1, 'x', []]) {
      const r = await releaseTag({ tag: TAG, sha: SHA, ports });
      expect(r.ok).toBe(false);
      expect(r.code).toBe('TAG_PORT_MISSING');
      expect(r.tagged).toBe(false);
      expect(r.pushed).toBe(false);
    }
  });
  it('没有 acceptance 端口 / 不是对象 / fetchAcceptance 不是函数 → TAG_ACCEPTANCE_UNWIRED,且所有端口调用数为零', async () => {
    const bad: Array<Rig['ports']['acceptance'] | 'drop'> = [
      'drop',
      undefined,
      null as never,
      5 as never,
      {} as never,
      { fetchAcceptance: 'x' as never },
      { fetchAcceptance: null as never },
    ];
    for (const b of bad) {
      const r0 = rig({ acceptance: null });
      if (b !== 'drop') (r0.ports as Record<string, unknown>)['acceptance'] = b;
      const r = await go(r0);
      expect(r.code, JSON.stringify(b)).toBe('TAG_ACCEPTANCE_UNWIRED');
      expect(r.ok).toBe(false);
      expect(r0.calls, JSON.stringify(b)).toEqual([]);
    }
  });
  it('acceptance 与其它端口同时缺 → 优先报 TAG_ACCEPTANCE_UNWIRED;零调用', async () => {
    const r0 = rig({ acceptance: null });
    delete r0.ports['gate'];
    const r = await go(r0);
    expect(r.code).toBe('TAG_ACCEPTANCE_UNWIRED');
    expect(r0.calls).toEqual([]);
  });
  it('git / worktree / gate 的任一端口或方法缺失 → TAG_PORT_MISSING,零调用', async () => {
    const methods: Array<[string, string]> = [
      ['git', 'resolveCommit'],
      ['git', 'isAncestorOfMain'],
      ['git', 'tagExists'],
      ['git', 'createTag'],
      ['git', 'pushTag'],
      ['git', 'deleteLocalTag'],
      ['worktree', 'add'],
      ['worktree', 'remove'],
      ['gate', 'run'],
    ];
    for (const [g, m] of methods) {
      const r0 = rig({ [g]: { [m]: undefined } } as never);
      const r = await go(r0);
      expect(r.code, `${g}.${m}`).toBe('TAG_PORT_MISSING');
      expect(r0.calls, `${g}.${m}`).toEqual([]);
    }
    for (const g of ['git', 'worktree', 'gate']) {
      const r0 = rig();
      delete r0.ports[g];
      const r = await go(r0);
      expect(r.code, g).toBe('TAG_PORT_MISSING');
      expect(r0.calls, g).toEqual([]);
    }
  });
});

describe('M13-8 release-tag:输入形态', () => {
  it('畸形 tag → TAG_BAD_TAG;畸形 sha → TAG_BAD_SHA;零 I/O', async () => {
    for (const tag of [
      '0.4.0',
      'v0.4',
      ['v1', '2', '3', '4'].join('.'),
      'v1.2.3 ',
      '../v1.0.0',
      'v01.2.3',
      '',
      undefined,
      3,
    ]) {
      const r0 = rig();
      const r = await go(r0, { tag });
      expect(r.code, String(tag)).toBe('TAG_BAD_TAG');
      expect(r0.calls).toEqual([]);
    }
    for (const sha of [
      'abc1234',
      'A'.repeat(40),
      'a'.repeat(39),
      'a'.repeat(41),
      'main',
      '',
      undefined,
      null,
      7,
    ]) {
      const r0 = rig();
      const r = await go(r0, { sha });
      expect(r.code, String(sha)).toBe('TAG_BAD_SHA');
      expect(r0.calls).toEqual([]);
    }
  });
  it('合法 tag 形态(含预发布后缀)通过形态检查', async () => {
    for (const tag of ['v0.4.0', 'v1.20.3-rc.1', 'v0.0.1-next']) {
      const r0 = rig();
      const r = await go(r0, { tag, dryRun: true });
      expect(r.ok, tag).toBe(true);
    }
  });
});

describe('M13-8 release-tag:git 事实不符即拒且短路', () => {
  const noHeavy = (calls: string[]): void => {
    for (const c of ['acceptance.fetchAcceptance', 'worktree.add', 'gate.run']) {
      expect(calls, c).not.toContain(c);
    }
  };
  it('resolveCommit 返回别的值 / undefined / 抛 → TAG_COMMIT_UNKNOWN', async () => {
    for (const f of [
      () => 'b'.repeat(40),
      () => undefined,
      () => 'a'.repeat(7),
      () => {
        throw new Error('x');
      },
    ]) {
      const r0 = rig({ git: { resolveCommit: f } });
      const r = await go(r0);
      expect(r.code).toBe('TAG_COMMIT_UNKNOWN');
      noSide(r0.calls);
      noHeavy(r0.calls);
    }
  });
  it('isAncestorOfMain 不是严格 true(false / 真值字符串 / undefined / 抛)→ TAG_NOT_ON_MAIN', async () => {
    for (const f of [
      () => false,
      () => 'true',
      () => undefined,
      () => 1,
      () => {
        throw new Error('fetch failed');
      },
    ]) {
      const r0 = rig({ git: { isAncestorOfMain: f } });
      const r = await go(r0);
      expect(r.code).toBe('TAG_NOT_ON_MAIN');
      noSide(r0.calls);
      noHeavy(r0.calls);
    }
  });
  it('tagExists 不是严格 false(true / undefined / 抛)→ TAG_EXISTS(读不出按已存在)', async () => {
    for (const f of [
      () => true,
      () => undefined,
      () => 0,
      () => {
        throw new Error('ls-remote failed');
      },
    ]) {
      const r0 = rig({ git: { tagExists: f } });
      const r = await go(r0);
      expect(r.code).toBe('TAG_EXISTS');
      noSide(r0.calls);
      noHeavy(r0.calls);
    }
  });
});

describe('M13-8 release-tag:验收记录严格校验(先于建 worktree)', () => {
  const badRecords: Array<[string, () => unknown]> = [
    ['null', () => null],
    ['undefined', () => undefined],
    ['非对象', () => 'PASS'],
    ['数组', () => []],
    [
      '抛错',
      () => {
        throw new Error('boom');
      },
    ],
    ['FAIL', () => ({ ...PASS_REC, result: 'FAIL' })],
    ['小写 pass', () => ({ ...PASS_REC, result: 'pass' })],
    ['带空白 PASS', () => ({ ...PASS_REC, result: 'PASS ' })],
    ['缺 result', () => ({ sha: SHA, scope: 'full', job: 'j' })],
    ['非全量 scope', () => ({ ...PASS_REC, scope: 'narrow' })],
    ['缺 scope', () => ({ sha: SHA, result: 'PASS', job: 'j' })],
    ['sha 缩写', () => ({ ...PASS_REC, sha: SHA.slice(0, 7) })],
    [
      'sha 前缀碰撞(同前缀不同全长)',
      () => ({ ...PASS_REC, sha: `${SHA.slice(0, 7)}${'b'.repeat(33)}` }),
    ],
    ['sha 大写', () => ({ ...PASS_REC, sha: SHA.toUpperCase() })],
    ['sha 非字符串', () => ({ ...PASS_REC, sha: 5 })],
    ['job 空白', () => ({ ...PASS_REC, job: '   ' })],
    ['缺 job', () => ({ sha: SHA, result: 'PASS', scope: 'full' })],
    ['异步 reject', () => Promise.reject(new Error('rejected'))],
  ];
  for (const [name, rec] of badRecords) {
    it(`记录=${name} → TAG_ACCEPTANCE_MISSING,不建 worktree、不跑闸、无副作用`, async () => {
      const r0 = rig({ acceptance: { fetchAcceptance: rec as Fn } });
      const r = await go(r0);
      expect(r.ok).toBe(false);
      expect(r.code).toBe('TAG_ACCEPTANCE_MISSING');
      expect(r0.calls).not.toContain('worktree.add');
      expect(r0.calls).not.toContain('gate.run');
      noSide(r0.calls);
    });
  }
  it('合法记录通过;字段只读一次(校验后不重读)', async () => {
    const reads: Record<string, number> = {};
    const rec = new Proxy(PASS_REC, {
      get(t, k: string) {
        reads[k] = (reads[k] ?? 0) + 1;
        return (t as Record<string, unknown>)[k];
      },
    });
    const r0 = rig({ acceptance: { fetchAcceptance: () => rec } });
    const r = await go(r0, { dryRun: true });
    expect(r.ok).toBe(true);
    for (const k of ['sha', 'result', 'scope', 'job']) expect(reads[k], k).toBe(1);
  });
  it('fetchAcceptance 以待打 sha 调用,且只调一次', async () => {
    const seen: unknown[] = [];
    const r0 = rig({ acceptance: { fetchAcceptance: (s) => (seen.push(s), PASS_REC) } });
    await go(r0, { dryRun: true });
    expect(seen).toEqual([SHA]);
  });
});

describe('M13-8 release-tag:隔离 worktree 内的闸', () => {
  const stages = [
    ['dirty', 'TAG_DIRTY_TREE'],
    ['sha_mismatch', 'TAG_SHA_MISMATCH'],
    ['build_failed', 'TAG_BUILD_FAILED'],
    ['gate_red', 'TAG_GATE_RED'],
    ['unknown-stage', 'TAG_GATE_RED'],
  ] as const;
  for (const [stage, code] of stages) {
    it(`gate.stage=${stage} → ${code};无副作用;worktree 已清理`, async () => {
      const r0 = rig({ gate: { run: () => ({ stage, headSha: SHA }) } });
      const r = await go(r0);
      expect(r.code).toBe(code);
      noSide(r0.calls);
      expect(count(r0.calls, 'worktree.add')).toBe(1);
      expect(count(r0.calls, 'worktree.remove')).toBe(1);
    });
  }
  it('stage=passed 但 headSha 不是待打 sha(缺失 / 不符 / 非字符串)→ TAG_SHA_MISMATCH', async () => {
    for (const headSha of ['b'.repeat(40), '', undefined, 3, SHA.toUpperCase()]) {
      const r0 = rig({ gate: { run: () => ({ stage: 'passed', headSha }) } });
      const r = await go(r0);
      expect(r.code, String(headSha)).toBe('TAG_SHA_MISMATCH');
      noSide(r0.calls);
      expect(count(r0.calls, 'worktree.add'), String(headSha)).toBe(1);
      expect(count(r0.calls, 'worktree.remove'), String(headSha)).toBe(1);
    }
  });
  it('gate 返回 null / 非对象 / 无 stage / 抛 / reject → TAG_GATE_RED(逐例精确码);缺 headSha 的 passed → TAG_SHA_MISMATCH;worktree 已清理', async () => {
    const fs: Array<[string, Fn, string]> = [
      ['null', () => null, 'TAG_GATE_RED'],
      ['字符串', () => 'passed', 'TAG_GATE_RED'],
      ['空对象', () => ({}), 'TAG_GATE_RED'],
      [
        '抛',
        () => {
          throw new Error('boom');
        },
        'TAG_GATE_RED',
      ],
      ['reject', () => Promise.reject(new Error('rej')), 'TAG_GATE_RED'],
      ['passed 缺 headSha', () => ({ stage: 'passed' }), 'TAG_SHA_MISMATCH'],
    ];
    for (const [name, f, code] of fs) {
      const r0 = rig({ gate: { run: f } });
      const r = await go(r0);
      expect(r.code, name).toBe(code);
      expect(r.ok).toBe(false);
      noSide(r0.calls);
      expect(count(r0.calls, 'worktree.remove'), name).toBe(1);
    }
  });
  it('gate 以 add 返回的目录、tag、sha 调用', async () => {
    const seen: unknown[] = [];
    const r0 = rig({
      worktree: { add: () => '/wt/abc' },
      gate: { run: (i) => (seen.push(i), { stage: 'passed', headSha: SHA }) },
    });
    await go(r0, { dryRun: true });
    expect(seen).toEqual([{ dir: '/wt/abc', tag: TAG, sha: SHA }]);
  });
  it('worktree.add 抛 → TAG_WORKTREE_FAILED;不跑闸;不调 remove(没有可清理的目录);无副作用', async () => {
    const r0 = rig({
      worktree: {
        add: () => {
          throw new Error('no space');
        },
      },
    });
    const r = await go(r0);
    expect(r.code).toBe('TAG_WORKTREE_FAILED');
    expect(r0.calls).not.toContain('gate.run');
    expect(r0.calls).not.toContain('worktree.remove');
    noSide(r0.calls);
  });
  it('add 返回非字符串 / 空串 → TAG_WORKTREE_FAILED', async () => {
    for (const v of [undefined, '', 5, null]) {
      const r0 = rig({ worktree: { add: () => v } });
      const r = await go(r0);
      expect(r.code).toBe('TAG_WORKTREE_FAILED');
      expect(r0.calls).not.toContain('gate.run');
      noSide(r0.calls);
    }
  });
  it('清理失败阻断原本会成功的路径:TAG_CLEANUP_FAILED,不创建 tag', async () => {
    const r0 = rig({
      worktree: {
        remove: () => {
          throw new Error('busy');
        },
      },
    });
    const r = await go(r0);
    expect(r.ok).toBe(false);
    expect(r.code).toBe('TAG_CLEANUP_FAILED');
    noSide(r0.calls);
  });
  it('清理失败不覆盖已有的主失败码,但诊断里带上清理失败', async () => {
    const r0 = rig({
      worktree: {
        remove: () => {
          throw new Error('busy');
        },
      },
      gate: { run: () => ({ stage: 'gate_red', headSha: SHA }) },
    });
    const r = await go(r0);
    expect(r.code).toBe('TAG_GATE_RED');
    expect(r.message).toContain('TAG_CLEANUP_FAILED');
    noSide(r0.calls);
  });
  it('闸返回值读取抛错(stage getter)且清理也失败:不落到 TAG_INTERNAL,报 TAG_GATE_RED 并保留清理诊断,不创建 tag', async () => {
    const r0 = rig({
      worktree: {
        remove: () => {
          throw new Error('busy');
        },
      },
      gate: {
        run: () => ({
          get stage(): string {
            throw new Error('getter boom');
          },
          headSha: SHA,
        }),
      },
    });
    const r = await go(r0);
    expect(r.code).toBe('TAG_GATE_RED');
    expect(r.message).toContain('getter boom');
    expect(r.message).toContain('TAG_CLEANUP_FAILED');
    expect(count(r0.calls, 'worktree.remove')).toBe(1);
    noSide(r0.calls);
  });
  it('每条会建出 worktree 的拒绝路径都恰好清理一次', async () => {
    const variants: Array<Parameters<typeof rig>[0]> = [
      {
        gate: {
          run: () => {
            throw new Error('x');
          },
        },
      },
      { gate: { run: () => ({ stage: 'dirty', headSha: SHA }) } },
      { gate: { run: () => ({ stage: 'passed', headSha: SHA }) } },
    ];
    for (const v of variants) {
      const r0 = rig(v);
      await go(r0);
      expect(count(r0.calls, 'worktree.add')).toBe(count(r0.calls, 'worktree.remove'));
      expect(count(r0.calls, 'worktree.add')).toBe(1);
    }
  });
});

describe('M13-8 release-tag:成功路径与 tag 写入', () => {
  it('createTag 与 pushTag 各一次,先 create 后 push,参数为 (tag, sha) / (tag, 本次对象 id);清理先于打 tag', async () => {
    const seen: unknown[][] = [];
    const r0 = rig({
      git: {
        createTag: (...a) => (seen.push(['create', ...a]), 'obj-9'),
        pushTag: (...a) => (seen.push(['push', ...a]), undefined),
      },
    });
    const r = await go(r0);
    expect(r).toMatchObject({ ok: true, tagged: true, pushed: true });
    expect(seen).toEqual([
      ['create', TAG, SHA],
      ['push', TAG, 'obj-9'],
    ]);
    const i = (n: string): number => r0.calls.indexOf(n);
    expect(i('worktree.remove')).toBeGreaterThan(-1);
    expect(i('worktree.remove')).toBeLessThan(i('git.createTag'));
    expect(i('git.createTag')).toBeLessThan(i('git.pushTag'));
    expect(r0.calls).not.toContain('git.deleteLocalTag');
  });
  it('--dry-run:所有核对照跑,零 createTag / pushTag / deleteLocalTag', async () => {
    const r0 = rig();
    const r = await go(r0, { dryRun: true });
    expect(r).toMatchObject({ ok: true, tagged: false, pushed: false });
    expect(r0.calls).toContain('gate.run');
    noSide(r0.calls);
  });
  it('dryRun 显式给了非布尔值(字符串 / 数字 / null)→ TAG_BAD_OPTION,且零 createTag / pushTag / deleteLocalTag(不悄悄降级为真打 tag)', async () => {
    for (const bad of ['yes', 1, 0, null, '', 'true', {}]) {
      const r0 = rig();
      const r = await go(r0, { dryRun: bad as never });
      expect(r.code, String(bad)).toBe('TAG_BAD_OPTION');
      expect(r).toMatchObject({ ok: false });
      noSide(r0.calls);
      expect(r0.calls, String(bad)).toEqual([]); // 在任何核对 / 端口调用之前就拒
    }
  });
  it('dryRun 只读一次:getter 前后给不同值也不能绕过校验(第一次合法、之后非法 → 不得真打 tag)', async () => {
    const r0 = rig();
    let n = 0;
    const input = {
      tag: TAG,
      sha: SHA,
      ports: r0.ports,
      get dryRun(): unknown {
        n += 1;
        return n <= 2 ? true : 'yes';
      },
    };
    const r = await releaseTag(input as never);
    noSide(r0.calls); // 不论判成 dry-run 还是被拒,都不能打 tag
    expect(r.tagged === true).toBe(false);
    expect(n).toBe(1);
  });
  it('dryRun 省略(含显式 undefined / false)= 默认,照常打 tag;true 零写入', async () => {
    const omitted = rig();
    expect((await go(omitted)).tagged).toBe(true);
    const undef = rig();
    expect((await go(undef, { dryRun: undefined })).tagged).toBe(true);
    const explicitFalse = rig();
    expect((await go(explicitFalse, { dryRun: false })).tagged).toBe(true);
    const dry = rig();
    expect(await go(dry, { dryRun: true })).toMatchObject({ ok: true, tagged: false });
    noSide(dry.calls);
  });
  it('createTag 抛 → TAG_CREATE_FAILED;不 push;不回滚(没有建出东西)', async () => {
    const r0 = rig({
      git: {
        createTag: () => {
          throw new Error('no key');
        },
      },
    });
    const r = await go(r0);
    expect(r.code).toBe('TAG_CREATE_FAILED');
    expect(r0.calls).not.toContain('git.pushTag');
    expect(r0.calls).not.toContain('git.deleteLocalTag');
    expect(r).toMatchObject({ tagged: false, pushed: false });
  });
  it('createTag 返回的对象 id 非法(空 / 非字符串)→ TAG_CREATE_FAILED;不 push', async () => {
    for (const v of ['', undefined, 5]) {
      const r0 = rig({ git: { createTag: () => v } });
      const r = await go(r0);
      expect(r.code).toBe('TAG_CREATE_FAILED');
      expect(r0.calls).not.toContain('git.pushTag');
      expect(r0.calls, String(v)).not.toContain('git.deleteLocalTag'); // 没拿到对象 id,就没有可以条件删除的东西
    }
  });
  it('pushTag 抛 → 只回滚本地(deleteLocalTag(tag, 本次对象 id)一次)→ TAG_PUSH_FAILED,诊断写明远端结果未知;不重试 push', async () => {
    const del: unknown[][] = [];
    const r0 = rig({
      git: {
        createTag: () => 'obj-7',
        pushTag: () => {
          throw new Error('connection reset');
        },
        deleteLocalTag: (...a) => (del.push(a), undefined),
      },
    });
    const r = await go(r0);
    expect(r.code).toBe('TAG_PUSH_FAILED');
    expect(r.message).toContain('远端结果未知');
    expect(del).toEqual([[TAG, 'obj-7']]);
    expect(count(r0.calls, 'git.pushTag')).toBe(1);
    expect(r).toMatchObject({ tagged: false, pushed: false });
  });
  it('push 失败且回滚也失败 → TAG_ROLLBACK_FAILED(本地残留 tag 要人工处理)', async () => {
    const r0 = rig({
      git: {
        pushTag: () => {
          throw new Error('rejected');
        },
        deleteLocalTag: () => {
          throw new Error('ref moved');
        },
      },
    });
    const r = await go(r0);
    expect(r.code).toBe('TAG_ROLLBACK_FAILED');
    expect(r.message).toContain(TAG);
    expect(r.tagged).toBe(true);
  });
  it('端口抛带 code=TAG_URL_REWRITE 的错 → 稳定码 TAG_URL_REWRITE(祖先 / tag 存在两处),其后零副作用、不建 worktree;别的 code 仍按原码', async () => {
    const rewrite = (): never => {
      throw Object.assign(new Error('发现 url.x.insteadOf'), { code: 'TAG_URL_REWRITE' });
    };
    for (const which of ['isAncestorOfMain', 'tagExists'] as const) {
      const r0 = rig({ git: { [which]: rewrite } });
      const r = await go(r0);
      expect(r.code, which).toBe('TAG_URL_REWRITE');
      expect(r.ok).toBe(false);
      expect(r0.calls, which).not.toContain('worktree.add');
      noSide(r0.calls);
    }
    const other = (): never => {
      throw Object.assign(new Error('x'), { code: 'ENOENT' });
    };
    expect((await go(rig({ git: { isAncestorOfMain: other } }))).code).toBe('TAG_NOT_ON_MAIN');
    expect((await go(rig({ git: { tagExists: other } }))).code).toBe('TAG_EXISTS');
  });
  it('推送前端口自己拒(TAG_URL_REWRITE):本地回滚后报 TAG_URL_REWRITE,不说「远端结果未知」;回滚也失败仍报 TAG_ROLLBACK_FAILED', async () => {
    const rewrite = (): never => {
      throw Object.assign(new Error('TAG_URL_REWRITE: 重写出现'), { code: 'TAG_URL_REWRITE' });
    };
    const r0 = rig({ git: { pushTag: rewrite } });
    const r = await go(r0);
    expect(r.code).toBe('TAG_URL_REWRITE');
    expect(r.message).not.toContain('远端结果未知');
    expect(count(r0.calls, 'git.deleteLocalTag')).toBe(1);
    expect(r.tagged).toBe(false);
    const bad = rig({
      git: {
        pushTag: rewrite,
        deleteLocalTag: () => {
          throw new Error('ref moved');
        },
      },
    });
    expect((await go(bad)).code).toBe('TAG_ROLLBACK_FAILED');
  });
  it('稳定码表只增:成员齐全且无重复', () => {
    const must = [
      'TAG_PORT_MISSING',
      'TAG_ACCEPTANCE_UNWIRED',
      'TAG_BAD_TAG',
      'TAG_BAD_SHA',
      'TAG_COMMIT_UNKNOWN',
      'TAG_NOT_ON_MAIN',
      'TAG_EXISTS',
      'TAG_ACCEPTANCE_MISSING',
      'TAG_WORKTREE_FAILED',
      'TAG_DIRTY_TREE',
      'TAG_SHA_MISMATCH',
      'TAG_BUILD_FAILED',
      'TAG_GATE_RED',
      'TAG_CLEANUP_FAILED',
      'TAG_CREATE_FAILED',
      'TAG_PUSH_FAILED',
      'TAG_ROLLBACK_FAILED',
      'TAG_URL_REWRITE',
      'TAG_BAD_OPTION',
      'TAG_INTERNAL',
    ];
    for (const c of must) expect(TAG_CODES, c).toContain(c);
    expect(new Set(TAG_CODES).size).toBe(TAG_CODES.length);
  });
  it('任何垃圾入参不抛、不打 tag', async () => {
    for (const bad of [undefined, null, 1, 'x', {}]) {
      const r = await releaseTag({ tag: bad, sha: bad, ports: bad });
      expect(r.ok).toBe(false);
      expect(r.tagged).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 静态:核心与端口的边界
// ---------------------------------------------------------------------------
describe('M13-8 release-tag:静态边界', () => {
  it('核心不 import fs / child_process / os,不读 process.env / execSync / 具体端口', () => {
    const src = readTextSync(CORE);
    for (const bad of [
      'node:fs',
      'child_process',
      'node:os',
      'process.env',
      'spawn',
      'release-tag-ports',
    ]) {
      expect(src, bad).not.toContain(bad);
    }
  });
  it('端口:pushTag 不带 force / 加号 refspec,没有 acceptance 默认实现,不读 process.env', () => {
    const src = readTextSync(PORTS);
    const m = /pushTag\(tag, objectId\) \{[\s\S]*?\n    \},/.exec(src);
    expect(m).not.toBeNull();
    const body = m?.[0] ?? '';
    expect(body).toContain("'push'");
    expect(body).not.toMatch(/force|'-f'|"-f"|\+refs|--mirror|--delete/);
    expect(body).toContain('--no-follow-tags');
    expect(body).toContain('--recurse-submodules=no');
    expect(src).not.toContain('fetchAcceptance');
    expect(src).not.toContain('process.env');
  });
  it('CLI 壳不读 process.env 的任何键(只把整张表交给 scrub 白名单)', () => {
    const src = readTextSync(SCRIPT);
    expect(src.match(/process\.env/g) ?? []).toHaveLength(1);
    expect(src).toContain('createLocalPorts');
    expect(src).not.toContain('fetchAcceptance');
    expect(src).not.toContain('acceptance:');
  });
  it('createLocalPorts 不含 acceptance;用它直接编排恒拒 TAG_ACCEPTANCE_UNWIRED 且零调用', async () => {
    const real = createLocalPorts({ repoRoot: '/nonexistent', parentEnv: {} });
    expect('acceptance' in real).toBe(false);
    const calls: string[] = [];
    const spy = (g: string, o: Record<string, Fn>): Record<string, Fn> =>
      Object.fromEntries(
        Object.keys(o).map((k) => [k, (() => (calls.push(`${g}.${k}`), undefined)) as Fn]),
      );
    const r = await releaseTag({
      tag: TAG,
      sha: SHA,
      ports: {
        git: spy('git', real.git as never),
        worktree: spy('worktree', real.worktree as never),
        gate: spy('gate', real.gate as never),
      },
    });
    expect(r.code).toBe('TAG_ACCEPTANCE_UNWIRED');
    expect(calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// ② 真实端口
// ---------------------------------------------------------------------------
describe('M13-8 release-tag:scrubEnv', () => {
  const k = (...p: string[]): string => p.join('_');
  const secrets = [
    k('NPM', 'TOKEN'),
    k('NODE', 'AUTH', 'TOKEN'),
    k('GITHUB', 'TOKEN'),
    k('GH', 'TOKEN'),
    k('AWS', 'SECRET', 'ACCESS', 'KEY'),
    'NPM_CONFIG_REGISTRY',
    'ANTHROPIC_API_KEY',
    'SSH_AUTH_SOCK',
  ];
  it('只转发白名单变量,令牌类变量一个都不带', () => {
    const parent: Record<string, string> = {
      PATH: '/bin',
      HOME: '/h',
      LANG: 'C',
      LC_ALL: 'C',
      TZ: 'UTC',
      TMPDIR: '/t',
      EDITOR: 'vi',
    };
    for (const s of secrets) parent[s] = 'v';
    const e = scrubEnv(parent);
    expect(Object.keys(e).sort()).toEqual(['HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR', 'TZ']);
  });
  it('gitEnv 只多转发 SSH_AUTH_SOCK', () => {
    const parent: Record<string, string> = { PATH: '/bin' };
    for (const s of secrets) parent[s] = 'v';
    expect(Object.keys(gitEnv(parent)).sort()).toEqual(['PATH', 'SSH_AUTH_SOCK']);
  });
  it('垃圾入参 → 空表,不抛', () => {
    for (const bad of [undefined, null, 3, 'x']) expect(scrubEnv(bad)).toEqual({});
  });
  it('实际组装边界:同一个 createLocalPorts 跑到闸 passed,每条子进程记录逐条按白名单断言(未分类记录直接失败;git 记录必带 SSH_AUTH_SOCK,闸记录一个令牌都没有)', () => {
    const sentinel = 'sentinel-value-9f3a';
    const parentEnv: Record<string, string> = {
      PATH: '/bin',
      HOME: '/h',
      LANG: 'C',
      SSH_AUTH_SOCK: '/s/agent.sock',
    };
    for (const s of secrets.filter((x) => x !== 'SSH_AUTH_SOCK')) parentEnv[s] = sentinel;
    interface Rec {
      cmd: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
    }
    const rec: Rec[] = [];
    const DIG = 'e'.repeat(64);
    const ok = (stdout = ''): ExecResult => ({ status: 0, signal: null, stdout, stderr: '' });
    const exec: Exec = (cmd, args, o) => {
      rec.push({ cmd, args: [...args], cwd: o.cwd, env: { ...o.env } });
      if (cmd === 'git' && args[0] === 'config' && args[1] === '-z')
        return ok('https://example.invalid/r.git\0');
      if (cmd === 'git' && args[0] === 'config') return { ...ok(), status: 1 };
      if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--git-path')
        return ok(`.git/${String(args[2])}\n`);
      if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url')
        return ok('https://example.invalid/r.git\n');
      if (cmd === 'git' && args[0] === 'remote') return ok('origin\n');
      // 推后核对:远端该 tag 指向本次对象 id(这里 pushTag(TAG, SHA))
      if (cmd === 'git' && args[0] === 'ls-remote') return ok(`${SHA}\trefs/tags/${TAG}\n`);
      if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') return ok(`${SHA}\n`);
      if (cmd === 'node' && args.includes('print')) return ok(`${DIG}\n`);
      return ok();
    };
    const ports = createLocalPorts({
      repoRoot: '/nonexistent',
      parentEnv,
      exec,
      gateIo: {
        makeTmp: () => '/p/pack',
        removeTmp: () => undefined,
        listTgz: () => ['agent-kit-0.4.0.tgz'],
        verifyTree: () => undefined, // '/wt' 不是真检出;核验本身由真实 git 用例覆盖
      },
    });
    ports.git.resolveCommit(SHA);
    ports.git.pushTag(TAG, SHA);
    const dir = ports.worktree.add(SHA);
    ports.worktree.remove(dir);
    const verdict = ports.gate.run({ dir: '/wt', tag: TAG, sha: SHA });
    expect(verdict).toEqual({ stage: 'passed', headSha: SHA }); // 真的跑完整条闸
    const GIT_SIDE = ['GIT_NO_REPLACE_OBJECTS', 'HOME', 'LANG', 'PATH', 'SSH_AUTH_SOCK'];
    const GATE_SIDE = ['GIT_NO_REPLACE_OBJECTS', 'HOME', 'LANG', 'PATH'];
    const gateCmds: string[] = [];
    let gitRecs = 0;
    for (const r of rec) {
      const label = `${r.cmd} ${r.args.join(' ')} @${r.cwd}`;
      if (r.cwd === '/nonexistent') {
        // git / worktree 端口:只允许 git,且必带 SSH_AUTH_SOCK(漏传会在这里被抓)
        expect(r.cmd, label).toBe('git');
        expect(Object.keys(r.env).sort(), label).toEqual(GIT_SIDE);
        gitRecs += 1;
      } else if (r.cwd === '/wt') {
        // 闸:任何命令都不得带 SSH_AUTH_SOCK 或令牌
        expect(Object.keys(r.env).sort(), label).toEqual(GATE_SIDE);
        gateCmds.push(r.cmd);
      } else {
        throw new Error(`未分类的子进程记录:${label}`);
      }
    }
    expect(gitRecs).toBeGreaterThan(5);
    // 闸的每一步都在记录里(含 pack 之后的 npm / 摘要 / 校验步),没有被短路
    expect(gateCmds).toEqual(expect.arrayContaining(['pnpm', 'npm', 'node', 'git']));
    expect(rec.filter((r) => r.cwd === '/wt' && r.cmd === 'node')).toHaveLength(5);
    expect(JSON.stringify(rec.map((r) => r.env))).not.toContain(sentinel);
  });
});

/** 私有 fetch ref 删除命令的精确形态(一处定义,所有故障注入共用;端口改了 argv 这里一处跟着改) */
const isPrivateRefDelete = (args: readonly string[]): boolean =>
  args.length === 4 &&
  args[0] === 'update-ref' &&
  args[1] === '--no-deref' &&
  args[2] === '-d' &&
  String(args[3]).startsWith('refs/release-tag/');
/** 只对私有 ref 删除命令注入 reply(真命令不执行);hits() 是被注入的次数 */
function injectOnPrivateRefDelete(reply: ExecResult): { exec: Exec; hits: () => number } {
  let n = 0;
  const exec: Exec = (cmd, args, o) => {
    if (isPrivateRefDelete(args)) {
      n += 1;
      return reply;
    }
    return defaultExec(cmd, args, o);
  };
  return { exec, hits: () => n };
}
/** 同步调用抛出的错误的稳定码(没抛 = undefined;抛了但无码 = 'NO_CODE') */
function thrownCode(f: () => unknown): string | undefined {
  try {
    f();
  } catch (e) {
    return (e as { code?: string }).code ?? 'NO_CODE';
  }
  return undefined;
}

let sb: Sandbox;
beforeAll(async () => {
  sb = await makeSandbox('release-tag-');
});
let seq = 0;
async function freshDir(label: string): Promise<string> {
  const d = path.join(sb.dir, `${label}-${++seq}`);
  await safe.mkdirp(sb.wctx, d);
  return d;
}
const gitBase = (): Record<string, string> => ({
  HOME: sb.home,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'ci',
  GIT_AUTHOR_EMAIL: 'ci@example.invalid',
  GIT_COMMITTER_NAME: 'ci',
  GIT_COMMITTER_EMAIL: 'ci@example.invalid',
});
const genv = (): Record<string, string> => ({ PATH: SAFE_PATH, ...gitBase() });
function git(cwd: string, ...args: string[]): string {
  const r = runSync(sb.wctx, 'git', args, { cwd, env: gitBase() });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
async function put(root: string, rel: string, text: string): Promise<void> {
  const abs = path.join(root, rel);
  await safe.mkdirp(sb.wctx, path.dirname(abs));
  await safe.writeFile(sb.wctx, abs, text);
}
async function commit(dir: string, rel: string, text: string): Promise<string> {
  await put(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `c-${++seq}`);
  return git(dir, 'rev-parse', 'HEAD');
}
interface World {
  repo: string;
  remote: string;
  first: string;
}
async function mkWorld(): Promise<World> {
  const remote = await freshDir('remote.git');
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  const repo = await freshDir('repo');
  git(repo, 'init', '-q', '-b', 'main');
  const first = await commit(repo, 'a.txt', 'one\n');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');
  return { repo, remote, first };
}
const portsFor = (repo: string, sign = false) =>
  createGitPort({ repoRoot: repo, env: genv(), sign });

describe('M13-8 release-tag:真实 git 端口(临时仓库 + 临时 bare 远端)', () => {
  it('resolveCommit:完整 sha 通过;缩写 / 垃圾 / 不存在 → undefined', async () => {
    const w = await mkWorld();
    const p = portsFor(w.repo);
    expect(p.resolveCommit(w.first)).toBe(w.first);
    expect(p.resolveCommit(w.first.slice(0, 7))).toBe(w.first); // rev-parse 会展开缩写:核心再与输入逐字比较
    expect(p.resolveCommit('nope')).toBeUndefined();
    expect(p.resolveCommit('f'.repeat(40))).toBeUndefined();
  });
  it('isAncestorOfMain:已推送的主干提交 true;只在本地分支上的提交 false', async () => {
    const w = await mkWorld();
    const p = portsFor(w.repo);
    expect(p.isAncestorOfMain(w.first)).toBe(true);
    git(w.repo, 'checkout', '-q', '-b', 'side');
    const side = await commit(w.repo, 'b.txt', 'two\n');
    expect(p.isAncestorOfMain(side)).toBe(false);
  });
  it('isAncestorOfMain:远端主干被改写后按本次 fetch 的值判(陈旧 tracking ref 不被信任)', async () => {
    const w = await mkWorld();
    const second = await commit(w.repo, 'b.txt', 'two\n');
    git(w.repo, 'push', '-q', 'origin', 'main');
    const p = portsFor(w.repo);
    expect(p.isAncestorOfMain(second)).toBe(true);
    // 远端主干回退到第一个提交(强制改写);本地 refs/remotes/origin/main 仍陈旧地指向 second
    git(w.remote, 'update-ref', 'refs/heads/main', w.first);
    expect(git(w.repo, 'rev-parse', 'refs/remotes/origin/main')).toBe(second);
    expect(p.isAncestorOfMain(second)).toBe(false);
    expect(p.isAncestorOfMain(w.first)).toBe(true);
    // 端口没有写共享的 tracking ref(不是「写回同一个值」:远端已回退,它若被更新就会变成 first)
    expect(git(w.repo, 'rev-parse', 'refs/remotes/origin/main')).toBe(second);
  });
  it('isAncestorOfMain:fetch 失败(远端不可达)→ 抛,不是 false', async () => {
    const w = await mkWorld();
    git(w.repo, 'remote', 'set-url', 'origin', path.join(sb.dir, 'does-not-exist.git'));
    expect(() => portsFor(w.repo).isAncestorOfMain(w.first)).toThrow();
  });
  it('tagExists:无 → false;本地有 → true;只远端有 → true;远端不可达且本地无 → 抛', async () => {
    const w = await mkWorld();
    const p = portsFor(w.repo);
    expect(p.tagExists('v9.0.0')).toBe(false);
    git(w.repo, 'tag', 'v9.0.1');
    expect(p.tagExists('v9.0.1')).toBe(true);
    git(w.repo, 'push', '-q', 'origin', 'refs/tags/v9.0.1');
    git(w.repo, 'tag', '-d', 'v9.0.1');
    expect(p.tagExists('v9.0.1')).toBe(true);
    git(w.repo, 'remote', 'set-url', 'origin', path.join(sb.dir, 'gone.git'));
    expect(() => p.tagExists('v9.0.0')).toThrow();
  });
  it('createTag(仅临时仓库,不签名)→ 对象 id;pushTag 推到临时 bare;远端有该 tag', async () => {
    const w = await mkWorld();
    const p = portsFor(w.repo);
    const id = p.createTag('v9.1.0', w.first);
    expect(id).toBe(git(w.repo, 'rev-parse', 'refs/tags/v9.1.0'));
    expect(git(w.repo, 'rev-parse', 'v9.1.0^{commit}')).toBe(w.first);
    p.pushTag('v9.1.0', id);
    expect(git(w.remote, 'rev-parse', 'refs/tags/v9.1.0')).toBe(id);
  });
  it('pushTag 不覆盖远端已有的同名 tag(无 force)→ 抛', async () => {
    const w = await mkWorld();
    const p = portsFor(w.repo);
    const id1 = p.createTag('v9.2.0', w.first);
    p.pushTag('v9.2.0', id1);
    const second = await commit(w.repo, 'b.txt', 'two\n');
    git(w.repo, 'tag', '-d', 'v9.2.0');
    const id2 = p.createTag('v9.2.0', second);
    expect(() => p.pushTag('v9.2.0', id2)).toThrow();
    expect(git(w.remote, 'rev-parse', 'refs/tags/v9.2.0')).toBe(id1);
  });
  it('deleteLocalTag:对象 id 吻合才删;ref 已被改动(id 不符)→ 抛且保留', async () => {
    const w = await mkWorld();
    const p = portsFor(w.repo);
    const id = p.createTag('v9.3.0', w.first);
    expect(() => p.deleteLocalTag('v9.3.0', 'c'.repeat(40))).toThrow();
    expect(git(w.repo, 'rev-parse', 'refs/tags/v9.3.0')).toBe(id);
    p.deleteLocalTag('v9.3.0', id);
    expect(p.tagExists('v9.3.0')).toBe(false);
  });
  it('isAncestorOfMain:用户配置 fetch.prune / fetch.pruneTags = true 时,祖先检查不得导入或删除任何本地 tag(refs/tags 前后逐字节相同)', async () => {
    const w = await mkWorld();
    // 远端有本地没有的 tag;本地有远端没有的 tag
    git(w.repo, 'tag', 'v8.0.0');
    git(w.repo, 'push', '-q', 'origin', 'refs/tags/v8.0.0');
    git(w.repo, 'tag', '-d', 'v8.0.0');
    git(w.repo, 'tag', 'v8.0.1-local-only');
    git(w.repo, 'config', 'fetch.prune', 'true');
    git(w.repo, 'config', 'fetch.pruneTags', 'true');
    git(w.repo, 'config', 'remote.origin.prune', 'true');
    git(w.repo, 'config', 'remote.origin.pruneTags', 'true');
    const snap = (): string =>
      git(w.repo, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/tags', 'refs/heads');
    const before = snap();
    expect(before).toContain('refs/tags/v8.0.1-local-only');
    expect(before).not.toContain('refs/tags/v8.0.0');
    const p = portsFor(w.repo);
    expect(p.isAncestorOfMain(w.first)).toBe(true);
    expect(snap()).toBe(before);
    // 经 releaseTag 的 dry-run 路径(同一个端口方法)也不动 refs
    const dry = await releaseTag({
      tag: 'v8.1.0',
      sha: w.first,
      dryRun: true,
      ports: {
        git: p,
        worktree: { add: () => '/x', remove: () => undefined },
        gate: { run: () => ({ stage: 'passed', headSha: w.first }) },
        acceptance: {
          fetchAcceptance: () => ({ sha: w.first, result: 'PASS', scope: 'full', job: 'j' }),
        },
      },
    });
    expect(dry.ok).toBe(true);
    expect(snap()).toBe(before);
    expect(git(w.repo, 'for-each-ref', 'refs/release-tag')).toBe('');
  });
  it('fetch 的 argv 带 --no-prune 与 --no-prune-tags,且只有一个显式私有 refspec', async () => {
    const w = await mkWorld();
    const argv: string[][] = [];
    const exec: Exec = (cmd, args, o) => (argv.push([...args]), defaultExec(cmd, args, o));
    const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
    expect(p.isAncestorOfMain(w.first)).toBe(true);
    const f = argv.find((a) => a[0] === 'fetch');
    expect(f).toBeDefined();
    expect(f).toEqual(
      expect.arrayContaining([
        '--no-tags',
        '--no-prune',
        '--no-prune-tags',
        '--no-recurse-submodules',
      ]),
    );
    // 位置参数 = url + 恰一条 refspec(带冒号的参数只有私有 refspec 这一条)
    expect(f?.filter((x) => x.includes(':'))).toHaveLength(1);
    expect(f?.filter((x) => x.includes(':refs/release-tag/'))).toHaveLength(1);
  });
  it('deleteLocalTag:ref 在读出 oid 后被换成指向另一个同 oid tag 的符号 ref → 抛,被指向的 tag 保留', async () => {
    const w = await mkWorld();
    const p = portsFor(w.repo);
    const id = p.createTag('v9.3.1', w.first);
    // 另一个同 oid 的 tag(轻量 tag 指向同一个 tag 对象)
    git(w.repo, 'update-ref', 'refs/tags/v9.3.1-other', id);
    git(w.repo, 'symbolic-ref', '-m', 'swap', 'refs/tags/v9.3.1', 'refs/tags/v9.3.1-other');
    expect(() => p.deleteLocalTag('v9.3.1', id)).toThrow(/符号 ref/);
    expect(git(w.repo, 'rev-parse', 'refs/tags/v9.3.1-other')).toBe(id);
    expect(git(w.repo, 'symbolic-ref', 'refs/tags/v9.3.1')).toBe('refs/tags/v9.3.1-other');
  });
  it('deleteLocalTag:检查之后、事务之前 ref 被换成符号 ref(竞态)→ 事务 --no-deref,被指向的 tag 仍保留', async () => {
    const w = await mkWorld();
    const real = portsFor(w.repo);
    const id = real.createTag('v9.3.2', w.first);
    git(w.repo, 'update-ref', 'refs/tags/v9.3.2-other', id);
    let swapped = false;
    const exec: Exec = (cmd, args, o) => {
      if (args[0] === 'update-ref' && args.includes('--stdin') && !swapped) {
        git(w.repo, 'update-ref', '-d', '--no-deref', 'refs/tags/v9.3.2');
        git(w.repo, 'symbolic-ref', 'refs/tags/v9.3.2', 'refs/tags/v9.3.2-other');
        expect(git(w.repo, 'symbolic-ref', 'refs/tags/v9.3.2')).toBe('refs/tags/v9.3.2-other');
        swapped = true;
      }
      return defaultExec(cmd, args, o);
    };
    const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
    try {
      p.deleteLocalTag('v9.3.2', id);
    } catch {
      /* 拒绝或删掉符号 ref 自身都可接受;关键是不碰目标 */
    }
    expect(swapped).toBe(true);
    expect(git(w.repo, 'rev-parse', 'refs/tags/v9.3.2-other')).toBe(id);
  });
  it('核心 + 真实端口:推送失败后回滚时同名 ref 已是符号 ref → TAG_ROLLBACK_FAILED(不报回滚成功),被指向的 tag 保留', async () => {
    const w = await mkWorld();
    let other = '';
    const exec: Exec = (cmd, args, o) => {
      if (args[0] === 'push') {
        // 推送失败的同时,本地 ref 被换成指向另一个同 oid tag 的符号 ref
        const id = git(w.repo, 'rev-parse', 'refs/tags/v9.3.3');
        other = id;
        git(w.repo, 'update-ref', 'refs/tags/v9.3.3-other', id);
        git(w.repo, 'update-ref', '-d', '--no-deref', 'refs/tags/v9.3.3');
        git(w.repo, 'symbolic-ref', 'refs/tags/v9.3.3', 'refs/tags/v9.3.3-other');
        return { status: 1, signal: null, stdout: '', stderr: 'rejected', error: undefined };
      }
      return defaultExec(cmd, args, o);
    };
    const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
    const r = await releaseTag({
      tag: 'v9.3.3',
      sha: w.first,
      ports: {
        git: p,
        worktree: { add: () => '/x', remove: () => undefined },
        gate: { run: () => ({ stage: 'passed', headSha: w.first }) },
        acceptance: {
          fetchAcceptance: () => ({ sha: w.first, result: 'PASS', scope: 'full', job: 'j' }),
        },
      },
    });
    expect(r.code).toBe('TAG_ROLLBACK_FAILED');
    expect(git(w.repo, 'rev-parse', 'refs/tags/v9.3.3-other')).toBe(other);
  });
  it('isAncestorOfMain:替换对象(refs/replace)改写主干父链也不能把非主干提交伪装成祖先;私有 fetch ref 用完即删', async () => {
    const w = await mkWorld();
    const second = await commit(w.repo, 'b.txt', 'two\n');
    git(w.repo, 'push', '-q', 'origin', 'main');
    git(w.repo, 'checkout', '-q', '-b', 'side', w.first);
    const side = await commit(w.repo, 'c.txt', 'three\n');
    git(w.repo, 'checkout', '-q', 'main');
    // 替换提交 R:与 second 同树,但父提交是 side;把 second 替换成 R 后,second 的父链里就有了 side
    const r = git(w.repo, 'commit-tree', `${second}^{tree}`, '-p', side, '-m', 'r');
    git(w.repo, 'replace', second, r);
    // 对照:替换开启时普通 git 判 side 是 second 的祖先(退出 0,git() 不抛)
    git(w.repo, 'merge-base', '--is-ancestor', side, second);
    // 端口禁用替换:远端主干仍是 second,side 不在其真实父链上
    const p = portsFor(w.repo);
    expect(p.isAncestorOfMain(side)).toBe(false);
    expect(p.isAncestorOfMain(w.first)).toBe(true);
    expect(git(w.repo, 'for-each-ref', 'refs/release-tag')).toBe('');
  });
  it('createTag 缺省签名(-s);签名命令失败 → 抛,之后不会有可推送的对象', () => {
    const argv: string[][] = [];
    const exec: Exec = (_cmd, args) => {
      argv.push([...args]);
      return args[0] === 'tag'
        ? { status: 1, signal: null, stdout: '', stderr: 'no secret key', error: undefined }
        : { status: 0, signal: null, stdout: '', stderr: '', error: undefined };
    };
    const p = createGitPort({ repoRoot: '/r', env: { PATH: '/bin' }, exec });
    expect(() => p.createTag('v9.0.0', SHA)).toThrow(/no secret key/);
    const t = argv.find((a) => a[0] === 'tag');
    expect(t).toBeDefined();
    expect(t?.[1]).toBe('-s');
    expect(argv.some((a) => a[0] === 'push')).toBe(false);
    // 显式 sign:false 才是不签名(仅测试用)
    argv.length = 0;
    const unsigned = createGitPort({ repoRoot: '/r', env: { PATH: '/bin' }, exec, sign: false });
    expect(() => unsigned.createTag('v9.0.0', SHA)).toThrow();
    expect(argv.find((a) => a[0] === 'tag')?.[1]).toBe('-a');
  });
  it('origin 的 URL 与某个 remote 同名(git 会把它当 remote 名解析)→ 歧义,拒绝', async () => {
    const w = await mkWorld();
    const other = await freshDir('other.git');
    git(other, 'init', '-q', '--bare', '-b', 'main');
    git(w.repo, 'remote', 'add', 'ambig', other);
    git(w.repo, 'remote', 'set-url', 'origin', 'ambig');
    const p = portsFor(w.repo);
    expect(() => p.tagExists('v9.9.9')).toThrow(/同名/);
    expect(() => p.isAncestorOfMain(w.first)).toThrow(/同名/);
  });
  it('私有 ref 复查读不出(非「不存在」)→ 抛,不当作已删除', async () => {
    const w = await mkWorld();
    const flaky: Exec = (cmd, args, o) =>
      args[0] === 'rev-parse' &&
      String(args[args.length - 1]).startsWith('refs/release-tag/') &&
      args.includes('--quiet')
        ? {
            status: 128,
            signal: null,
            stdout: '',
            stderr: 'simulated read failure',
            error: undefined,
          }
        : defaultExec(cmd, args, o);
    const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: flaky });
    expect(() => p.isAncestorOfMain(w.first)).toThrow(/无法确认/);
  });
  it('读写端点固定:同一端口实例内 origin 中途改指别处 → 抛(不在新端点上继续核对 / 推送)', async () => {
    const w = await mkWorld();
    const other = await freshDir('other.git');
    git(other, 'init', '-q', '--bare', '-b', 'main');
    const p = portsFor(w.repo);
    expect(p.tagExists('v9.9.0')).toBe(false);
    git(w.repo, 'remote', 'set-url', 'origin', other);
    expect(() => p.tagExists('v9.9.0')).toThrow(/中途改指/);
    expect(() => p.isAncestorOfMain(w.first)).toThrow(/中途改指/);
    const id = p.createTag('v9.9.0', w.first);
    expect(() => p.pushTag('v9.9.0', id)).toThrow(/中途改指/);
    expect(git(other, 'tag', '-l')).toBe('');
  });
  it('端点值有歧义 → 拒绝而不是悄悄修成另一个路径:URL 自带结尾换行 / 显式 pushurl(即使与读端相同)', async () => {
    const w = await mkWorld();
    const p = portsFor(w.repo);
    git(w.repo, 'config', 'remote.origin.pushurl', w.remote);
    expect(() => p.tagExists('v9.15.0')).toThrow(/显式 pushurl/);
    git(w.repo, 'config', '--unset', 'remote.origin.pushurl');
    expect(portsFor(w.repo).tagExists('v9.15.0')).toBe(false);
    git(w.repo, 'config', 'remote.origin.url', `${w.remote}\n`);
    const { exec, argv } = ((): { exec: Exec; argv: string[][] } => {
      const argv: string[][] = [];
      return {
        argv,
        exec: (cmd, args, o) => (argv.push([...args]), defaultExec(cmd, args, o)),
      };
    })();
    const q = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
    // 带换行的值在原始配置值检查处就被拒(比旧的「单一端点」判定点更早):稳定码精确断言,且零网络命令
    expect(thrownCode(() => q.tagExists('v9.15.1'))).toBe('TAG_URL_REWRITE');
    expect(argv.some((a) => ['fetch', 'ls-remote', 'push'].includes(a[0] ?? ''))).toBe(false);
  });
  it('仓库带 info/grafts → isAncestorOfMain 拒绝(graft 能改写父链);不带则照常', async () => {
    const w = await mkWorld();
    const p = portsFor(w.repo);
    expect(p.isAncestorOfMain(w.first)).toBe(true);
    git(w.repo, 'checkout', '-q', '-b', 'side');
    const side = await commit(w.repo, 'c.txt', 'three\n');
    await put(path.join(w.repo, '.git'), 'info/grafts', `${side} ${w.first}\n`);
    expect(() => p.isAncestorOfMain(side)).toThrow(/grafts/);
  });
  describe('故障注入(精确 argv 匹配):读失败 / 状态异常一律 fail-closed', () => {
    const NET = ['fetch', 'ls-remote', 'push'];
    const argvIs = (args: readonly string[], ...want: string[]): boolean =>
      args.length === want.length && want.every((x, i) => args[i] === x);
    const reply = (over: Partial<ExecResult>): ExecResult => ({
      status: 0,
      signal: null,
      stdout: '',
      stderr: '',
      error: undefined,
      ...over,
    });
    /** 对精确命中 match 的命令注入 r(真命令不执行);其余透传;argv 记录全部命令 */
    function inject(
      match: (args: readonly string[]) => boolean,
      r: ExecResult,
    ): { exec: Exec; argv: string[][]; hits: () => number } {
      const argv: string[][] = [];
      let n = 0;
      const exec: Exec = (cmd, args, o) => {
        argv.push([...args]);
        if (match(args)) {
          n += 1;
          return r;
        }
        return defaultExec(cmd, args, o);
      };
      return { exec, argv, hits: () => n };
    }
    const coreRun = (w: World, tag: string, p: ReturnType<typeof createGitPort>) =>
      releaseTag({
        tag,
        sha: w.first,
        ports: {
          git: p,
          worktree: { add: () => '/x', remove: () => undefined },
          gate: { run: () => ({ stage: 'passed', headSha: w.first }) },
          acceptance: {
            fetchAcceptance: () => ({ sha: w.first, result: 'PASS', scope: 'full', job: 'j' }),
          },
        },
      });

    it('url 重写配置读失败(退出 128 / 2 / 带 signal / 带 error,stdout 空)→ TAG_URL_REWRITE,零网络命令,远端无 tag;只有明确「退出 1 且无输出」才放行', async () => {
      const isRw = (a: readonly string[]): boolean =>
        argvIs(a, 'config', '--get-regexp', '^url\\..*\\.(insteadof|pushinsteadof)$');
      const bads: Partial<ExecResult>[] = [
        { status: 128, stderr: 'fatal: bad config' },
        { status: 2, stderr: 'error: invalid key' },
        { status: 128, stderr: '' },
        { status: 1, signal: 'SIGKILL' },
        { status: null, error: 'spawn failed' },
      ];
      for (const bad of bads) {
        const w = await mkWorld();
        const inj = inject(isRw, reply(bad));
        const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: inj.exec });
        const id = p.createTag('v9.20.0', w.first);
        const label = JSON.stringify(bad);
        expect(
          thrownCode(() => p.tagExists('v9.20.1')),
          label,
        ).toBe('TAG_URL_REWRITE');
        expect(
          thrownCode(() => p.isAncestorOfMain(w.first)),
          label,
        ).toBe('TAG_URL_REWRITE');
        expect(
          thrownCode(() => p.pushTag('v9.20.0', id)),
          label,
        ).toBe('TAG_URL_REWRITE');
        expect(inj.hits(), label).toBeGreaterThanOrEqual(3);
        expect(
          inj.argv.some((a) => NET.includes(a[0] ?? '')),
          label,
        ).toBe(false);
        expect(git(w.remote, 'tag', '-l'), label).toBe('');
      }
      // 对照:同一注入点回「退出 1 且无输出」(明确没有重写配置)→ 放行,能走到网络命令
      const w = await mkWorld();
      const ok1 = inject(isRw, reply({ status: 1 }));
      const q = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: ok1.exec });
      expect(q.tagExists('v9.20.2')).toBe(false);
      expect(ok1.argv.some((a) => a[0] === 'ls-remote')).toBe(true);
    });

    // 每种异常结果单独成例(每例要建临时仓库并跑一遍核心,合在一个用例里会超过单例时限)
    const isAncArgv = (a: readonly string[]): boolean =>
      a.length === 4 && a[0] === 'merge-base' && a[1] === '--is-ancestor';
    const ancestorBads: Partial<ExecResult>[] = [
      { status: 128, stderr: 'fatal: not a valid commit' },
      { status: 128 },
      { status: 2, stderr: 'boom' },
      { status: 1, signal: 'SIGTERM', stderr: 'killed' },
      { status: 1, error: 'spawn failed' },
      { status: 0, signal: 'SIGTERM' },
      { status: null, signal: null, error: 'spawn failed' },
    ];
    for (const bad of ancestorBads) {
      it(`merge-base --is-ancestor ${JSON.stringify(bad)} → isAncestorOfMain 抛(不是 false);核心报 TAG_NOT_ON_MAIN 且带底层原因(与「不是祖先」的纯文本区分)`, async () => {
        const w = await mkWorld();
        const inj = inject(isAncArgv, reply(bad));
        const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: inj.exec });
        expect(() => p.isAncestorOfMain(w.first)).toThrow(/git merge-base --is-ancestor/);
        expect(inj.hits()).toBe(1);
        const q = createGitPort({
          repoRoot: w.repo,
          env: genv(),
          sign: false,
          exec: inject(isAncArgv, reply(bad)).exec,
        });
        const r = await coreRun(w, 'v9.21.0', q);
        expect(r.code).toBe('TAG_NOT_ON_MAIN');
        expect(r.message).toContain('git merge-base --is-ancestor');
        const why = bad.stderr ?? bad.error;
        if (why) expect(r.message).toContain(why);
        expect(git(w.repo, 'tag', '-l')).toBe('');
      });
    }

    it('对照:merge-base --is-ancestor 真正的「不是祖先」(退出 1、无 signal / error)→ isAncestorOfMain = false', async () => {
      const w = await mkWorld();
      git(w.repo, 'checkout', '-q', '-b', 'side');
      const side = await commit(w.repo, 'c.txt', 'three\n');
      const inj = inject(isAncArgv, reply({ status: 1 }));
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: inj.exec });
      expect(p.isAncestorOfMain(side)).toBe(false);
      expect(inj.hits()).toBe(1);
    });

    it('createTag:创建后校验不符且清理也失败 → 抛出的错误含「清理也失败」与底层原因;清理成功则不含', async () => {
      const w = await mkWorld();
      // 读 tag 对象剥到的提交失败 → 校验不符 → 走清理
      const peel = (a: readonly string[]): boolean =>
        a.length === 3 &&
        a[0] === 'rev-parse' &&
        a[1] === '--verify' &&
        /^[0-9a-f]{40}\^\{commit\}$/.test(a[2] ?? '');
      const stdinDelete = (a: readonly string[]): boolean =>
        argvIs(a, 'update-ref', '--no-deref', '--stdin');
      const failPeel = inject(peel, reply({ status: 1 }));
      const failBoth: Exec = (cmd, args, o) =>
        stdinDelete(args)
          ? reply({ status: 1, stderr: 'simulated cleanup failure' })
          : failPeel.exec(cmd, args, o);
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: failBoth });
      let msg = '';
      try {
        p.createTag('v9.22.0', w.first);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(failPeel.hits()).toBe(1);
      expect(msg).toContain('刚创建的 tag 没有指向待打提交');
      expect(msg).toContain('清理也失败');
      expect(msg).toContain('simulated cleanup failure');
      // 清理失败时 tag 仍在(诊断必须告诉人工去处理)
      expect(git(w.repo, 'tag', '-l', 'v9.22.0')).toBe('v9.22.0');
      // 对照:清理成功 → 抛同一主错误,不含「清理也失败」,ref 已删
      const w2 = await mkWorld();
      const failPeel2 = inject(peel, reply({ status: 1 }));
      const p2 = createGitPort({
        repoRoot: w2.repo,
        env: genv(),
        sign: false,
        exec: failPeel2.exec,
      });
      let msg2 = '';
      try {
        p2.createTag('v9.22.1', w2.first);
      } catch (e) {
        msg2 = (e as Error).message;
      }
      expect(msg2).toContain('刚创建的 tag 没有指向待打提交');
      expect(msg2).not.toContain('清理也失败');
      expect(git(w2.repo, 'tag', '-l', 'v9.22.1')).toBe('');
    });

    it('deleteLocalTag:update-ref --stdin 事务退出 0 但 ref 仍在 → 抛「删除未生效」;推送失败后的回滚遇到它,核心报 TAG_ROLLBACK_FAILED', async () => {
      const stdinDelete = (a: readonly string[]): boolean =>
        argvIs(a, 'update-ref', '--no-deref', '--stdin');
      // ① 端口直测
      const w = await mkWorld();
      const base = createGitPort({ repoRoot: w.repo, env: genv(), sign: false });
      const id = base.createTag('v9.23.0', w.first);
      const inj = inject(stdinDelete, reply({ status: 0 }));
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: inj.exec });
      expect(() => p.deleteLocalTag('v9.23.0', id)).toThrow(/删除未生效/);
      expect(inj.hits()).toBe(1);
      expect(git(w.repo, 'rev-parse', 'refs/tags/v9.23.0')).toBe(id);
      // 对照:不注入则真删成功
      base.deleteLocalTag('v9.23.0', id);
      expect(git(w.repo, 'tag', '-l', 'v9.23.0')).toBe('');
      // ② 核心 + 真实端口:push 失败 → 回滚(事务假成功)→ TAG_ROLLBACK_FAILED(不报回滚成功)
      const w2 = await mkWorld();
      const stdinFake = inject(stdinDelete, reply({ status: 0 }));
      let pushHits = 0;
      const exec: Exec = (cmd, args, o) => {
        if (args[0] === 'push' && args.some((x) => x.endsWith(':refs/tags/v9.23.1'))) {
          pushHits += 1;
          return reply({ status: 1, stderr: 'rejected' });
        }
        return stdinFake.exec(cmd, args, o);
      };
      const q = createGitPort({ repoRoot: w2.repo, env: genv(), sign: false, exec });
      const r = await coreRun(w2, 'v9.23.1', q);
      expect(pushHits).toBe(1);
      expect(stdinFake.hits()).toBe(1);
      expect(r.code).toBe('TAG_ROLLBACK_FAILED');
      expect(git(w2.repo, 'tag', '-l', 'v9.23.1')).toBe('v9.23.1');
    });
  });
  it('私有 fetch ref 删不掉 → 抛(不带着残留继续);删得掉则无残留', async () => {
    const w = await mkWorld();
    const stuck = injectOnPrivateRefDelete({
      status: 1,
      signal: null,
      stdout: '',
      stderr: 'simulated',
      error: undefined,
    });
    const bad = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: stuck.exec });
    expect(() => bad.isAncestorOfMain(w.first)).toThrow(/update-ref -d/);
    expect(stuck.hits()).toBe(1);
    expect(git(w.repo, 'for-each-ref', 'refs/release-tag')).not.toBe('');
    git(
      w.repo,
      'update-ref',
      '-d',
      git(w.repo, 'for-each-ref', '--format=%(refname)', 'refs/release-tag'),
    );
    expect(portsFor(w.repo).isAncestorOfMain(w.first)).toBe(true);
    expect(git(w.repo, 'for-each-ref', 'refs/release-tag')).toBe('');
  });
  it('pushTag:即使本地配置了 push.followTags,也只推指定的那一个 tag', async () => {
    const w = await mkWorld();
    git(w.repo, 'config', 'push.followTags', 'true');
    git(w.repo, 'tag', '-a', '-m', 'other', 'v8.0.0', w.first);
    const p = portsFor(w.repo);
    const id = p.createTag('v9.6.0', w.first);
    p.pushTag('v9.6.0', id);
    expect(git(w.remote, 'tag', '-l').split('\n')).toEqual(['v9.6.0']);
  });
  it('pushTag 按对象 id 推:本地 ref 之后被改指别处,远端拿到的仍是本次创建的对象', async () => {
    const w = await mkWorld();
    const second = await commit(w.repo, 'b.txt', 'two\n');
    const p = portsFor(w.repo);
    const id = p.createTag('v9.7.0', w.first);
    git(w.repo, 'tag', '-f', '-a', '-m', 'swapped', 'v9.7.0', second);
    p.pushTag('v9.7.0', id);
    expect(git(w.remote, 'rev-parse', 'refs/tags/v9.7.0')).toBe(id);
    expect(git(w.remote, 'rev-parse', 'v9.7.0^{commit}')).toBe(w.first);
    expect(() => p.pushTag('v9.7.0', 'nothex')).toThrow();
  });
  it('继承 push.recurseSubmodules=only:pushTag 仍把 tag 推到远端(显式 --recurse-submodules=no),远端 tag 指向本次对象', async () => {
    const w = await mkWorld();
    git(w.repo, 'config', 'push.recurseSubmodules', 'only');
    const argv: string[][] = [];
    const exec: Exec = (cmd, args, o) => (argv.push([...args]), defaultExec(cmd, args, o));
    const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
    const id = p.createTag('v9.31.0', w.first);
    let threw = false;
    try {
      p.pushTag('v9.31.0', id);
    } catch {
      threw = true;
    }
    // 要么推成(远端有该 tag 且指向 id),要么拒;不得「没抛」而远端没有
    if (!threw) expect(git(w.remote, 'rev-parse', 'refs/tags/v9.31.0')).toBe(id);
    expect(threw).toBe(false);
    expect(argv.find((a) => a[0] === 'push')).toContain('--recurse-submodules=no');
  });
  it('推送命令退出 0 但远端没有 / 指向别的对象 → pushTag 抛(不报推成),核心报 TAG_PUSH_FAILED 并回滚本地', async () => {
    const w = await mkWorld();
    const swallow: Exec = (cmd, args, o) =>
      args[0] === 'push'
        ? { status: 0, signal: null, stdout: '', stderr: '', error: undefined }
        : defaultExec(cmd, args, o);
    const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: swallow });
    const id = p.createTag('v9.32.0', w.first);
    expect(() => p.pushTag('v9.32.0', id)).toThrow(/远端/);
    expect(git(w.remote, 'tag', '-l')).toBe('');
    // 远端报出的同名 tag 指向别的对象:同样拒
    const id2 = p.createTag('v9.32.2', w.first);
    const lie: Exec = (cmd, args, o) =>
      args[0] === 'push'
        ? { status: 0, signal: null, stdout: '', stderr: '', error: undefined }
        : args[0] === 'ls-remote'
          ? {
              status: 0,
              signal: null,
              stdout: `${id}\trefs/tags/v9.32.2\n`,
              stderr: '',
              error: undefined,
            }
          : defaultExec(cmd, args, o);
    const q = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: lie });
    expect(() => q.pushTag('v9.32.2', id2)).toThrow(/远端/);
    const r = await releaseTag({
      tag: 'v9.32.3',
      sha: w.first,
      ports: {
        git: createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: swallow }),
        worktree: { add: () => '/x', remove: () => undefined },
        gate: { run: () => ({ stage: 'passed', headSha: w.first }) },
        acceptance: {
          fetchAcceptance: () => ({ sha: w.first, result: 'PASS', scope: 'full', job: 'j' }),
        },
      },
    });
    expect(r.code).toBe('TAG_PUSH_FAILED');
    expect(r.pushed).toBe(false);
    expect(git(w.repo, 'tag', '-l', 'v9.32.3')).toBe('');
  });
  it('推送退出 0 之后配置被改(url.*.insteadOf)→ 推后复核拒:抛无 TAG_URL_REWRITE 码的普通错(结果未知),不发推后 ls-remote', async () => {
    const w = await mkWorld();
    const argv: string[][] = [];
    const exec: Exec = (cmd, args, o) => {
      argv.push([...args]);
      const r = defaultExec(cmd, args, o);
      if (args[0] === 'push') {
        defaultExec(
          'git',
          ['config', 'url.http://other.invalid/.insteadOf', 'http://x.invalid/'],
          o,
        );
      }
      return r;
    };
    const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
    const id = p.createTag('v9.33.0', w.first);
    let err: unknown;
    try {
      p.pushTag('v9.33.0', id);
    } catch (e) {
      err = e;
    }
    expect(String((err as Error | undefined)?.message)).toMatch(/推后复核/);
    expect((err as { code?: string }).code).toBeUndefined();
    expect(argv.some((a) => a[0] === 'ls-remote')).toBe(false);
  });
  it('推后 ls-remote 的命中行带多余字段 → 拒', async () => {
    const w = await mkWorld();
    const base = createGitPort({ repoRoot: w.repo, env: genv(), sign: false });
    const id = base.createTag('v9.34.0', w.first);
    const extra: Exec = (cmd, args, o) =>
      args[0] === 'ls-remote'
        ? {
            status: 0,
            signal: null,
            stdout: `${id}\trefs/tags/v9.34.0\textra\n`,
            stderr: '',
            error: undefined,
          }
        : defaultExec(cmd, args, o);
    const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: extra });
    expect(() => p.pushTag('v9.34.0', id)).toThrow(/远端/);
  });
  it('读写端点不一致(pushurl / 多个 url)→ isAncestorOfMain / tagExists / pushTag 都抛', async () => {
    const w = await mkWorld();
    const id = portsFor(w.repo).createTag('v9.8.0', w.first);
    const argv: string[][] = [];
    const exec: Exec = (cmd, args, o) => (argv.push([...args]), defaultExec(cmd, args, o));
    const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
    const net = (): boolean =>
      argv.some((a) => ['fetch', 'ls-remote', 'push'].includes(a[0] ?? ''));
    // 读写端点不一致在端点解析处就拒(读端 / 写端 URL 与原始配置值不逐字节相等):稳定码精确断言 + 零网络命令
    git(w.repo, 'config', 'remote.origin.pushurl', path.join(sb.dir, 'elsewhere.git'));
    expect(thrownCode(() => p.isAncestorOfMain(w.first))).toBe('TAG_URL_REWRITE');
    expect(thrownCode(() => p.tagExists('v9.8.1'))).toBe('TAG_URL_REWRITE');
    expect(thrownCode(() => p.pushTag('v9.8.0', id))).toBe('TAG_URL_REWRITE');
    git(w.repo, 'config', '--unset', 'remote.origin.pushurl');
    git(w.repo, 'config', '--add', 'remote.origin.url', path.join(sb.dir, 'second.git'));
    expect(thrownCode(() => p.tagExists('v9.8.1'))).toBe('TAG_URL_REWRITE');
    expect(net()).toBe(false);
  });
  describe('url.*.insteadOf / pushInsteadOf 重写配置 → 一律拒(TAG_URL_REWRITE),零 fetch / ls-remote / push', () => {
    const NET = ['fetch', 'ls-remote', 'push'];
    function spyExec(over?: Exec): { exec: Exec; argv: string[][] } {
      const argv: string[][] = [];
      const exec: Exec = (cmd, args, o) => {
        argv.push([...args]);
        return (over ?? defaultExec)(cmd, args, o);
      };
      return { exec, argv };
    }
    const sawNet = (argv: string[][]): boolean => argv.some((a) => NET.includes(a[0] ?? ''));
    async function bare(label: string): Promise<string> {
      const d = await freshDir(label);
      git(d, 'init', '-q', '--bare', '-b', 'main');
      return d;
    }
    it('读写不一致:insteadOf 把原 URL 映到 B(读写同为 B),pushInsteadOf 再把 B 映到 C → 拒,B / C 都没收到 tag', async () => {
      const w = await mkWorld();
      const b = await bare('rw-b.git');
      const c = await bare('rw-c.git');
      git(w.repo, 'push', '-q', b, 'main');
      git(w.repo, 'config', `url.${b}.insteadOf`, w.remote);
      git(w.repo, 'config', `url.${c}.pushInsteadOf`, b);
      const { exec, argv } = spyExec();
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
      const id = p.createTag('v9.10.0', w.first);
      const err = (f: () => unknown): { code?: string; message: string } => {
        try {
          f();
        } catch (e) {
          return e as { code?: string; message: string };
        }
        throw new Error('应当抛');
      };
      expect(err(() => p.isAncestorOfMain(w.first)).code).toBe('TAG_URL_REWRITE');
      expect(err(() => p.tagExists('v9.10.1')).code).toBe('TAG_URL_REWRITE');
      expect(err(() => p.pushTag('v9.10.0', id)).code).toBe('TAG_URL_REWRITE');
      expect(sawNet(argv)).toBe(false);
      expect(git(b, 'tag', '-l')).toBe('');
      expect(git(c, 'tag', '-l')).toBe('');
      expect(git(w.remote, 'tag', '-l')).toBe('');
    });
    it('只配 insteadOf、只配 pushInsteadOf、配在全局作用域、键名大小写混写 → 都拒;无重写配置的对照照常', async () => {
      const w = await mkWorld();
      const other = await bare('rw-o.git');
      const p0 = portsFor(w.repo);
      expect(p0.tagExists('v9.11.0')).toBe(false); // 对照:无重写配置照常
      const cases: Array<[string, (repo: string) => Promise<Record<string, string>>]> = [
        [
          'insteadOf',
          async (repo) => (git(repo, 'config', `url.${other}.insteadOf`, 'nowhere:'), {}),
        ],
        [
          'pushInsteadOf',
          async (repo) => (git(repo, 'config', `url.${other}.pushInsteadOf`, 'nowhere:'), {}),
        ],
        [
          '大小写混写',
          async (repo) => (git(repo, 'config', `url.${other}.InsteadOf`, 'nowhere:'), {}),
        ],
        [
          '全局作用域',
          async () => {
            const f = path.join(await freshDir('gcfg'), 'config');
            await put(path.dirname(f), 'config', `[url "${other}"]\n\tinsteadOf = nowhere:\n`);
            return { GIT_CONFIG_GLOBAL: f };
          },
        ],
      ];
      for (const [name, setup] of cases) {
        const w2 = await mkWorld();
        const extra = await setup(w2.repo);
        const { exec, argv } = spyExec();
        const p = createGitPort({
          repoRoot: w2.repo,
          env: { ...genv(), ...extra },
          sign: false,
          exec,
        });
        expect(() => p.tagExists('v9.11.1'), name).toThrow(/TAG_URL_REWRITE/);
        expect(() => p.isAncestorOfMain(w2.first), name).toThrow(/TAG_URL_REWRITE/);
        expect(sawNet(argv), name).toBe(false);
      }
    });
    it('端点已固定后才出现重写配置:pushTag 仍拒(TAG_URL_REWRITE),不发起 push,远端没收到', async () => {
      const w = await mkWorld();
      const other = await bare('rw-late.git');
      const { exec, argv } = spyExec();
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
      expect(p.tagExists('v9.14.1')).toBe(false); // 端点此时已固定
      const id = p.createTag('v9.14.0', w.first);
      git(w.repo, 'config', `url.${other}.pushInsteadOf`, w.remote);
      argv.length = 0;
      expect(() => p.pushTag('v9.14.0', id)).toThrow(/TAG_URL_REWRITE/);
      expect(argv.some((a) => a[0] === 'push')).toBe(false);
      expect(git(w.remote, 'tag', '-l')).toBe('');
      expect(git(other, 'tag', '-l')).toBe('');
    });
    it('读重写配置失败(非「没有」)→ 同样拒,且不走网络', async () => {
      const w = await mkWorld();
      const broken: Exec = (cmd, args, o) =>
        args[0] === 'config'
          ? { status: 128, signal: null, stdout: '', stderr: 'bad config', error: undefined }
          : defaultExec(cmd, args, o);
      const { exec, argv } = spyExec(broken);
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
      expect(() => p.tagExists('v9.12.0')).toThrow(/TAG_URL_REWRITE/);
      expect(sawNet(argv)).toBe(false);
    });
    it('端到端:带重写配置时 releaseTag 拒 TAG_URL_REWRITE,不建 worktree、本地与远端都没有 tag', async () => {
      const w = await mkWorld();
      git(w.repo, 'config', `url.${w.remote}.insteadOf`, 'alias:');
      const calls: string[] = [];
      const wt = {
        add: () => (calls.push('add'), '/x'),
        remove: () => undefined,
      };
      const r = await releaseTag({
        tag: 'v9.13.0',
        sha: w.first,
        ports: {
          git: portsFor(w.repo),
          worktree: wt,
          gate: { run: () => ({ stage: 'passed', headSha: w.first }) },
          acceptance: {
            fetchAcceptance: () => ({ sha: w.first, result: 'PASS', scope: 'full', job: 'j' }),
          },
        },
      });
      expect(r.code).toBe('TAG_URL_REWRITE');
      expect(calls).toEqual([]);
      expect(git(w.repo, 'tag', '-l')).toBe('');
      expect(git(w.remote, 'tag', '-l')).toBe('');
    });
  });
  describe('origin 端点:旧式 remote 定义与原始配置值(拒绝都发生在任何 fetch / ls-remote / push 之前)', () => {
    const NET = ['fetch', 'ls-remote', 'push'];
    function spy(over?: Exec): { exec: Exec; argv: string[][] } {
      const argv: string[][] = [];
      const exec: Exec = (cmd, args, o) => {
        argv.push([...args]);
        return (over ?? defaultExec)(cmd, args, o);
      };
      return { exec, argv };
    }
    const sawNet = (argv: string[][]): boolean => argv.some((a) => NET.includes(a[0] ?? ''));
    const codeOf = (f: () => unknown): string | undefined => {
      try {
        f();
      } catch (e) {
        return (e as { code?: string }).code ?? 'NO_CODE';
      }
      return undefined;
    };
    const kinds: Array<[string, (abs: string) => Promise<void>]> = [
      ['普通文件', (abs) => put(path.dirname(abs), path.basename(abs), 'URL: nowhere\n')],
      ['目录', (abs) => safe.mkdirp(sb.wctx, abs)],
      [
        '悬空符号链接',
        (abs) => safe.symlink(sb.wctx, path.join(sb.dir, 'nonexistent-target'), abs),
      ],
    ];
    for (const sub of ['remotes', 'branches']) {
      for (const [kind, make] of kinds) {
        it(`$GIT_DIR/${sub}/origin 存在(${kind},lstat 任何类型)→ TAG_URL_REWRITE,零网络命令`, async () => {
          const w = await mkWorld();
          const dir = path.join(w.repo, '.git', sub);
          await safe.mkdirp(sb.wctx, dir);
          await make(path.join(dir, 'origin'));
          const { exec, argv } = spy();
          const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
          expect(codeOf(() => p.tagExists('v9.20.0'))).toBe('TAG_URL_REWRITE');
          expect(codeOf(() => p.isAncestorOfMain(w.first))).toBe('TAG_URL_REWRITE');
          const id = portsFor(w.repo).createTag('v9.20.1', w.first);
          expect(codeOf(() => p.pushTag('v9.20.1', id))).toBe('TAG_URL_REWRITE');
          expect(sawNet(argv)).toBe(false);
          expect(git(w.remote, 'tag', '-l')).toBe('');
        });
      }
    }
    it('对照:没有旧式定义的仓库照常(同一个构造)', async () => {
      const w = await mkWorld();
      const { exec } = spy();
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
      expect(p.tagExists('v9.21.0')).toBe(false);
    });
    it('URL 本身是个「像名字」的值且 branches/<该值> 存在 → 拒(git 会先按旧式 remote 名解析它)', async () => {
      const w = await mkWorld();
      git(w.repo, 'config', 'remote.origin.url', 'foo');
      await put(path.join(w.repo, '.git', 'branches'), 'foo', 'nowhere\n');
      const { exec, argv } = spy();
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
      expect(codeOf(() => p.tagExists('v9.22.0'))).toBe('TAG_URL_REWRITE');
      expect(sawNet(argv)).toBe(false);
    });
    it('URL 带尾随空格:旧式登记路径按原名检查(不 trim),branches/<含空格的名字> 存在 → 拒', async () => {
      const w = await mkWorld();
      git(w.repo, 'config', 'remote.origin.url', 'foo ');
      await put(path.join(w.repo, '.git', 'branches'), 'foo ', 'nowhere\n');
      const { exec, argv } = spy();
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
      expect(codeOf(() => p.tagExists('v9.22.1'))).toBe('TAG_URL_REWRITE');
      expect(sawNet(argv)).toBe(false);
    });
    it('编排层最终码:origin 有多条 url(include 进来的)→ releaseTag 报 TAG_URL_REWRITE,不建 worktree', async () => {
      const w = await mkWorld();
      const extra = await freshDir('inc');
      await put(extra, 'more.cfg', `[remote "origin"]\n\turl = ${w.remote}\n`);
      git(w.repo, 'config', 'include.path', path.join(extra, 'more.cfg'));
      const calls: string[] = [];
      const r = await releaseTag({
        tag: 'v9.27.0',
        sha: w.first,
        ports: {
          git: portsFor(w.repo),
          worktree: { add: () => (calls.push('add'), '/x'), remove: () => undefined },
          gate: { run: () => ({ stage: 'passed', headSha: w.first }) },
          acceptance: {
            fetchAcceptance: () => ({ sha: w.first, result: 'PASS', scope: 'full', job: 'j' }),
          },
        },
      });
      expect(r.code).toBe('TAG_URL_REWRITE');
      expect(calls).toEqual([]);
      expect(git(w.remote, 'tag', '-l')).toBe('');
    });
    it('lstat 读不出(非 ENOENT)→ 拒,不当作「没有」', async () => {
      const w = await mkWorld();
      const { exec, argv } = spy();
      const p = createGitPort({
        repoRoot: w.repo,
        env: genv(),
        sign: false,
        exec,
        lstatExists: () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        },
      });
      expect(() => p.tagExists('v9.23.0')).toThrow(/EACCES/);
      expect(thrownCode(() => p.tagExists('v9.23.0'))).toBe('TAG_URL_REWRITE');
      expect(sawNet(argv)).toBe(false);
    });
    it('旧式登记检查里 rev-parse --git-path 失败 → 同样报 TAG_URL_REWRITE(不落到别的稳定码),零网络命令', async () => {
      const w = await mkWorld();
      const { exec, argv } = spy((cmd, args, o) =>
        args[0] === 'rev-parse' &&
        args[1] === '--git-path' &&
        String(args[2]).startsWith('remotes/')
          ? { status: 128, signal: null, stdout: '', stderr: 'simulated', error: undefined }
          : defaultExec(cmd, args, o),
      );
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
      expect(thrownCode(() => p.tagExists('v9.23.1'))).toBe('TAG_URL_REWRITE');
      expect(sawNet(argv)).toBe(false);
    });
    it('原始配置值:include 进来的第二条 url → 拒(恰一条才放行),零网络命令', async () => {
      const w = await mkWorld();
      const extra = await freshDir('inc');
      await put(extra, 'more.cfg', `[remote "origin"]\n\turl = ${w.remote}\n`);
      git(w.repo, 'config', 'include.path', path.join(extra, 'more.cfg'));
      expect(git(w.repo, 'config', '--get-all', 'remote.origin.url').split('\n')).toHaveLength(2);
      const { exec, argv } = spy();
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
      expect(() => p.tagExists('v9.24.0')).toThrow(/单一/);
      expect(sawNet(argv)).toBe(false);
    });
    it('原始配置值:include 是唯一来源且只有一条 → 照常放行(include 本身不是拒绝理由)', async () => {
      const w = await mkWorld();
      git(w.repo, 'config', '--unset', 'remote.origin.url');
      const extra = await freshDir('inc');
      await put(extra, 'only.cfg', `[remote "origin"]\n\turl = ${w.remote}\n`);
      git(w.repo, 'config', 'include.path', path.join(extra, 'only.cfg'));
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false });
      expect(p.tagExists('v9.24.1')).toBe(false);
    });
    for (const [name, value] of [
      ['换行转义', 'a\nb'],
      ['制表符转义', 'a\tb'],
      ['回车', 'a\rb'],
      ['C1 控制字符 U+0085', 'a\u0085b'],
      ['行分隔符 U+2028', 'a\u2028b'],
      ['段分隔符 U+2029', 'a\u2029b'],
    ] as const) {
      it(`原始配置值带转义 / 控制字符(${name})→ 拒,零网络命令`, async () => {
        const w = await mkWorld();
        if (value.includes('\r')) {
          // 未加引号的值里 git 的配置解析器把 CR 当空白折成空格(各版本一致或不一致都不确定):
          // 直接写入带引号的字节,引号内的 CR 原样保留,读出的原始值在所有 git 版本下都确定含 CR
          const cfg = path.join(w.repo, '.git', 'config');
          git(w.repo, 'config', '--unset', 'remote.origin.url');
          await safe.writeFile(
            sb.wctx,
            cfg,
            `${readTextSync(cfg)}[remote "origin"]\n\turl = "${value}"\n`,
          );
        } else {
          git(w.repo, 'config', 'remote.origin.url', value);
        }
        // 前置断言:git 读出的原始值确实就是带该控制字符的值(否则本用例没有测到它想测的东西)
        expect(git(w.repo, 'config', '--get', 'remote.origin.url')).toBe(value);
        const { exec, argv } = spy();
        const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
        expect(() => p.tagExists('v9.25.0')).toThrow(/控制字符/);
        expect(sawNet(argv)).toBe(false);
      });
    }
    it('原始值与 get-url 输出不逐字节相等 → 拒;原始值含 U+FFFD(非 UTF-8 解码的痕迹,不能无损传回 git)→ 拒', async () => {
      const w = await mkWorld();
      const swap =
        (raw: string, getUrl?: string): Exec =>
        (cmd, args, o) => {
          if (args[0] === 'config' && args[1] === '-z') {
            return { status: 0, signal: null, stdout: `${raw}\0`, stderr: '' };
          }
          if (getUrl !== undefined && args[0] === 'remote' && args[1] === 'get-url') {
            return { status: 0, signal: null, stdout: `${getUrl}\n`, stderr: '' };
          }
          return defaultExec(cmd, args, o);
        };
      const mismatch = spy(swap('/some/repo', '/some/repo\uFFFD'));
      const p1 = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: mismatch.exec });
      expect(() => p1.tagExists('v9.26.0')).toThrow(/逐字节/);
      expect(sawNet(mismatch.argv)).toBe(false);
      const lossy = spy(swap('/some/\uFFFDrepo', '/some/\uFFFDrepo'));
      const p2 = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: lossy.exec });
      expect(() => p2.tagExists('v9.26.1')).toThrow(/非 UTF-8/);
      expect(sawNet(lossy.argv)).toBe(false);
      // 合法 UTF-8、只差尾随空格:不能靠 trim 抹平
      const spaced = spy(swap('/some/repo', '/some/repo '));
      const p4 = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: spaced.exec });
      expect(thrownCode(() => p4.tagExists('v9.26.3'))).toBe('TAG_URL_REWRITE');
      expect(() => p4.tagExists('v9.26.3')).toThrow(/逐字节/);
      expect(sawNet(spaced.argv)).toBe(false);
      const none = spy(swap('', undefined));
      const p3 = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: none.exec });
      expect(() => p3.tagExists('v9.26.2')).toThrow(/空值/);
    });
  });
  describe('ref 存在性:「未解析到」不等于「已确认不存在」', () => {
    it('本地 tag 位置上是悬空符号 ref(rev-parse 解析不出但条目在)→ tagExists 不返回 false(抛),不进到 ls-remote', async () => {
      const w = await mkWorld();
      git(w.repo, 'symbolic-ref', 'refs/tags/v9.30.0', 'refs/tags/nothere');
      const argv: string[][] = [];
      const exec: Exec = (cmd, args, o) => {
        argv.push([...args]);
        return defaultExec(cmd, args, o);
      };
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec });
      expect(() => p.tagExists('v9.30.0')).toThrow(/无法确认/);
      expect(argv.some((a) => a[0] === 'ls-remote')).toBe(false);
    });
    it('本地 tag ref 内容损坏 → 同样不当作「不存在」', async () => {
      const w = await mkWorld();
      await put(path.join(w.repo, '.git', 'refs', 'tags'), 'v9.30.1', 'not-a-sha\n');
      const p = portsFor(w.repo);
      expect(() => p.tagExists('v9.30.1')).toThrow(/无法确认/);
    });
    it('对照:确实没有 → false;有 → true', async () => {
      const w = await mkWorld();
      const p = portsFor(w.repo);
      expect(p.tagExists('v9.30.2')).toBe(false);
      git(w.repo, 'tag', 'v9.30.2');
      expect(p.tagExists('v9.30.2')).toBe(true);
    });
    it('私有 fetch ref 删除命令失败(update-ref -d 非 0)→ 抛,不因「rev-parse 解析不到」就当作已删', async () => {
      const w = await mkWorld();
      const inj = injectOnPrivateRefDelete({
        status: 1,
        signal: null,
        stdout: '',
        stderr: 'cannot lock ref',
        error: undefined,
      });
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: inj.exec });
      expect(() => p.isAncestorOfMain(w.first)).toThrow(/update-ref -d/);
      expect(inj.hits()).toBe(1);
    });
    it('私有 fetch ref 删除后仍可解析 → 抛(删除未生效)', async () => {
      const w = await mkWorld();
      const inj = injectOnPrivateRefDelete({
        status: 0,
        signal: null,
        stdout: '',
        stderr: '',
        error: undefined,
      });
      const p = createGitPort({ repoRoot: w.repo, env: genv(), sign: false, exec: inj.exec });
      expect(() => p.isAncestorOfMain(w.first)).toThrow(/删除未生效/);
      expect(inj.hits()).toBe(1);
    });
  });
  it('端到端:真实 git 端口 + 假闸 + 假验收 → 在临时仓库建 tag 并推到临时 bare;push 失败时本地回滚', async () => {
    const w = await mkWorld();
    const p = portsFor(w.repo);
    const wt = { add: () => '/x', remove: () => undefined };
    const gate = { run: () => ({ stage: 'passed', headSha: w.first }) };
    const acc = {
      fetchAcceptance: () => ({ sha: w.first, result: 'PASS', scope: 'full', job: 'j' }),
    };
    const ok1 = await releaseTag({
      tag: 'v9.4.0',
      sha: w.first,
      ports: { git: p, worktree: wt, gate, acceptance: acc },
    });
    expect(ok1).toMatchObject({ ok: true, tagged: true, pushed: true });
    expect(git(w.remote, 'rev-parse', 'v9.4.0^{commit}')).toBe(w.first);
    // 再来一次:tag 已存在 → TAG_EXISTS
    const again = await releaseTag({
      tag: 'v9.4.0',
      sha: w.first,
      ports: { git: p, worktree: wt, gate, acceptance: acc },
    });
    expect(again.code).toBe('TAG_EXISTS');
    // 真实 git push 被临时 bare 远端的 pre-receive 钩子拒绝 → 本地回滚(前置核对都已通过,走真实 pushTag)
    const w2 = await mkWorld();
    const p2 = portsFor(w2.repo);
    await put(w2.remote, 'hooks/pre-receive', '#!/bin/sh\nexit 1\n');
    await safe.chmod(sb.wctx, path.join(w2.remote, 'hooks', 'pre-receive'), 0o755);
    const acc2 = {
      fetchAcceptance: () => ({ sha: w2.first, result: 'PASS', scope: 'full', job: 'j' }),
    };
    const gate2 = { run: () => ({ stage: 'passed', headSha: w2.first }) };
    const bad = await releaseTag({
      tag: 'v9.5.0',
      sha: w2.first,
      ports: { git: p2, worktree: wt, gate: gate2, acceptance: acc2 },
    });
    expect(bad.code).toBe('TAG_PUSH_FAILED');
    expect(git(w2.remote, 'tag', '-l')).toBe('');
    expect(p2.tagExists('v9.5.0')).toBe(false);
  });
});

describe('M13-8 release-tag:真实 worktree 端口', () => {
  it('add 建出带内容的隔离检出;remove 后目录与登记项都没了', async () => {
    const w = await mkWorld();
    const parents: string[] = [];
    const wt = createWorktreePort({
      repoRoot: w.repo,
      env: genv(),
      makeTmp: () => {
        const d = parents.shift();
        if (d === undefined) throw new Error('no tmp');
        return d;
      },
    });
    const parent = await freshDir('wtparent');
    parents.push(parent);
    const dir = wt.add(w.first);
    expect(dir.startsWith(parent)).toBe(true);
    expect(readTextSync(path.join(dir, 'a.txt'))).toBe('one\n');
    expect(
      git(w.repo, 'worktree', 'list', '--porcelain')
        .split('\n')
        .filter((l) => l.startsWith('worktree ')),
    ).toHaveLength(2);
    wt.remove(dir);
    expect(existsSync(parent)).toBe(false);
    expect(
      git(w.repo, 'worktree', 'list', '--porcelain')
        .split('\n')
        .filter((l) => l.startsWith('worktree ')),
    ).toHaveLength(1);
    expect(() => wt.remove(dir)).toThrow();
  });
  it('remove 能清掉闸留下的未跟踪文件与已修改文件(目录与登记项都没了)', async () => {
    const w = await mkWorld();
    const parent = await freshDir('wtparent');
    const wt = createWorktreePort({ repoRoot: w.repo, env: genv(), makeTmp: () => parent });
    const dir = wt.add(w.first);
    await put(dir, 'junk/out.txt', 'build output\n');
    await put(dir, 'a.txt', 'modified\n');
    wt.remove(dir);
    expect(existsSync(parent)).toBe(false);
    expect(
      git(w.repo, 'worktree', 'list', '--porcelain')
        .split('\n')
        .filter((l) => l.startsWith('worktree ')),
    ).toHaveLength(1);
  });
  it('add 建出登记项后才报失败 → 回收本次的目录与登记项;别人的(已陈旧的)登记项不被动(无仓库级 prune)', async () => {
    const w = await mkWorld();
    // 别人的陈旧登记项:先登记再删掉目录
    const stale = path.join(await freshDir('stale'), 'wt');
    git(w.repo, 'worktree', 'add', '--detach', stale, w.first);
    await safe.remove(sb.wctx, stale);
    const parent = await freshDir('wtparent');
    const failAfter: Exec = (cmd, args, o) => {
      const r = defaultExec(cmd, args, o);
      return args[0] === 'worktree' && args[1] === 'add'
        ? { ...r, status: 1, stderr: 'simulated late failure' }
        : r;
    };
    const wt = createWorktreePort({
      repoRoot: w.repo,
      env: genv(),
      makeTmp: () => parent,
      exec: failAfter,
    });
    expect(() => wt.add(w.first)).toThrow(/simulated late failure/);
    expect(existsSync(parent)).toBe(false);
    const listed = git(w.repo, 'worktree', 'list', '--porcelain')
      .split('\n')
      .filter((l) => l.startsWith('worktree '));
    expect(listed.some((l) => l.endsWith('/wt') && l.includes('stale'))).toBe(true);
    expect(listed.some((l) => l.includes('wtparent'))).toBe(false);
  });
  it('add 建出登记项后才报失败,临时目录名含引号 / 空格 → 仍按完整路径认出并回收登记项', async () => {
    const w = await mkWorld();
    const parent = await freshDir('wt "q" parent');
    const failAfter: Exec = (cmd, args, o) => {
      const r = defaultExec(cmd, args, o);
      return args[0] === 'worktree' && args[1] === 'add'
        ? { ...r, status: 1, stderr: 'simulated late failure' }
        : r;
    };
    const wt = createWorktreePort({
      repoRoot: w.repo,
      env: genv(),
      makeTmp: () => parent,
      exec: failAfter,
    });
    expect(() => wt.add(w.first)).toThrow(/simulated late failure/);
    expect(existsSync(parent)).toBe(false);
    expect(
      git(w.repo, 'worktree', 'list', '--porcelain')
        .split('\n')
        .filter((l) => l.startsWith('worktree ')),
    ).toHaveLength(1);
  });
  it('worktree list 读不出 → 失败诊断里写明「无法确认登记项是否已回收」', async () => {
    const w = await mkWorld();
    const parent = await freshDir('wtparent');
    const exec: Exec = (cmd, args, o) =>
      args[0] === 'worktree' && args[1] === 'add'
        ? { status: 1, signal: null, stdout: '', stderr: 'add failed', error: undefined }
        : args[0] === 'worktree' && args[1] === 'list'
          ? { status: 128, signal: null, stdout: '', stderr: 'list failed', error: undefined }
          : defaultExec(cmd, args, o);
    const wt = createWorktreePort({ repoRoot: w.repo, env: genv(), makeTmp: () => parent, exec });
    expect(() => wt.add(w.first)).toThrow(/add failed.*无法确认登记项是否已回收/);
  });
  it('初始化中断:登记项带锁残留 → 按完整路径认出,先解锁再强制清掉,最后核对登记确已消失', async () => {
    const w = await mkWorld();
    const parent = await freshDir('wtparent');
    const interrupted: Exec = (cmd, args, o) => {
      const r = defaultExec(cmd, args, o);
      if (args[0] === 'worktree' && args[1] === 'add') {
        git(w.repo, 'worktree', 'lock', String(args[args.length - 2]));
        return { ...r, status: 1, stderr: 'interrupted' };
      }
      return r;
    };
    const wt = createWorktreePort({
      repoRoot: w.repo,
      env: genv(),
      makeTmp: () => parent,
      exec: interrupted,
    });
    expect(() => wt.add(w.first)).toThrow(/interrupted/);
    expect(existsSync(parent)).toBe(false);
    const porcelain = git(w.repo, 'worktree', 'list', '--porcelain');
    expect(porcelain.split('\n').filter((l) => l.startsWith('worktree '))).toHaveLength(1);
    expect(porcelain).not.toContain('locked');
  });
  /** 真建一个带锁的登记项:add 真的跑完(登记 + 检出),随后 `git worktree lock`,再报失败(模拟初始化被打断) */
  function lockedAfterAdd(
    repo: string,
    seen: string[][],
    over?: (args: readonly string[]) => ExecResult | undefined,
  ): Exec {
    return (cmd, args, o) => {
      if (args[0] === 'worktree') seen.push([...args]);
      const forced = over?.(args);
      if (forced !== undefined) return forced;
      const r = defaultExec(cmd, args, o);
      if (args[0] === 'worktree' && args[1] === 'add') {
        git(repo, 'worktree', 'lock', '--reason', 'initializing', String(args[args.length - 2]));
        return { ...r, status: 1, stderr: 'interrupted' };
      }
      return r;
    };
  }
  it('带锁登记项:unlock 失败时仍须靠 --force --force 清掉(单个 --force 删不掉带锁登记项,会留下登记)', async () => {
    const w = await mkWorld();
    const parent = await freshDir('wtparent');
    const seen: string[][] = [];
    const exec = lockedAfterAdd(w.repo, seen, (a) =>
      a[0] === 'worktree' && a[1] === 'unlock'
        ? { status: 1, signal: null, stdout: '', stderr: 'unlock refused' }
        : undefined,
    );
    const wt = createWorktreePort({ repoRoot: w.repo, env: genv(), makeTmp: () => parent, exec });
    let msg = '';
    try {
      wt.add(w.first);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('interrupted');
    expect(msg).not.toContain('登记项'); // 没有任何清理诊断:带锁登记项确已清掉
    expect(existsSync(parent)).toBe(false);
    const porcelain = git(w.repo, 'worktree', 'list', '--porcelain');
    expect(porcelain.split('\n').filter((l) => l.startsWith('worktree '))).toHaveLength(1);
    expect(porcelain).not.toContain('locked');
    const rm = seen.filter((a) => a[1] === 'remove');
    expect(rm).toHaveLength(1);
    expect(rm[0]?.slice(0, 4)).toEqual(['worktree', 'remove', '--force', '--force']);
  });
  it('带锁登记项:清理先 unlock 本次目录,再 remove --force --force(顺序与 argv 钉死)', async () => {
    const w = await mkWorld();
    const parent = await freshDir('wtparent');
    const seen: string[][] = [];
    const wt = createWorktreePort({
      repoRoot: w.repo,
      env: genv(),
      makeTmp: () => parent,
      exec: lockedAfterAdd(w.repo, seen),
    });
    expect(() => wt.add(w.first)).toThrow(/interrupted/);
    const added = seen.find((a) => a[1] === 'add');
    const dirArg = String(added?.[added.length - 2]);
    const idxUnlock = seen.findIndex((a) => a[1] === 'unlock');
    const idxRemove = seen.findIndex((a) => a[1] === 'remove');
    expect(idxUnlock).toBeGreaterThan(-1);
    expect(idxRemove).toBeGreaterThan(idxUnlock);
    expect(seen[idxUnlock]).toEqual(['worktree', 'unlock', dirArg]);
    expect(seen[idxRemove]).toEqual(['worktree', 'remove', '--force', '--force', dirArg]);
    expect(
      git(w.repo, 'worktree', 'list', '--porcelain')
        .split('\n')
        .filter((l) => l.startsWith('worktree ')),
    ).toHaveLength(1);
  });
  it('清理后登记项仍在(remove / unlock 都不生效)→ 失败诊断写明「登记项仍在」', async () => {
    const w = await mkWorld();
    const parent = await freshDir('wtparent');
    const stuck: Exec = (cmd, args, o) => {
      if (
        args[0] === 'worktree' &&
        (args[1] === 'remove' || args[1] === 'unlock' || args[1] === 'prune')
      )
        return { status: 1, signal: null, stdout: '', stderr: 'stuck', error: undefined };
      const r = defaultExec(cmd, args, o);
      return args[0] === 'worktree' && args[1] === 'add' ? { ...r, status: 1, stderr: 'late' } : r;
    };
    const wt = createWorktreePort({
      repoRoot: w.repo,
      env: genv(),
      makeTmp: () => parent,
      exec: stuck,
    });
    expect(() => wt.add(w.first)).toThrow(/late.*登记项仍在/);
  });
  it('只按完整规范化路径认归属:别处同名「<父目录名>/wt」的登记项不被动,也不产生清理诊断', async () => {
    const w = await mkWorld();
    const parent = await freshDir('wtparent');
    const lookalikeParent = path.join(await freshDir('elsewhere'), path.basename(parent));
    await safe.mkdirp(sb.wctx, lookalikeParent);
    const lookalike = path.join(lookalikeParent, 'wt');
    git(w.repo, 'worktree', 'add', '--detach', lookalike, w.first);
    const early: Exec = (cmd, args, o) =>
      args[0] === 'worktree' && args[1] === 'add'
        ? { status: 1, signal: null, stdout: '', stderr: 'early failure', error: undefined }
        : defaultExec(cmd, args, o);
    const wt = createWorktreePort({
      repoRoot: w.repo,
      env: genv(),
      makeTmp: () => parent,
      exec: early,
    });
    let msg = '';
    try {
      wt.add(w.first);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('early failure');
    expect(msg).not.toContain('登记项');
    expect(
      git(w.repo, 'worktree', 'list', '--porcelain')
        .split('\n')
        .filter((l) => l.startsWith('worktree ') && l.includes('elsewhere')),
    ).toHaveLength(1);
    expect(existsSync(lookalike)).toBe(true);
  });
  it('add 失败(未知提交)→ 抛,且自行回收临时目录与登记项', async () => {
    const w = await mkWorld();
    const parent = await freshDir('wtparent');
    const wt = createWorktreePort({ repoRoot: w.repo, env: genv(), makeTmp: () => parent });
    expect(() => wt.add('f'.repeat(40))).toThrow();
    expect(existsSync(parent)).toBe(false);
    expect(
      git(w.repo, 'worktree', 'list', '--porcelain')
        .split('\n')
        .filter((l) => l.startsWith('worktree ')),
    ).toHaveLength(1);
  });
  it('remove 只认本端口所建的目录', async () => {
    const w = await mkWorld();
    const wt = createWorktreePort({ repoRoot: w.repo, env: genv() });
    expect(() => wt.remove(w.repo)).toThrow();
    expect(existsSync(w.repo)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 真实闸运行器(假 exec,钉 argv / cwd / env / 顺序 / 中止)
// ---------------------------------------------------------------------------
describe('M13-8 release-tag:闸运行器(假 exec)', () => {
  const DIGEST = 'd'.repeat(64);
  const env = { PATH: '/bin', HOME: '/h' };
  interface Seen {
    cmd: string;
    args: string[];
    cwd: string;
    env: unknown;
  }
  function mkGate(
    script: (cmd: string, args: readonly string[]) => Partial<ExecResult> | undefined = () =>
      undefined,
    over: {
      tgzs?: string[];
      removeThrows?: boolean;
      listThrows?: boolean;
      verifyTree?: (i: { dir: string; sha: string }) => string | undefined;
    } = {},
  ) {
    const seen: Seen[] = [];
    const removed: string[] = [];
    const exec: Exec = (cmd, args, o) => {
      seen.push({ cmd, args: [...args], cwd: o.cwd, env: o.env });
      const given = script(cmd, args);
      if (given !== undefined) return { status: 0, signal: null, stdout: '', stderr: '', ...given };
      if (cmd === 'git' && args[0] === 'status')
        return { status: 0, signal: null, stdout: '', stderr: '' };
      if (cmd === 'git' && args[0] === 'rev-parse')
        return { status: 0, signal: null, stdout: `${SHA}\n`, stderr: '' };
      if (args.includes('print'))
        return { status: 0, signal: null, stdout: `${DIGEST}\n`, stderr: '' };
      return { status: 0, signal: null, stdout: '', stderr: '' };
    };
    const g = createGateRunner({
      env,
      exec,
      makeTmp: () => '/p/pack',
      removeTmp: (d) => {
        removed.push(d);
        if (over.removeThrows === true) throw new Error('rm busy');
      },
      verifyTree: over.verifyTree ?? (() => undefined),
      listTgz: () => {
        if (over.listThrows === true) throw new Error('list boom');
        return over.tgzs ?? ['agent-kit-0.4.0.tgz'];
      },
    });
    return { g, seen, removed };
  }
  const run = (g: ReturnType<typeof mkGate>['g']) => g.run({ dir: '/wt', tag: TAG, sha: SHA });

  it('通过:命令序列、argv、cwd、env 逐项钉死;同一 tgz 路径贯穿', () => {
    const { g, seen, removed } = mkGate();
    expect(run(g)).toEqual({ stage: 'passed', headSha: SHA });
    expect(seen.map((s) => [s.cmd, ...s.args])).toEqual([
      ['git', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      ['git', 'rev-parse', 'HEAD'],
      ['pnpm', 'install', '--frozen-lockfile', '--ignore-scripts'],
      ['pnpm', 'run', 'build'],
      ['node', 'scripts/build-payload.mjs'],
      ['node', 'scripts/check-publish.mjs', '--tag', TAG],
      ['npm', 'pack', '--ignore-scripts', '--pack-destination', '/p/pack'],
      ['node', 'scripts/tgz-digest.mjs', 'print', '/p/pack/agent-kit-0.4.0.tgz'],
      [
        'node',
        'scripts/check-release-tgz.mjs',
        '/p/pack/agent-kit-0.4.0.tgz',
        '--tag',
        TAG,
        '--sha256',
        DIGEST,
      ],
      ['node', 'scripts/tgz-digest.mjs', 'verify', '/p/pack/agent-kit-0.4.0.tgz', DIGEST],
    ]);
    for (const s of seen) {
      expect(s.cwd).toBe('/wt');
      expect(s.env).toEqual({ ...env, GIT_NO_REPLACE_OBJECTS: '1' });
    }
    expect(removed).toEqual(['/p/pack']);
  });
  it('脏树:不起任何构建命令', () => {
    const { g, seen } = mkGate((c, a) =>
      c === 'git' && a[0] === 'status' ? { stdout: ' M a.txt\0' } : undefined,
    );
    expect(run(g).stage).toBe('dirty');
    expect(seen).toHaveLength(1);
  });
  it('HEAD 与待打 sha 不符:不 install', () => {
    const { g, seen } = mkGate((c, a) =>
      c === 'git' && a[0] === 'rev-parse' ? { stdout: `${'b'.repeat(40)}\n` } : undefined,
    );
    const r = run(g);
    expect(r.stage).toBe('sha_mismatch');
    expect(r.headSha).toBe('b'.repeat(40));
    expect(seen.some((s) => s.cmd === 'pnpm')).toBe(false);
  });
  it('git status 自身失败(非 0 / 被信号杀 / 启动失败)→ gate_red,不继续', () => {
    for (const bad of [{ status: 128 }, { status: null, signal: 'SIGKILL' }, { error: 'ENOENT' }]) {
      const { g, seen } = mkGate((c, a) => (c === 'git' && a[0] === 'status' ? bad : undefined));
      expect(run(g).stage).toBe('gate_red');
      expect(seen).toHaveLength(1);
    }
  });
  it('每个失败注入点:命令序列恰好止于该点(之后一条都不跑),阶段码对,pack 目录只在创建后清理恰一次', () => {
    type Pick = (c: string, a: readonly string[]) => boolean;
    const cases: Array<{
      name: string;
      pick: Pick;
      stage: string;
      steps: number;
      packMade: boolean;
    }> = [
      {
        name: 'install',
        pick: (c, a) => c === 'pnpm' && a[0] === 'install',
        stage: 'build_failed',
        steps: 3,
        packMade: false,
      },
      {
        name: 'build',
        pick: (c, a) => c === 'pnpm' && a[1] === 'build',
        stage: 'build_failed',
        steps: 4,
        packMade: false,
      },
      {
        name: 'build-payload',
        pick: (_c, a) => a[0] === 'scripts/build-payload.mjs',
        stage: 'build_failed',
        steps: 5,
        packMade: false,
      },
      {
        name: 'check-publish',
        pick: (_c, a) => a[0] === 'scripts/check-publish.mjs',
        stage: 'gate_red',
        steps: 6,
        packMade: false,
      },
      {
        name: 'npm pack',
        pick: (c) => c === 'npm',
        stage: 'build_failed',
        steps: 7,
        packMade: true,
      },
      {
        name: 'digest print',
        pick: (_c, a) => a.includes('print'),
        stage: 'gate_red',
        steps: 8,
        packMade: true,
      },
      {
        name: 'check-release-tgz',
        pick: (_c, a) => a[0] === 'scripts/check-release-tgz.mjs',
        stage: 'gate_red',
        steps: 9,
        packMade: true,
      },
      {
        name: 'digest verify',
        pick: (_c, a) => a[0] === 'scripts/tgz-digest.mjs' && a[1] === 'verify',
        stage: 'gate_red',
        steps: 10,
        packMade: true,
      },
    ];
    for (const c of cases) {
      for (const bad of [
        { status: 1 },
        { status: null, signal: 'SIGTERM' },
        { error: 'spawn failed' },
      ]) {
        const { g, seen, removed } = mkGate((cmd, a) => (c.pick(cmd, a) ? bad : undefined));
        expect(run(g).stage, c.name).toBe(c.stage);
        expect(seen, `${c.name}: 序列止于失败点`).toHaveLength(c.steps);
        expect(c.pick(seen[c.steps - 1]?.cmd ?? '', seen[c.steps - 1]?.args ?? []), c.name).toBe(
          true,
        );
        expect(removed, c.name).toEqual(c.packMade ? ['/p/pack'] : []);
      }
    }
  });
  it('pack 目录里 tgz 数量不是恰好一个(0 / 2)→ gate_red,不跑后续检查', () => {
    for (const tgzs of [[], ['a.tgz', 'b.tgz']]) {
      const { g, seen } = mkGate(() => undefined, { tgzs });
      expect(run(g).stage).toBe('gate_red');
      expect(seen.some((s) => s.args.includes('print'))).toBe(false);
    }
  });
  it('pack 目录清理失败不覆盖原始失败:原阶段码保留并附清理诊断;原本全过则因清理失败而拒(gate_red)', async () => {
    const failPack = mkGate((c) => (c === 'npm' ? { status: 1 } : undefined), {
      removeThrows: true,
    });
    const r1 = run(failPack.g);
    expect(r1.stage).toBe('build_failed');
    expect(r1.detail).toContain('npm pack 失败');
    expect(r1.detail).toContain('pack 目录清理失败');
    const failGate = mkGate(
      (_c, a) => (a[0] === 'scripts/check-release-tgz.mjs' ? { status: 1 } : undefined),
      {
        removeThrows: true,
      },
    );
    const r2 = run(failGate.g);
    expect(r2.stage).toBe('gate_red');
    expect(r2.detail).toContain('check-release-tgz 未过');
    expect(r2.detail).toContain('pack 目录清理失败');
    const allOk = mkGate(() => undefined, { removeThrows: true });
    const r3 = run(allOk.g);
    expect(r3.stage).toBe('gate_red');
    expect(r3.detail).toContain('pack 目录清理失败');
    // 编排层:主失败码 TAG_BUILD_FAILED 不被清理失败盖成别的码
    const r0 = rig({ gate: { run: () => run(failPack.g) } });
    expect((await go(r0)).code).toBe('TAG_BUILD_FAILED');
  });
  it('pack 阶段抛错且清理也失败 → 抛出的错保留主因并附清理诊断', () => {
    const { g } = mkGate(() => undefined, { listThrows: true, removeThrows: true });
    expect(() => run(g)).toThrow(/list boom.*pack 目录清理失败/);
    const only = mkGate(() => undefined, { listThrows: true });
    expect(() => run(only.g)).toThrow(/^list boom$/);
  });
  it('摘要不是 64 位小写十六进制(空 / 大写 / 63 位 / 非 0 退出)→ gate_red', () => {
    for (const bad of [
      { stdout: '\n' },
      { stdout: `${'D'.repeat(64)}\n` },
      { stdout: `${'d'.repeat(63)}\n` },
      { status: 1, stdout: `${'d'.repeat(64)}\n` },
    ]) {
      const { g, seen } = mkGate((_c, a) => (a.includes('print') ? bad : undefined));
      expect(run(g).stage).toBe('gate_red');
      expect(seen.some((s) => s.args[0] === 'scripts/check-release-tgz.mjs')).toBe(false);
    }
  });
  it('只用注入的 env(不夹带进程环境):每次调用拿到的就是构造时给的那张表', () => {
    const { g, seen } = mkGate();
    run(g);
    expect(new Set(seen.map((s) => s.env)).size).toBe(1);
    expect(seen[0]?.env).toEqual({ PATH: '/bin', HOME: '/h', GIT_NO_REPLACE_OBJECTS: '1' });
  });
});

// ---------------------------------------------------------------------------
// W10a S4:稀疏检出与闸脚本绑定 blob(W0-44 第 15 条)
// ---------------------------------------------------------------------------
describe('W10a S4:闸运行器接线(假核验件)', () => {
  const ok = (stdout = ''): ExecResult => ({ status: 0, signal: null, stdout, stderr: '' });
  function mk(verifyTree: (i: { dir: string; sha: string }) => string | undefined) {
    const seen: string[] = [];
    const exec: Exec = (cmd, args) => {
      seen.push([cmd, ...args].join(' '));
      if (cmd === 'git' && args[0] === 'rev-parse') return ok(`${SHA}\n`);
      if (args.includes('print')) return ok(`${'d'.repeat(64)}\n`);
      return ok();
    };
    const g = createGateRunner({
      env: { PATH: '/bin' },
      exec,
      makeTmp: () => '/p/pack',
      removeTmp: () => undefined,
      listTgz: () => ['a.tgz'],
      verifyTree,
    });
    return { g, seen };
  }
  const run = (g: ReturnType<typeof mk>['g']) => g.run({ dir: '/wt', tag: TAG, sha: SHA });
  it('核验拒绝(构建前):gate_red,原因进 detail,不起 pnpm / node / npm', () => {
    const { g, seen } = mk(() => '原因-X');
    const r = run(g);
    expect(r.stage).toBe('gate_red');
    expect(r.detail).toContain('原因-X');
    expect(seen.some((s) => /^(pnpm|node|npm) /.test(s))).toBe(false);
  });
  it('核验在 status 与 HEAD 之后、构建之前被调用,收到 dir 与 sha;通过时整条闸照常跑完', () => {
    const calls: Array<{ dir: string; sha: string }> = [];
    const { g, seen } = mk((i) => {
      calls.push(i);
      return undefined;
    });
    expect(run(g)).toEqual({ stage: 'passed', headSha: SHA });
    expect(calls).toEqual([
      { dir: '/wt', sha: SHA, exec: expect.anything(), env: expect.anything() },
      { dir: '/wt', sha: SHA, exec: expect.anything(), env: expect.anything() },
    ]);
    expect(seen.findIndex((s) => s.startsWith('pnpm install'))).toBeGreaterThan(
      seen.findIndex((s) => s === 'git rev-parse HEAD'),
    );
  });
  it('构建之后、check-publish 之前再核一次:第二次拒绝 → 已构建但 check-publish 及之后一条都不跑', () => {
    let n = 0;
    const { g, seen } = mk(() => (++n === 2 ? '构建后被改' : undefined));
    const r = run(g);
    expect(r.stage).toBe('gate_red');
    expect(r.detail).toContain('构建后被改');
    expect(seen.some((s) => s.startsWith('pnpm run build'))).toBe(true);
    expect(seen.some((s) => s.includes('check-publish'))).toBe(false);
    expect(seen.some((s) => s.startsWith('npm pack'))).toBe(false);
  });
  it('核验自身抛错 → 闸运行器不吞(核心报 TAG_GATE_RED),且一条构建命令都没起', () => {
    const { g, seen } = mk(() => {
      throw new Error('verify boom');
    });
    expect(() => run(g)).toThrow('verify boom');
    expect(seen.some((s) => /^(pnpm|node|npm) /.test(s))).toBe(false);
  });
});

describe('W10a S4:真实 git 检出核验(verifyWorktreeBinding)', () => {
  const FILES: Record<string, string> = {
    'scripts/build-payload.mjs': "import { x } from './lib/a.mjs';\nexport default x;\n",
    'scripts/check-publish.mjs': "import { y } from './lib/b.mjs';\nexport default y;\n",
    'scripts/tgz-digest.mjs': 'export const d = 1;\n',
    'scripts/check-release-tgz.mjs': "import './extra/c.mjs';\nexport const r = 1;\n",
    'scripts/extra/c.mjs': 'export const c = 1;\n',
    'scripts/lib/a.mjs': 'export const x = 1;\n',
    'scripts/lib/b.mjs': 'export const y = 2;\n',
    'scripts/lib/unused.mjs': 'export const u = 3;\n',
    RELEASE_FREEZE: 'frozen\n',
  };
  async function gateWorld(
    over: (repo: string) => Promise<void> | void = () => undefined,
    files: Record<string, string> = FILES,
  ): Promise<World> {
    const w = await mkWorld();
    for (const [rel, text] of Object.entries(files)) await put(w.repo, rel, text);
    await over(w.repo);
    git(w.repo, 'add', '-A');
    git(w.repo, 'commit', '-q', '-m', 'gate files');
    git(w.repo, 'push', '-q', 'origin', 'main');
    return w;
  }
  const head = (repo: string) => git(repo, 'rev-parse', 'HEAD');
  /** 在源仓库上 worktree add(可带 -c 配置);返回检出目录 */
  function checkout(repo: string, sha: string, ...cfg: string[]): string {
    const dir = path.join(sb.dir, `chk-${++seq}`);
    git(repo, ...cfg, 'worktree', 'add', '--detach', dir, sha);
    return dir;
  }
  const verify = (dir: string, sha: string) =>
    verifyWorktreeBinding({
      dir,
      sha,
      exec: defaultExec,
      env: { ...genv(), GIT_NO_REPLACE_OBJECTS: '1' },
    });
  /** 期望被拒:先断言返回的是原因字符串(核验被放行时失败为断言,而不是对 undefined 取字段的 TypeError),再交给 toMatch */
  const refused = (dir: string, sha: string): string => {
    const r: unknown = verify(dir, sha);
    expect(typeof r, '核验应返回拒绝原因').toBe('string');
    return String(r);
  };

  it('对照:完整、普通 blob、未动 → 通过(其余用例的拒绝都不是因为夹具本身有问题)', async () => {
    const w = await gateWorld();
    const sha = head(w.repo);
    expect(verify(checkout(w.repo, sha), sha)).toBeUndefined();
  });
  it('稀疏检出:源 worktree 省略 RELEASE_FREEZE,继承后 status 干净、HEAD = sha、文件缺失,核验仍拒', async () => {
    const w = await gateWorld();
    const sha = head(w.repo);
    git(w.repo, 'sparse-checkout', 'set', '--no-cone', '/*', '!/RELEASE_FREEZE');
    const dir = checkout(w.repo, sha);
    // 前提:这正是被绕过的情形
    expect(git(dir, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(sha);
    expect(existsSync(path.join(dir, 'RELEASE_FREEZE'))).toBe(false);
    expect(refused(dir, sha)).toMatch(/sparse-checkout/);
  });
  it('skip-worktree 标志(配置里没开 sparse)也拒;assume-unchanged 同', async () => {
    const w = await gateWorld();
    const sha = head(w.repo);
    const d1 = checkout(w.repo, sha);
    git(d1, 'update-index', '--skip-worktree', 'RELEASE_FREEZE');
    expect(refused(d1, sha)).toMatch(/非常规标志/);
    const d2 = checkout(w.repo, sha);
    git(d2, 'update-index', '--assume-unchanged', 'scripts/lib/a.mjs');
    expect(refused(d2, sha)).toMatch(/非常规标志/);
  });
  it('索引文件集合与树不一致(索引里多一个 / 少一个条目)→ 拒', async () => {
    const w = await gateWorld();
    const sha = head(w.repo);
    const d1 = checkout(w.repo, sha);
    git(d1, 'rm', '-q', '--cached', 'scripts/lib/unused.mjs');
    expect(refused(d1, sha)).toMatch(/文件集合/);
    const d2 = checkout(w.repo, sha);
    await safe.writeFile(sb.wctx, path.join(d2, 'extra.txt'), 'x');
    git(d2, 'add', 'extra.txt');
    expect(refused(d2, sha)).toMatch(/文件集合/);
  });
  it('提交里的闸入口是指向检出外的符号链接:status 干净 + HEAD = sha 但核验拒(不是普通 blob)', async () => {
    const outside = path.join(sb.dir, `outside-${++seq}.mjs`);
    await safe.writeFile(sb.wctx, outside, 'export const evil = 1;\n');
    const w = await gateWorld(async (repo) => {
      await safe.remove(sb.wctx, path.join(repo, 'scripts/check-release-tgz.mjs'));
      await safe.symlink(sb.wctx, outside, path.join(repo, 'scripts/check-release-tgz.mjs'));
    });
    const sha = head(w.repo);
    const dir = checkout(w.repo, sha);
    expect(git(dir, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(sha);
    expect(refused(dir, sha)).toMatch(/check-release-tgz\.mjs.*不是普通 blob/);
  });
  it('scripts/lib 下的符号链接(即使没被 import)与 core.symlinks=false 的检出(链接退化成文本文件)都拒', async () => {
    const w = await gateWorld(async (repo) => {
      await safe.symlink(
        sb.wctx,
        path.join(sb.dir, 'link-target.txt'),
        path.join(repo, 'scripts/lib/link.mjs'),
      );
    });
    const sha = head(w.repo);
    expect(refused(checkout(w.repo, sha), sha)).toMatch(/lib\/link\.mjs.*不是普通 blob/);
    const flat = checkout(w.repo, sha, '-c', 'core.symlinks=false');
    expect(refused(flat, sha)).toMatch(/lib\/link\.mjs.*不是普通 blob/);
  });
  it('提交里入口是子模块条目(mode 160000)→ 拒', async () => {
    const w = await gateWorld();
    git(w.repo, 'rm', '-q', 'scripts/tgz-digest.mjs');
    git(w.repo, 'update-index', '--add', '--cacheinfo', `160000,${w.first},scripts/tgz-digest.mjs`);
    git(w.repo, 'commit', '-q', '-m', 'gitlink');
    const sha = head(w.repo);
    expect(refused(checkout(w.repo, sha), sha)).toMatch(/tgz-digest\.mjs.*不是普通 blob/);
  });
  it('文件内容被改(未提交):入口与 import 闭包里的模块各一例 → 拒(内容与 blob 不一致)', async () => {
    const w = await gateWorld();
    const sha = head(w.repo);
    const d1 = checkout(w.repo, sha);
    await safe.appendFile(sb.wctx, path.join(d1, 'scripts/check-publish.mjs'), '// tamper\n');
    expect(refused(d1, sha)).toMatch(/check-publish\.mjs.*不一致/);
    const d2 = checkout(w.repo, sha);
    await safe.appendFile(sb.wctx, path.join(d2, 'scripts/lib/a.mjs'), '// tamper\n');
    expect(refused(d2, sha)).toMatch(/lib\/a\.mjs.*不一致/);
    const d3 = checkout(w.repo, sha);
    await safe.appendFile(sb.wctx, path.join(d3, 'scripts/extra/c.mjs'), '// tamper\n'); // lib 之外、仅靠 import 闭包才纳入
    expect(refused(d3, sha)).toMatch(/extra\/c\.mjs.*不一致/);
  });
  it('import 的本地模块不在目标提交里 → 拒;import 指向检出外 → 拒', async () => {
    const w1 = await gateWorld(undefined, {
      ...FILES,
      'scripts/tgz-digest.mjs': "import './nope.mjs';\n",
    });
    const s1 = head(w1.repo);
    expect(refused(checkout(w1.repo, s1), s1)).toMatch(/nope\.mjs.*不在目标提交/);
    const w2 = await gateWorld(undefined, {
      ...FILES,
      'scripts/tgz-digest.mjs': "import '../../outside.mjs';\n",
    });
    const s2 = head(w2.repo);
    expect(refused(checkout(w2.repo, s2), s2)).toMatch(/检出外/);
  });
  it('其它字面量加载形态(require / 无替换模板字面量 / 夹注释的 import)同样进入绑定闭包:篡改被引用模块 → 拒', async () => {
    const forms = [
      "const r = require('./extra/c.mjs');\n",
      'await import(`./extra/c.mjs`);\n',
      "import /* c */ './extra/c.mjs';\n",
      "createRequire(import.meta.url)('./extra/c.mjs');\n",
    ];
    for (const line of forms) {
      const w = await gateWorld(undefined, {
        ...FILES,
        'scripts/check-release-tgz.mjs': line,
      });
      const sha = head(w.repo);
      const dir = checkout(w.repo, sha);
      expect(verify(dir, sha), line).toBeUndefined();
      await safe.appendFile(sb.wctx, path.join(dir, 'scripts/extra/c.mjs'), '// tamper\n');
      expect(refused(dir, sha), line).toMatch(/extra\/c\.mjs.*不一致/);
    }
  });
  it('字符串里的注释符号与路径里的 $ 骗不过扫描:篡改被引用模块 → 拒(扫原文,不剥注释)', async () => {
    const forms: Array<[string, string]> = [
      ['const a = "/*";\nimport \'./extra/c.mjs\';\nconst b = "*/";\n', 'scripts/extra/c.mjs'],
      ['const a = "foo//bar"; import \'./extra/c.mjs\';\n', 'scripts/extra/c.mjs'],
      ["import './extra/$c.mjs';\n", 'scripts/extra/$c.mjs'],
    ];
    for (const [line, dep] of forms) {
      const w = await gateWorld(undefined, {
        ...FILES,
        'scripts/check-release-tgz.mjs': line,
        [dep]: 'export const c = 1;\n',
      });
      const sha = head(w.repo);
      const dir = checkout(w.repo, sha);
      expect(verify(dir, sha), line).toBeUndefined();
      await safe.appendFile(sb.wctx, path.join(dir, dep), '// tamper\n');
      expect(refused(dir, sha), line).toMatch(/extra\/\$?c\.mjs.*不一致/);
    }
  });
  it('注释里的相对说明符也核验:指向树里没有的文件 → 拒(宁可误拒);目标恰为 .. → 拒为检出外', async () => {
    const w = await gateWorld(undefined, {
      ...FILES,
      'scripts/check-release-tgz.mjs': "// import './extra/gone.mjs';\nexport const r = 1;\n",
    });
    const sha = head(w.repo);
    expect(refused(checkout(w.repo, sha), sha)).toMatch(/extra\/gone\.mjs/);
    const w2 = await gateWorld(undefined, {
      ...FILES,
      'scripts/tgz-digest.mjs': "import '../..';\n",
    });
    const s2 = head(w2.repo);
    expect(refused(checkout(w2.repo, s2), s2)).toMatch(/检出外/);
  });
  it('sha 不是完整小写十六进制 → 拒(不把它交给 git 当选项)', async () => {
    const w = await gateWorld();
    const dir = checkout(w.repo, head(w.repo));
    for (const bad of ['--all', 'HEAD', 'A'.repeat(40), '']) {
      expect(refused(dir, bad), bad).toMatch(/sha/);
    }
  });
  it('闸入口缺失(旧提交没有该脚本)→ 拒', async () => {
    const files = { ...FILES };
    delete files['scripts/tgz-digest.mjs'];
    const w = await gateWorld(undefined, files);
    const sha = head(w.repo);
    expect(refused(checkout(w.repo, sha), sha)).toMatch(/tgz-digest\.mjs.*不在目标提交/);
  });
  it('磁盘上文件被换成指向同字节外部文件的符号链接 / 硬链接 → 拒(字节相同也不行)', async () => {
    const w = await gateWorld();
    const sha = head(w.repo);
    const same = path.join(sb.dir, `same-${++seq}.mjs`);
    await safe.writeFile(sb.wctx, same, FILES['scripts/lib/a.mjs'] ?? '');
    const d1 = checkout(w.repo, sha);
    await safe.remove(sb.wctx, path.join(d1, 'scripts/lib/a.mjs'));
    await safe.symlink(sb.wctx, same, path.join(d1, 'scripts/lib/a.mjs'));
    expect(refused(d1, sha)).toMatch(/lib\/a\.mjs.*真实路径/);
    const d2 = checkout(w.repo, sha);
    await safe.remove(sb.wctx, path.join(d2, 'scripts/lib/a.mjs'));
    await safe.hardlink(sb.wctx, same, path.join(d2, 'scripts/lib/a.mjs'));
    expect(refused(d2, sha)).toMatch(/lib\/a\.mjs.*硬链接/);
  });
  it('磁盘上文件被换成同名目录 → 拒,原因是「不是普通文件」(不靠读目录时的 EISDIR 碰巧失败)', async () => {
    const w = await gateWorld();
    const sha = head(w.repo);
    const dir = checkout(w.repo, sha);
    await safe.remove(sb.wctx, path.join(dir, 'scripts/lib/a.mjs'));
    await safe.mkdirp(sb.wctx, path.join(dir, 'scripts/lib/a.mjs'));
    expect(refused(dir, sha)).toMatch(/lib\/a\.mjs.*不是可信的普通文件.不是普通文件/);
  });
  it('readBound 直接钉住三道防线:符号链接(O_NOFOLLOW → ELOOP)、非普通文件、多硬链接;普通文件返回原字节', async () => {
    const d = await freshDir('rb');
    await put(d, 'f.txt', 'bytes\n');
    expect(readBound(path.join(d, 'f.txt')).toString('utf8')).toBe('bytes\n');
    await safe.symlink(sb.wctx, path.join(d, 'f.txt'), path.join(d, 'l.txt'));
    expect(() => readBound(path.join(d, 'l.txt'))).toThrow(/ELOOP/);
    await safe.mkdirp(sb.wctx, path.join(d, 'sub'));
    expect(() => readBound(path.join(d, 'sub'))).toThrow(/不是普通文件/);
    await safe.hardlink(sb.wctx, path.join(d, 'f.txt'), path.join(d, 'h.txt'));
    expect(() => readBound(path.join(d, 'h.txt'))).toThrow(/硬链接/);
  });
  it('入口所在目录被换成符号链接(指向内容相同的外部目录)→ 拒(真实路径不在原位)', async () => {
    const w = await gateWorld();
    const sha = head(w.repo);
    const dir = checkout(w.repo, sha);
    const copy = await freshDir('libcopy');
    for (const f of ['a', 'b', 'unused'])
      await put(copy, `${f}.mjs`, FILES[`scripts/lib/${f}.mjs`] ?? '');
    await safe.remove(sb.wctx, path.join(dir, 'scripts/lib'));
    await safe.symlink(sb.wctx, copy, path.join(dir, 'scripts/lib'));
    expect(refused(dir, sha)).toMatch(/真实路径/);
  });
  it('读取失败一律拒且不抛:git 命令失败 / 目录不存在', async () => {
    const w = await gateWorld();
    const sha = head(w.repo);
    expect(refused(path.join(sb.dir, 'no-such-dir'), sha)).toMatch(/\S/);
    expect(refused(checkout(w.repo, sha), 'f'.repeat(40))).toMatch(/ls-tree/);
  });
});

describe('W10a S4:编排层回归(真实 git / worktree 端口 + 真实核验;构建与闸命令用假件)', () => {
  const DIG = 'c'.repeat(64);
  const GATE_FILES: Record<string, string> = {
    'scripts/build-payload.mjs': 'export const a = 1;\n',
    'scripts/check-publish.mjs': 'export const b = 1;\n',
    'scripts/tgz-digest.mjs': 'export const c = 1;\n',
    'scripts/check-release-tgz.mjs': 'export const d = 1;\n',
    'scripts/lib/m.mjs': 'export const m = 1;\n',
    RELEASE_FREEZE: 'frozen\n',
  };
  async function prepare(
    mutate: (repo: string) => Promise<void> | void = () => undefined,
  ): Promise<{ w: World; sha: string }> {
    const w = await mkWorld();
    for (const [rel, text] of Object.entries(GATE_FILES)) await put(w.repo, rel, text);
    await mutate(w.repo);
    git(w.repo, 'add', '-A');
    git(w.repo, 'commit', '-q', '-m', 'gate');
    git(w.repo, 'push', '-q', 'origin', 'main');
    return { w, sha: git(w.repo, 'rev-parse', 'HEAD') };
  }
  function ports(w: World, sha: string, packDir: string) {
    const fake: string[] = [];
    // git 走真实执行(状态 / HEAD / 核验都是真的);pnpm / node / npm 是假件,只记录
    const exec: Exec = (cmd, args, o) => {
      if (cmd === 'git') return defaultExec(cmd, args, o);
      fake.push([cmd, ...args].join(' '));
      return {
        status: 0,
        signal: null,
        stdout: args.includes('print') ? `${DIG}\n` : '',
        stderr: '',
      };
    };
    const env = genv();
    return {
      fake,
      ports: {
        git: createGitPort({ repoRoot: w.repo, env, sign: false }),
        worktree: createWorktreePort({ repoRoot: w.repo, env }),
        gate: createGateRunner({
          env,
          exec,
          makeTmp: () => packDir,
          removeTmp: () => undefined,
          listTgz: () => ['a.tgz'],
        }),
        acceptance: {
          fetchAcceptance: () => ({ sha, result: 'PASS', scope: 'full', job: 'j' }),
        },
      },
    };
  }
  const noTag = (w: World, tag: string): void => {
    expect(git(w.repo, 'tag', '--list', tag)).toBe('');
    expect(git(w.remote, 'tag', '--list', tag)).toBe('');
  };

  it('对照:完整检出 → 全部核验通过,tag 创建并推送', async () => {
    const { w, sha } = await prepare();
    const p = ports(w, sha, await freshDir('pack'));
    const r = await releaseTag({ tag: 'v9.5.0', sha, ports: p.ports });
    expect(r.ok).toBe(true);
    expect(git(w.remote, 'rev-parse', 'v9.5.0^{commit}')).toBe(sha);
  });
  it('提交含 RELEASE_FREEZE、源检出稀疏地省略它 → TAG_GATE_RED,不建 tag(本地与远端),构建命令一条未起', async () => {
    const { w, sha } = await prepare();
    git(w.repo, 'sparse-checkout', 'set', '--no-cone', '/*', '!/RELEASE_FREEZE');
    expect(existsSync(path.join(w.repo, 'RELEASE_FREEZE'))).toBe(false);
    const p = ports(w, sha, await freshDir('pack'));
    const r = await releaseTag({ tag: 'v9.5.1', sha, ports: p.ports });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('TAG_GATE_RED');
    expect(r.message).toMatch(/sparse-checkout/);
    expect(p.fake).toEqual([]);
    noTag(w, 'v9.5.1');
  });
  it('提交里 check-release-tgz.mjs 是指向外部的符号链接 → TAG_GATE_RED,不建 tag', async () => {
    const outside = path.join(sb.dir, `ext-${++seq}.mjs`);
    await safe.writeFile(sb.wctx, outside, 'process.exit(0);\n');
    const { w, sha } = await prepare(async (repo) => {
      await safe.remove(sb.wctx, path.join(repo, 'scripts/check-release-tgz.mjs'));
      await safe.symlink(sb.wctx, outside, path.join(repo, 'scripts/check-release-tgz.mjs'));
    });
    const p = ports(w, sha, await freshDir('pack'));
    const r = await releaseTag({ tag: 'v9.5.2', sha, ports: p.ports });
    expect(r.code).toBe('TAG_GATE_RED');
    expect(r.message).toMatch(/不是普通 blob/);
    expect(p.fake).toEqual([]);
    noTag(w, 'v9.5.2');
  });
  it('构建期间(第一次核验之后)闸脚本被改写 → 在跑 check-publish 之前被第二次核验拦下,不建 tag', async () => {
    const { w, sha } = await prepare();
    const p = ports(w, sha, await freshDir('pack'));
    // 假的 pnpm run build 改写 worktree 里的闸脚本(模拟构建步骤篡改)
    const exec: Exec = (cmd, args, o) => {
      if (cmd === 'git') return defaultExec(cmd, args, o);
      p.fake.push([cmd, ...args].join(' '));
      if (cmd === 'pnpm' && args[1] === 'build') {
        defaultExec('sh', ['-c', "echo '// build tamper' >> scripts/lib/m.mjs"], o);
      }
      return {
        status: 0,
        signal: null,
        stdout: args.includes('print') ? `${DIG}\n` : '',
        stderr: '',
      };
    };
    const env = genv();
    const packDir = await freshDir('pack');
    const gate = createGateRunner({
      env,
      exec,
      makeTmp: () => packDir,
      removeTmp: () => undefined,
      listTgz: () => ['a.tgz'],
    });
    const r = await releaseTag({ tag: 'v9.5.3', sha, ports: { ...p.ports, gate } });
    expect(r.code).toBe('TAG_GATE_RED');
    expect(p.fake.some((c) => c.includes('check-publish'))).toBe(false);
    noTag(w, 'v9.5.3');
  });
});

// ---------------------------------------------------------------------------
// ③ CLI 子进程
// ---------------------------------------------------------------------------
describe('M13-8 release-tag:CLI(子进程,临时仓库)', () => {
  async function emptyBin(): Promise<string> {
    return freshDir('emptybin');
  }
  /** PATH 目录里放一个会留标记的假 git:CLI 若在拒绝前调用了 git(哪怕忽略失败),标记就会出现 */
  async function probeBin(): Promise<{ bin: string; marker: string }> {
    const bin = await freshDir('probebin');
    const marker = path.join(sb.dir, `probe-called-${++seq}`);
    await put(bin, 'git', `#!/bin/sh\necho called > '${marker}'\nexit 1\n`);
    await safe.chmod(sb.wctx, path.join(bin, 'git'), 0o755);
    return { bin, marker };
  }
  const run = (args: string[], cwd: string, pathDir: string) =>
    spawnTool(process.execPath, [SCRIPT, ...args], cwd, { HOME: sb.home, PATH: pathDir });

  it('默认组装:无验收取数口 → 退 1 + TAG_ACCEPTANCE_UNWIRED;拒绝发生在任何 git 调用之前(PATH 里的假 git 留标记,标记必须不存在)', async () => {
    const w = await mkWorld();
    const { bin, marker } = await probeBin();
    const r = run(['--repo', w.repo, TAG, w.first], w.repo, bin);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('TAG_ACCEPTANCE_UNWIRED');
    expect(existsSync(marker)).toBe(false);
    expect(r.stderr).not.toMatch(/TAG_(NOT_ON_MAIN|EXISTS|COMMIT_UNKNOWN)/);
    expect(git(w.repo, 'tag', '-l')).toBe('');
    expect(git(w.remote, 'tag', '-l')).toBe('');
  });
  it('--dry-run 同样恒拒(没有验收口就没有可放行的路径)', async () => {
    const w = await mkWorld();
    const r = run(['--repo', w.repo, '--dry-run', TAG, w.first], w.repo, await emptyBin());
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('TAG_ACCEPTANCE_UNWIRED');
  });
  it('正常 PATH 下同样退 1,临时仓库与远端都没有新 tag', async () => {
    const w = await mkWorld();
    const r = run(['--repo', w.repo, TAG, w.first], w.repo, SAFE_PATH);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('TAG_ACCEPTANCE_UNWIRED');
    expect(git(w.repo, 'tag', '-l')).toBe('');
    expect(git(w.remote, 'tag', '-l')).toBe('');
  });
  it('用法错 → 退 2:缺参 / 多参 / 未知选项 / --repo 缺值', async () => {
    const w = await mkWorld();
    const bin = await emptyBin();
    for (const args of [[], [TAG], [TAG, w.first, 'x'], ['--nope', TAG, w.first], ['--repo']]) {
      const r = run(args, w.repo, bin);
      expect(r.status, args.join(' ')).toBe(2);
    }
  });
});
