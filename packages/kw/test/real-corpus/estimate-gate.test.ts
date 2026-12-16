import { describe, expect, it } from 'vitest';
import { assertRealEstimateGate, isRealEstimatePass } from '../../src/realcorpus/estimate-gate.js';
import type { RealEstimateGateInput } from '../../src/realcorpus/estimate-gate.js';
import { syntheticAwsKey } from '../helpers/synthetic-keys.js';
import type { FsOp } from '../helpers/real-estimate-env.js';
import {
  BODY_CANARY,
  PROTECTED_FILES,
  canaryEntries,
  isWriteOp,
  recordFs,
} from '../helpers/real-estimate-env.js';
import { OUT, TOOL_REPO } from '../corpus/env.js';
import { CONFIG_PATH, CTL, outcome, scenario, sha } from './env.js';
import type { Scenario } from './env.js';

/**
 * S5.3b-1:`assertRealEstimateGate` = `verifyRealCorpus`(G2–G5、G3 realpath、G7)+ 估算入口自己补的 G1 两项
 * (scope、适配器)+ G8 位置检查(只对它读到的配置与锁)。**不含** grant / 验收 / G6 审批 / 质量报告 / 预算 / 凭据 / 端点。
 */
type Gin = Partial<RealEstimateGateInput>;
function input(s: Scenario, fsLog: FsOp[] | null, over: Gin = {}): RealEstimateGateInput {
  return {
    cfg: s.cfg,
    configPath: CONFIG_PATH,
    fs: fsLog === null ? s.mem : recordFs(s.mem, fsLog),
    uid: 1000,
    toolRepoRoot: TOOL_REPO,
    lockPin: s.pins.lock,
    ...over,
  };
}
const rc = (s: Scenario): { scope: string } =>
  s.cfg.egress.real_corpus as unknown as { scope: string };

describe('assertRealEstimateGate:通过', () => {
  it('不需要 grant / 验收 / 预算 / 质量报告:四个文件都不存在也通过;fs 录制里没有任何对它们的探测(连 lstat / realpath 都没有)', async () => {
    const s = await scenario();
    for (const p of PROTECTED_FILES) s.mem.removeTree(p);
    const log: FsOp[] = [];
    const pass = await assertRealEstimateGate(input(s, log));
    expect(isRealEstimatePass(pass)).toBe(true);
    for (const p of PROTECTED_FILES) expect(log.filter((o) => o.path === p)).toEqual([]);
    expect(log.filter(isWriteOp)).toEqual([]);
    expect([...pass.corpus.files.keys()]).toHaveLength(13);
  });
  it('四个文件都在也不碰它们(估算不打开、不探测受控记录;只读配置与锁的位置)', async () => {
    const s = await scenario();
    const log: FsOp[] = [];
    await assertRealEstimateGate(input(s, log));
    for (const p of PROTECTED_FILES) expect(log.filter((o) => o.path === p)).toEqual([]);
  });
  it.each([
    'owner_grant',
    'acceptance_record',
    'budget_confirmation',
    'judge_quality_report',
  ] as const)(
    '负(角色碰撞,M-S53B-EST-ROLE-CLASH):%s 的路径指向语料根下的白名单文件 -> control_in_root{part:%s};语料根下零 open(不被当语料读取)',
    async (role) => {
      const s = await scenario();
      const blocks = s.cfg.egress.real_corpus as unknown as Record<string, { path: string }>;
      (blocks[role] as { path: string }).path = `${OUT}/corpus/README.md`;
      const log: FsOp[] = [];
      expect(await outcome(assertRealEstimateGate(input(s, log)))).toEqual({
        code: 'E_REAL_CORPUS_GATE',
        detail: { reason: 'control_in_root', part: role },
      });
      expect(log.filter((o) => (o.path ?? '').startsWith(`${OUT}/corpus`))).toEqual([]);
    },
  );
  it.each([
    'owner_grant',
    'acceptance_record',
    'budget_confirmation',
    'judge_quality_report',
  ] as const)(
    '负(角色碰撞):%s 的路径与语料锁 / 锁摘要副本同目录或同路径 -> control_in_root;导出目录下零 open',
    async (role) => {
      for (const target of [`${OUT}/REALCORPUS.lock.json`, `${OUT}/REALCORPUS.lock.sha256`]) {
        const s = await scenario();
        const blocks = s.cfg.egress.real_corpus as unknown as Record<string, { path: string }>;
        (blocks[role] as { path: string }).path = target;
        const log: FsOp[] = [];
        expect(await outcome(assertRealEstimateGate(input(s, log)))).toEqual({
          code: 'E_REAL_CORPUS_GATE',
          detail: { reason: 'control_in_root', part: role },
        });
        expect(log.filter((o) => (o.path ?? '').startsWith(OUT))).toEqual([]);
      }
    },
  );
  it('G6 不在估算闸里:allow_categories 不是 [锁的类别]、没有任何审批也通过(完整闸才核)', async () => {
    const s = await scenario();
    s.cfg.egress.allow_categories = ['other'];
    s.cfg.egress.approvals = [];
    const pass = await assertRealEstimateGate(input(s, null));
    expect(isRealEstimatePass(pass)).toBe(true);
  });
  it('通过物是品牌:伪造的同形对象、展开拷贝都不被承认;外壳冻结,写入抛 TypeError', async () => {
    const s = await scenario();
    const pass = await assertRealEstimateGate(input(s, null));
    expect(isRealEstimatePass({ ...pass })).toBe(false);
    expect(isRealEstimatePass(Object.create(pass))).toBe(false);
    expect(isRealEstimatePass(null)).toBe(false);
    expect(() => {
      (pass as unknown as { cfg: unknown }).cfg = {};
    }).toThrow(TypeError);
  });
  it('通过物里的配置是入口快照:之后改调用方的配置不影响它', async () => {
    const s = await scenario();
    const pass = await assertRealEstimateGate(input(s, null));
    const before = pass.cfg.model.budget.build_max_tokens;
    s.cfg.model.budget.build_max_tokens = 1;
    expect(pass.cfg.model.budget.build_max_tokens).toBe(before);
    expect(() => {
      pass.cfg.model.budget.build_max_tokens = 2;
    }).toThrow(TypeError);
  });
});

