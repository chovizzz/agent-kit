import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PKG_ROOT } from '../helpers/deps.js';
import { spawnForLaunchTest, tmpRoot } from '../helpers/real-process.js';
import { argvOf, EXPECTED, reportOf, setFlag } from './k3-world.js';

/** KW5 C8:kw-run-remote.sh -> kw-eval-k3.mjs -> kw(桩)的真进程链(CONTRACT §26 第 5 条)。 */

const SCRIPT = join(PKG_ROOT, 'ops', 'kw-run-remote.sh');
const CRED_ENV = 'KWTEST_CRED';
const roots: string[] = [];
const pids: number[] = [];
afterEach(() => {
  for (const p of pids.splice(0)) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {
      /* 已退出 */
    }
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function start(mode: 'ok' | 'hang' | 'link') {
  const root = realpathSync(tmpRoot('kw-k3-test-'));
  roots.push(root);
  for (const d of ['out', 'tmp']) mkdirSync(join(root, d), { mode: 0o700 });
  writeFileSync(join(root, 'report-template.json'), JSON.stringify(reportOf('x')));
  const summary = join(root, 'summary.json');
  const k3 = argvOf({
    shell: (a) =>
      setFlag(
        '--k3-entry',
        join(PKG_ROOT, 'test', 'ops', 'stub-k3-kw.mjs'),
      )(setFlag('--k3-summary', summary)(setFlag('--samples', null)(a))),
    child: setFlag('--out', join(root, 'out', 'report.json')),
  }).slice(2);
  const cred = `c${randomBytes(20).toString('hex')}`;
  const c = spawnForLaunchTest(
    '/bin/sh',
    [
      SCRIPT,
      ...['--node', process.execPath, '--entry', join(PKG_ROOT, 'ops', 'kw-eval-k3.mjs')],
      ...['--key-env', CRED_ENV, '--tmp-parent', join(root, 'tmp'), '--', ...k3],
    ],
    {
      env: { PATH: '/usr/bin:/bin', STUB_OUT: root, STUB_K3: mode, STUB_CRED_ENV: CRED_ENV },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  if (c.pid !== undefined) pids.push(c.pid);
  let out = '';
  c.stdout?.on('data', (d: Buffer) => (out += d.toString('utf8')));
  c.stderr?.on('data', (d: Buffer) => (out += d.toString('utf8')));
  c.stdin?.end(`KWLAUNCH1\n${cred}\n1\nsample-one\n`);
  const exited = new Promise<number | null>((resolve) => c.on('close', (code) => resolve(code)));
  const events = (): string =>
    existsSync(join(root, 'k3-events.log'))
      ? readFileSync(join(root, 'k3-events.log'), 'utf8')
      : '';
  return { c, cred, summary, exited, events, out: () => out };
}

describe('启动链', () => {
  it('三次顺序启动、各用自己的 run_id;凭据只经环境继承;kw 的输出不透传;汇总通过', async () => {
    const r = start('ok');
    expect(await r.exited).toBe(0);
    expect(r.events()).toBe(
      [1, 2, 3]
        .map((k) => `start ev-k${k} cred=true in_argv=false argv0=leak-scan+run\nend ev-k${k}\n`)
        .join(''),
    );
    expect(existsSync(r.summary)).toBe(true);
    const s = JSON.parse(readFileSync(r.summary, 'utf8')) as Record<string, unknown>;
    expect(s).toMatchObject({ verdict: 'pass', complete: true, ...EXPECTED });
    expect(r.out()).toBe(readFileSync(r.summary, 'utf8'));
    expect(r.out()).not.toContain(r.cred);
  });
  it('报告路径上是符号链接:不跟随,按报告缺失停下', async () => {
    const r = start('link');
    expect(await r.exited).toBe(6);
    expect(r.events()).not.toContain('start ev-k2');
    expect(JSON.parse(readFileSync(r.summary, 'utf8'))).toMatchObject({
      verdict: 'fail',
      reasons: ['not_all_run', 'report_missing'],
    });
  });
  it('TERM:转给正在跑的 kw,不再启动后面的,汇总不通过', async () => {
    const r = start('hang');
    const t0 = Date.now();
    while (!r.events().includes('start ev-k1') && Date.now() - t0 < 5_000)
      await new Promise((f) => setTimeout(f, 25));
    expect(r.events()).toContain('start ev-k1');
    r.c.kill('SIGTERM');
    expect(await r.exited).toBe(143);
    expect(r.out()).not.toContain(r.cred);
    expect(r.events()).toContain('term ev-k1');
    expect(r.events()).not.toContain('start ev-k2');
    expect(existsSync(r.summary)).toBe(true);
    expect(readFileSync(r.summary, 'utf8')).not.toContain(r.cred);
    expect(JSON.parse(readFileSync(r.summary, 'utf8'))).toMatchObject({
      verdict: 'fail',
      complete: false,
      reasons: ['aborted', 'not_all_run'],
      runs: [{ run_id: 'ev-k1', state: 'incomplete' }],
    });
  });
});
