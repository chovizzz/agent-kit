import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assembleAfterGate,
  assertRealCorpusGate,
  isRealCorpusPass,
} from '../../src/realcorpus/gate.js';
import { denyAllBudgetPort, verifyBudget } from '../../src/realcorpus/budget.js';
import { REAL_PURPOSES } from '../../src/realcorpus/approvals.js';
import { verifyRealCorpus } from '../../src/realcorpus/verified-corpus.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import type { FsPort } from '../../src/ports/fs.js';
import { exitCodeOf } from '../../src/ports/errors.js';
import type { KwErrorCode } from '../../src/ports/errors.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { standardEntries } from '../corpus/repo-fake.js';
import { OUT } from '../corpus/env.js';
import { CONFIG_PATH, CTL, outcome, scenario, sha } from './env.js';
import type { Scenario } from './env.js';

/** §19.2 G1–G10:每个闸一个负例 + 正例 + 顺序(属性)+ 零连接(工厂计数)。全部合成值。 */

const gh = (): string => ['gh', 'p_'].join('') + 'a'.repeat(36);
const entriesWith = (path: string, content: string): Array<{ path: string; content: string }> =>
  standardEntries().map((e) => ({
    path: e.path,
    // 其余文件用干净正文(标准夹具有一篇正文自带会触发默认熵规则的完整路径),命中只可能来自目标文件
    content: e.path === path ? content : '# 合成文档\n\n公开语料夹具,仅用于测试。\n',
  }));

async function expectGate(
  s: Scenario,
  reason: string,
  part?: string,
  kind: 'build' | 'eval' = 'build',
  extra: Parameters<Scenario['run']>[1] = {},
): Promise<void> {
  const o = await outcome(s.run(kind, extra));
  expect(o.code, JSON.stringify(o.detail)).toBe('E_REAL_CORPUS_GATE');
  expect(o.detail['reason']).toBe(reason);
  if (part !== undefined) expect(o.detail['part']).toBe(part);
  expect(exitCodeOf(o.code as KwErrorCode)).toBe(3);
}

