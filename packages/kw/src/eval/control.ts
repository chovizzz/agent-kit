import { KwError } from '../ports/errors.js';
import type { Arm, ArmAnswer } from './arms.js';
import type { ArmBudget, ReadMeter } from './meter.js';

export type CorpusText = ReadonlyMap<string, string>;

export type ControlStep = { tool: 'grep'; pattern: string } | { tool: 'read'; path: string };
export type ControlFinal =
  | { kind: 'answer'; value: string; cite: { path: string; quote: string } }
  | { kind: 'refuse' }
  | { kind: 'conflict' };
/** 录放脚本:每题一条「工具调用序列 + 最终回答」。同一份「模型」录制物供对照臂使用(文件输入,摘要在冻结锁内)。 */
export type ControlScript = {
  model_id: string;
  answers: Record<string, { steps: ControlStep[]; final: ControlFinal }>;
};

const bad = (reason: string): never => {
  throw new KwError('E_EVAL_ARMS', { reason });
};
const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown, max = 4000): x is string => typeof x === 'string' && x.length <= max;
const only = (o: Record<string, unknown>, keys: readonly string[], where: string): void => {
  for (const k of Object.keys(o)) if (!keys.includes(k)) bad(`script_key:${where}`);
};

/** 脚本是文件输入(信任边界):逐键严格校验,形状不符一律 `E_EVAL_ARMS{reason: script_*}`。 */
export function parseControlScript(bytes: Uint8Array): ControlScript {
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return bad('script_not_json');
  }
  if (!isObj(j)) return bad('script_shape');
  only(j, ['model_id', 'answers'], 'top');
  if (!str(j['model_id'], 128) || j['model_id'] === '' || !isObj(j['answers']))
    return bad('script_shape');
  const answers: ControlScript['answers'] = Object.create(null) as ControlScript['answers'];
  for (const [id, v] of Object.entries(j['answers'])) {
    if (!isObj(v) || !Array.isArray(v['steps']) || !isObj(v['final'])) return bad('script_entry');
    only(v, ['steps', 'final'], 'entry');
    const steps = (v['steps'] as unknown[]).map((s): ControlStep => {
      if (!isObj(s)) return bad('script_step');
      if (s['tool'] === 'grep' && str(s['pattern'], 256) && s['pattern'] !== '') {
        only(s, ['tool', 'pattern'], 'step');
        return { tool: 'grep', pattern: s['pattern'] };
      }
      if (s['tool'] === 'read' && str(s['path'], 256)) {
        only(s, ['tool', 'path'], 'step');
        return { tool: 'read', path: s['path'] };
      }
      return bad('script_step');
    });
    const f = v['final'];
    let final: ControlFinal;
    if (f['kind'] === 'refuse' || f['kind'] === 'conflict') {
      only(f, ['kind'], 'final');
      final = { kind: f['kind'] };
    } else if (f['kind'] === 'answer' && str(f['value']) && isObj(f['cite'])) {
      only(f, ['kind', 'value', 'cite'], 'final');
      const c = f['cite'];
      only(c, ['path', 'quote'], 'cite');
      if (!str(c['path'], 256) || !str(c['quote'])) return bad('script_cite');
      final = { kind: 'answer', value: f['value'], cite: { path: c['path'], quote: c['quote'] } };
    } else return bad('script_final');
    answers[id] = { steps, final };
  }
  return { model_id: j['model_id'], answers };
}

/** grep:定串、大小写不敏感,输出 `路径:行号:行文本` 行(排序路径);读入字数 = 输出文本长度。 */
function grepOut(corpus: CorpusText, pattern: string): string {
  const p = pattern.toLowerCase();
  const out: string[] = [];
  for (const path of [...corpus.keys()].sort()) {
    (corpus.get(path) as string).split('\n').forEach((line, ix) => {
      if (line.toLowerCase().includes(p)) out.push(`${path}:${ix + 1}:${line}`);
    });
  }
  return out.join('\n');
}

/** 对照臂:同一冻结语料上只用 grep + 读原文;每次工具结果都经 meter(grep 输出与读入全文)。 */
export function createControlArm(o: {
  script: ControlScript;
  budget: ArmBudget;
  corpus: CorpusText;
}): Arm {
  return {
    name: 'control',
    model_id: o.script.model_id,
    budget: o.budget,
    async run(q, meter: ReadMeter): Promise<ArmAnswer> {
      const rec = o.script.answers[q.id];
      if (rec === undefined) return bad('script_missing_question');
      for (const s of rec.steps) {
        if (s.tool === 'grep') {
          // MUTATION-ANCHOR: M-METER-TOOL-RESULT
          meter.read(grepOut(o.corpus, s.pattern).length);
        } else {
          const text = o.corpus.get(s.path);
          if (text === undefined) return bad('script_path_outside_corpus');
          meter.read(text.length);
        }
      }
      const f = rec.final;
      if (f.kind === 'answer')
        return { kind: 'answer', value: f.value, evidence: { kind: 'raw', ...f.cite } };
      return { kind: f.kind };
    },
  };
}
