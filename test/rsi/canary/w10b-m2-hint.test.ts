/**
 * W10b M2(W0-53 第 3 条):`hint --agent pi --canary`(不带 `--format`,纯文本)。
 * argv 判据只看形状表;第 1–8 行各情形下 pi 与 claude 的判定、写入相同,只有输出外壳不同。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PRODUCTION_SHAPES } from '../../../src/contracts/rsi-hooks.js';
import type { CanaryAdmission, CanaryDoc } from '../../../src/contracts/rsi-personal.js';
import { exists, lstat, readDir, readText } from '../../../src/io/read-fs.js';
import { mkdirp, writeFile } from '../../../src/io/safe-fs.js';
import { REVOCATIONS_REL } from '../../../src/rsi/canary/permit-read.js';
import { buildRsiPolicy, loadRsiConfig, policyFingerprint } from '../../../src/rsi/config.js';
import { runHint, type RunHintDeps } from '../../../src/rsi/hint.js';
import { makeTickFx, type TickFx } from '../b5a-fixture.js';
import { treeOf } from '../rsi-fixture.js';
import {
  NOW,
  baseState,
  countsOf,
  indexOf,
  key,
  mkProject,
  seed,
  validConfirm,
} from '../ro-fixture.js';
import { REVOKE, adm, admitted, canaryDoc, probing } from './w5-fixture.js';

type Agent = 'claude' | 'pi';

const ARGV: Record<Agent, string[]> = {
  claude: ['--agent', 'claude', '--format', 'claude-json', '--canary'],
  pi: ['--agent', 'pi', '--canary'],
};
const MARK = 'agent-kit RSI 关联标记:';
const COUNT_PREFIX = 'agent-kit RSI: ';

async function world(prefix: string, auto = true): Promise<TickFx> {
  const f = await makeTickFx(prefix, {
    noSeed: true,
    extra: auto ? '\n[rsi.auto]\nenabled = true\n' : '',
  });
  const p = await mkProject(f, 'one');
  await seed(f, {
    state: baseState({ confirm: await validConfirm(f), projects_ack_generation: 5 }),
    index: indexOf([{ key: key(1), path: p.path, dev: p.dev, ino: p.ino, firstGen: 9 }], 9),
    counts: countsOf({ [key(1)]: { total: 1 } }),
  });
  return f;
}

function deps(f: TickFx, over: Partial<RunHintDeps> = {}): RunHintDeps {
  return {
    env: f.env,
    writeAudit: (op, p) => void f.audit.push({ op, path: p }),
    now: () => new Date(Date.parse(NOW)),
    clockMs: () => 0,
    phase: 2,
    home: f.home,
    agentVersion: async () => '2.1.0',
    random: () => 0.1,
    randomBytes: (k) => new Uint8Array(k).fill(7),
    ...over,
  };
}

async function policyFp(f: TickFx): Promise<string> {
  const cfg = await loadRsiConfig({ home: f.home });
  if (cfg.status !== 'on') throw new Error('off');
  return policyFingerprint(await buildRsiPolicy(cfg));
}
async function put(f: TickFx, name: string, text: string): Promise<void> {
  await writeFile(f.io, path.join(f.rsiDir, name), text, { mode: 0o600 });
}
const entry = (agent: Agent) => ({ shape_version: PRODUCTION_SHAPES[agent].shape_version });
async function putDoc(f: TickFx, agent: Agent, over: Partial<CanaryDoc> = {}): Promise<void> {
  const doc = canaryDoc({
    p_by_agent: { [agent]: 0.5 },
    agents_inject: [agent],
    policy_fp: await policyFp(f),
    ...over,
  });
  await put(f, 'canary.json', JSON.stringify(doc));
}
async function putAdmission(f: TickFx, a: CanaryAdmission): Promise<void> {
  await put(f, 'canary-admission.json', JSON.stringify(a));
}
async function armed(f: TickFx, agent: Agent): Promise<void> {
  await putDoc(f, agent);
  await putAdmission(f, adm(admitted(entry(agent)), agent));
}

async function ledger(f: TickFx): Promise<Record<string, unknown>[]> {
  const file = path.join(f.rsiDir, 'canary-ledger.jsonl');
  // 第 8 行用例把账路径占成了目录
  if (!(await exists(file)) || (await lstat(file)).isDirectory()) return [];
  return (await readText(file))
    .slice(0, -1)
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}
/** 账行里因 agent / 临时目录而不同的两项归一 */
const comparable = async (f: TickFx): Promise<Record<string, unknown>[]> => {
  const own = await policyFp(f);
  return (await ledger(f)).map((r) => ({
    ...r,
    agent: 'x',
    policy_fp: r['policy_fp'] === own ? 'own' : r['policy_fp'],
  }));
};
const tickets = async (f: TickFx, agent: Agent): Promise<string[]> => {
  const dir = path.join(f.rsiDir, 'canary-probe', agent);
  return (await exists(dir)) ? (await readDir(dir)).map((e) => e.name).sort() : [];
};

