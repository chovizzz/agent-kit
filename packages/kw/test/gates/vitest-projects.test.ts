import { describe, expect, it } from 'vitest';
import config from '../../vitest.config.js';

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
