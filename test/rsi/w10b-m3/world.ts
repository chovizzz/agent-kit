/**
 * W10b M3 的整机夹具:`makeA4World`(假 HOME、真配置 / 状态 / 盐 / 快照)加 `[rsi.auto]`,没有私有仓库、没有任何暂存提案。
 * 命令与 worker 都走生产入口,只用它们已有的测试缝(相位、能力集合、时钟、版本取值);**不调用被测判定**。
 */
import * as path from 'node:path';
import { sourceOf, type FileShape, type HookVariant } from '../../../src/contracts/rsi-hooks.js';
import { RSI_ASSEMBLY_CAPS } from '../../../src/contracts/rsi-phase-caps.js';
import type { CanaryAdmission } from '../../../src/contracts/rsi-personal.js';
import { exists, readDir, readText } from '../../../src/io/read-fs.js';
import { chmod, mkdirp, writeFile } from '../../../src/io/safe-fs.js';
import { assembleWorkerStage, bindWorkerPersonal } from '../../../src/rsi/assemble-worker.js';
import { makeVariantOf } from '../../../src/rsi/auto/hook-action.js';
import type { AdmissionEntry } from '../../../src/rsi/canary/canary-decide.js';
import { runHint } from '../../../src/rsi/hint.js';
import { runHooksCommand } from '../../../src/rsi/hooks/command.js';
import type { PersonalRound } from '../../../src/rsi/personal/stage/types.js';
import type { WorkerViewPort } from '../../../src/rsi/worker-personal-port.js';
import { runWorker } from '../../../src/rsi/worker.js';
import { sessionRefFor } from '../../../src/signals/ids.js';
import { rawUtimes } from '../../helpers/raw-links.js';
import { ctxOf, makeA4World, type A4World, type Ran } from '../a4-fixture.js';
import { withRealHome } from '../d3d/ed1-fixture.js';
import { jl, put as putSession } from '../l0-fixture.js';
import { SALT, put } from '../services-fixture.js';
import { PI, PI_VERSION } from './fixture.js';

export const HOUR = 3_600_000;
export const PI_TARGET = '.pi/agent/extensions/agent-kit-rsi.ts';

export async function makeAutoWorld(prefix: string, o: { armed?: boolean } = {}): Promise<A4World> {
  const w = await makeA4World(prefix, {
    noSignals: true,
    rsiExtra: '\n[rsi.auto]\nenabled = true\nprofile = "lite"\n',
    ...o,
  });
  await mkdirp(w.s.f.fx, path.join(w.s.f.home, '.pi', 'agent', 'extensions'), 0o755);
  for (const d of ['.pi', '.pi/agent', '.pi/agent/extensions']) {
    await chmod(w.s.f.fx, path.join(w.s.f.home, d), 0o755);
  }
  return w;
}

export const piSource = (v: HookVariant): string => sourceOf(PI as FileShape, v) ?? '';
/** 直接放一份 pi 扩展(不经 `rsi hooks`) */
export async function putPi(w: A4World, text: string): Promise<void> {
  const f = path.join(w.s.f.home, PI_TARGET);
  await writeFile(w.s.f.fx, f, text, { mode: 0o644 });
  await chmod(w.s.f.fx, f, 0o644);
}

/** `rsi hooks …`:变体由生产的 `makeVariantOf` 决定 */
export async function hooksCmd(
  w: A4World,
  argv: string[],
  o: { nowMs: number; phase?: number; version?: string | undefined },
): Promise<Ran> {
  const out = { o: '', e: '' };
  const version = 'version' in o ? o.version : PI_VERSION;
  const ctx = { ...ctxOf(w, argv, out), isTty: true, readLine: async () => 'yes' };
  const code = await runHooksCommand(ctx, {
    now: () => new Date(o.nowMs),
    agentVersion: () => version,
    variantOf: makeVariantOf(ctx, () => version, o.phase ?? 2),
  });
  return { code, out: out.o, err: out.e };
}

