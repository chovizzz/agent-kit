import { describe, expect, it } from 'vitest';
import { BASE_YAML, patch } from '../helpers/cfg-env.js';
import { cliEnv, CONFIG } from '../helpers/cli-env.js';

/**
 * §19.14:带 `egress.real_corpus` 块的 real 配置能通过**配置校验**,但在 S5.3 接上「闸通过物 -> 装配」之前,
 * 每个读配置的命令一律拒(恒拒,退出码 3,零写入、零工厂)。M-RC-CLI-DENY-REAL。
 */

const SHA = 'a'.repeat(64);
const BLOCK = `  real_corpus:
    scope: public_only
    lock:
      path: /safe/out/REALCORPUS.lock.json
    owner_grant:
      path: /safe/ctl/grant.json
    acceptance_record:
      path: /safe/ctl/acceptance.json
    budget_confirmation:
      path: /safe/ctl/budget.json
    judge_quality_report:
      path: /safe/ctl/quality.json
      sha256: ${SHA}
      tool_version: tool-1
      prompt_version: prompt-1
`;
/** 路径 + 内容的快照:覆盖写 / 写后删都会让它变化。 */
const snapshot = (e: ReturnType<typeof cliEnv>): string =>
  e.mem
    .walk('/')
    .map((p) =>
      p.endsWith('/') ? p : `${p}=${Buffer.from(e.mem.readBytes(`/${p}`)).toString('hex')}`,
    )
    .join('\n');
const realYaml = (withBlock: boolean): string =>
  patch('corpus: fixture', 'corpus: real').replace(
    'allow_categories: [docs]\n',
    `allow_categories: [docs]\n${withBlock ? BLOCK : ''}`,
  );

describe('real 配置在 CLI 入口恒拒', () => {
  it.each([
    ['build', ['build']],
    ['build --estimate', ['build', '--estimate']],
    ['status', ['status']],
    ['mcp', ['mcp']],
    ['eval-judge', ['eval-judge']],
  ])(
    '带块且校验通过的 real 配置 + %s -> 退出码 3、E_REAL_CORPUS_GATE{cli_not_wired};文件系统零变化',
    async (_n, argv) => {
      const e = cliEnv();
      e.mem.writeFile(CONFIG, realYaml(true));
      const before = snapshot(e);
      const r = await e.run([...argv, '--config', CONFIG]);
      expect(r.code).toBe(3);
      expect(r.err).toContain('E_REAL_CORPUS_GATE');
      expect(r.err).toContain('cli_not_wired');
      expect(snapshot(e)).toBe(before);
    },
  );
  it('无块的 real 配置仍是 E_CORPUS_REAL_UNAVAILABLE(退出码 3)', async () => {
    const e = cliEnv();
    e.mem.writeFile(CONFIG, realYaml(false));
    const r = await e.run(['build', '--config', CONFIG]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_CORPUS_REAL_UNAVAILABLE');
  });
  it('fixture 配置不受影响(loadConfig 仍放行)', async () => {
    const e = cliEnv();
    e.mem.writeFile(CONFIG, BASE_YAML);
    const c = await e.cfg();
    expect(c.project.corpus).toBe('fixture');
  });
});
