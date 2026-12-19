/**
 * 合成批两条受控记录的位置规则与受控读取(CONTRACT §19.24a,S5.2c-1a):`egress.synthetic_batch.{acceptance_record,budget_confirmation}`
 * 与 `egress.real_corpus` 的各受控记录路径、语料根必须**互异且互不包含**(字面一次、realpath 化一次、大小写折叠一次),
 * 两条合成记录之间也互异。本规则在**首次读这两条记录的位置**校验(读取函数内部先校验后读,调用方拿不到「只读不校验」的入口),
 * 所以合成批路径与真语料受控路径不会互相借用(真语料的验收 / 预算文件不能充当合成批的,反之亦然)。
 * 读取走 `readControlledOutsideRoot`(打开后复核;位置不在语料根之下);失败一律 `E_REAL_BUDGET_UNCONFIRMED{part}`。
 */
import type { RealCorpusCfg } from '../config/real-corpus.js';
import { overlaps } from '../paths/guard.js';
import type { FsPort } from '../ports/fs.js';
import { budgetFail } from './records.js';
import { readControlledOutsideRoot } from './locations.js';
import type { ControlRead } from './locations.js';

export const SYNTH_RECORD_MAX_BYTES = 64 * 1024;

export type SyntheticRecordPaths = { acceptance_record: string; budget_confirmation: string };

const fold = (p: string): string => p.normalize('NFC').toLowerCase();

/** realpath 化:文件尚不存在 -> 逐级向上取最近已存在祖先的 realpath + 剩余段;整条都不可解析 -> 字面值(不抛:位置规则对「尚不存在」的路径同样要生效)。 */
async function resolved(fs: Pick<FsPort, 'realpath'>, p: string): Promise<string> {
  let head = p;
  let tail = '';
  for (;;) {
    try {
      return `${await fs.realpath(head)}${tail}`;
    } catch {
      const i = head.lastIndexOf('/');
      if (i <= 0) return p;
      tail = `${head.slice(i)}${tail}`;
      head = head.slice(0, i);
    }
  }
}

/** 受控记录路径互异 / 互不包含;任一重叠 -> `synth_record_paths`。 */
export async function assertSyntheticRecordPaths(i: {
  fs: Pick<FsPort, 'realpath'>;
  synthetic: SyntheticRecordPaths;
  realCorpus: RealCorpusCfg | undefined;
  roots: readonly string[];
}): Promise<void> {
  const synth = [i.synthetic.acceptance_record, i.synthetic.budget_confirmation];
  const rc = i.realCorpus;
  const others = [
    ...(rc === undefined
      ? []
      : [
          rc.lock.path,
          rc.owner_grant.path,
          rc.acceptance_record.path,
          rc.budget_confirmation.path,
          rc.judge_quality_report.path,
        ]),
    ...i.roots,
  ];
  const views = async (p: string): Promise<string[]> => {
    const real = await resolved(i.fs, p);
    // MUTATION-ANCHOR: M-BATCHQUOTA-PATH-ALIAS(只比字面路径 / 去掉折叠视图 -> 符号链接别名或只差大小写的路径放行)
    return [p, real, fold(p), fold(real)];
  };
  const synthViews = await Promise.all(synth.map(views));
  const otherViews = await Promise.all(others.map(views));
  const clash = (a: string[], b: string[]): boolean =>
    // 字面对字面、realpath 对 realpath、折叠对折叠;再交叉比一遍(别名与字面互相包含同样算)
    a.some((x) => b.some((y) => overlaps(x, y)));
  // MUTATION-ANCHOR: M-BATCHQUOTA-PATH-DISJOINT(去掉互异 / 互不包含检查 -> 合成批与真语料受控路径或两条合成记录互相借用)
  if (clash(synthViews[0] as string[], synthViews[1] as string[]))
    throw budgetFail('synth_record_paths');
  for (const s of synthViews)
    for (const o of otherViews) if (clash(s, o)) throw budgetFail('synth_record_paths');
}

/** 位置校验 + 受控读取两条合成记录;`roots` 至少一个(打开后复核用第一个根;其余根已由位置校验覆盖,含 realpath)。 */
export async function readSyntheticRecords(i: {
  fs: FsPort;
  synthetic: SyntheticRecordPaths;
  realCorpus: RealCorpusCfg | undefined;
  roots: readonly string[];
}): Promise<{ acceptance: ControlRead; budget: ControlRead }> {
  const roots = [...i.roots];
  const first = roots[0];
  if (first === undefined) throw budgetFail('synth_roots');
  await assertSyntheticRecordPaths({
    fs: i.fs,
    synthetic: i.synthetic,
    realCorpus: i.realCorpus,
    roots,
  });
  const reads = await readControlledOutsideRoot(i.fs, first, [
    {
      role: 'synth_acceptance',
      path: i.synthetic.acceptance_record,
      maxBytes: SYNTH_RECORD_MAX_BYTES,
    },
    {
      role: 'synth_budget',
      path: i.synthetic.budget_confirmation,
      maxBytes: SYNTH_RECORD_MAX_BYTES,
    },
  ]);
  const missing: ControlRead = { ok: false, why: 'missing' };
  return {
    acceptance: reads.get('synth_acceptance') ?? missing,
    budget: reads.get('synth_budget') ?? missing,
  };
}
