/**
 * M13-8 摘要绑定与工作流接线(W0-44):scripts/tgz-digest.mjs 真进程;release.yml / ci.yml 的步序与真执行「发布前复核」步。
 * 如实边界:G6 的保证是「Pack 之后、Publish 之前复核同一路径的字节」,不声称消除复核与 `npm publish` 之间的窗口。
 */
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { sha256Hex } from '../../scripts/lib/tgz-digest.mjs';
import { readText } from '../../src/io/read-fs.js';
import * as safe from '../../src/io/safe-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import { makeSandbox, type Sandbox } from './helpers.js';
import { spawnTool } from './real-pack-helper.js';

const SCRIPT = path.join(REPO_ROOT, 'scripts', 'tgz-digest.mjs');
let sb: Sandbox;
beforeAll(async () => {
  sb = await makeSandbox('digest-');
});
let seq = 0;
async function tmp(): Promise<string> {
  const d = path.join(sb.dir, `d-${++seq}`);
  await safe.mkdirp(sb.wctx, d);
  return d;
}
function run(args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnTool(process.execPath, [SCRIPT, ...args], REPO_ROOT, {});
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('M13-8 scripts/tgz-digest.mjs', () => {
  it('print:输出文件字节的 sha256(单行,小写十六进制)', async () => {
    const f = path.join(await tmp(), 'a.tgz');
    await safe.writeFile(sb.wctx, f, 'payload-a');
    const r = run(['print', f]);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(sha256Hex(Buffer.from('payload-a')));
  });
  it('verify:相同通过;检查后被替换 → 退 1 + REL_DIGEST_MISMATCH', async () => {
    const f = path.join(await tmp(), 'a.tgz');
    await safe.writeFile(sb.wctx, f, 'payload-a');
    const want = sha256Hex(Buffer.from('payload-a'));
    expect(run(['verify', f, want]).code).toBe(0);
    await safe.writeFile(sb.wctx, f, 'payload-b');
    const r = run(['verify', f, want]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('REL_DIGEST_MISMATCH');
  });
  it('verify:期望摘要为空 / 格式错 / 文件读不到 → 退 1(不放行);缺参 / 未知子命令 → 退 2', async () => {
    const f = path.join(await tmp(), 'a.tgz');
    await safe.writeFile(sb.wctx, f, 'x');
    const want = sha256Hex(Buffer.from('x'));
    expect(run(['verify', f, '']).code).toBe(1);
    expect(run(['verify', f, want.toUpperCase()]).code).toBe(1);
    expect(run(['verify', path.join(path.dirname(f), 'nope.tgz'), want]).code).toBe(1);
    expect(run(['verify', f]).code).toBe(2);
    expect(run(['print']).code).toBe(2);
    expect(run(['wat']).code).toBe(2);
    expect(run([]).code).toBe(2);
  });
});

interface Step {
  name?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
const wfText = async (file: string): Promise<string> =>
  readText(path.join(REPO_ROOT, '.github', 'workflows', file));
const RELEASE_YML = await wfText('release.yml');
const CI_YML = await wfText('ci.yml');
function steps(file: string, job: string): Step[] {
  const doc = parse(file === 'ci.yml' ? CI_YML : RELEASE_YML) as {
    jobs: Record<string, { steps: Step[] }>;
  };
  return (doc.jobs[job] as { steps: Step[] }).steps;
}
const idx = (ss: Step[], name: string): number => {
  const i = ss.findIndex((s) => s.name === name);
  expect(i, name).toBeGreaterThanOrEqual(0);
  return i;
};

describe('M13-8 release.yml 接线:摘要在检查前算出、检查时核对、发布前复核', () => {
  const ss = steps('release.yml', 'publish');
  const PACK = 'Pack and gate the release tarball';
  const VERIFY = 'Re-verify tarball digest before publish';
  const PUBLISH = 'Publish to npm';

  it('步序:冻结步 < Pack 并检查 < 复核 < 发布;发布是最后一步', async () => {
    const freeze = idx(ss, 'Release freeze must be lifted');
    const pack = idx(ss, PACK);
    const verify = idx(ss, VERIFY);
    const publish = idx(ss, PUBLISH);
    expect(freeze).toBeLessThan(pack);
    expect(pack).toBeLessThan(verify);
    expect(verify).toBe(publish - 1);
    expect(publish).toBe(ss.length - 1);
  });
  it('Pack 步:同一 tgz 先算摘要、门禁带 --sha256、摘要写入环境;摘要不是 64 位就失败', async () => {
    const run = ss[idx(ss, PACK)]?.run ?? '';
    const calc = run.indexOf('node scripts/tgz-digest.mjs print "$TGZ"');
    const gate = run.indexOf(
      'node scripts/check-release-tgz.mjs "$TGZ" --tag "${GITHUB_REF_NAME}"',
    );
    expect(calc).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(calc);
    expect(run).toContain('--sha256 "$DIGEST"');
    expect(run).toContain('"${#DIGEST}" -eq 64');
    expect(run).toContain('RELEASE_TGZ_SHA256=$DIGEST');
    expect(run.indexOf('RELEASE_TGZ_SHA256=$DIGEST')).toBeGreaterThan(gate);
  });
  it('失败必须阻断:关键步骤没有 continue-on-error / if 跳过条件 / `|| true` 容错,job 本身也没有', async () => {
    const doc = parse(RELEASE_YML) as { jobs: { publish: Record<string, unknown> } };
    expect(doc.jobs.publish['continue-on-error']).toBeUndefined();
    for (const name of ['Release freeze must be lifted', PACK, VERIFY, PUBLISH]) {
      const st = ss[idx(ss, name)] as Record<string, unknown>;
      expect(st['continue-on-error'], name).toBeUndefined();
      expect(st['if'], name).toBeUndefined();
      expect(String(st['run']), name).not.toMatch(/\|\|\s*(true|:)|;\s*true\b/);
    }
  });
  it('发布步:恰一条 npm publish,只用 $RELEASE_TGZ,不再 pack', async () => {
    const run = ss[idx(ss, PUBLISH)]?.run ?? '';
    expect(run.match(/npm publish/g)?.length).toBe(1);
    expect(run).toContain('npm publish "$RELEASE_TGZ"');
    expect(run).not.toContain('npm pack');
  });
  it('NPM_TOKEN 只注入发布步', async () => {
    const npmPublishSteps = ss.filter((s) => JSON.stringify(s.env ?? {}).includes('NPM_TOKEN'));
    expect(npmPublishSteps.map((s) => s.name)).toEqual([PUBLISH]);
  });

  describe('伪 runner:真执行 Pack 步的 run 文本(假 npm / 假门禁脚本记录 argv)', () => {
    const packRun = ss[idx(ss, PACK)]?.run ?? '';
    const FAKE_NPM = [
      '#!/bin/sh',
      'dest=""',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--pack-destination" ]; then dest="$2"; fi',
      '  shift',
      'done',
      'printf release-bytes > "$dest/pkg-1.0.0.tgz"',
      '',
    ].join('\n');
    const FAKE_GATE = [
      "import { appendFileSync, writeFileSync } from 'node:fs';",
      'writeFileSync(process.env.ARGV_LOG, JSON.stringify(process.argv.slice(2)));',
      // 模拟「门禁返回前包被改写」:摘要在门禁之前算出,所以登记的摘要必须与改写后的字节不符
      "if (process.env.FAKE_GATE_REWRITE === '1') appendFileSync(process.argv[2], 'tamper');",
      "process.exit(Number(process.env.FAKE_GATE_EXIT ?? '0'));",
      '',
    ].join('\n');
    async function runPack(
      text: string,
      gateExit: number,
      rewrite = false,
    ): Promise<{ status: number | null; argv: string[] | undefined; ghEnv: string }> {
      const root = await tmp();
      const bin = path.join(root, 'bin');
      const scripts = path.join(root, 'scripts');
      const rt = path.join(root, 'rt');
      for (const d of [bin, scripts, rt]) await safe.mkdirp(sb.wctx, d);
      await safe.writeFile(sb.wctx, path.join(bin, 'npm'), FAKE_NPM);
      await safe.chmod(sb.wctx, path.join(bin, 'npm'), 0o755);
      // 摘要脚本用真的(只读 tgz);门禁脚本换成只记录 argv 的假件
      await safe.writeFile(
        sb.wctx,
        path.join(scripts, 'tgz-digest.mjs'),
        `import ${JSON.stringify(SCRIPT)};\n`,
      );
      await safe.writeFile(sb.wctx, path.join(scripts, 'check-release-tgz.mjs'), FAKE_GATE);
      const ghEnvFile = path.join(root, 'gh-env');
      const argvLog = path.join(root, 'argv.json');
      await safe.writeFile(sb.wctx, ghEnvFile, '');
      const r = spawnTool('bash', ['-e', '-c', text], root, {
        PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        RUNNER_TEMP: rt,
        GITHUB_REF_NAME: 'v1.0.0',
        GITHUB_ENV: ghEnvFile,
        ARGV_LOG: argvLog,
        FAKE_GATE_EXIT: String(gateExit),
        FAKE_GATE_REWRITE: rewrite ? '1' : '0',
      });
      let argv: string[] | undefined;
      try {
        argv = JSON.parse(await readText(argvLog)) as string[];
      } catch {
        argv = undefined;
      }
      return { status: r.status, argv, ghEnv: await readText(ghEnvFile) };
    }
    const want = sha256Hex(Buffer.from('release-bytes'));

    it('门禁实际收到的 argv 含 --sha256 <登记摘要>;摘要与登记的 RELEASE_TGZ_SHA256 一致', async () => {
      const r = await runPack(packRun, 0);
      expect(r.status).toBe(0);
      const argv = r.argv ?? [];
      const i = argv.indexOf('--sha256');
      expect(i).toBeGreaterThanOrEqual(0);
      expect(argv[i + 1]).toBe(want);
      // 各只登记一次;登记的路径就是门禁收到的路径(argv[0])
      const lines = r.ghEnv.split('\n').filter((l) => l !== '');
      expect(lines.filter((l) => l.startsWith('RELEASE_TGZ=')).length).toBe(1);
      expect(lines.filter((l) => l.startsWith('RELEASE_TGZ_SHA256=')).length).toBe(1);
      expect(lines).toContain(`RELEASE_TGZ_SHA256=${want}`);
      expect(lines).toContain(`RELEASE_TGZ=${argv[0]}`);
    });
    it('门禁返回前包被改写 → 用 Pack 实际登记的环境执行复核步:退 1 且 REL_DIGEST_MISMATCH', async () => {
      const r = await runPack(packRun, 0, true);
      expect(r.status).toBe(0);
      const env: Record<string, string> = {};
      for (const l of r.ghEnv.split('\n')) {
        const k = l.indexOf('=');
        if (k > 0) env[l.slice(0, k)] = l.slice(k + 1);
      }
      expect(Object.keys(env).sort()).toEqual(['RELEASE_TGZ', 'RELEASE_TGZ_SHA256']);
      const v = spawnTool('bash', ['-e', '-c', ss[idx(ss, VERIFY)]?.run ?? ''], REPO_ROOT, env);
      expect(v.status).toBe(1);
      expect(v.stderr).toContain('REL_DIGEST_MISMATCH');
    });
    it('门禁失败(退 1)→ 步骤失败,且不登记 RELEASE_TGZ / RELEASE_TGZ_SHA256', async () => {
      const r = await runPack(packRun, 1);
      expect(r.status).toBe(1);
      expect(r.argv).toBeDefined();
      expect(r.ghEnv).not.toContain('RELEASE_TGZ');
    });
    it('变异:把 --sha256 参数挪到注释行 → 门禁 argv 不再含它(本断言对该变体必红)', async () => {
      const mutated = packRun.replace(' --sha256 "$DIGEST"', '\n          # --sha256 "$DIGEST"');
      expect(mutated).not.toBe(packRun);
      const r = await runPack(mutated, 0);
      expect(r.argv).toBeDefined();
      expect(r.argv).not.toContain('--sha256');
    });
  });

  describe('伪 runner:真执行「发布前复核」步的 run 文本', () => {
    const run = ss[idx(ss, VERIFY)]?.run ?? '';
    function exec(env: Record<string, string>): { status: number | null; err: string } {
      const r = spawnTool('bash', ['-e', '-c', run], REPO_ROOT, env);
      // 超时 / 被信号终止时 status 为 null,下面对 0 / 1 的断言不会把它当成「预期的拒绝」
      return { status: r.status, err: r.stderr };
    }
    it('未被替换 → 0;复核前被替换 / 摘要变量为空 / 未设置 → 恰退 1 且报 REL_DIGEST_MISMATCH', async () => {
      const f = path.join(await tmp(), 'r.tgz');
      await safe.writeFile(sb.wctx, f, 'release-bytes');
      const want = sha256Hex(Buffer.from('release-bytes'));
      expect(exec({ RELEASE_TGZ: f, RELEASE_TGZ_SHA256: want }).status).toBe(0);
      const bad: Record<string, string>[] = [
        { RELEASE_TGZ: f, RELEASE_TGZ_SHA256: '' },
        { RELEASE_TGZ: f },
      ];
      for (const env of bad) {
        const r = exec(env);
        expect(r.status, JSON.stringify(env)).toBe(1);
        expect(r.err).toContain('REL_DIGEST_MISMATCH');
      }
      await safe.writeFile(sb.wctx, f, 'tampered-bytes');
      const r = exec({ RELEASE_TGZ: f, RELEASE_TGZ_SHA256: want });
      expect(r.status).toBe(1);
      expect(r.err).toContain('REL_DIGEST_MISMATCH');
    });
  });
});

const PHASE_STEP_RUN = 'node scripts/check-phase-step.mjs';
describe('M13-8 ci.yml 接线:一 PR 一级检查', () => {
  it('Install 之后、Typecheck 之前跑 check-phase-step;检出为全历史', async () => {
    const ss = steps('ci.yml', 'verify');
    const install = idx(ss, 'Install (frozen lockfile, no lifecycle scripts)');
    const phase = idx(ss, 'Phase step (one level per PR)');
    expect(phase).toBeGreaterThan(install);
    expect(phase).toBeLessThan(idx(ss, 'Typecheck'));
    // 比较基线钉死:run 恰为缺省基线(origin/main)的一条命令,不带 --base(缺省值由 check-phase-step 真仓库用例钉住:基线落后时按 merge-base、0→2 必拒)
    expect(ss[phase]?.run?.trim()).toBe(PHASE_STEP_RUN);
    const st = ss[phase] as Record<string, unknown>;
    expect(st['continue-on-error']).toBeUndefined();
    expect(st['if']).toBeUndefined();
    expect(String(st['run'])).not.toMatch(/\|\|\s*(true|:)|;\s*true\b/);
    const checkout = ss.find((s) => s.name === 'Checkout');
    expect(checkout?.with?.['fetch-depth']).toBe(0);
  });
  it('变异:`--base HEAD`(与自身比较)不等于钉死的命令(本断言对该变体必红)', () => {
    for (const bad of [
      `${PHASE_STEP_RUN} --base HEAD`,
      `${PHASE_STEP_RUN} --base=origin/main`,
      `${PHASE_STEP_RUN} --base origin/main`,
    ]) {
      expect(bad.trim()).not.toBe(PHASE_STEP_RUN);
    }
  });
});