describe('assertRealEstimateGate:拒绝(每项各一个负例)', () => {
  it('G1 scope 不是 public_only -> GATE{scope},且先于任何文件读取(fs 录制为空)', async () => {
    const s = await scenario();
    rc(s).scope = 'private';
    const log: FsOp[] = [];
    expect(await outcome(assertRealEstimateGate(input(s, log)))).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'scope' },
    });
    expect(log).toEqual([]);
  });
  it('G1 适配器不是 gateway / claude-api(fake / claude-cli)-> GATE{adapter},先于任何文件读取', async () => {
    for (const a of ['fake', 'claude-cli']) {
      const s = await scenario();
      (s.cfg.model as { adapter: string }).adapter = a;
      const log: FsOp[] = [];
      expect(await outcome(assertRealEstimateGate(input(s, log))), a).toEqual({
        code: 'E_REAL_CORPUS_GATE',
        detail: { reason: 'adapter' },
      });
      expect(log, a).toEqual([]);
    }
  });
  it('claude-api 适配器放行(对照:拒绝不是因为「非 gateway」)', async () => {
    const s = await scenario();
    (s.cfg.model as { adapter: string }).adapter = 'claude-api';
    expect(isRealEstimatePass(await assertRealEstimateGate(input(s, null)))).toBe(true);
  });
  it('corpus 不是 real / 无 real_corpus 块 -> 拒(GATE{corpus} / E_CORPUS_REAL_UNAVAILABLE)', async () => {
    const a = await scenario();
    (a.cfg.project as { corpus: string }).corpus = 'fixture';
    expect(await outcome(assertRealEstimateGate(input(a, null)))).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'corpus' },
    });
    const b = await scenario();
    delete (b.cfg.egress as { real_corpus?: unknown }).real_corpus;
    expect((await outcome(assertRealEstimateGate(input(b, null)))).code).toBe(
      'E_CORPUS_REAL_UNAVAILABLE',
    );
  });
  it('corpus 检查排在最前:corpus 非 real 且 scope / 适配器也不合规 -> 仍报 corpus,fs 录制为空(M-S53B-EST-CORPUS-REAL)', async () => {
    const s = await scenario();
    (s.cfg.project as { corpus: string }).corpus = 'fixture';
    rc(s).scope = 'private';
    (s.cfg.model as { adapter: string }).adapter = 'fake';
    const log: FsOp[] = [];
    expect(await outcome(assertRealEstimateGate(input(s, log)))).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'corpus' },
    });
    expect(log).toEqual([]);
  });
  it('锁摘要不符(格式正确但不是这份锁)-> GATE{lock_pin}', async () => {
    const s = await scenario();
    expect(await outcome(assertRealEstimateGate(input(s, null, { lockPin: sha('1') })))).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'lock_pin' },
    });
  });
  it('G3 继承:data_dir 与语料根只差大小写 -> root_location{overlap}(估算同样拒)', async () => {
    const s = await scenario();
    s.cfg.paths.data_dir = `${OUT}/CORPUS/d`;
    expect(await outcome(assertRealEstimateGate(input(s, null)))).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'root_location', part: 'overlap' },
    });
  });
  it('G4 继承:导出目录多一个锁外文件 -> files_mismatch,且该文件从未被 open(先枚举、再比集合、最后才读集合内字节)', async () => {
    const s = await scenario();
    s.mem.writeFile(`${OUT}/corpus/docs/extra-note.md`, '# x\n');
    const log: FsOp[] = [];
    expect(await outcome(assertRealEstimateGate(input(s, log)))).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'files_mismatch' },
    });
    // 锚点 M-S53B-EST-ENUM-FIRST 的见证:集合内文件也一个都没被读(多出一项在读字节之前就拒)
    expect(
      log.filter((o) => o.op === 'open' && (o.path ?? '').startsWith(`${OUT}/corpus/`)),
    ).toEqual([]);
  });
  it('G7 继承:语料内容命中扫描 -> E_REAL_CORPUS_SCAN_HIT,detail 只有规则名与路径摘要前缀(不含命中内容)', async () => {
    const key = syntheticAwsKey();
    const entries = canaryEntries();
    (entries[0] as { content: string }).content += `\n${key}\n`;
    const s = await scenario(entries);
    const o = await outcome(assertRealEstimateGate(input(s, null)));
    expect(o.code).toBe('E_REAL_CORPUS_SCAN_HIT');
    expect(Object.keys(o.detail).sort()).toEqual(['label_sha256_16', 'rule']);
    expect(JSON.stringify(o.detail)).not.toContain(key);
    expect(JSON.stringify(o.detail)).not.toContain(BODY_CANARY);
  });
  it('G7 不可被配置关掉:熵检测关闭 / on_hit=redact -> 拒(scan_config / scan_on_hit)', async () => {
    const a = await scenario();
    a.cfg.egress.scan.entropy.enabled = false;
    expect((await outcome(assertRealEstimateGate(input(a, null)))).detail['reason']).toBe(
      'scan_config',
    );
    const b = await scenario();
    (b.cfg.egress.scan as { on_hit: string }).on_hit = 'redact';
    expect((await outcome(assertRealEstimateGate(input(b, null)))).detail['reason']).toBe(
      'scan_on_hit',
    );
  });
});