export interface RoundOpts {
  phase?: number;
  wired?: ReadonlySet<string>;
  view?: WorkerViewPort;
  /** 两个测试缝都不传 = 生产默认的相位与能力集合 */
  production?: boolean;
}
/** 跑一轮真 worker;相位与能力集合是 `assembleWorkerStage` 已有的两个测试缝。`view` 不给 = 不写状态视图(入口给的是 `makeViewRefresher()`) */
export async function round(
  w: A4World,
  nowMs: number,
  o: RoundOpts = {},
): Promise<{ rounds: PersonalRound[]; outcome: string }> {
  const real = assembleWorkerStage(
    o.production === true
      ? {}
      : { phase: o.phase ?? 2, wired: o.wired ?? new Set<string>(RSI_ASSEMBLY_CAPS) },
  );
  const rounds: PersonalRound[] = [];
  const r = await withRealHome(w.s.f.home, () =>
    runWorker({
      env: w.env,
      writeAudit: () => undefined,
      now: () => new Date(nowMs),
      nowMs: () => nowMs,
      personal: bindWorkerPersonal(
        {
          eligible: () => real.eligible(),
          run: async (ctx) => {
            const x = await real.run(ctx);
            rounds.push(x);
            return x;
          },
          safetyFallback: (ctx) => real.safetyFallback(ctx),
        },
        ...(o.view === undefined ? [] : [o.view]),
      ),
    }),
  );
  return { rounds, outcome: r.kind === 'ran' ? r.outcome : r.kind };
}

const admissionFile = (w: A4World): string => path.join(w.s.rsi, 'canary-admission.json');
export const admissionText = async (w: A4World): Promise<string | null> =>
  (await exists(admissionFile(w))) ? readText(admissionFile(w)) : null;
export async function piState(w: A4World): Promise<AdmissionEntry | undefined> {
  const t = await admissionText(w);
  return t === null ? undefined : (JSON.parse(t) as CanaryAdmission).agents.pi;
}
export const putAdmission = (w: A4World, text: string): Promise<void> =>
  put(w.s, admissionFile(w), text, 0o600);

/** 一次真 `hint --agent pi --canary` 的输出(扩展会把它原样作为隐藏消息放进会话) */
export const hintText = (
  w: A4World,
  nowMs: number,
  seed: number,
  o: { production?: boolean } = {},
): Promise<string> =>
  withRealHome(w.s.f.home, () =>
    runHint(['--agent', 'pi', '--canary'], {
      env: w.env,
      writeAudit: () => undefined,
      now: () => new Date(nowMs),
      clockMs: () => 0,
      ...(o.production === true ? {} : { phase: 2 }),
      home: w.s.f.home,
      random: () => 0.1,
      randomBytes: (k) => new Uint8Array(k).fill(seed),
    }),
  );
export const markerIn = (text: string): string | null => /rsm_[0-9a-f]{16}/.exec(text)?.[0] ?? null;

/**
 * 写一个 pi 会话文件,并把它最后一次写的时间设为 `mtimeMs`;返回 `session_ref`。
 * `injected` = 扩展放进会话的隐藏消息正文(没有 = 这个会话没有取回标记);标记由真 L0 的 reader 从这里识别并写进计数库。
 */
export async function piSession(
  w: A4World,
  n: number,
  mtimeMs: number,
  injected: string | null = null,
): Promise<string> {
  const at = new Date(mtimeMs).toISOString();
  const head = { type: 'session', version: 3, id: `s${n}`, timestamp: at, cwd: w.roots.cur };
  const hidden = {
    type: 'custom_message',
    id: `h${n}`,
    parentId: null,
    timestamp: at,
    customType: 'agent-kit-rsi',
    content: injected,
    display: false,
  };
  const said = {
    type: 'message',
    id: `m${n}`,
    parentId: injected === null ? null : `h${n}`,
    timestamp: at,
    message: { role: 'user', content: [{ type: 'text', text: `hello ${n}` }] },
  };
  const abs = await putSession(
    w.s.f,
    'pi',
    `--proj--/s${n}.jsonl`,
    injected === null ? jl(head, said) : jl(head, hidden, said),
  );
  await rawUtimes(abs, new Date(mtimeMs));
  return sessionRefFor(SALT, abs);
}

/** 计数库里 pi 会话取回的标记:`session_ref` → `rsi_markers` */
export async function retrievedMarkers(w: A4World): Promise<Record<string, string[]>> {
  const dir = path.join(w.s.state, 'sessions', 'pi');
  const out: Record<string, string[]> = {};
  for (const e of await readDir(dir)) {
    for (const l of (await readText(path.join(dir, e.name))).split('\n').filter((x) => x !== '')) {
      const row = JSON.parse(l) as { session_ref: string; rsi_markers?: string[] };
      out[row.session_ref] = row.rsi_markers ?? [];
    }
  }
  return out;
}
