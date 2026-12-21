import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { parseArgs } from '../../src/cli/args.js';
import { writeEstimateReport } from '../../src/cli/estimate-report-out.js';
import { estimateRealCorpus } from '../../src/cli/real-estimate.js';
import type { EstimateEnv } from '../../src/cli/real-estimate.js';
import { readOnlyFsOf } from '../../src/fs/read-only.js';
import { CANDIDATES_PER_CHUNK_MAX } from '../../src/model/extract.js';
import { KwError } from '../../src/ports/errors.js';
import { buildPlanOf, planDigest } from '../../src/realcorpus/run-plan.js';
import type { BuildPlan } from '../../src/realcorpus/run-plan.js';
import { OUT, TOOL_REPO } from '../corpus/env.js';
import { cliEnv, CONFIG } from '../helpers/cli-env.js';
import { importsOf, SRC_ROOT } from '../helpers/deps.js';
import { holds } from '../helpers/prop.js';
import { DATA_DIR, estimateWorld, isWriteOp, realYaml } from '../helpers/real-estimate-env.js';
import type { World } from '../helpers/real-estimate-env.js';
import { CONFIG_PATH } from '../real-corpus/env.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * KW5 S5.2b-1(CONTRACT §19.21):`kw build --estimate --write-report`(real)落盘 `D/eval/estimate-build-<plan_sha256>.json`。
 * 全部离线:内存文件系统、合成语料、真 YAML 走真实 `readConfig`;探针沿用 S5.3b-1 的世界(env 哨兵 / fs 录制 / 工厂与 fetch 计数)。
 */
afterEach(() => vi.restoreAllMocks());

const WRITE_ARGV = ['build', '--estimate', '--write-report', '--config', CONFIG_PATH, '--json'];
const EVAL_DIR = `${DATA_DIR}/eval`;
const NAME_RE = /^estimate-build-([0-9a-f]{64})\.json$/;
const E_KEYS = [
  'chunks',
  'curate_tokens',
  'endpoint_facts',
  'estimate',
  'estimate_scope',
  'extract_tokens',
  'note',
  'over',
  'public_exception_note',
  'verify_tokens',
];

type Report = {
  kw_estimate_report: number;
  kind: string;
  plan_sha256: string;
  plan: BuildPlan;
  required: { min_build_max_tokens: number };
  note: string;
};
const reportFile = (w: World): string => {
  const names = w.mem.list(EVAL_DIR);
  const hit = names.filter((n) => NAME_RE.test(n));
  expect(hit.length, `eval 目录条目:${names.join(',')}`).toBe(1);
  return `${EVAL_DIR}/${hit[0] as string}`;
};
const readReport = (w: World): Report => JSON.parse(w.mem.readText(reportFile(w))) as Report;
const code = (e: string): string => /^error: (\S+)/.exec(e)?.[1] ?? 'NONE';

