/**
 * JV-1(docs/contracts.md W0-37,2026-12-05):人工键入厂商的写入路径(`judge --ingest --write` / `--confirm-reflector --write`)停用。
 * 厂商只由 kit 实际调用的模型经 `deriveVendor` 推出;会话自报与 TTY 键入都不再产生新的放行依据。
 * 每条负向用例旁有正向对照(干跑仍可用);停用先于打开终端、读 stdin、读任何文件。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../../../src/cli.js';
import { command, createJudgeIngestCommand } from '../../../src/commands/judge-ingest.js';
import type { CommandContext, StdinRead } from '../../../src/commands/types.js';
import { readDir, readText } from '../../../src/io/read-fs.js';
import { REPO_ROOT } from '../../helpers/tmp.js';
import { FROZEN_NOW, newWork, redactor, snapshot } from '../helpers.js';
import { FakeTty, payloadText, writeSessionProposal } from './fixtures.js';

const RETIRED = 'JUDGE_USAGE reason=manual_vendor_retired\n';

async function setup() {
  const w = await newWork();
  const tty = new FakeTty(['openai', 'anthropic', 'claude-example']);
  const out: string[] = [];
  const err: string[] = [];
  const stdinReads: number[] = [];
  const ctxOf = (argv: string[], text = ''): CommandContext => ({
    argv,
    io: w.io,
    overlayPath: undefined,
    env: { HOME: w.dir, KIT_TMP: w.dir, KIT_STATE_DIR: w.state, PATH: '/usr/bin:/bin' },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    readStdin: async (n): Promise<StdinRead> => {
      stdinReads.push(n);
      return { text, tooLarge: false };
    },
  });
  // 注意:不传 legacyTtyWrite——这就是生产配置
  const cmd = createJudgeIngestCommand({
    tty,
    stdinIsTty: () => false,
    redactor,
    now: () => FROZEN_NOW,
    resolveHead: () => w.head,
  });
  return { w, tty, out, err, stdinReads, ctxOf, cmd };
}

describe('JV-1 人工键入厂商的写入停用', () => {
  it('--ingest --write 恒拒:退出 2 manual_vendor_retired;不开终端、不读 stdin、暂存区字节不变;同一 payload 干跑仍通过', async () => {
    const s = await setup();
    const a = await writeSessionProposal(s.w, { layer: 'personal', target: 'p-rule' });
    const text = payloadText([{ id: a.id, rule_sha256: a.ruleSha }]);
    const before = await snapshot(s.w.runDir);
    const code = await s.cmd.run(s.ctxOf(['--ingest', '-', '--run', 'run-0001', '--write'], text));
    expect(code).toBe(2);
    expect(s.err.join('')).toBe(RETIRED);
    expect(s.tty.opened).toBe(0);
    expect(s.stdinReads).toEqual([]);
    expect(s.out).toEqual([]);
    expect(await snapshot(s.w.runDir)).toEqual(before);
    // 正向对照:干跑不受影响
    s.err.length = 0;
    const dry = await s.cmd.run(s.ctxOf(['--ingest', '-', '--run', 'run-0001', '--json'], text));
    expect(dry).toBe(0);
    expect(JSON.parse(s.out.join(''))).toMatchObject({ result: 'dry', reason: null });
    expect(s.tty.opened).toBe(0);
  });

  it('--confirm-reflector --write 恒拒:不开终端,反思器侧不再有任何键入提示,提案字节不变', async () => {
    const s = await setup();
    await writeSessionProposal(s.w, { layer: 'team' });
    const before = await snapshot(s.w.runDir);
    const code = await s.cmd.run(s.ctxOf(['--confirm-reflector', '--run', 'run-0001', '--write']));
    expect(code).toBe(2);
    expect(s.err.join('')).toBe(RETIRED);
    expect(s.tty.opened).toBe(0);
    expect(s.tty.screen).toBe('');
    expect(await snapshot(s.w.runDir)).toEqual(before);
  });

  it('参数错误的优先级不变(write_required / mode_conflict 先于停用码);--replace --write 同样停用', async () => {
    const s = await setup();
    expect(await s.cmd.run(s.ctxOf(['--confirm-reflector', '--run', 'run-0001']))).toBe(2);
    expect(s.err.join('')).toBe('JUDGE_USAGE reason=write_required\n');
    s.err.length = 0;
    expect(
      await s.cmd.run(
        s.ctxOf(['--ingest', '-', '--confirm-reflector', '--run', 'run-0001', '--write']),
      ),
    ).toBe(2);
    expect(s.err.join('')).toBe('JUDGE_USAGE reason=mode_conflict\n');
    s.err.length = 0;
    expect(
      await s.cmd.run(s.ctxOf(['--ingest', '-', '--run', 'run-0001', '--write', '--replace'])),
    ).toBe(2);
    expect(s.err.join('')).toBe(RETIRED);
  });

  it('生产出口:导出的 command 与 cli 路由都停用(无法经任何入口再写)', async () => {
    const s = await setup();
    await writeSessionProposal(s.w, { layer: 'team' });
    expect(
      await command.run(s.ctxOf(['--ingest', '-', '--run', 'run-0001', '--write'], '{}')),
    ).toBe(2);
    expect(s.err.join('')).toBe(RETIRED);
    let out = '';
    let err = '';
    const code = await main(['judge', '--confirm-reflector', '--run', 'run-0001', '--write'], {
      env: { PATH: '/usr/bin:/bin' },
      stdout: (t) => (out += t),
      stderr: (t) => (err += t),
    });
    expect(code).toBe(2);
    expect(err).toBe(RETIRED);
    expect(out).toBe('');
  });

  it('legacyTtyWrite 只在 judge-ingest.ts 里出现,src/ 的其它文件(含 cli.ts)不得设置它', async () => {
    const hits: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readDir(dir)) {
        const p = path.join(dir, e.name);
        if (e.isDirectory) await walk(p);
        else if (e.name.endsWith('.ts') && (await readText(p)).includes('legacyTtyWrite')) {
          hits.push(path.relative(REPO_ROOT, p));
        }
      }
    };
    await walk(path.join(REPO_ROOT, 'src'));
    expect(hits).toEqual(['src/commands/judge-ingest.ts']);
    // 正向对照:默认值不是 true
    expect(await readText(path.join(REPO_ROOT, 'src/commands/judge-ingest.ts'))).toContain(
      'deps.legacyTtyWrite !== true',
    );
  });
});
