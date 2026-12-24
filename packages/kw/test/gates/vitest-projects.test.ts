import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import config, { OBJECT_EMULATED, OBJECT_REAL, SSH_CONFORMANCE } from '../../vitest.config.js';
import emulated from '../../vitest.object-emulated.config.js';
import objectReal from '../../vitest.object-real.config.js';
import sshConformance from '../../vitest.ssh-conformance.config.js';

type Proj = {
  test?: { name?: string; include?: string[]; exclude?: string[]; setupFiles?: string[] };
};
const projects = ((config as { test?: { projects?: Proj[] } }).test?.projects ?? []) as Proj[];

describe('vitest projects:严格离线是默认,回环放行只给 test/net/**', () => {
  it('恰好两个 project:离线(默认)与 net', () => {
    expect(projects.map((p) => p.test?.name)).toEqual(['offline', 'net']);
  });
  it('离线 project:排除 test/net/**;只装 offline.ts,不装 loopback-net', () => {
    const off = projects[0]?.test;
    expect(off?.include).toEqual(['test/**/*.test.ts']);
    expect(off?.exclude).toContain('test/net/**');
    expect(off?.exclude).toContain('test/sshd/**');
    expect(off?.exclude).toContain('test/fixtures/**');
    expect(off?.setupFiles).toContain('test/setup/offline.ts');
    expect(off?.setupFiles?.some((s) => /loopback-net/.test(s))).toBe(false);
  });
  it('net project:只含 test/net/**;装 loopback-net,不装 offline.ts(两者互斥,桩由 loopback-net 自己装)', () => {
    const net = projects[1]?.test;
    expect(net?.include).toEqual(['test/net/**/*.test.ts']);
    expect(net?.setupFiles).toContain('test/setup/loopback-net.ts');
    expect(net?.setupFiles?.some((s) => /(^|\/)offline\.ts$/.test(s))).toBe(false);
  });
});

describe('ssh-sshd 配置:只含 test/sshd/**,同样装离线桩', () => {
  it('include / setupFiles', async () => {
    const sshd = (await import('../../vitest.sshd.config.js')).default as Proj;
    expect(sshd.test?.include).toEqual(['test/sshd/**/*.test.ts']);
    expect(sshd.test?.setupFiles).toContain('test/setup/offline.ts');
    expect(sshd.test?.setupFiles?.some((s) => /loopback-net/.test(s))).toBe(false);
  });
});

type Step = { uses?: string; run?: string; with?: Record<string, unknown> } & Record<
  string,
  unknown
>;
type Job = { steps: Step[] } & Record<string, unknown>;
const text = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('object-emulated 从缺省测试拆出后不许静默丢掉', () => {
  const jobs = (
    parse(text('../../../../.github/workflows/ci.yml')) as { jobs: Record<string, Job> }
  ).jobs;

  it('缺省配置排除它;专用配置只跑它,且装与 net 相同的 setup', () => {
    expect(OBJECT_EMULATED).toBe('test/net/object-emulated.test.ts');
    expect(existsSync(new URL(`../../${OBJECT_EMULATED}`, import.meta.url))).toBe(true);
    expect(projects[1]?.test?.exclude).toContain(OBJECT_EMULATED);
    const own = (emulated as Proj).test;
    expect(own?.include).toEqual([OBJECT_EMULATED]);
    expect(own?.exclude).toBeUndefined();
    expect(own?.setupFiles).toEqual(projects[1]?.test?.setupFiles);
    const { scripts } = JSON.parse(text('../../package.json')) as {
      scripts: Record<string, string>;
    };
    expect(scripts['test']).toBe('vitest run');
    expect(scripts['test:object-emulated']).toBe(
      'vitest run --config vitest.object-emulated.config.ts',
    );
  });

  it('ci.yml 的 kw-object-emulated job 无条件运行它;安装与版本同 verify;verify 仍跑缺省 kw 测试', () => {
    const job = jobs['kw-object-emulated'];
    const verify = jobs['verify'];
    const runs = (j: Job | undefined): unknown[] => (j?.steps ?? []).map((s) => s.run);
    expect(runs(verify)).toContain('pnpm --filter @chovizzz/kw run test');
    expect(runs(job)).toContain('pnpm --filter @chovizzz/kw run test:object-emulated');
    expect(runs(job)).toContain('pnpm install --frozen-lockfile --ignore-scripts');
    for (const key of ['if', 'needs', 'continue-on-error', 'strategy'])
      expect(job?.[key], key).toBeUndefined();
    for (const step of job?.steps ?? []) {
      expect(step['if']).toBeUndefined();
      expect(step['continue-on-error']).toBeUndefined();
    }
    expect(typeof job?.['timeout-minutes']).toBe('number');
    const setup = (j: Job | undefined): unknown[] =>
      (j?.steps ?? [])
        .filter((s) => s.uses !== undefined && !s.uses.startsWith('actions/checkout@'))
        .map((s) => [s.uses, s.with]);
    expect(setup(job)).toHaveLength(2);
    expect(setup(job)).toEqual(setup(verify));
  });
});

