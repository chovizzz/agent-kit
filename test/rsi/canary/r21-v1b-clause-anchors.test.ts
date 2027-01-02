/**
 * V1b 条款在生产入口上的行为用例(灰度提示与候选闸):期望值手写,相位显式注入 2(不依赖构建相位)。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RSI_AUTO_LABEL, RSI_MARK_PREFIX } from '../../../src/contracts/rsi.js';
import { PRODUCTION_SHAPES } from '../../../src/contracts/rsi-hooks.js';
import type { CanaryAdmission, CanaryDoc } from '../../../src/contracts/rsi-personal.js';
import { exists, readText } from '../../../src/io/read-fs.js';
import { mkdirp, writeFile } from '../../../src/io/safe-fs.js';
import type { RsiCanaryLedgerLine } from '../../../src/contracts/rsi-personal.js';
import { planAdmission, type MarkerSighting } from '../../../src/rsi/canary/admission-plan.js';
import { runCanaryPart } from '../../../src/rsi/canary/canary-hint.js';
import { canaryDocProblem, treatText } from '../../../src/rsi/canary/canary-doc.js';
import { REVOCATIONS_REL } from '../../../src/rsi/canary/permit-read.js';
import { cryptoBytes } from '../../../src/rsi/canary/rng.js';
import { buildRsiPolicy, loadRsiConfig, policyFingerprint } from '../../../src/rsi/config.js';
import { runHint, type RunHintDeps } from '../../../src/rsi/hint.js';
import { g1, g2, runGates, textSurfaces } from '../../../src/rsi/personal/gates.js';
import { makeTickFx, type TickFx } from '../b5a-fixture.js';
import { draftOf, goodFacts } from '../personal/w3-fixture.js';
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
import {
  REVOKE,
  OTHER_CID,
  adm,
  admitted,
  canaryDoc,
  fakePort,
  ledgerRows,
  makeCanaryWorld,
  ok,
  probing,
  runEnv,
} from './w5-fixture.js';

const MARK = 'agent-kit RSI 关联标记:';
const COUNT_PREFIX = 'agent-kit RSI: ';
const CLAUDE = ['--agent', 'claude', '--format', 'claude-json'];
const CLAUDE_CANARY = [...CLAUDE, '--canary'];

async function world(prefix: string): Promise<TickFx> {
  const f = await makeTickFx(prefix, { noSeed: true, extra: '\n[rsi.auto]\nenabled = true\n' });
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

async function put(f: TickFx, name: string, text: string): Promise<void> {
  await writeFile(f.io, path.join(f.rsiDir, name), text, { mode: 0o600 });
}

async function putCanary(f: TickFx, over: Partial<CanaryDoc> = {}): Promise<void> {
  const cfg = await loadRsiConfig({ home: f.home });
  if (cfg.status !== 'on') throw new Error('off');
  const policy_fp = policyFingerprint(await buildRsiPolicy(cfg));
  await put(f, 'canary.json', JSON.stringify(canaryDoc({ policy_fp, ...over })));
}

const putAdmission = (f: TickFx, a: CanaryAdmission): Promise<void> =>
  put(f, 'canary-admission.json', JSON.stringify(a));

const ledgerFile = (f: TickFx): string => path.join(f.rsiDir, 'canary-ledger.jsonl');
async function ledger(f: TickFx): Promise<Record<string, unknown>[]> {
  if (!(await exists(ledgerFile(f)))) return [];
  return (await readText(ledgerFile(f)))
    .slice(0, -1)
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}
const contextOf = (out: string): string =>
  out === ''
    ? ''
    : (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput
        .additionalContext;

describe('灰度 hint(经 runHint)', () => {
  it('R21-6.1 同一套许可下 claude 与 pi 落分组账并带标记;codex 的 --canary 不落账、无标记', async () => {
    const f = await world('v1b-6-1-');
    await putCanary(f, { agents_inject: ['claude', 'pi'], p_by_agent: { claude: 0.5, pi: 0.5 } });
    const entry = (a: 'claude' | 'pi') => ({ shape_version: PRODUCTION_SHAPES[a].shape_version });
    await putAdmission(f, {
      schema_version: 1,
      agents: { claude: admitted(entry('claude')), pi: admitted(entry('pi')) },
    });
    const codex = await runHint(
      ['--agent', 'codex', '--format', 'codex-json', '--canary'],
      deps(f),
    );
    expect(contextOf(codex).startsWith(COUNT_PREFIX)).toBe(true);
    expect(codex.includes(MARK)).toBe(false);
    expect(await exists(ledgerFile(f))).toBe(false);
    expect(await runHint(CLAUDE_CANARY, deps(f))).toContain(MARK);
    expect(await runHint(['--agent', 'pi', '--canary'], deps(f))).toContain(MARK);
    expect((await ledger(f)).map((r) => r['agent'])).toEqual(['claude', 'pi']);
  });

  it('R21-6.2 只有 --canary 调用分组;不受 30 分钟去重约束(计数行照旧去重);u < p 为 treat、u = p 为 control', async () => {
    const f = await world('v1b-6-2-');
    await putCanary(f, { p_by_agent: { claude: 0.8 } });
    await putAdmission(f, adm(admitted()));
    const plain = contextOf(await runHint(CLAUDE, deps(f)));
    expect(plain.startsWith(COUNT_PREFIX)).toBe(true);
    expect(plain.includes(MARK)).toBe(false);
    expect(await exists(ledgerFile(f))).toBe(false);
    // 同一去重窗口:计数行已出过,两次 --canary 仍各分组一次
    const first = contextOf(await runHint(CLAUDE_CANARY, deps(f, { random: () => 0.79 })));
    const second = contextOf(await runHint(CLAUDE_CANARY, deps(f, { random: () => 0.8 })));
    expect(first.startsWith(MARK)).toBe(true);
    expect(second.startsWith(MARK)).toBe(true);
    expect((await ledger(f)).map((r) => [r['arm'], r['p']])).toEqual([
      ['treat', 0.8],
      ['control', 0.8],
    ]);
  });

  it('R21-6.2 claude 的 canary 形状只有一条分组调用,挂在 SessionStart 且 matcher 为 startup(恢复 / 压缩不发)', () => {
    const canary = PRODUCTION_SHAPES.claude.variants.canary;
    if (canary === null || typeof canary === 'string') throw new Error('claude 应是钩子条目表');
    const grouped = canary.filter((e) => JSON.stringify(e.wrapper).includes('--canary'));
    expect(grouped.map((e) => [e.event, e.wrapper.matcher])).toEqual([['SessionStart', 'startup']]);
  });

  it('R21-6.5 未过准入(无准入文件 / 无该 agent 条目 / 探针过期 / failed)的 --canary 一律 excluded 且无输出标记', async () => {
    const cases: [string, CanaryAdmission | null][] = [
      ['无准入文件', null],
      ['只有 pi 的条目', adm(admitted(), 'pi')],
      ['探针已过期', adm(probing({ probe_expires_at: '2026-01-01T00:00:00Z' }))],
      ['failed', adm(admitted({ state: 'failed', reason: 'multi_marker' }))],
    ];
    for (const [name, admission] of cases) {
      const f = await world('v1b-6-5-');
      await putCanary(f);
      if (admission !== null) await putAdmission(f, admission);
      const out = await runHint(CLAUDE_CANARY, deps(f));
      expect(out.includes(MARK), name).toBe(false);
      expect(
        (await ledger(f)).map((r) => [r['arm'], r['reason'], r['marker']]),
        name,
      ).toEqual([['excluded', 'not_admitted', null]]);
    }
  });

  it('R21-6.10 撤销凭据读取上限 1 MiB:恰好 1048576 字节照常解析并分组,多 1 字节按读取失败 excluded/permit_unreadable', async () => {
    // 凭据行指向别的候选,行内用空格补齐到指定总长(JSON 允许),所以唯一变量就是文件大小
    const line = JSON.stringify(REVOKE(OTHER_CID));
    const sized = (n: number): string => `${line}${' '.repeat(n - Buffer.byteLength(line) - 1)}\n`;
    for (const [size, arm, reason] of [
      [1_048_576, 'treat', null],
      [1_048_577, 'excluded', 'permit_unreadable'],
    ] as const) {
      const f = await world('v1b-6-10-');
      await putCanary(f);
      await putAdmission(f, adm(admitted()));
      const file = path.join(f.home, ...REVOCATIONS_REL.split('/'));
      await mkdirp(f.fx, path.dirname(file), 0o700);
      await writeFile(f.fx, file, sized(size), { mode: 0o600 });
      await runHint(CLAUDE_CANARY, deps(f));
      expect(
        (await ledger(f)).map((r) => [r['arm'], r['reason']]),
        String(size),
      ).toEqual([[arm, reason]]);
    }
  });
});

describe('准入判据', () => {
  it('R21-6.5 两项实测都成立才 admitted:每个标记被 reader 取回、每会话只取回一个', () => {
    const markers = ['rsm_0000000000000001', 'rsm_0000000000000002', 'rsm_0000000000000003'];
    const lines = markers.map((marker, i): RsiCanaryLedgerLine => ({
      kind: 'assign',
      at: `2026-11-10T0${i + 1}:00:00Z`,
      agent: 'claude',
      marker,
      candidate_id: null,
      arm: 'excluded',
      reason: 'admission_probe',
      p: 0,
      background_fp: '0'.repeat(16),
      background_fp_ex: '0'.repeat(16),
      policy_fp: 'b'.repeat(64),
      case_set_sha256: null,
      overlaps_preset: false,
      hint_version: 2,
      probe_generation: 1,
      probe_ticket: i + 1,
    }));
    // 取回视图:第 i 个标记在第 i 个会话里(静止 120 分钟);`distinct` = 该会话取回的不同标记数
    const judge = (retrieved: number, distinct: number) =>
      planAdmission({
        now: new Date('2026-11-10T12:00:00Z'),
        autoLoopEffective: true,
        phase: 2,
        autoPaused: false,
        current: adm(
          probing({ armed_at: '2026-11-10T00:00:00Z', probe_expires_at: '2026-11-17T00:00:00Z' }),
        ),
        agents: {
          claude: {
            hookCanaryInstalled: true,
            shapeVersion: 'claude-1',
            agentVersion: '2.1.0',
            maxUsedGeneration: 0,
          },
          pi: undefined,
        },
        ledger: lines,
        markers: (m): readonly MarkerSighting[] => {
          const i = markers.indexOf(m);
          return i < 0 || i >= retrieved
            ? []
            : [
                {
                  session_ref: `s_${'0'.repeat(15)}${i}`,
                  distinct_markers: distinct,
                  quiet_minutes: 120,
                },
              ];
        },
        postAdmissionMultiMarker: { claude: false, pi: false },
      }).next.agents.claude;
    expect(judge(3, 1)).toMatchObject({ state: 'admitted' });
    expect(judge(2, 1)?.state ?? 'probing').toBe('probing');
    expect(judge(3, 2)).toMatchObject({ state: 'failed', reason: 'multi_marker' });
  });
});

describe('关联标记', () => {
  it('R21-6.3 两组同形标记行 ≤ 64 字节;treat 追加后恰好 1536 字节照常注入,正文再多 1 字节则不注入、不落账', async () => {
    const line = /^agent-kit RSI 关联标记: rsm_[0-9a-f]{16}$/;
    const overhead = Buffer.byteLength(
      `${RSI_MARK_PREFIX} rsm_0123456789abcdef\n${RSI_AUTO_LABEL}\n${'a'.repeat(12)}\n\n`,
    );
    const body = 'x'.repeat(1536 - overhead);
    for (const [u, treat] of [
      [0.1, true],
      [0.9, false],
    ] as const) {
      const w = await makeCanaryWorld('v1b-6-3-');
      const port = fakePort({ admission: ok(adm(admitted())), canary: ok(canaryDoc({ body })) });
      const out = await runCanaryPart(
        runEnv(w, port, { random: () => u, randomBytes: cryptoBytes }),
      );
      const [marker, ...rest] = out.slice(0, -1).split('\n');
      expect(marker).toMatch(line);
      expect(Buffer.byteLength(marker as string)).toBeLessThanOrEqual(64);
      expect(rest).toEqual(treat ? [RSI_AUTO_LABEL, 'a'.repeat(12), body] : []);
      if (treat) expect(Buffer.byteLength(out)).toBe(1536);
    }
    const w = await makeCanaryWorld('v1b-6-3-over-');
    const port = fakePort({
      admission: ok(adm(admitted())),
      canary: ok(canaryDoc({ body: `${body}x` })),
    });
    expect(await runCanaryPart(runEnv(w, port))).toBe('');
    expect(await ledgerRows(w)).toEqual([]);
  });
});

describe('标记行与 G1 / G2', () => {
  it('R21-5.4 kit 追加的标记 / 标签 / 哈希行不在候选受扫文本里;候选正文里的标记行(含形似者)不获豁免', () => {
    const marker = `${RSI_MARK_PREFIX} rsm_0123456789abcdef`;
    const clean = draftOf({});
    expect(runGates(goodFacts(clean))).toEqual({ kind: 'green' });
    for (const surface of textSurfaces(clean)) {
      expect(surface.includes(RSI_MARK_PREFIX) || surface.includes(RSI_AUTO_LABEL)).toBe(false);
    }
    const injected = treatText('rsm_0123456789abcdef', {
      content_sha12: 'a'.repeat(12),
      body: clean.atom.body.do,
    });
    expect(injected.startsWith(`${marker}\n${RSI_AUTO_LABEL}\n`)).toBe(true);
    // 同一段注入文本若被当作候选文本,G2 会拒:所以追加行只能靠「不进受扫面」放行,而不是靠放宽扫描
    for (const text of [injected, marker, 'agent-kit RSI 关联标记: 手写的一行']) {
      const d = draftOf({ body: { do: '占位' } });
      d.atom.body.do = text;
      expect(g2(goodFacts(d)), text).toEqual({ red: 'g2_kit_ref' });
    }
    for (const body of [marker, `x ${RSI_MARK_PREFIX} y`]) {
      expect(canaryDocProblem(canaryDoc({ body })), body).toBe('body_has_marker_prefix');
    }
    const hidden = draftOf({});
    hidden.atom.body.do = `${RSI_MARK_PREFIX}\u200b rsm_0123456789abcdef`;
    expect(g1(goodFacts(hidden))).toEqual({ red: 'g1_invisible' });
  });
});