describe('写路径:首次落盘', () => {
  it('退出码 0;stdout 键集与默认路径一致;stderr 恰一行 `report written`;文件 0600、目录 0700、无临时残留;报告自洽', async () => {
    const w = await estimateWorld();
    const r = await w.run(WRITE_ARGV);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toBe('report written\n');
    expect(Object.keys(w.fields()).sort()).toEqual(E_KEYS);
    const names = w.mem.list(EVAL_DIR);
    expect(names.length).toBe(1);
    const file = reportFile(w);
    expect(w.mem.modeOf(file) & 0o777).toBe(0o600);
    expect(w.mem.modeOf(EVAL_DIR) & 0o777).toBe(0o700);
    const rep = readReport(w);
    expect(Object.keys(rep).sort()).toEqual([
      'kind',
      'kw_estimate_report',
      'note',
      'plan',
      'plan_sha256',
      'required',
    ]);
    expect(rep.kind).toBe('build');
    expect(file.endsWith(`estimate-build-${rep.plan_sha256}.json`)).toBe(true);
    expect(planDigest(rep.plan)).toBe(rep.plan_sha256);
    expect(rep.plan.corpus_lock_sha256).toBe(w.s.pins.lock);
    // 计划数值与 stdout 同源:13 个文件各 1 块 -> 13 次 extract、13 × 候选上限次 verify;单趟 = stdout 的 estimate
    const f = w.fields();
    expect(rep.plan.calls).toEqual({ extract: 13, verify: 13 * CANDIDATES_PER_CHUNK_MAX });
    expect(rep.plan.tokens.extract).toBe(f['extract_tokens']);
    expect(rep.plan.tokens.verify).toBe(f['verify_tokens']);
    expect(rep.plan.tokens.per_pass).toBe(f['estimate']);
    expect(rep.plan.retry_max_attempts).toBe((await w.loadCfg()).model.retry.max_attempts);
    expect(rep.plan.tokens.worst).toBe(rep.plan.tokens.per_pass * rep.plan.retry_max_attempts);
    expect(rep.required.min_build_max_tokens).toBe(rep.plan.tokens.worst);
    expect(rep.note).toBe('not_a_budget_confirmation');
    // 零外部能力:只读过锁 pin;无工厂 / 无网络
    expect(w.envLog.gets).toEqual(['KW_REAL_PIN_LOCK']);
    expect(w.envLog.violations).toEqual([]);
    expect(w.factories).toEqual([]);
    expect(w.fetchCalls()).toBe(0);
  });
  it('报告内容不含路径 / 正文金丝雀 / 密钥变量名 / 预算数值与超限判定 / 时间戳', async () => {
    const w = await estimateWorld();
    await w.run(WRITE_ARGV);
    const t = w.mem.readText(reportFile(w));
    for (const bad of [
      '/safe',
      '/data',
      '/store',
      'canary-body-marker',
      'KW_TEST_API_KEY',
      'limits',
      'over',
      'daily',
    ])
      expect(t.includes(bad), bad).toBe(false);
    // 时间戳形状(ISO 日期 + 时刻);版本串里的日期不算
    expect(/\d{4}-\d\d-\d\dT\d\d:/.test(t)).toBe(false);
  });
  it('超限(退出码 4)时报告照样落盘:owner 要靠它定数值', async () => {
    const w = await estimateWorld({ yaml: { call: 512, build: 512, daily: 512 } });
    const r = await w.run(WRITE_ARGV);
    expect(r.code, r.err).toBe(4);
    expect(r.err).toBe('report written\n');
    expect(readReport(w).plan.tokens.worst).toBeGreaterThan(512);
  });
  it('重试乘数:retry_max_attempts 取 1 与 5,worst = per_pass × retry;stdout 的 estimate 仍是单趟值(不是 G9 上界)', async () => {
    const per: number[] = [];
    for (const k of [1, 5]) {
      const w = await estimateWorld();
      w.mem.overwrite(
        CONFIG_PATH,
        realYaml(w.s).replace('  params:\n', `  retry:\n    max_attempts: ${k}\n  params:\n`),
      );
      const r = await w.run(WRITE_ARGV);
      expect(r.code, r.err).toBe(0);
      const rep = readReport(w);
      expect(rep.plan.retry_max_attempts).toBe(k);
      expect(rep.plan.tokens.worst).toBe(rep.plan.tokens.per_pass * k);
      expect(w.fields()['estimate']).toBe(rep.plan.tokens.per_pass);
      per.push(rep.plan.tokens.per_pass);
    }
    expect(per[0]).toBe(per[1]);
  });
  it('链接发布:目标路径上没有 open;临时文件(create_excl)写全并 fsync 之后才 link,link 之后同步目录', async () => {
    const w = await estimateWorld();
    await w.run(WRITE_ARGV);
    const target = reportFile(w);
    // MUTATION-ANCHOR: M-RUNPLAN-REPORT-LINK-PUBLISH(直接 create_excl 写目标 -> 目标路径上出现 open、缺 link)
    expect(w.fsLog.filter((o) => o.op === 'open' && o.path === target)).toEqual([]);
    const ops = w.fsLog.map((o) => o.op);
    const iLink = ops.indexOf('link');
    expect(iLink).toBeGreaterThan(-1);
    const iCreate = w.fsLog.findIndex((o) => o.op === 'open' && o.mode === 'create_excl');
    expect(iCreate).toBeGreaterThan(-1);
    expect(w.fsLog[iCreate]?.path?.includes('/.tmp-')).toBe(true);
    expect(ops.indexOf('fsync')).toBeGreaterThan(iCreate);
    expect(ops.indexOf('fsync')).toBeLessThan(iLink);
    expect(ops.slice(iLink + 1).includes('fsyncDir')).toBe(true);
    expect(ops.slice(iLink + 1).includes('unlink')).toBe(true);
  });
});