describe('ssh-conformance 从缺省测试拆出后不许静默丢掉', () => {
  const jobs = (
    parse(text('../../../../.github/workflows/ci.yml')) as { jobs: Record<string, Job> }
  ).jobs;

  it('缺省配置排除它;专用配置只跑它,且装与 offline 相同的 setup', () => {
    expect(SSH_CONFORMANCE).toBe('test/publish/conformance.ssh-loopback.test.ts');
    expect(existsSync(new URL(`../../${SSH_CONFORMANCE}`, import.meta.url))).toBe(true);
    expect(projects[0]?.test?.exclude).toContain(SSH_CONFORMANCE);
    const own = (sshConformance as Proj).test;
    expect(own?.include).toEqual([SSH_CONFORMANCE]);
    expect(own?.exclude).toBeUndefined();
    expect(own?.setupFiles).toEqual(projects[0]?.test?.setupFiles);
    const { scripts } = JSON.parse(text('../../package.json')) as {
      scripts: Record<string, string>;
    };
    expect(scripts['test:ssh-conformance']).toBe(
      'vitest run --config vitest.ssh-conformance.config.ts',
    );
  });

  it('ci.yml 的 kw-ssh-conformance job 无条件运行它;安装与版本同 verify', () => {
    const job = jobs['kw-ssh-conformance'];
    const verify = jobs['verify'];
    const runs = (j: Job | undefined): unknown[] => (j?.steps ?? []).map((s) => s.run);
    expect(runs(job)).toContain('pnpm --filter @chovizzz/kw run test:ssh-conformance');
    expect(runs(job)).toContain('pnpm install --frozen-lockfile --ignore-scripts');
    for (const key of ['if', 'needs', 'continue-on-error', 'strategy'])
      expect(job?.[key], key).toBeUndefined();
    for (const step of job?.steps ?? []) {
      expect(step['if']).toBeUndefined();
      expect(step['continue-on-error']).toBeUndefined();
    }
    expect(typeof job?.['timeout-minutes']).toBe('number');
    const setup = (j: Job | undefined): unknown[] =>
      (j?.steps ?? [])
        .filter((s) => s.uses !== undefined && !s.uses.startsWith('actions/checkout@'))
        .map((s) => [s.uses, s.with]);
    expect(setup(job)).toHaveLength(2);
    expect(setup(job)).toEqual(setup(verify));
  });
});

describe('object-real(真 R2)只在专用配置里跑,缺省配置与 CI 都不含它', () => {
  const jobs = (
    parse(text('../../../../.github/workflows/ci.yml')) as { jobs: Record<string, Job> }
  ).jobs;

  it('两个缺省 project 都不含 test/object-real/**(离线 project 显式排除,net project 只含 test/net/**)', () => {
    expect(OBJECT_REAL).toBe('test/object-real/**');
    expect(existsSync(new URL('../object-real/primitives.test.ts', import.meta.url))).toBe(true);
    expect(projects[0]?.test?.exclude).toContain(OBJECT_REAL);
    expect(projects[1]?.test?.include).toEqual(['test/net/**/*.test.ts']);
  });

  it('专用配置只含该目录;不装离线 / 回环桩(要连真端点);脚本名固定', () => {
    const own = (objectReal as Proj).test;
    expect(own?.include).toEqual(['test/object-real/**/*.test.ts']);
    expect(own?.exclude).toBeUndefined();
    expect(own?.setupFiles).toEqual([]);
    const { scripts } = JSON.parse(text('../../package.json')) as {
      scripts: Record<string, string>;
    };
    expect(scripts['test:object-real']).toBe('vitest run --config vitest.object-real.config.ts');
  });

  it('CI 不跑它(没有凭证;真 R2 只在验证机上跑),也不在 CI 里设开关', () => {
    for (const [name, job] of Object.entries(jobs))
      for (const step of job.steps ?? []) {
        expect(String(step.run ?? ''), name).not.toMatch(/object-real/);
        expect(JSON.stringify(step['env'] ?? {}), name).not.toMatch(/KW_OBJ_REAL/);
      }
    expect(JSON.stringify(jobs)).not.toMatch(/KW_OBJ_REAL/);
  });
});
