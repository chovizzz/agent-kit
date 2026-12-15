/**
 * M13-8 摘要绑定与工作流接线(W0-44):scripts/tgz-digest.mjs 真进程;release.yml / ci.yml 的步序与真执行「发布前复核」步。
 * 如实边界:G6 的保证是「Pack 之后、Publish 之前复核同一路径的字节」,不声称消除复核与 `npm publish` 之间的窗口。
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { sha256Hex } from '../../scripts/lib/tgz-digest.mjs';
import { REPO_ROOT } from '../helpers/tmp.js';

const SCRIPT = path.join(REPO_ROOT, 'scripts', 'tgz-digest.mjs');
const SAFE_ENV = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` };
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'kit-digest-'));
  dirs.push(d);
  return d;
}
function run(args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: SAFE_ENV,
    timeout: 60_000,
  });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

describe('M13-8 scripts/tgz-digest.mjs', () => {
  it('print:输出文件字节的 sha256(单行,小写十六进制)', () => {
    const f = path.join(tmp(), 'a.tgz');
    writeFileSync(f, 'payload-a');
    const r = run(['print', f]);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(sha256Hex(Buffer.from('payload-a')));
  });
  it('verify:相同通过;检查后被替换 → 退 1 + REL_DIGEST_MISMATCH', () => {
    const f = path.join(tmp(), 'a.tgz');
    writeFileSync(f, 'payload-a');
    const want = sha256Hex(Buffer.from('payload-a'));
    expect(run(['verify', f, want]).code).toBe(0);
    writeFileSync(f, 'payload-b');
    const r = run(['verify', f, want]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('REL_DIGEST_MISMATCH');
  });
  it('verify:期望摘要为空 / 格式错 / 文件读不到 → 退 1(不放行);缺参 / 未知子命令 → 退 2', () => {
    const f = path.join(tmp(), 'a.tgz');
    writeFileSync(f, 'x');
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
function steps(file: string, job: string): Step[] {
  const doc = parse(readFileSync(path.join(REPO_ROOT, '.github', 'workflows', file), 'utf8')) as {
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

  it('步序:冻结步 < Pack 并检查 < 复核 < 发布;发布是最后一步', () => {
    const freeze = idx(ss, 'Release freeze must be lifted');
    const pack = idx(ss, PACK);
    const verify = idx(ss, VERIFY);
    const publish = idx(ss, PUBLISH);
    expect(freeze).toBeLessThan(pack);
    expect(pack).toBeLessThan(verify);
    expect(verify).toBe(publish - 1);
    expect(publish).toBe(ss.length - 1);
  });
  it('Pack 步:同一 tgz 先算摘要、门禁带 --sha256、摘要写入环境;摘要不是 64 位就失败', () => {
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
  it('失败必须阻断:关键步骤没有 continue-on-error / if 跳过条件 / `|| true` 容错,job 本身也没有', () => {
    const doc = parse(
      readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8'),
    ) as { jobs: { publish: Record<string, unknown> } };
    expect(doc.jobs.publish['continue-on-error']).toBeUndefined();
    for (const name of ['Release freeze must be lifted', PACK, VERIFY, PUBLISH]) {
      const st = ss[idx(ss, name)] as Record<string, unknown>;
      expect(st['continue-on-error'], name).toBeUndefined();
      expect(st['if'], name).toBeUndefined();
      expect(String(st['run']), name).not.toMatch(/\|\|\s*(true|:)|;\s*true\b/);
    }
  });
  it('发布步:恰一条 npm publish,只用 $RELEASE_TGZ,不再 pack', () => {
    const run = ss[idx(ss, PUBLISH)]?.run ?? '';
    expect(run.match(/npm publish/g)?.length).toBe(1);
    expect(run).toContain('npm publish "$RELEASE_TGZ"');
    expect(run).not.toContain('npm pack');
  });
  it('NPM_TOKEN 只注入发布步', () => {
    const withToken = ss.filter((s) => JSON.stringify(s.env ?? {}).includes('NPM_TOKEN'));
    expect(withToken.map((s) => s.name)).toEqual([PUBLISH]);
  });

  describe('伪 runner:真执行「发布前复核」步的 run 文本', () => {
    const run = ss[idx(ss, VERIFY)]?.run ?? '';
    function exec(env: Record<string, string>): { status: number | null; err: string } {
      const r = spawnSync('bash', ['-e', '-c', run], {
        cwd: REPO_ROOT,
        env: { ...SAFE_ENV, ...env },
        encoding: 'utf8',
        timeout: 60_000,
      });
      // 超时 / 被信号终止(status 为 null)不能当成「预期的拒绝」
      expect(r.error, String(r.error)).toBeUndefined();
      expect(r.signal).toBeNull();
      return { status: r.status, err: r.stderr ?? '' };
    }
    it('未被替换 → 0;复核前被替换 / 摘要变量为空 / 未设置 → 恰退 1 且报 REL_DIGEST_MISMATCH', () => {
      const f = path.join(tmp(), 'r.tgz');
      writeFileSync(f, 'release-bytes');
      const want = sha256Hex(Buffer.from('release-bytes'));
      expect(exec({ RELEASE_TGZ: f, RELEASE_TGZ_SHA256: want }).status).toBe(0);
      for (const env of [{ RELEASE_TGZ: f, RELEASE_TGZ_SHA256: '' }, { RELEASE_TGZ: f }]) {
        const r = exec(env);
        expect(r.status, JSON.stringify(env)).toBe(1);
        expect(r.err).toContain('REL_DIGEST_MISMATCH');
      }
      writeFileSync(f, 'tampered-bytes');
      const r = exec({ RELEASE_TGZ: f, RELEASE_TGZ_SHA256: want });
      expect(r.status).toBe(1);
      expect(r.err).toContain('REL_DIGEST_MISMATCH');
    });
  });
});

describe('M13-8 ci.yml 接线:一 PR 一级检查', () => {
  it('Install 之后、Typecheck 之前跑 check-phase-step;检出为全历史', () => {
    const ss = steps('ci.yml', 'verify');
    const install = idx(ss, 'Install (frozen lockfile, no lifecycle scripts)');
    const phase = idx(ss, 'Phase step (one level per PR)');
    expect(phase).toBeGreaterThan(install);
    expect(phase).toBeLessThan(idx(ss, 'Typecheck'));
    expect(ss[phase]?.run).toContain('node scripts/check-phase-step.mjs');
    const st = ss[phase] as Record<string, unknown>;
    expect(st['continue-on-error']).toBeUndefined();
    expect(st['if']).toBeUndefined();
    expect(String(st['run'])).not.toMatch(/\|\|\s*(true|:)|;\s*true\b/);
    const checkout = ss.find((s) => s.name === 'Checkout');
    expect(checkout?.with?.['fetch-depth']).toBe(0);
  });
});