describe('P3:幂等', () => {
  it('同输入第二次:零写入(写类 fs 调用 0)、`report unchanged`、字节不变', async () => {
    const w = await estimateWorld();
    await w.run(WRITE_ARGV);
    const file = reportFile(w);
    const before = w.mem.readBytes(file);
    w.fsLog.length = 0;
    const r = await w.run(WRITE_ARGV);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toBe('report unchanged\n');
    // MUTATION-ANCHOR: M-RUNPLAN-REPORT-IDEMPOTENT(重复运行改写 / 补 fsyncDir / 更新 mtime -> 写类调用计数 > 0)
    expect(w.fsLog.filter(isWriteOp)).toEqual([]);
    expect(Buffer.from(w.mem.readBytes(file)).equals(Buffer.from(before))).toBe(true);
    expect(w.mem.list(EVAL_DIR).length).toBe(1);
  });
  it('改配置里的 call / build / daily 预算数值后重跑:报告字节不变、零写入、不冲突', async () => {
    const w = await estimateWorld();
    await w.run(WRITE_ARGV);
    const file = reportFile(w);
    const before = w.mem.readBytes(file);
    for (const y of [{ build: 40_000_000 }, { call: 900_000 }, { daily: 200_000_000 }]) {
      w.mem.overwrite(CONFIG_PATH, realYaml(w.s, y));
      w.fsLog.length = 0;
      const r = await w.run(WRITE_ARGV);
      // MUTATION-ANCHOR: M-RUNPLAN-REPORT-LIMITS-OUT(limits / over 入报告 -> 此处 report_exists_mismatch)
      expect(r.code, r.err).toBe(0);
      expect(r.err).toBe('report unchanged\n');
      expect(w.fsLog.filter(isWriteOp)).toEqual([]);
      expect(Buffer.from(w.mem.readBytes(file)).equals(Buffer.from(before))).toBe(true);
    }
  });
  it('属性:任意单字节篡改磁盘上的报告 -> 再跑 report_exists_mismatch(退出码 3),磁盘字节不变、零写入', async () => {
    const probe = await estimateWorld();
    await probe.run(WRITE_ARGV);
    const len = probe.mem.readBytes(reportFile(probe)).length;
    await holds(
      fc.asyncProperty(fc.integer({ min: 0, max: len - 1 }), async (at) => {
        const w = await estimateWorld();
        await w.run(WRITE_ARGV);
        const file = reportFile(w);
        w.mem.flipByte(file, at);
        const tampered = w.mem.readBytes(file);
        w.fsLog.length = 0;
        const r = await w.run(WRITE_ARGV);
        expect(r.code).toBe(3);
        expect(r.err).toContain('report_exists_mismatch');
        expect(code(r.err)).toBe('E_REAL_CORPUS_GATE');
        expect(Buffer.from(w.mem.readBytes(file)).equals(Buffer.from(tampered))).toBe(true);
        expect(w.fsLog.filter(isWriteOp)).toEqual([]);
        expect(w.mem.list(EVAL_DIR).length).toBe(1);
      }),
      { numRuns: 12 },
    );
  });
  it('长度不同(截断 / 追加)同样冲突且不改磁盘', async () => {
    for (const edit of [
      (b: Uint8Array) => b.slice(0, b.length - 3),
      (b: Uint8Array) => Uint8Array.from([...b, 10]),
    ]) {
      const w = await estimateWorld();
      await w.run(WRITE_ARGV);
      const file = reportFile(w);
      w.mem.overwrite(file, edit(w.mem.readBytes(file)));
      const snap = w.mem.readBytes(file);
      const r = await w.run(WRITE_ARGV);
      expect(r.code).toBe(3);
      expect(r.err).toContain('report_exists_mismatch');
      expect(Buffer.from(w.mem.readBytes(file)).equals(Buffer.from(snap))).toBe(true);
    }
  });
  it('宽权限(0644)的已有目标文件 -> E_PATH_LEAF(退出码 3),不读不改', async () => {
    const w = await estimateWorld();
    await w.run(WRITE_ARGV);
    const file = reportFile(w);
    w.mem.setMode(file, 0o644);
    const r = await w.run(WRITE_ARGV);
    expect(r.code).toBe(3);
    expect(code(r.err)).toBe('E_PATH_LEAF');
  });
});