describe('assertRealEstimateGate:G8 位置检查(配置路径;只做位置,不按配置字节核摘要)', () => {
  it('配置路径字面在语料根之下 -> control_in_root{config}(文件不必存在)', async () => {
    const s = await scenario();
    expect(
      await outcome(
        assertRealEstimateGate(input(s, null, { configPath: `${OUT}/corpus/docs/kw.yaml` })),
      ),
    ).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'control_in_root', part: 'config' },
    });
  });
  it('叶子符号链接(链接本身在根外,指向根内文件)-> control_in_root{config}(LL)', async () => {
    const s = await scenario();
    s.mem.symlink(`${OUT}/corpus/docs/deps.md`, `${CTL}/leaf-link.yaml`);
    expect(
      await outcome(
        assertRealEstimateGate(input(s, null, { configPath: `${CTL}/leaf-link.yaml` })),
      ),
    ).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'control_in_root', part: 'config' },
    });
  });
  it('父目录符号链接(PL,目录链接指向根内目录)-> control_in_root{config};链接指向根外目录则放行(只要位置检查通过即接受解析后的目标)', async () => {
    const s = await scenario();
    s.mem.symlink(`${OUT}/corpus/docs`, `${CTL}/dir-in`);
    expect(
      await outcome(
        assertRealEstimateGate(input(s, null, { configPath: `${CTL}/dir-in/deps.md` })),
      ),
    ).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'control_in_root', part: 'config' },
    });
    s.mem.mkdirp(`${CTL}/real-dir`);
    s.mem.writeFile(`${CTL}/real-dir/kw.yaml`, 'x\n');
    s.mem.symlink(`${CTL}/real-dir`, `${CTL}/dir-out`);
    expect(
      isRealEstimatePass(
        await assertRealEstimateGate(input(s, null, { configPath: `${CTL}/dir-out/kw.yaml` })),
      ),
    ).toBe(true);
  });
  it('锁在 G8 里经通过复核的 fd 再读一次且摘要仍等于带外摘要(对照:正常通过)', async () => {
    const s = await scenario();
    const log: FsOp[] = [];
    await assertRealEstimateGate(input(s, log));
    const lockOpens = log.filter(
      (o) => o.op === 'open' && o.path === `${OUT}/REALCORPUS.lock.json`,
    );
    // G2 的按路径读取、`verifyExportDir` 的读取、G8 的复核读取(M-S53B-EST-LOCATION:去掉 G8 即只剩 2 次)
    expect(lockOpens.length).toBe(3);
  });
  it('负(摘要绑定,M-S53B-EST-LOCATION):G8 重开锁前把它换成另一份根外常规文件 -> control_changed{part:lock};先前读到的字节与「位置已证明」的字节必须是同一份', async () => {
    const s = await scenario();
    const lock = `${OUT}/REALCORPUS.lock.json`;
    let opens = 0;
    const fs = recordFs(s.mem, [], (op, path) => {
      if (op === 'open' && path === lock && ++opens === 3)
        s.mem.overwrite(lock, '{"swapped":true}\n');
    });
    expect(await outcome(assertRealEstimateGate(input(s, null, { fs })))).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'control_changed', part: 'lock' },
    });
    expect(opens).toBe(3);
  });
});