interface Row {
  name: string;
  setup: (f: TickFx, agent: Agent) => Promise<void>;
  over?: Partial<RunHintDeps>;
  auto?: boolean;
  /** 期望的账行(`null` = 没有账行) */
  row: Record<string, unknown> | null;
  mark: boolean;
}

const excluded = (reason: string) => ({ arm: 'excluded', reason, marker: null });

const ROWS: Row[] = [
  {
    name: '第 1 行:状态 armed',
    setup: async (f, agent) => {
      await seed(f, { state: baseState() });
      await armed(f, agent);
    },
    row: null,
    mark: false,
  },
  { name: '第 2 行:自动循环未开启', setup: armed, auto: false, row: null, mark: false },
  { name: '第 2 行:相位 1', setup: armed, over: { phase: 1 }, row: null, mark: false },
  {
    name: '第 2a 行:探针',
    setup: async (f, agent) => {
      await putAdmission(f, adm(probing({ ...entry(agent), generation: 1 }), agent));
    },
    row: { arm: 'excluded', reason: 'admission_probe', probe_ticket: 1 },
    mark: true,
  },
  {
    name: '第 3 行:没有 canary.json',
    setup: async (f, agent) => {
      await putAdmission(f, adm(admitted(entry(agent)), agent));
    },
    row: null,
    mark: false,
  },
  {
    name: '第 4 行:paused',
    setup: async (f, agent) => {
      await armed(f, agent);
      await put(f, 'AUTO_PAUSE', '');
    },
    row: excluded('paused'),
    mark: false,
  },
  {
    name: '第 4 行:not_admitted',
    setup: async (f, agent) => {
      await putDoc(f, agent);
    },
    row: excluded('not_admitted'),
    mark: false,
  },
  {
    name: '第 4 行:policy_mismatch',
    setup: async (f, agent) => {
      await armed(f, agent);
      await putDoc(f, agent, { policy_fp: 'c'.repeat(64) });
    },
    row: excluded('policy_mismatch'),
    mark: false,
  },
  {
    name: '第 4 行:agent_not_injected',
    setup: async (f, agent) => {
      await armed(f, agent);
      const other = agent === 'pi' ? 'claude' : 'pi';
      await putDoc(f, agent, { p_by_agent: { [other]: 0.5 }, agents_inject: [other] });
    },
    row: excluded('agent_not_injected'),
    mark: false,
  },
  {
    name: '第 4 行:revoked',
    setup: async (f, agent) => {
      await armed(f, agent);
      const file = path.join(f.home, ...REVOCATIONS_REL.split('/'));
      await mkdirp(f.fx, path.dirname(file), 0o700);
      await writeFile(f.fx, file, `${JSON.stringify(REVOKE())}\n`, { mode: 0o600 });
    },
    row: excluded('revoked'),
    mark: false,
  },
  {
    name: '第 4a 行:permit_unreadable',
    setup: async (f, agent) => {
      await armed(f, agent);
      await mkdirp(f.fx, path.join(f.home, ...REVOCATIONS_REL.split('/')), 0o700);
    },
    row: excluded('permit_unreadable'),
    mark: false,
  },
  {
    name: '第 5 行:随机源抛错',
    setup: armed,
    over: {
      random: () => {
        throw new Error('rng');
      },
    },
    row: excluded('rng_error'),
    mark: false,
  },
  { name: '第 6 行:treat', setup: armed, row: { arm: 'treat' }, mark: true },
  {
    name: '第 7 行:control',
    setup: armed,
    over: { random: () => 0.9 },
    row: { arm: 'control' },
    mark: true,
  },
  {
    name: '第 8 行:账行追加失败',
    setup: async (f, agent) => {
      await armed(f, agent);
      await mkdirp(f.io, path.join(f.rsiDir, 'canary-ledger.jsonl'), 0o700);
    },
    row: null,
    mark: false,
  },
];