describe('并发与崩溃', () => {
  it('另一进程在 link 之前抢先发布了相同字节:written=false(`report unchanged`),临时文件已清,目录只有一份', async () => {
    const h: { w?: World } = {};
    const w = await estimateWorld({
      before: (op, path) => {
        if (op !== 'link' || path === undefined) return;
        const m = (h.w as World).mem;
        const tmpBytes = m.readBytes(path);
        const sha = (JSON.parse(new TextDecoder().decode(tmpBytes)) as Report).plan_sha256;
        m.writeFile(`${EVAL_DIR}/estimate-build-${sha}.json`, tmpBytes, 0o600);
      },
    });
    h.w = w;
    const r = await w.run(WRITE_ARGV);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toBe('report unchanged\n');
    expect(w.mem.list(EVAL_DIR).length).toBe(1);
  });
  it('抢先发布的是不同字节:report_exists_mismatch,抢先者的字节保持原样,临时文件已清', async () => {
    const h: { w?: World } = {};
    let theirs: Uint8Array = new Uint8Array();
    let target = '';
    const w = await estimateWorld({
      before: (op, path) => {
        if (op !== 'link' || path === undefined) return;
        const m = (h.w as World).mem;
        const b = m.readBytes(path).slice();
        b[b.length - 1] = 0x20;
        theirs = b;
        const sha = (JSON.parse(new TextDecoder().decode(m.readBytes(path))) as Report).plan_sha256;
        target = `${EVAL_DIR}/estimate-build-${sha}.json`;
        m.writeFile(target, b, 0o600);
      },
    });
    h.w = w;
    const r = await w.run(WRITE_ARGV);
    expect(r.code).toBe(3);
    expect(r.err).toContain('report_exists_mismatch');
    expect(Buffer.from(w.mem.readBytes(target)).equals(Buffer.from(theirs))).toBe(true);
    expect(w.mem.list(EVAL_DIR)).toEqual([target.slice(target.lastIndexOf('/') + 1)]);
  });
  it('他人留下的 .tmp- 残留不被读取、不被清理,也不阻挡发布', async () => {
    const w = await estimateWorld();
    w.mem.mkdirp(EVAL_DIR, 0o700);
    w.mem.writeFile(`${EVAL_DIR}/.tmp-deadbeef`, 'partial', 0o600);
    const r = await w.run(WRITE_ARGV);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toBe('report written\n');
    expect(w.mem.exists(`${EVAL_DIR}/.tmp-deadbeef`)).toBe(true);
    expect(w.mem.readText(`${EVAL_DIR}/.tmp-deadbeef`)).toBe('partial');
  });
  it('写临时文件中途失败:无目标文件;自己的临时文件被清理;错误上抛(退出码非 0)', async () => {
    const w = await estimateWorld({
      before: (op) => {
        if (op === 'fsync') throw new Error('disk gone');
      },
    });
    const r = await w.run(WRITE_ARGV);
    expect(r.code).not.toBe(0);
    expect(w.mem.list(EVAL_DIR).filter((n) => NAME_RE.test(n))).toEqual([]);
    expect(w.mem.list(EVAL_DIR).filter((n) => n.startsWith('.tmp-'))).toEqual([]);
  });
});

