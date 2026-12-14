import { join } from 'node:path';
import type { SnapshotBytes, WikiView } from '../../src/eval/answerer.js';
import { createWikiArm } from '../../src/eval/arms.js';
import type { Arm } from '../../src/eval/arms.js';
import { createControlArm, parseControlScript } from '../../src/eval/control.js';
import { verifyFreeze } from '../../src/eval/freeze.js';
import type { Frozen, FreezeInputs } from '../../src/eval/freeze.js';
import type { ArmSide } from '../../src/eval/harness.js';
import {
  alwaysPresent,
  rawCitations,
  releaseFactOracle,
  wikiCitations,
} from '../../src/eval/judge.js';
import type { FactRecord } from '../../src/render/types.js';
import { cliEnv, CONFIG } from './cli-env.js';
import type { CliEnv } from './cli-env.js';
import { readExamples } from './cli-env.js';
import { PKG_ROOT } from './deps.js';

export const SETS = ['synthetic', 'synthetic-b'] as const;
export type SetName = (typeof SETS)[number];

const dec = new TextDecoder();

/** 语料 = 构建时授权的源:顶层 md、records/*.json、tables/*.csv(不含题集、脚本、锁)。 */
export function corpusOf(ex: ReadonlyMap<string, Uint8Array>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of ex)
    if (
      (/\.md$/.test(k) && !k.includes('/')) ||
      /^records\/[^/]+\.json$/.test(k) ||
      /^tables\/[^/]+\.csv$/.test(k)
    )
      out.set(k, dec.decode(v));
  return out;
}

export type EvalSet = {
  name: SetName;
  ex: Map<string, Uint8Array>;
  corpus: Map<string, string>;
  inputs: FreezeInputs;
  bytes: SnapshotBytes;
};

export function loadSet(name: SetName): EvalSet {
  const ex = readExamples(join(PKG_ROOT, 'examples', name));
  const get = (k: string): Uint8Array => ex.get(k) as Uint8Array;
  const corpus = corpusOf(ex);
  return {
    name,
    ex,
    corpus,
    inputs: {
      lockBytes: get('EVAL.lock.json'),
      lockDigestFile: dec.decode(get('EVAL.lock.sha256')),
      questionsBytes: get('questions.json'),
      corpus,
      controlScriptBytes: get('control-script.json'),
    },
    bytes: async (file) => ex.get(file.startsWith('docs/') ? file.slice(5) : file) ?? null,
  };
}

/** 真 `kw init --fixture` + `kw build`,返回已发布 wiki 的只读句柄。 */
export async function buildEnv(s: EvalSet): Promise<{ e: CliEnv; rel: Release }> {
  const e = cliEnv({ examples: s.ex });
  const init = await e.run(['init', '--name', 'demo', '--fixture']);
  const b = await e.run(['build', '--config', CONFIG]);
  if (init.code !== 0 || b.code !== 0) throw new Error(`build failed: ${init.err}${b.err}`);
  return { e, rel: (await (await e.reader()).open()) as unknown as Release };
}
export async function buildRelease(s: EvalSet): Promise<Release> {
  return (await buildEnv(s)).rel;
}
export type ReleaseLike = { readAllFacts(): Promise<Record<string, FactRecord>> };
export type Release = WikiView & ReleaseLike;

/** 把「现行值」篡改成 `value` 的发布版包装(读页 / 读事实 / 读全部事实三处一致,判分侧同样看到篡改)。 */
export function tamperCurrent(
  rel: Release,
  match: (f: FactRecord) => boolean,
  mut: (r: FactRecord) => FactRecord,
): Release {
  const swap = (r: FactRecord): FactRecord => (match(r) ? mut(r) : r);
  return {
    async readPage(id) {
      const p = await rel.readPage(id);
      if (id !== 'facts.json') return p;
      const j = JSON.parse(p.text) as { facts: Record<string, FactRecord> };
      for (const k of Object.keys(j.facts)) j.facts[k] = swap(j.facts[k] as FactRecord);
      return { text: JSON.stringify(j) };
    },
    async readFact(id) {
      return swap(await rel.readFact(id));
    },
    async readAllFacts() {
      const all = await rel.readAllFacts();
      return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, swap(v)]));
    },
  };
}

export function sidesFor(
  s: EvalSet,
  frozen: Frozen,
  rel: Release,
  over: { wiki?: Arm; control?: Arm } = {},
): { wiki: ArmSide; control: ArmSide } {
  const { model_id, budget } = frozen.lock.arms;
  const control = createControlArm({
    script: parseControlScript(s.inputs.controlScriptBytes),
    budget,
    corpus: s.corpus,
  });
  return {
    wiki: {
      arm: over.wiki ?? createWikiArm({ model_id, budget, view: rel, bytes: s.bytes }),
      judge: { citations: wikiCitations(s.bytes), facts: releaseFactOracle(rel) },
    },
    control: {
      arm: over.control ?? control,
      judge: { citations: rawCitations(s.corpus), facts: alwaysPresent },
    },
  };
}

export const frozenOf = (s: EvalSet): Frozen => verifyFreeze(s.inputs);