async function play(row: Row, agent: Agent) {
  const f = await world(`w10b-m2-rows-${agent}-`, row.auto ?? true);
  await row.setup(f, agent);
  const out = await runHint(ARGV[agent], deps(f, row.over ?? {}));
  return { f, out };
}
const contextOf = (out: string): string =>
  out === ''
    ? ''
    : (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput
        .additionalContext;

describe('pi 与 claude:第 1–8 行判定与写入相同,只有输出外壳不同', () => {
  it.each(ROWS)('$name', async (row) => {
    const claude = await play(row, 'claude');
    const pi = await play(row, 'pi');
    // 纯文本 = claude 的 additionalContext 加末尾换行
    const context = contextOf(claude.out);
    expect(pi.out).toBe(context === '' ? '' : `${context}\n`);
    expect(pi.out.includes(MARK)).toBe(row.mark);
    const rows = await ledger(pi.f);
    if (row.row === null) {
      expect(rows).toEqual([]);
    } else {
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ ...row.row, agent: 'pi', hint_version: 2 });
    }
    expect(await comparable(pi.f)).toEqual(await comparable(claude.f));
    expect(await tickets(pi.f, 'pi')).toEqual(await tickets(claude.f, 'claude'));
  });
});

describe('argv 判据(只看形状表)', () => {
  it('pi 的 --canary 输出纯文本:计数行 + canary 部分', async () => {
    const f = await world('w10b-m2-plaintext-');
    await armed(f, 'pi');
    const out = await runHint(ARGV.pi, deps(f));
    expect(out.startsWith(COUNT_PREFIX)).toBe(true);
    expect(out).toContain(`\n${MARK} rsm_0707070707070707\n`);
    expect(out.endsWith('\n')).toBe(true);
    expect(out).not.toContain('hookSpecificOutput');
  });

  it.each([
    ['claude 省略 --format', ['--agent', 'claude', '--canary']],
    ['codex 省略 --format', ['--agent', 'codex', '--canary']],
    ['pi 带 claude-json', ['--agent', 'pi', '--format', 'claude-json', '--canary']],
    ['pi 带 codex-json', ['--agent', 'pi', '--format', 'codex-json', '--canary']],
    ['pi 第三个参数不认识', ['--agent', 'pi', '--bogus']],
    ['pi 多余参数', ['--agent', 'pi', '--canary', 'extra']],
  ])('%s → 空串、零写入', async (_name, argv) => {
    const f = await world('w10b-m2-argv-');
    const agent = argv[1] === 'pi' ? 'pi' : 'claude';
    await armed(f, agent);
    const before = await treeOf(f.io.stateDir);
    f.audit.length = 0;
    expect(await runHint(argv, deps(f))).toBe('');
    expect(f.audit).toEqual([]);
    expect(await treeOf(f.io.stateDir)).toEqual(before);
    // 正向对照:同一个世界里合法调用有输出
    expect(await runHint(ARGV[agent], deps(f))).not.toBe('');
  });
});