describe('默认路径不变与旗标规则', () => {
  it('不带 --write-report:零写入、不创建 data_dir、stderr 为空;stdout 与带旗标时逐字节相同', async () => {
    const a = await estimateWorld();
    const ra = await a.run();
    // MUTATION-ANCHOR: M-RUNPLAN-DEFAULT-ZERO-WRITE(不带旗标也写 -> 写类调用 / data_dir 出现)
    expect(ra.code, ra.err).toBe(0);
    expect(ra.err).toBe('');
    expect(a.fsLog.filter(isWriteOp)).toEqual([]);
    expect(a.mem.exists(DATA_DIR)).toBe(false);
    const b = await estimateWorld();
    const rb = await b.run(WRITE_ARGV);
    expect(rb.out).toBe(ra.out);
  });
  it('--write-report 不带 --estimate -> 参数错(退出码 2),不读配置、不写任何东西', async () => {
    const w = await estimateWorld();
    const r = await w.run(['build', '--write-report', '--config', CONFIG_PATH]);
    expect(r.code).toBe(2);
    expect(r.err).toContain('write_report_requires_estimate');
    expect(w.fsLog).toEqual([]);
    expect(() => parseArgs(['build', '--write-report'])).toThrow(KwError);
    expect(parseArgs(['build', '--estimate', '--write-report']).command).toMatchObject({
      writeReport: true,
      estimate: true,
    });
    expect(parseArgs(['build', '--estimate']).command).toMatchObject({ writeReport: false });
  });
  it('非 real 配置带 --estimate --write-report -> E_REFUSED write_report_real_only(退出码 3),无任何落盘', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const r = await e.run(['build', '--estimate', '--write-report', '--config', CONFIG]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('write_report_real_only');
    expect(e.mem.walk('/').some((p) => p.includes('estimate-build-'))).toBe(false);
  });
});