describe('正例', () => {
  it('build:全部自洽 -> 通过物;用途不含 curate;事实常量与授权链分别记录;无聚合字段', async () => {
    const s = await scenario();
    const pass = await s.run('build');
    expect(isRealCorpusPass(pass)).toBe(true);
    expect(pass.kind).toBe('build');
    expect([...pass.purposes]).toEqual(['extract', 'verify']);
    expect(pass.purposes).not.toContain('curate');
    expect(pass.public_exception_authorized).toBe(true);
    expect(Object.values(pass.endpoint_facts)).toEqual([
      'unconfirmed',
      'unconfirmed',
      'unconfirmed',
      'unconfirmed',
    ]);
    // M-RC-NO-AGGREGATE-FACTS:不存在「端点前置已满足」之类的聚合字段;run_verdict 不在闸通过物里
    expect(Object.keys(pass).sort()).toEqual(
      [
        'acceptance_sha256',
        'account',
        'approvals',
        'budget',
        'corpus',
        'endpoint',
        'endpoint_facts',
        'grant',
        'grant_sha256',
        'judge',
        'kind',
        'models',
        'public_exception_authorized',
        'purposes',
        'scan',
      ].sort(),
    );
    expect([...pass.corpus.files.keys()].sort()).toEqual([...KW5_WHITELIST_V1]);
    expect(pass.corpus.lockSha256).toBe(s.lockSha);
    expect(s.calls.budget).toHaveLength(1);
    expect(s.calls.credential).toBe(1);
  });
  it('通过物是品牌的:复制品 / 手写对象不是通过物;已签发的物冻结', async () => {
    const s = await scenario();
    const pass = await s.run('build');
    expect(isRealCorpusPass({ ...pass })).toBe(false);
    expect(isRealCorpusPass({})).toBe(false);
    expect(Object.isFrozen(pass)).toBe(true);
  });
  it('源配置的展开恰为锁的文件(include 写成 **/* 同样通过);读到的字节只读一次', async () => {
    const s = await scenario();
    s.cfg.sources[0]!.include = ['**/*'];
    const opens = new Map<string, number>();
    const fs: FsPort = new Proxy(s.mem, {
      get(t, k, r) {
        if (k === 'open')
          return (p: string, m: never) => {
            opens.set(p, (opens.get(p) ?? 0) + 1);
            return t.open(p, m);
          };
        const v = Reflect.get(t, k, r) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    await s.run('build', { fs });
    // 见证「校验与扫描共用同一份读取的字节」(§19.2 G4):每个语料文件在整个闸里只被打开一次
    for (const p of KW5_WHITELIST_V1) expect(opens.get(`${OUT}/corpus/${p}`), p).toBe(1);
  });
  it('eval:另含 answer 用途与冻结题集;预算按 eval 键集', async () => {
    const s = await scenario();
    s.sealEval();
    s.seal();
    const pass = await s.run('eval');
    expect([...pass.purposes]).toEqual(['extract', 'verify', 'answer']);
    expect(pass.frozen?.lock.kw_eval_lock).toBe(2);
    expect(pass.budget.kind).toBe('eval');
  });
});

describe('G1:形状与范围', () => {
  it('scope 非 public_only -> scope', async () => {
    const s = await scenario();
    s.cfg.egress.real_corpus!.scope = 'private_ok';
    await expectGate(s, 'scope');
  });
  it('配置不是 real / 没有块 -> corpus / E_CORPUS_REAL_UNAVAILABLE(与 X2 一致)', async () => {
    const s = await scenario();
    s.cfg.project.corpus = 'fixture';
    await expectGate(s, 'corpus');
    const s2 = await scenario();
    delete s2.cfg.egress.real_corpus;
    expect((await outcome(s2.run())).code).toBe('E_CORPUS_REAL_UNAVAILABLE');
  });
  it.each(['fake', 'claude-cli'] as const)('适配器 %s 在 real 下拒 -> adapter', async (a) => {
    const s = await scenario();
    s.cfg.model.adapter = a;
    await expectGate(s, 'adapter');
  });
  it('claude-api 与 gateway 都通过适配器闸', async () => {
    const s = await scenario();
    s.cfg.model.adapter = 'claude-api';
    s.cfg.egress.approvals.forEach((a) => (a.adapter = 'claude-api'));
    await s.run('build');
  });
  it('OwnerGrant 缺 / 摘要不符 / 形状不符 -> attestation(grant_missing / grant_pin / grant_shape)', async () => {
    const s = await scenario();
    s.mem.removeTree(`${CTL}/grant.json`);
    await expectGate(s, 'attestation', 'grant_missing');
    const s2 = await scenario();
    s2.pins.owner_grant = sha('0');
    await expectGate(s2, 'attestation', 'grant_pin');
    const s3 = await scenario();
    s3.over.grant = { content_reviewed: false as never };
    s3.seal();
    await expectGate(s3, 'attestation', 'grant_shape');
  });
});

describe('G2 / G1b:锁摘要与绑定', () => {
  it('锁的带外摘要不符 / 锁文件缺 / 路径名不对 -> lock_pin / lock_missing / lock_path', async () => {
    const s = await scenario();
    s.pins.lock = sha('0');
    await expectGate(s, 'lock_pin');
    const s2 = await scenario();
    s2.mem.removeTree(`${OUT}/REALCORPUS.lock.json`);
    await expectGate(s2, 'lock_missing');
    const s3 = await scenario();
    s3.cfg.egress.real_corpus!.lock.path = `${OUT}/other.json`;
    await expectGate(s3, 'lock_path');
  });
  it('锁被改并重算摘要(攻击者同时控制锁与 pin)-> 仍被 grant 绑定拦住(files_manifest)', async () => {
    const s = await scenario();
    // 把锁里一个文件的摘要改了并重新给 pin:锁自洽,但 grant 绑定的是原清单
    const lockPath = `${OUT}/REALCORPUS.lock.json`;
    const obj = JSON.parse(s.mem.readText(lockPath)) as { files: Array<{ sha256: string }> };
    obj.files[0]!.sha256 = sha('f');
    const b = utf8(canonicalJson(obj) + '\n');
    s.mem.overwrite(lockPath, b);
    s.pins.lock = sha256Hex(b);
    await expectGate(s, 'attestation', 'files_manifest');
  });
  it.each([
    ['repo_id', { repo_id: 'other-org/other-repo' }, 'repo_id'],
    ['commit_sha', { commit_sha: '2'.repeat(40) }, 'commit_sha'],
    ['files_manifest_sha256', { files_manifest_sha256: sha('2') }, 'files_manifest'],
    ['whitelist_sha256', { whitelist_sha256: sha('2') }, 'whitelist'],
    ['category', { category: 'other_cat' }, 'category'],
  ] as const)(
    'grant 的 %s 与已验证的锁不等 -> attestation{%s}(绑定对象一变必须重出 grant)',
    async (_k, over, part) => {
      const s = await scenario();
      s.over.grant = over;
      s.seal();
      await expectGate(s, 'attestation', part);
    },
  );
  it('验收记录:缺 / 摘要不符 / 绑的 grant 摘要不符 / 可达记录摘要不符', async () => {
    const s = await scenario();
    s.mem.removeTree(`${CTL}/acceptance.json`);
    // 配置、锁、grant、摘要全部自洽但没有验收记录 -> 零连接
    await expectGate(s, 'attestation', 'acceptance_missing');
    expect(s.calls.budget).toHaveLength(0);
    expect(s.calls.credential).toBe(0);
    const s2 = await scenario();
    s2.pins.acceptance_record = sha('0');
    await expectGate(s2, 'attestation', 'acceptance_pin');
    const s3 = await scenario();
    s3.over.acceptance = { grant_sha256: sha('0') };
    s3.seal();
    await expectGate(s3, 'attestation', 'acceptance_grant');
    const s4 = await scenario();
    s4.over.acceptance = { reachability_evidence_sha256: sha('0') };
    s4.seal();
    await expectGate(s4, 'attestation', 'reachability');
  });
});

describe('G3:语料根位置', () => {
  it('根在工具仓库内 / 在 git 工作树内(allow_inside_git 不放宽)/ 与 data_dir 或存储根重叠 -> root_location', async () => {
    const s = await scenario();
    s.cfg.sources[0]!.root = '/tool-repo/corpus';
    await expectGate(s, 'root_location');
    const s2 = await scenario();
    s2.mem.mkdirp('/safe/.git');
    s2.cfg.paths.allow_inside_git = true;
    await expectGate(s2, 'root_location');
    const s3 = await scenario();
    s3.cfg.paths.data_dir = `${OUT}/corpus/data`;
    await expectGate(s3, 'root_location', 'overlap');
    const s4 = await scenario();
    s4.cfg.storage.local.root = '/safe';
    await expectGate(s4, 'root_location', 'overlap');
  });
  it('恰有一个 source root:0 个 / 2 个 -> root_count;唯一根必须就是 <out>/corpus -> root_binding', async () => {
    const s = await scenario();
    s.cfg.sources = [s.cfg.sources[0]!, { ...s.cfg.sources[0]!, id: 'second' }];
    await expectGate(s, 'root_count');
    const s2 = await scenario();
    s2.cfg.sources = [];
    await expectGate(s2, 'root_count');
    const s3 = await scenario();
    s3.mem.mkdirp('/safe/elsewhere');
    s3.cfg.sources[0]!.root = '/safe/elsewhere';
    await expectGate(s3, 'root_binding');
  });
});

describe('G4 / G5:导出目录与锁精确相等;源展开恰为锁', () => {
  it('改一字节 / 多一个文件 / 少一个文件 / 多一个空目录 -> files_mismatch', async () => {
    const mk = async (f: (s: Scenario) => void): Promise<void> => {
      const s = await scenario();
      f(s);
      await expectGate(s, 'files_mismatch');
    };
    await mk((s) => s.mem.flipByte(`${OUT}/corpus/README.md`));
    await mk((s) => s.mem.writeFile(`${OUT}/corpus/zzz.md`, 'x'));
    await mk((s) => s.mem.removeTree(`${OUT}/corpus/README.md`));
    await mk((s) => s.mem.mkdirp(`${OUT}/corpus/emptydir`));
  });
  it('源类别与锁不同 / 源未被 egress 允许 -> category;include 变窄 / exclude 命中 / 单文件超 max_file_bytes -> source_files', async () => {
    const s = await scenario();
    s.cfg.sources[0]!.category = 'other';
    await expectGate(s, 'category');
    const s2 = await scenario();
    s2.cfg.sources[0]!.allowed = false;
    await expectGate(s2, 'category');
    const s3 = await scenario();
    s3.cfg.sources[0]!.include = ['docs/**/*.md'];
    await expectGate(s3, 'source_files');
    const s4 = await scenario();
    s4.cfg.sources[0]!.exclude = ['README.md'];
    await expectGate(s4, 'source_files');
    const s5 = await scenario();
    s5.cfg.sources[0]!.max_file_bytes = 10;
    await expectGate(s5, 'source_files');
  });
});

describe('G6:类别与用途审批', () => {
  it('allow_categories 必须恰为 [锁的类别]', async () => {
    for (const cats of [[], ['public_docs', 'extra'], ['other']]) {
      const s = await scenario();
      s.cfg.egress.allow_categories = cats;
      await expectGate(s, 'category');
    }
  });
  it('缺 extract / verify 审批 / 过期 / 换 base_path / 换 account / 只有 curate 审批 -> approval{用途}', async () => {
    const mk = async (f: (s: Scenario) => Parameters<Scenario['run']>[1] | void): Promise<void> => {
      const s = await scenario();
      const extra = f(s) ?? {};
      await expectGate(s, 'approval', 'extract', 'build', extra);
    };
    await mk((s) => void (s.cfg.egress.approvals = []));
    await mk(
      (s) =>
        void (s.cfg.egress.approvals = s.cfg.egress.approvals.filter(
          (a) => a.purpose !== 'extract',
        )),
    );
    await mk(
      (s) => void s.cfg.egress.approvals.forEach((a) => (a.expires_at = '2026-01-01T00:00:00Z')),
    );
    await mk(() => ({ endpoint: ['https:', '//gw.example.test/v2'].join('') }));
    await mk((s) => void (s.cfg.model.account = 'someone-else'));
    await mk((s) => void s.cfg.egress.approvals.forEach((a) => (a.purpose = 'curate')));
  });
  it('缺 verify 审批 -> approval{verify}', async () => {
    const s = await scenario();
    s.cfg.egress.approvals = s.cfg.egress.approvals.filter((a) => a.purpose !== 'verify');
    await expectGate(s, 'approval', 'verify');
  });
  it('额外存在 curate 审批也不扩大用途:通过物里没有 curate;用途表是封闭常量', async () => {
    const s = await scenario();
    s.cfg.egress.approvals.push({
      ...s.cfg.egress.approvals[0]!,
      id: 'ap-curate',
      purpose: 'curate',
    });
    const pass = await s.run('build');
    expect(pass.purposes).not.toContain('curate');
    for (const k of ['build', 'eval'] as const) {
      expect(REAL_PURPOSES[k]).not.toContain('curate' as never);
      expect(Object.isFrozen(REAL_PURPOSES[k])).toBe(true);
    }
  });
  it('eval 缺 answer 审批 -> approval{answer}(缺审批即拒;answer 自 S5.3 起是审批用途枚举成员,§19.15)', async () => {
    const s = await scenario();
    s.sealEval();
    s.seal();
    s.cfg.egress.approvals = s.cfg.egress.approvals.filter(
      (a) => (a.purpose as string) !== 'answer',
    );
    await expectGate(s, 'approval', 'answer', 'eval');
  });
});

describe('G7:全量扫描', () => {
  it('on_hit=redact -> scan_on_hit;关闭内置规则或熵检测 -> scan_config', async () => {
    const s = await scenario();
    s.cfg.egress.scan.on_hit = 'redact';
    await expectGate(s, 'scan_on_hit');
    const s2 = await scenario();
    s2.cfg.egress.scan.builtin = false;
    await expectGate(s2, 'scan_config');
    const s3 = await scenario();
    s3.cfg.egress.scan.entropy.enabled = false;
    await expectGate(s3, 'scan_config');
  });
  it('语料文件含合成凭据 -> E_REAL_CORPUS_SCAN_HIT(退出码 6);报告不含命中内容;预算与凭据未被触碰', async () => {
    const secret = gh();
    const s = await scenario(entriesWith('docs/deps.md', `# deps\n\nkey: ${secret}\n`));
    const o = await outcome(s.run('build'));
    expect(o.code).toBe('E_REAL_CORPUS_SCAN_HIT');
    expect(exitCodeOf(o.code as KwErrorCode)).toBe(6);
    expect(JSON.stringify(o.detail)).not.toContain(secret);
    expect(JSON.stringify(o.detail)).not.toContain('deps.md');
    expect(o.detail['rule']).toBe('gh_token');
    expect(s.calls.budget).toHaveLength(0);
    expect(s.calls.credential).toBe(0);
  });
});

describe('G8:受控文件不在语料根之下', () => {
  it('配置文件字面路径在根内 / 经符号链接指入根内 -> control_in_root{config}', async () => {
    const s = await scenario();
    await expectGate(s, 'control_in_root', 'config', 'build', {
      configPath: `${OUT}/corpus/kw.yaml`,
    });
    s.mem.symlink(`${OUT}/corpus/README.md`, `${CTL}/kw-link.yaml`);
    await expectGate(s, 'control_in_root', 'config', 'build', {
      configPath: `${CTL}/kw-link.yaml`,
    });
  });
  it('各受控记录的配置路径同样不得在根内(质量报告路径为例)', async () => {
    const s = await scenario();
    s.cfg.egress.real_corpus!.judge_quality_report.path = `${OUT}/corpus/q.json`;
    await expectGate(s, 'control_in_root', 'judge_quality_report');
  });
  it('检查与打开之间父目录链接被换进根内 -> 打开后复核拒绝(control_in_root);不换则正常通过', async () => {
    const setup = async (): Promise<Scenario> => {
      const s = await scenario();
      // 质量报告经目录符号链接访问:链接先指向根外受控目录
      s.mem.symlink(CTL, '/safe/lnk');
      s.cfg.egress.real_corpus!.judge_quality_report.path = '/safe/lnk/quality.json';
      return s;
    };
    // 对照:不切换 -> 通过
    expect(isRealCorpusPass(await (await setup()).run('build'))).toBe(true);
    // 切换:位置检查通过后,把链接改指根内一个放着同样字节的目录
    const s = await setup();
    const inside = `${OUT}/corpus/ctl2`;
    let fired = 0;
    const hooks = {
      betweenCheckAndOpen: (role: string): void => {
        if (role !== 'judge_quality_report') return;
        fired++;
        // 根内的目录要等 G4 通过之后才创建(提前创建会被导出目录比对先拒)
        s.mem.mkdirp(inside);
        s.mem.writeFile(`${inside}/quality.json`, s.mem.readBytes(`${CTL}/quality.json`));
        s.mem.removeTree('/safe/lnk');
        s.mem.symlink(inside, '/safe/lnk');
      },
    };
    await expectGate(s, 'control_in_root', 'judge_quality_report', 'build', {
      controlHooks: hooks,
    });
    expect(fired).toBe(1);
    expect(s.calls.budget).toHaveLength(0);
    expect(s.calls.credential).toBe(0);
  });
});

describe('G8:先读后查的文件(grant)在复核过的 fd 上再读并核摘要', () => {
  const setup = async (): Promise<Scenario> => {
    const s = await scenario();
    s.mem.symlink(CTL, '/safe/glnk');
    s.cfg.egress.real_corpus!.owner_grant.path = '/safe/glnk/grant.json';
    return s;
  };
  const swapTo = (s: Scenario, dir: string) => ({
    betweenCheckAndOpen: (role: string): void => {
      if (role !== 'owner_grant') return;
      s.mem.removeTree('/safe/glnk');
      s.mem.symlink(dir, '/safe/glnk');
    },
  });
  it('对照:不切换 -> 通过', async () => {
    expect(isRealCorpusPass(await (await setup()).run('build'))).toBe(true);
  });
  it('首次读取后、再读之前链接被换进根内(同字节)-> control_in_root{owner_grant}', async () => {
    const s = await setup();
    const inside = `${OUT}/corpus/g2`;
    const swap = swapTo(s, inside);
    let fired = 0;
    await expectGate(s, 'control_in_root', 'owner_grant', 'build', {
      controlHooks: {
        betweenCheckAndOpen: (role) => {
          if (role === 'owner_grant') {
            fired++;
            s.mem.mkdirp(inside);
            s.mem.writeFile(`${inside}/grant.json`, s.mem.readBytes(`${CTL}/grant.json`));
          }
          return swap.betweenCheckAndOpen(role);
        },
      },
    });
    expect(fired).toBe(1);
  });
  it('被换到根外另一个目录且字节不同 -> control_changed{owner_grant}(消费过的字节与复核的字节不是同一份)', async () => {
    const s = await setup();
    s.mem.mkdirp('/safe/other', 0o700);
    s.mem.writeFile('/safe/other/grant.json', utf8('{}\n'));
    await expectGate(s, 'control_changed', 'owner_grant', 'build', {
      controlHooks: swapTo(s, '/safe/other'),
    });
    expect(s.calls.credential).toBe(0);
  });
});

describe('签发物外壳与授权数据冻结', () => {
  it('替换 pass.corpus.files / 改写 pass.grant -> 抛错,值不变', async () => {
    const s = await scenario();
    const pass = await s.run('build');
    const files = pass.corpus.files;
    const category = pass.grant.category;
    expect(() => {
      (pass.corpus as { files: unknown }).files = new Map();
    }).toThrow();
    expect(() => {
      (pass.grant as { category: string }).category = 'x';
    }).toThrow();
    expect(() => {
      (pass.purposes as string[]).push('curate');
    }).toThrow();
    expect(pass.corpus.files).toBe(files);
    expect(pass.grant.category).toBe(category);
    expect(isRealCorpusPass(pass)).toBe(true);
  });
});

describe('入口一次性捕获 kind(签发物与端口请求不受事后改写影响)', () => {
  it('凭据回调期间把入参 kind 改成 eval:签发物仍是 build,无 frozen,预算凭证也是 build', async () => {
    const s = await scenario();
    const inp = s.input('build');
    inp.credential = () => {
      inp.kind = 'eval';
      return true;
    };
    const pass = await assertRealCorpusGate(inp);
    expect(pass.kind).toBe('build');
    expect(pass.budget.kind).toBe('build');
    expect(pass.frozen).toBeUndefined();
    expect([...pass.purposes]).toEqual(['extract', 'verify']);
  });
  it('端口 approve 期间改写入参 kind:端口收到的与签发的都是入口值', async () => {
    const s = await scenario();
    const inp = s.input('build');
    inp.budget = {
      approve: (req) => {
        s.calls.budget.push(req);
        inp.kind = 'eval';
        return Promise.resolve();
      },
    };
    const pass = await assertRealCorpusGate(inp);
    expect(s.calls.budget.map((r) => r.kind)).toEqual(['build']);
    expect(pass.kind).toBe('build');
    expect(pass.budget.kind).toBe('build');
  });
  it('verifyBudget 单独:approve 期间改写入参 kind,凭证仍是入口值', async () => {
    const s = await scenario();
    const grantBytes = s.mem.readBytes(`${CTL}/grant.json`);
    const i: Parameters<typeof verifyBudget>[0] = {
      read: { ok: true, bytes: s.mem.readBytes(`${CTL}/budget.json`) },
      pin: s.pins.budget_confirmation,
      kind: 'build',
      grantSha256: sha256Hex(grantBytes),
      configBuildMaxTokens: s.cfg.model.budget.build_max_tokens,
      configEvalMaxTokens: undefined,
      port: {
        approve: (): Promise<void> => {
          i.kind = 'eval';
          return Promise.resolve();
        },
      },
    };
    const out = await verifyBudget(i);
    expect(out.kind).toBe('build');
  });
  it('入口 kind 非法 -> 拒(reason kind),工厂不被调用', async () => {
    const s = await scenario();
    let factories = 0;
    const inp = s.input('build');
    inp.kind = 'curate' as unknown as 'build';
    const o = await outcome(assembleAfterGate(inp, () => ++factories));
    expect(o).toMatchObject({ code: 'E_REAL_CORPUS_GATE', detail: { reason: 'kind' } });
    expect(factories).toBe(0);
  });
});

/** 包装 MemFs:第一次 open(即 G1 读授权文件)时执行 `onFirstOpen`,并记录此后所有 open 的路径。 */
function spyFs(s: Scenario, onFirstOpen: () => void): { fs: FsPort; opened: string[] } {
  const opened: string[] = [];
  let first = true;
  const fs = new Proxy(s.mem as FsPort, {
    get(t, k) {
      const v = (t as unknown as Record<string | symbol, unknown>)[k];
      if (k !== 'open' || typeof v !== 'function') return v;
      return (p: string, ...rest: unknown[]): Promise<number> => {
        opened.push(p);
        const r = (v as (...a: unknown[]) => Promise<number>).call(t, p, ...rest);
        if (first) {
          first = false;
          onFirstOpen();
        }
        return r;
      };
    },
  });
  return { fs, opened };
}

describe('入口一次性捕获全部受控路径与配置(M-RC-ENTRY-SNAPSHOT)', () => {
  it('独立的 verifyRealCorpus:G2 之后改写入参里的带外摘要 / 源配置 / 扫描配置,G3–G7 仍用入口值', async () => {
    const s = await scenario();
    const i = {
      cfg: s.cfg,
      fs: s.mem as FsPort,
      uid: 1000,
      toolRepoRoot: '/tool-repo',
      lockPin: s.pins.lock,
    };
    const v = await verifyRealCorpus(i, {
      afterLock: () => {
        i.lockPin = sha('0');
        s.cfg.sources[0]!.allowed = false;
        s.cfg.paths.data_dir = s.cfg.sources[0]!.root;
        s.cfg.egress.scan.entropy.enabled = false;
      },
    });
    expect(v.files.size).toBe(13);
    expect(v.source.allowed).toBe(true);
  });
  it.each(['budget_confirmation', 'judge_quality_report'] as const)(
    '%s 原路径在根内:读授权文件之后把配置路径改成根外同字节副本 -> 仍按原路径判 control_in_root,工厂零调用',
    async (role) => {
      const s = await scenario();
      const rc = s.cfg.egress.real_corpus!;
      const outside = rc[role].path;
      // 原路径在根内(字面;位置检查先于读取,文件不必存在),根外副本就是原夹具里的文件
      rc[role].path = `${OUT}/corpus/${role}.json`;
      const inside = rc[role].path;
      const spy = spyFs(s, () => {
        rc[role].path = outside;
      });
      let factories = 0;
      const o = await outcome(
        assembleAfterGate(s.input('build', { fs: spy.fs }), () => ++factories),
      );
      expect(o).toMatchObject({
        code: 'E_REAL_CORPUS_GATE',
        detail: { reason: 'control_in_root', part: role },
      });
      expect(factories).toBe(0);
      expect(s.calls.budget).toHaveLength(0);
      expect(s.calls.credential).toBe(0);
      expect(spy.opened).not.toContain(inside);
      expect(spy.opened).not.toContain(outside);
    },
  );
  it('读授权文件之后整体改写配置里的受控路径 / 语料根 / 锁路径:闸仍只用入口值,通过物不引用新值,新路径从未被打开', async () => {
    const s = await scenario();
    const rc = s.cfg.egress.real_corpus!;
    const rootBefore = s.cfg.sources[0]!.root;
    const bogus = (n: string): string => `${CTL}/never/${n}.json`;
    const spy = spyFs(s, () => {
      rc.owner_grant.path = bogus('grant');
      rc.acceptance_record.path = bogus('acceptance');
      rc.budget_confirmation.path = bogus('budget');
      rc.judge_quality_report.path = bogus('quality');
      rc.lock.path = `${CTL}/never/REALCORPUS.lock.json`;
      s.cfg.sources[0]!.root = '/elsewhere/corpus';
    });
    const pass = await assertRealCorpusGate(s.input('build', { fs: spy.fs }));
    expect(isRealCorpusPass(pass)).toBe(true);
    expect(pass.corpus.source.root).toBe(rootBefore);
    expect(spy.opened.filter((p) => p.includes('/never/') || p.startsWith('/elsewhere'))).toEqual(
      [],
    );
  });
  it('configPath 入参在等待期间被改写成根外路径:仍按入口值(根内)判 control_in_root{config}', async () => {
    const s = await scenario();
    const inp = s.input('build', { configPath: `${OUT}/corpus/kw.yaml` });
    const spy = spyFs(s, () => {
      inp.configPath = CONFIG_PATH;
    });
    inp.fs = spy.fs;
    let factories = 0;
    const o = await outcome(assembleAfterGate(inp, () => ++factories));
    expect(o).toMatchObject({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'control_in_root', part: 'config' },
    });
    expect(factories).toBe(0);
  });
});

describe('签发物里的语料来源与字节是快照', () => {
  it('凭据回调期间改写配置里的 source root:签发物里的 root 仍是核过的值,且冻结', async () => {
    const s = await scenario();
    const root = s.cfg.sources[0]!.root;
    const inp = s.input('build');
    inp.credential = () => {
      (s.cfg.sources[0] as { root: string }).root = '/elsewhere';
      return true;
    };
    const pass = await assertRealCorpusGate(inp);
    expect(pass.corpus.source.root).toBe(root);
    expect(Object.isFrozen(pass.corpus.source)).toBe(true);
    expect(() => {
      (pass.corpus.source as { root: string }).root = '/x';
    }).toThrow();
  });
  it('改读出的字节不影响通过物里的字节;视图没有写入方法', async () => {
    const s = await scenario();
    const pass = await s.run('build');
    const p = [...pass.corpus.files.keys()][0]!;
    const first = pass.corpus.files.get(p)!;
    const before = Array.from(first);
    first.fill(0x58);
    expect(Array.from(pass.corpus.files.get(p)!)).toEqual(before);
    for (const [, b] of pass.corpus.files) b.fill(0x59);
    expect(Array.from(pass.corpus.files.get(p)!)).toEqual(before);
    expect((pass.corpus.files as unknown as { set?: unknown }).set).toBeUndefined();
  });
});

describe('源配置在 G3 前快照', () => {
  it('G3 之后(导出目录枚举期间)改写配置 root:G8 与签发仍用核过的根', async () => {
    const s = await scenario();
    let fired = 0;
    const fs = new Proxy(s.mem as FsPort, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          if (k === 'opendir' && fired++ === 0) {
            // 若 G8 误用新根(CTL),受控文件会被判在根内
            (s.cfg.sources[0] as { root: string }).root = CTL;
          }
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
    const pass = await s.run('build', { fs });
    expect(fired).toBeGreaterThan(0);
    expect(pass.corpus.source.root).toBe(`${OUT}/corpus`);
  });
});

describe('签发物里的事实表不可改写', () => {
  it('对 pass.endpoint_facts 写入 -> 抛错,isRealCorpusPass 仍为真且值不变', async () => {
    const s = await scenario();
    const pass = await s.run('build');
    expect(() => {
      (pass.endpoint_facts as unknown as Record<string, string>)['retention'] = 'confirmed_ok';
    }).toThrow();
    expect(() => {
      delete (pass.endpoint_facts as unknown as Record<string, string>)['retention'];
    }).toThrow();
    expect(isRealCorpusPass(pass)).toBe(true);
    expect(pass.endpoint_facts.retention).toBe('unconfirmed');
    expect(Object.values(pass.endpoint_facts)).toEqual([
      'unconfirmed',
      'unconfirmed',
      'unconfirmed',
      'unconfirmed',
    ]);
  });
});

describe('判定质量前置(§19.5)', () => {
  it('报告缺 / 登记摘要不符 / 不是 JSON / 不过阈值 -> judge_quality_missing', async () => {
    const s = await scenario();
    s.mem.removeTree(`${CTL}/quality.json`);
    await expectGate(s, 'judge_quality_missing', 'file');
    const s2 = await scenario();
    s2.mem.flipByte(`${CTL}/quality.json`, 3);
    await expectGate(s2, 'judge_quality_missing', 'digest');
    const s3 = await scenario();
    s3.mem.writeFile(`${CTL}/quality.json`, 'not json');
    s3.cfg.egress.real_corpus!.judge_quality_report.sha256 = sha256Hex('not json');
    await expectGate(s3, 'judge_quality_missing', 'shape');
    const s4 = await scenario();
    s4.writeQuality({ missed: 9, recall: 0.1, verdict: 'FAIL' });
    await expectGate(s4, 'judge_quality_missing', 'verdict');
  });
  it('只换协议 / 模型 / 适配器 / 端点,旧 PASS 不可复用 -> identity;工具或提示词版本不符', async () => {
    for (const k of ['wire_version', 'model', 'adapter', 'endpoint_origin_sha256'] as const) {
      const s = await scenario();
      s.quality = {
        ...s.quality,
        identity: {
          ...s.quality.identity,
          [k]: k === 'endpoint_origin_sha256' ? sha('9') : `${k}-changed`,
        },
      };
      await expectGate(s, 'judge_quality_missing', 'identity');
    }
    const s = await scenario();
    s.cfg.egress.real_corpus!.judge_quality_report.tool_version = 'tool-0';
    await expectGate(s, 'judge_quality_missing', 'tool_version');
    // 只升级当前判定器的提示词版本,旧报告 / 旧冻结 / 旧登记不变 -> 拒
    const s3 = await scenario();
    s3.quality = { ...s3.quality, prompt_versions: { plain: 'jp-2', subject: 'jp-1' } };
    await expectGate(s3, 'judge_quality_missing', 'prompt_version');
    // 登记也跟着升级,只有冻结对集还是旧版本 -> 仍拒
    const s4 = await scenario();
    s4.quality = { ...s4.quality, prompt_versions: { plain: 'jp-2', subject: 'jp-1' } };
    s4.cfg.egress.real_corpus!.judge_quality_report.prompt_version = 'jp-2';
    await expectGate(s4, 'judge_quality_missing', 'prompt_version');
    const s2 = await scenario();
    s2.cfg.egress.real_corpus!.judge_quality_report.prompt_version = 'jp-0';
    await expectGate(s2, 'judge_quality_missing', 'prompt_version');
  });
});

describe('G9:预算(记录绑定 + 额度端口;S5.2c 前生产接线恒拒)', () => {
  it('注入 denyAllBudgetPort 端口时:即使其余材料全部自洽也拒(port_not_wired),凭据未被检查(生产接线由 CLI 恒拒用例承担)', async () => {
    const s = await scenario();
    const o = await outcome(s.run('build', { budget: denyAllBudgetPort }));
    expect(o).toMatchObject({
      code: 'E_REAL_BUDGET_UNCONFIRMED',
      detail: { part: 'port_not_wired' },
    });
    expect(exitCodeOf('E_REAL_BUDGET_UNCONFIRMED')).toBe(3);
    expect(s.calls.credential).toBe(0);
  });
  it('确认缺 / 摘要不符 / 绑的 grant 不符 / 配置预算不等 -> E_REAL_BUDGET_UNCONFIRMED{part}', async () => {
    const part = async (s: Scenario, p: string): Promise<void> => {
      const o = await outcome(s.run('build'));
      expect(o.code).toBe('E_REAL_BUDGET_UNCONFIRMED');
      expect(o.detail['part']).toBe(p);
      expect(s.calls.budget).toHaveLength(0);
      expect(s.calls.credential).toBe(0);
    };
    const s = await scenario();
    s.mem.removeTree(`${CTL}/budget.json`);
    await part(s, 'missing');
    const s2 = await scenario();
    s2.pins.budget_confirmation = sha('0');
    await part(s2, 'budget_pin');
    const s3 = await scenario();
    s3.over.budget = { grant_sha256: sha('0') };
    s3.seal();
    await part(s3, 'grant_binding');
    // 相等而不是「不超过」:确认值小于或大于配置值都拒
    for (const n of [99_999, 100_001]) {
      const s4 = await scenario();
      s4.over.budget = { build_max_tokens: n };
      s4.seal();
      await part(s4, 'build_max_tokens');
    }
  });
  it('端口拒(例如运行计划变化 / 额度已被占用)-> 向上抛,不签发通过物', async () => {
    const s = await scenario();
    s.budgetPort = {
      approve: (req) => {
        s.calls.budget.push(req);
        return Promise.reject(
          Object.assign(new Error('E_REAL_BUDGET_UNCONFIRMED'), {
            code: 'E_REAL_BUDGET_UNCONFIRMED',
            detail: { part: 'plan_changed' },
          }),
        );
      },
    };
    expect(await outcome(s.run('build'))).toMatchObject({
      code: 'E_REAL_BUDGET_UNCONFIRMED',
      detail: { part: 'plan_changed' },
    });
    // 端口拒绝:端口恰被调用一次(本地校验失败的拒绝则应为零,见 gate-eval.test.ts)
    expect(s.calls.budget).toHaveLength(1);
    expect(s.calls.credential).toBe(0);
  });
  it('额度身份只由 plan + grant 决定:改 by / on(复制确认文件改日期)得到同一额度身份', async () => {
    const a = await scenario();
    await a.run('build');
    const b = await scenario();
    b.over.budget = { by: 'someone-else', on: '2026-12-16' };
    b.seal();
    await b.run('build');
    expect(a.calls.budget[0]!.quotaId).toBe(b.calls.budget[0]!.quotaId);
    const c = await scenario();
    c.over.budget = { plan_sha256: sha('8') };
    c.seal();
    await c.run('build');
    expect(c.calls.budget[0]!.quotaId).not.toBe(a.calls.budget[0]!.quotaId);
  });
});

describe('凭据检查与装配(零连接)', () => {
  it('凭据缺失 -> E_ADAPTER_CREDENTIAL,且发生在其余所有闸之后;工厂不被调用', async () => {
    const s = await scenario();
    s.credentialOk = false;
    let factories = 0;
    const o = await outcome(assembleAfterGate(s.input('build'), () => ++factories));
    expect(o.code).toBe('E_ADAPTER_CREDENTIAL');
    expect(factories).toBe(0);
    expect(s.calls.budget).toHaveLength(1);
  });
  it('凭据回调返回非布尔真值(如 { ok: false } / 1 / "yes")-> E_ADAPTER_CREDENTIAL;工厂不被调用', async () => {
    for (const v of [{ ok: false }, 1, 'yes']) {
      const s = await scenario();
      let factories = 0;
      const input = { ...s.input('build'), credential: () => v as unknown as boolean };
      const o = await outcome(assembleAfterGate(input, () => ++factories));
      expect(o.code, JSON.stringify(v)).toBe('E_ADAPTER_CREDENTIAL');
      expect(factories, JSON.stringify(v)).toBe(0);
    }
  });
  it('闸任一步失败 -> 工厂调用 0;全部通过 -> 恰调用 1 次且收到品牌通过物', async () => {
    const bad = await scenario();
    bad.cfg.egress.real_corpus!.scope = 'x';
    let n = 0;
    await outcome(assembleAfterGate(bad.input('build'), () => ++n));
    expect(n).toBe(0);
    const ok = await scenario();
    const seen: unknown[] = [];
    await assembleAfterGate(ok.input('build'), (p) => seen.push(p));
    expect(seen).toHaveLength(1);
    expect(isRealCorpusPass(seen[0])).toBe(true);
  });
});

describe('估算路径只接 VerifiedCorpus', () => {
  it('不需要 grant / 验收 / 预算 / 凭据:这些文件全删也通过;预算端口与凭据检查零调用', async () => {
    const s = await scenario();
    for (const f of ['grant', 'acceptance', 'budget']) s.mem.removeTree(`${CTL}/${f}.json`);
    const v = await verifyRealCorpus({
      cfg: s.cfg,
      fs: s.mem,
      uid: 1000,
      toolRepoRoot: '/tool-repo',
      lockPin: s.pins.lock,
    });
    expect(v.files.size).toBe(13);
    expect(s.calls.budget).toHaveLength(0);
    expect(s.calls.credential).toBe(0);
  });
  it('估算路径同样做全量扫描(命中 -> E_REAL_CORPUS_SCAN_HIT)与锁 / 位置闸', async () => {
    const s = await scenario(entriesWith('README.md', `# r\n${gh()}\n`));
    const o = await outcome(
      verifyRealCorpus({
        cfg: s.cfg,
        fs: s.mem,
        uid: 1000,
        toolRepoRoot: '/tool-repo',
        lockPin: s.pins.lock,
      }),
    );
    expect(o.code).toBe('E_REAL_CORPUS_SCAN_HIT');
    expect(o.detail['rule']).toBe('gh_token');
    const s2 = await scenario();
    const o2 = await outcome(
      verifyRealCorpus({
        cfg: s2.cfg,
        fs: s2.mem,
        uid: 1000,
        toolRepoRoot: '/tool-repo',
        lockPin: sha('0'),
      }),
    );
    expect(o2.detail['reason']).toBe('lock_pin');
  });
});

/**
 * 顺序(G10):任意一组「同时成立的违规」,报告的必是序里第一个;且预算端口 / 凭据检查 / 工厂只在其之前的步骤全过时才可能被触及。
 * 违规彼此独立(各动不同输入),`pre` 在 seal 之前施加(改变被签名的内容),`post` 在 seal 之后(改摘要 / 配置 / 文件)。
 */
type Breaker = {
  id: string;
  pre?: (s: Scenario) => void;
  post?: (s: Scenario) => void;
  extra?: Parameters<Scenario['run']>[1];
  expect: { code: string; reason?: string; part?: string };
};
const BREAKERS: Breaker[] = [
  {
    id: 'scope',
    post: (s) => void (s.cfg.egress.real_corpus!.scope = 'x'),
    expect: { code: 'E_REAL_CORPUS_GATE', reason: 'scope' },
  },
  {
    id: 'grant_pin',
    post: (s) => void (s.pins.owner_grant = sha('0')),
    expect: { code: 'E_REAL_CORPUS_GATE', reason: 'attestation', part: 'grant_pin' },
  },
  {
    id: 'lock_pin',
    post: (s) => void (s.pins.lock = sha('0')),
    expect: { code: 'E_REAL_CORPUS_GATE', reason: 'lock_pin' },
  },
  {
    id: 'binding',
    pre: (s) => void (s.over.grant = { repo_id: 'other-org/other' }),
    expect: { code: 'E_REAL_CORPUS_GATE', reason: 'attestation', part: 'repo_id' },
  },
  {
    id: 'root',
    post: (s) => void (s.cfg.paths.data_dir = `${OUT}/corpus/d`),
    expect: { code: 'E_REAL_CORPUS_GATE', reason: 'root_location' },
  },
  {
    id: 'files',
    post: (s) => s.mem.flipByte(`${OUT}/corpus/README.md`),
    expect: { code: 'E_REAL_CORPUS_GATE', reason: 'files_mismatch' },
  },
  {
    id: 'approval',
    post: (s) => void (s.cfg.egress.approvals = []),
    expect: { code: 'E_REAL_CORPUS_GATE', reason: 'approval', part: 'extract' },
  },
  {
    id: 'scan',
    post: (s) => void (s.cfg.egress.scan.on_hit = 'redact'),
    expect: { code: 'E_REAL_CORPUS_GATE', reason: 'scan_on_hit' },
  },
  {
    id: 'control',
    extra: { configPath: `${OUT}/corpus/kw.yaml` },
    expect: { code: 'E_REAL_CORPUS_GATE', reason: 'control_in_root' },
  },
  {
    id: 'quality',
    post: (s) => s.mem.removeTree(`${CTL}/quality.json`),
    expect: { code: 'E_REAL_CORPUS_GATE', reason: 'judge_quality_missing' },
  },
  {
    id: 'budget',
    post: (s) =>
      void (s.budgetPort = {
        // 计数包装:被替换的拒绝端口一旦被调用,s.calls.budget 就会记到
        approve: (r) => {
          s.calls.budget.push(r);
          return denyAllBudgetPort.approve(r);
        },
      }),
    expect: { code: 'E_REAL_BUDGET_UNCONFIRMED' },
  },
  {
    id: 'credential',
    post: (s) => void (s.credentialOk = false),
    expect: { code: 'E_ADAPTER_CREDENTIAL' },
  },
];

describe('G10 顺序(属性)', () => {
  it('任意违规子集:报告序里第一个;之前的步骤全过才触及预算端口 / 凭据;失败时工厂恒为 0', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.subarray(
          BREAKERS.map((_, i) => i),
          { minLength: 1 },
        ),
        async (idx) => {
          const chosen = idx.map((i) => BREAKERS[i]!);
          const first = chosen[0]!; // subarray 保持原序 = 契约序
          const s = await scenario();
          for (const b of chosen) b.pre?.(s);
          s.seal();
          for (const b of chosen) b.post?.(s);
          const extra = Object.assign({}, ...chosen.map((b) => b.extra ?? {})) as Parameters<
            Scenario['run']
          >[1];
          let factories = 0;
          const o = await outcome(assembleAfterGate(s.input('build', extra), () => ++factories));
          expect(o.code, `${chosen.map((b) => b.id)} -> ${JSON.stringify(o.detail)}`).toBe(
            first.expect.code,
          );
          if (first.expect.reason !== undefined)
            expect(o.detail['reason']).toBe(first.expect.reason);
          if (first.expect.part !== undefined) expect(o.detail['part']).toBe(first.expect.part);
          expect(factories).toBe(0);
          const firstIdx = BREAKERS.indexOf(first);
          const budgetIdx = BREAKERS.findIndex((b) => b.id === 'budget');
          const credIdx = BREAKERS.findIndex((b) => b.id === 'credential');
          if (firstIdx < budgetIdx) expect(s.calls.budget).toHaveLength(0);
          if (firstIdx < credIdx) expect(s.calls.credential).toBe(0);
        },
      ),
      { numRuns: 60 },
    );
  });
  it('每个违规单独成立时各报各的(基线:全部违规可独立触发)', async () => {
    for (const b of BREAKERS) {
      const s = await scenario();
      b.pre?.(s);
      s.seal();
      b.post?.(s);
      const o = await outcome(s.run('build', b.extra ?? {}));
      expect(o.code, b.id).toBe(b.expect.code);
      // 逐个违规确定性地核「之前的步骤全过才触及预算端口 / 凭据」(属性用例对排在后面的单个违规抽样稀疏)
      const idx = BREAKERS.indexOf(b);
      if (idx < BREAKERS.findIndex((x) => x.id === 'budget'))
        expect(s.calls.budget, b.id).toHaveLength(0);
      if (idx < BREAKERS.findIndex((x) => x.id === 'credential'))
        expect(s.calls.credential, b.id).toBe(0);
    }
  });
  // 相邻两步同时违规 -> 报前一步:确定性地钉住整条顺序(任一步挪到后面的步骤之后,必与某个相邻对冲突);
  // 属性用例的随机子集对具体某一对抽样稀疏,不能单独承担这条保证。每对单独成例,避免单例超时。
  for (let k = 0; k + 1 < BREAKERS.length; k++) {
    const a = BREAKERS[k]!;
    const b = BREAKERS[k + 1]!;
    it(`相邻违规 ${a.id} + ${b.id} -> 报 ${a.id};工厂 0`, async () => {
      const s = await scenario();
      a.pre?.(s);
      b.pre?.(s);
      s.seal();
      a.post?.(s);
      b.post?.(s);
      const extra = Object.assign({}, a.extra ?? {}, b.extra ?? {}) as Parameters<
        Scenario['run']
      >[1];
      let factories = 0;
      const o = await outcome(assembleAfterGate(s.input('build', extra), () => ++factories));
      expect(o.code, JSON.stringify(o.detail)).toBe(a.expect.code);
      if (a.expect.reason !== undefined) expect(o.detail['reason']).toBe(a.expect.reason);
      if (a.expect.part !== undefined) expect(o.detail['part']).toBe(a.expect.part);
      expect(factories).toBe(0);
    });
  }
  it('伪造 / 自签:配置、锁、grant、摘要全部自洽但验收记录缺失 -> 零连接;自洽但绑定错误的验收记录同样拒', async () => {
    const s = await scenario();
    s.mem.removeTree(`${CTL}/acceptance.json`);
    let factories = 0;
    const o = await outcome(assembleAfterGate(s.input('build'), () => ++factories));
    expect(o.detail['reason']).toBe('attestation');
    expect(factories).toBe(0);
  });
});

describe('签发物不被端口 / 钩子改写', () => {
  it('预算端口拿到的确认记录是冻结的;凭证用调用前核对的值签发', async () => {
    const s = await scenario();
    let frozen = false;
    s.budgetPort = {
      approve: (req) => {
        frozen = Object.isFrozen(req.confirmation);
        try {
          (req.confirmation as { plan_sha256: string }).plan_sha256 = sha('0');
        } catch {
          /* 冻结:改写抛错,正是期望 */
        }
        return Promise.resolve();
      },
    };
    const pass = await s.run('build');
    expect(frozen).toBe(true);
    expect(pass.budget.plan_sha256).not.toBe(sha('0'));
  });
  it('验证钩子拿到的锁是冻结的:afterFiles 删清单项会抛错,verifyRealCorpus 不成功返回', async () => {
    const s = await scenario();
    const i = s.input('build');
    await expect(
      verifyRealCorpus(
        { cfg: i.cfg, fs: i.fs, uid: i.uid, toolRepoRoot: i.toolRepoRoot, lockPin: i.pins.lock },
        {
          afterFiles: (lock) => {
            lock.files.pop();
          },
        },
      ),
    ).rejects.toThrow(TypeError);
  });
});
