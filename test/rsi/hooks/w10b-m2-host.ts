/**
 * W10b M2:pi 扩展源码的假宿主。源码原样写进临时目录的 `.mjs`(只把 `child_process` 的 import 行换成记录用的替身),
 * 在一个 node 子进程里按事件序列回放(lint 不许进程内 eval / 动态 import 临时文件)。
 * 宿主行为(提问之后会话里出现消息、重载后扩展是新实例)与会话接口的形状都是**假设,未经真机核对**。
 */
import * as path from 'node:path';
import { writeFile } from '../../../src/io/safe-fs.js';
import { runNodeFile } from '../../accept/helpers.js';
import { makeTempDir, wideCtx } from '../../helpers/tmp.js';

export const FAULTS = [
  'noFile',
  'emptyFile',
  'noManager',
  'noGetFile',
  'noGetEntries',
  'throwFile',
  'throwEntries',
  'entriesNotArray',
] as const;
export type Fault = (typeof FAULTS)[number];

export interface SessionSpec {
  fault?: Fault;
  entries?: unknown[];
}
export type Op =
  | { op: 'start' }
  | { op: 'prompt'; persist?: boolean }
  | { op: 'switch'; to: number; announce: boolean }
  | { op: 'reload' }
  /** 当前会话的接口从此刻起出故障(判定时完好、提问时坏) */
  | { op: 'break'; fault: Fault }
  | { op: 'shutdown'; reason?: string };
export interface Scenario {
  sessions: SessionSpec[];
  ops: Op[];
  /** 替身 `spawnSync`:缺省返回一行带调用参数的文本 */
  spawn?: 'ok' | 'throw' | 'empty';
  /** `--canary` 调用进行中再触发一次 `before_agent_start`(只为区分「先记后调」与「先调后记」) */
  reenter?: boolean;
}
export interface Call {
  cmd: string;
  args: string[];
  session: number;
  /** 调用发生时该会话:接口完好且没有任何消息条目 */
  pristine: boolean;
}
export interface Injection {
  session: number;
  message: unknown;
}
export interface Result {
  calls: Call[];
  injections: Injection[];
  errors: string[];
}

const IMPORT_LINE = 'import { spawnSync } from "node:child_process";';
const STUB_LINE = 'const spawnSync = (...a) => globalThis.__spawn(...a);';

const DRIVER = `
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [ext, input] = process.argv.slice(2);
const scenarios = JSON.parse(readFileSync(input, 'utf8'));
const NON_MESSAGE = ['session', 'session_info', 'model_change', 'thinking_level_change', 'custom'];
let instances = 0;
async function run(sc) {
  const calls = [];
  const injections = [];
  const errors = [];
  const sessions = sc.sessions.map((s) => ({ fault: s.fault, entries: [...(s.entries ?? [])], prompted: false }));
  let current = 0;
  let handlers = {};
  let reentering = false;
  const load = async () => {
    const mod = await import(pathToFileURL(ext).href + '?i=' + ++instances);
    handlers = {};
    mod.default({ on: (name, h) => { handlers[name] = h; } });
  };
  const ctxOf = (i) => {
    const s = sessions[i];
    if (s.fault === 'noManager') return {};
    const sm = {
      getSessionFile: () => {
        if (s.fault === 'throwFile') throw new Error('getSessionFile');
        if (s.fault === 'noFile') return undefined;
        return s.fault === 'emptyFile' ? '' : '/fake/session-' + i + '.jsonl';
      },
      getEntries: () => {
        if (s.fault === 'throwEntries') throw new Error('getEntries');
        return s.fault === 'entriesNotArray' ? { length: 0 } : [...s.entries];
      },
    };
    if (s.fault === 'noGetFile') delete sm.getSessionFile;
    if (s.fault === 'noGetEntries') delete sm.getEntries;
    return { sessionManager: sm };
  };
  const fire = (name, event) => {
    try {
      const r = handlers[name]?.({ type: name, ...event }, ctxOf(current));
      if (r?.message !== undefined) injections.push({ session: current, message: r.message });
      return r;
    } catch (e) {
      errors.push(name + ': ' + e.message);
      return undefined;
    }
  };
  globalThis.__spawn = (cmd, args) => {
    const s = sessions[current];
    const pristine = s.fault === undefined && s.entries.every((e) => NON_MESSAGE.includes(e?.type));
    calls.push({ cmd, args, session: current, pristine });
    if (sc.reenter === true && args.includes('--canary') && !reentering) {
      reentering = true;
      fire('before_agent_start', {});
      reentering = false;
    }
    if (sc.spawn === 'throw') throw new Error('spawn');
    return { stdout: sc.spawn === 'empty' ? '' : '  out:' + args.join(' ') + '\\n' };
  };
  await load();
  for (const o of sc.ops) {
    const s = sessions[current];
    if (o.op === 'start') fire('session_start', {});
    else if (o.op === 'prompt') {
      const r = fire('before_agent_start', {});
      if (o.persist !== false) {
        s.entries.push({ type: 'message', message: { role: 'user' } });
        if (r?.message !== undefined) s.entries.push({ type: 'custom_message' });
      }
      s.prompted = true;
    } else if (o.op === 'switch') {
      current = o.to;
      if (o.announce) fire('session_start', {});
    } else if (o.op === 'break') s.fault = o.fault;
    else if (o.op === 'reload') {
      // 假设:重载时,提过问的会话已经带着消息落了盘
      if (s.prompted) s.entries.push({ type: 'message', message: { role: 'user' } });
      await load();
      fire('session_start', { reason: 'reload' });
    } else fire('session_shutdown', { reason: o.reason });
  }
  return { calls, injections, errors };
}
const out = [];
for (const sc of scenarios) out.push(await run(sc));
process.stdout.write(JSON.stringify(out));
`;

/** 回放一批场景(每个场景一个新的扩展实例);`source` 是形状表里的扩展源码 */
export async function runScenarios(source: string, scenarios: Scenario[]): Promise<Result[]> {
  if (source.split(IMPORT_LINE).length !== 2) throw new Error('import line must occur once');
  const { dir } = await makeTempDir('w10b-m2-host-');
  const io = wideCtx(dir);
  const ext = path.join(dir, 'ext.mjs');
  const driver = path.join(dir, 'driver.mjs');
  const input = path.join(dir, 'input.json');
  await writeFile(io, ext, source.replace(IMPORT_LINE, STUB_LINE));
  await writeFile(io, driver, DRIVER);
  await writeFile(io, input, JSON.stringify(scenarios));
  const r = runNodeFile(driver, [ext, input], {});
  if (r.status !== 0) throw new Error(`fake host exit ${String(r.status)}: ${r.stderr}`);
  return JSON.parse(r.stdout) as Result[];
}