describe('位置守卫(M-RUNPLAN-REPORT-LOCATION)', () => {
  const plan = (sha: string): BuildPlan =>
    buildPlanOf({
      corpus_lock_sha256: sha,
      adapter: 'gateway',
      protocol: null,
      wire_version: 'wire-v1',
      models: { extract: 'm-e', verify: 'm-v' },
      prompt_versions: { extract: 'pe-1', verify: 'pv-1' },
      templates_sha256: { extract: 'e'.repeat(64), verify: 'f'.repeat(64) },
      chunker_version: 'chunker-1',
      output_caps: { extract: 512, verify: 256 },
      retry_max_attempts: 3,
      calls: { extract: 1, verify: 1 },
      tokens: { extract: 10, verify: 10 },
    });
  const attempt = async (
    w: World,
    dataDir: string,
  ): Promise<{ outcome: string; tree: string[] }> => {
    const cfg = await w.loadCfg();
    const withDir = { ...cfg, paths: { ...cfg.paths, data_dir: dataDir } };
    try {
      await writeEstimateReport(
        { fs: w.mem, uid: 1000, toolRepoRoot: TOOL_REPO, cfg: withDir },
        plan('c'.repeat(64)),
      );
    } catch (e) {
      if (e instanceof KwError) return { outcome: `${e.code}`, tree: w.mem.walk('/') };
      throw e;
    }
    return { outcome: 'NO_ERROR', tree: w.mem.walk('/') };
  };
  it('正向控制:合法 data_dir 写入成功', async () => {
    const w = await estimateWorld();
    const r = await attempt(w, DATA_DIR);
    expect(r.outcome).toBe('NO_ERROR');
  });
  it('符号链接别名的 data_dir 解析进语料根 -> E_PATH_OVERLAP,树不变', async () => {
    const w = await estimateWorld();
    w.mem.symlink(`${OUT}/corpus`, '/alias');
    const before = w.mem.walk('/');
    const r = await attempt(w, '/alias/d');
    expect(r.outcome).toBe('E_PATH_OVERLAP');
    expect(r.tree).toEqual(before);
  });
  it('仅大小写不同的 data_dir 落在语料根下 -> E_PATH_OVERLAP,树不变', async () => {
    const w = await estimateWorld();
    const before = w.mem.walk('/');
    const r = await attempt(w, `${OUT.toUpperCase()}/CORPUS/d`);
    expect(r.outcome).toBe('E_PATH_OVERLAP');
    expect(r.tree).toEqual(before);
  });
  it('字面落在语料根下 / 工具仓库内 -> 拒绝,树不变', async () => {
    const w = await estimateWorld();
    const before = w.mem.walk('/');
    expect((await attempt(w, `${OUT}/corpus/d`)).outcome).toBe('E_PATH_OVERLAP');
    expect((await attempt(w, `${TOOL_REPO}/d`)).outcome).toBe('E_PATH_IN_TOOL_REPO');
    expect(w.mem.walk('/')).toEqual(before);
  });
});

describe('写端口不是估算入口能力(M-RUNPLAN-SINK-NOT-IN-ENV)', () => {
  const directEnv = (w: World): EstimateEnv => ({
    fs: readOnlyFsOf(w.host.fs),
    clock: w.host.clock,
    uid: 1000,
    toolRepoRoot: TOOL_REPO,
    lockPin: w.s.pins.lock,
  });
  it('入口对象多一个 sink 键 -> E_INTERNAL estimate_env(五键精确不变);写端口只能走独立的第四参数', async () => {
    const w = await estimateWorld();
    const cfg = await w.loadCfg();
    const sink = { commit: vi.fn(() => Promise.resolve({ written: true })) };
    await expect(
      estimateRealCorpus({ ...directEnv(w), sink } as unknown as EstimateEnv, cfg, CONFIG_PATH),
    ).rejects.toMatchObject({ code: 'E_INTERNAL' });
    expect(sink.commit).not.toHaveBeenCalled();
    const ok = await estimateRealCorpus(directEnv(w), cfg, CONFIG_PATH, sink);
    expect(ok.report).toBe('written');
    expect(sink.commit).toHaveBeenCalledTimes(1);
    const arg = sink.commit.mock.calls[0] as unknown as [BuildPlan];
    expect(arg[0].kind).toBe('build');
  });
  it('不带写端口:不构造计划、不出现 report 字段;写端口失败向上抛(不吞)', async () => {
    const w = await estimateWorld();
    const cfg = await w.loadCfg();
    const r = await estimateRealCorpus(directEnv(w), cfg, CONFIG_PATH);
    expect('report' in r).toBe(false);
    const failing = {
      commit: () =>
        Promise.reject(new KwError('E_REAL_CORPUS_GATE', { reason: 'report_exists_mismatch' })),
    };
    await expect(estimateRealCorpus(directEnv(w), cfg, CONFIG_PATH, failing)).rejects.toMatchObject(
      {
        code: 'E_REAL_CORPUS_GATE',
      },
    );
  });
  it('real-estimate.ts 不引用落盘模块(写能力留在组合根):无对 estimate-report-out 的 import', () => {
    const text = readFileSync(join(SRC_ROOT, 'cli/real-estimate.ts'), 'utf8');
    expect(importsOf(text).filter((s) => /estimate-report-out/.test(s))).toEqual([]);
  });
});
