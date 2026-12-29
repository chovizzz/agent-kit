/**
 * KW7 7b 同源闸(CONTRACT §21.9「同源与不留密」,M-DIST-DOC-WALK-SYNC):INSTALL 里标了号的命令块与 YAML 编辑块
 * = 走通计划里出现的编号;「harness 代做」与「不执行」两个集合各自钉住;走通脚本只经 walk-steps.mjs 取命令。
 * 另核编辑块落在 `kw init --fixture` 的真实骨架上各恰好命中一次,改完是合法 YAML 且字段到位。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { checkStorageApproval } from '../../src/approval/check.js';
import { remoteTargetIdOf } from '../../src/cli/remote-wiring.js';
import { renderSkeleton } from '../../src/init/init.js';
import { NOW, cfgEnv } from '../helpers/cfg-env.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { applyEdit } from './walk/walk-edit.mjs';
import { claudeArgvProblems } from './walk/walk-scan.mjs';
import { EDITS, HARNESS_DONE, NO_WALK, PLAN } from './walk/walk-plan.mjs';
import { parseInstall, resolve, subsFrom, syncProblems } from './walk/walk-steps.mjs';

const INSTALL = readFileSync(join(PKG_ROOT, 'docs', 'INSTALL.md'), 'utf8');
const RUN_SH = readFileSync(join(PKG_ROOT, 'test', 'install', 'walk', 'run.sh'), 'utf8');

const SUBS: Record<string, string> = {
  tgz: '/opt/kw-dist/kw.tgz',
  host: 'store.example.invalid',
  gateway: 'https://gw.example.invalid/v1',
  account: 'walk-acct',
  extract_model: 'm-x',
  verify_model: 'm-v',
  curate_model: 'm-c',
  approved_by: 'walk-harness',
  approved_on: '2026-12-23',
  expires_at: '2027-10-20T00:00:00Z',
  snapshot_id: 'snap-1',
};

const stepBlock = (id: string, cmd: string): string =>
  `\n<!-- kw-step: ${id} -->\n\`\`\`sh\n${cmd}\n\`\`\`\n`;

describe('M-DIST-DOC-WALK-SYNC:INSTALL 命令块 = 走通脚本执行的命令', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-DOC-WALK-SYNC
  it('真实 INSTALL 与计划零差异', () => {
    expect(syncProblems(INSTALL)).toEqual([]);
  });

  it('不是空转:命令块、编辑块、代做与不执行集合都非空,且覆盖 §21.9 点名的命令', () => {
    const d = parseInstall(INSTALL);
    expect(d.problems).toEqual([]);
    expect([...d.manual].sort()).toEqual([...HARNESS_DONE].sort());
    expect([...d.nowalk]).toEqual([...NO_WALK]);
    expect([...d.edits.keys()].sort()).toEqual(Object.keys(EDITS).sort());
    const cmds = [...d.steps.values()];
    for (const want of [
      'npm i -g --offline <tgz>',
      'kw --version',
      'kw init --name demo --fixture',
      'kw build --estimate --config ~/.kw/demo/kw.yaml',
      'kw build --config ~/.kw/demo/kw.yaml',
      'kw status --config ~/.kw/demo/kw.yaml',
      'kw build --rebuild <snapshot_id> --config ~/.kw/demo/kw.yaml',
      'kw setup ssh <host> --config ~/.kw/demo/kw.yaml',
      'kw pull --config ~/.kw/demo/kw.yaml',
      'kw mcp --config ~/.kw/demo/kw.yaml',
      'claude mcp add --scope user kw-demo -- kw mcp --config ~/.kw/demo/kw.yaml',
      'kw status --remote --config ~/.kw/demo/kw.yaml',
      'kw remote-purge --confirm demo --config ~/.kw/demo/kw.yaml',
      'kw setup cloudflare --config ~/.kw/demo/kw.yaml --read-id-env KW_CF_READ_ID --read-secret-env KW_CF_READ_SECRET',
      'kw setup cloudflare --check --config ~/.kw/demo/kw.yaml',
      'kw setup cloudflare --revoke <token_id> --config ~/.kw/demo/kw.yaml',
    ])
      expect(cmds).toContain(want);
    expect(PLAN['c2']?.['a']?.filter((x) => x === 'setup-ssh')).toHaveLength(2);
    expect(PLAN['c2']?.['b']).toEqual(expect.arrayContaining(['mcp-register', 'skill-copy']));
    expect(PLAN['c2']?.['revoke']).toEqual(['status-remote', 'remote-purge', 'status-purged']);
    expect(PLAN['cf']?.['client']?.filter((x) => x === 'setup-cloudflare')).toHaveLength(2);
    expect(PLAN['cf']?.['client']).toEqual(
      expect.arrayContaining(['build', 'pull', 'cf-revoke', 'setup-cloudflare-check']),
    );
  });

  it('负例:文档多一步而计划不跑 -> doc_only', () => {
    expect(syncProblems(INSTALL + stepBlock('extra-step', 'kw status'))).toContain(
      'doc_only:extra-step',
    );
  });

  it('负例:计划多跑一步而文档没有 -> walk_only', () => {
    const plan = { ...PLAN, c1: { client: [...(PLAN['c1']?.['client'] ?? []), 'ghost'] } };
    expect(syncProblems(INSTALL, { plan })).toContain('walk_only:ghost');
  });

  it('负例:文档删掉一个计划要跑的块 -> walk_only', () => {
    const md = INSTALL.replace(stepBlock('pull', 'kw pull --config ~/.kw/demo/kw.yaml'), '\n');
    expect(md).not.toBe(INSTALL);
    expect(syncProblems(md)).toContain('walk_only:pull');
  });

  it('负例:没有标记的代码块、步骤块多于一行、标记后面不是代码块', () => {
    expect(syncProblems(INSTALL + '\n```sh\nkw build\n```\n')).toEqual(
      expect.arrayContaining([expect.stringMatching(/^unmarked_block:/)]),
    );
    expect(syncProblems(INSTALL + '\n<!-- kw-step: two -->\n```sh\nkw a\nkw b\n```\n')).toContain(
      'step_lines:two',
    );
    expect(syncProblems(INSTALL + '\n<!-- kw-step: lonely -->\ntext\n')).toContain(
      'dangling_marker:lonely',
    );
  });

  it('负例:代做集合与不执行集合两边各自不一致', () => {
    expect(syncProblems(INSTALL + '\n<!-- kw-manual: new-thing -->\n- x\n')).toContain(
      'manual_doc_only:new-thing',
    );
    expect(syncProblems(INSTALL, { harnessDone: [...HARNESS_DONE, 'more'] })).toContain(
      'manual_walk_only:more',
    );
    expect(syncProblems(INSTALL, { noWalk: [] })).toContain('nowalk_doc_only:registry-install');
  });

  it('负例:编辑块没有落法、落法没人用、占位符不在登记表', () => {
    const edits = { ...EDITS } as Record<string, unknown>;
    delete edits['edit-storage'];
    expect(syncProblems(INSTALL, { edits })).toContain('edit_op_missing:edit-storage');
    expect(syncProblems(INSTALL, { edits: { ...EDITS, 'edit-x': { kind: 'append' } } })).toContain(
      'edit_op_unused:edit-x',
    );
    const md = INSTALL.replace('kw pull --config', 'kw pull <nope> --config');
    expect(syncProblems(md)).toContain('placeholder_unknown:pull:nope');
    const leak = INSTALL.replace('kw pull --config', 'kw pull <account_id> --config');
    expect(syncProblems(leak)).toContain('placeholder_in_command:pull:account_id');
  });

  it('文档里的注册命令经 shell 展开后,正是走通判定要的参数;注册的启动命令与 mcp 步同一条', () => {
    const d = parseInstall(INSTALL);
    const argv = (d.steps.get('mcp-register') as string)
      .split(' ')
      .map((a) => a.replace(/^~/, '/kwhome'));
    expect(argv[0]).toBe('claude');
    expect(claudeArgvProblems(argv.slice(1), '/kwhome/.kw/demo/kw.yaml')).toEqual([]);
    expect(d.steps.get('mcp-register')).toContain(` -- ${d.steps.get('mcp') as string}`);
  });

  it('换占位符:未给值、未知键、带换行的值都拒', () => {
    expect(resolve('kw setup ssh <host>', { host: 'h.example.invalid' })).toBe(
      'kw setup ssh h.example.invalid',
    );
    expect(() => resolve('kw setup ssh <host>', {})).toThrow(/unresolved/);
    expect(() => resolve('x', { nope: 'v' })).toThrow(/unknown/);
    expect(() => resolve('<host>', { host: 'a\nb' })).toThrow(/bad value/);
  });

  it('命令行取值:--sub 直接给,--sub-env 从环境读;变量没设、名不合形状、旗标不认识、缺 = 都拒', () => {
    const env = { KW_CF_ACCOUNT: 'from-env' };
    expect(subsFrom(['--sub', 'host=h', '--sub-env', 'account_id=KW_CF_ACCOUNT'], env)).toEqual({
      host: 'h',
      account_id: 'from-env',
    });
    expect(() => subsFrom(['--sub-env', 'account_id=KW_NOPE'], env)).toThrow(/unset KW_NOPE/);
    expect(() => subsFrom(['--sub-env', 'account_id=EMPTY'], { EMPTY: '' })).toThrow(/unset/);
    for (const args of [
      ['--sub-env', 'account_id=lower'],
      ['--env', 'host=h'],
      ['--sub', 'host'],
      ['--sub'],
    ])
      expect(() => subsFrom(args, env), args.join(' ')).toThrow(/usage/);
  });

  it('走通脚本自己不写 kw 命令或 npm 安装命令,命令一律经 walk-steps.mjs 取', () => {
    const code = RUN_SH.split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    expect(code).not.toMatch(
      /(^|[\s;|&('"])kw\s+(--version|init|build|status|setup|pull|mcp|remote-purge|publish)\b/m,
    );
    expect(code).not.toMatch(/\bnpm\s+(i|install|add)\b/);
    expect(code).toContain('walk-steps.mjs" cmd');
    expect(code).toContain('walk-steps.mjs" edit');
  });
});

describe('编辑块落在 kw init --fixture 的真实骨架上', () => {
  const skeleton = renderSkeleton('demo', true, '/pkg/examples/synthetic');
  const d = parseInstall(INSTALL);
  const frag = (id: string): string => resolve(d.edits.get(id) as string, SUBS);

  it('成员 A:四处编辑各恰好命中一次,结果是合法 YAML,字段到位', () => {
    let t = skeleton;
    for (const id of PLAN['c2']?.['a']?.filter((x) => x.startsWith('edit-')) ?? [])
      t = applyEdit(t, id, frag(id));
    const y = parse(t) as {
      model: Record<string, unknown>;
      egress: { approvals: Array<{ purpose: string; endpoint: string }> };
      storage: { backend: string; ssh: Record<string, unknown> };
    };
    expect(y.model['adapter']).toBe('gateway');
    expect(y.model['fake']).toBeUndefined();
    expect(y.model['budget']).toMatchObject({ call_max_tokens: 98304 });
    expect(y.egress.approvals.map((a) => a.purpose)).toEqual([
      'extract',
      'verify',
      'curate',
      'storage',
    ]);
    expect(y.storage.backend).toBe('ssh');
    expect(y.storage.ssh['approval_id']).toBe('ap-storage');
    expect(y.egress.approvals[3]?.endpoint).toBe(
      `${'ssh'}://${SUBS['host']}:${String(y.storage.ssh['port'])}${String(y.storage.ssh['dir'])}`,
    );
  });

  it('成员 B:存放段与一条存放审批', () => {
    let t = skeleton;
    for (const id of PLAN['c2']?.['b']?.filter((x) => x.startsWith('edit-')) ?? [])
      t = applyEdit(t, id, frag(id));
    const y = parse(t) as {
      model: Record<string, unknown>;
      egress: { approvals: Array<{ purpose: string }> };
    };
    expect(y.model['adapter']).toBe('fake');
    expect(y.egress.approvals.map((a) => a.purpose)).toEqual(['storage']);
  });

  it('cloudflare:两处编辑过真实配置校验,审批对得上生产推出的存放目的地', async () => {
    const root = '/repo/examples/synthetic';
    const env = { KW_CF_ACCOUNT: 'a'.repeat(32) };
    const subs = {
      ...SUBS,
      account_id: env.KW_CF_ACCOUNT,
      bucket: 'kw-itest-wk',
      worker_name: 'kw-itest-wk',
      approved_on: '2026-05-30',
      expires_at: '2027-01-01T00:00:00Z',
    };
    let t = renderSkeleton('demo', true, root);
    for (const id of PLAN['cf']?.['client']?.filter((x) => x.startsWith('edit-')) ?? [])
      t = applyEdit(t, id, resolve(d.edits.get(id) as string, subs));
    const cfg = await cfgEnv().validate(t);
    expect(cfg.storage.backend).toBe('cloudflare');
    expect(cfg.storage.cloudflare).toMatchObject({
      account_id_env: 'KW_CF_ACCOUNT',
      bucket: 'kw-itest-wk',
      worker_name: 'kw-itest-wk',
      approval_id: 'ap-storage',
      publish_id_env: 'KW_CF_PUBLISH_ID',
    });
    expect(cfg.serve.remote?.project_scope).toBe(cfg.project.name);
    const id = remoteTargetIdOf(cfg, env);
    const dest = {
      adapter: 'cloudflare',
      endpoint: id.slice('cloudflare:'.length),
      account: env.KW_CF_ACCOUNT,
    };
    const check = (to: typeof dest) =>
      checkStorageApproval(
        cfg.egress.approvals,
        'ap-storage',
        to,
        cfg.egress.allow_categories,
        NOW,
      );
    expect(check(dest)).toEqual({ ok: true, approval_id: 'ap-storage' });
    // 对照:换一个账号就对不上
    expect(check({ ...dest, account: 'b'.repeat(32) })).toMatchObject({ ok: false });
  });

  it('负例:命中零次或多次 = 拒,未知编号 = 拒', () => {
    expect(() => applyEdit('version: 2\n', 'edit-model', '  adapter: gateway\n')).toThrow(
      /matched 0/,
    );
    const twice = skeleton + skeleton.slice(skeleton.indexOf('  approvals: []'));
    expect(() => applyEdit(twice, 'edit-approvals-b', frag('edit-approvals-b'))).toThrow(
      /matched 2/,
    );
    expect(() => applyEdit(skeleton, 'edit-nope', 'x\n')).toThrow(/unknown/);
  });
});
