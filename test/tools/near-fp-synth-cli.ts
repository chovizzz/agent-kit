/**
 * D3-nf(W0-50 占位):合成语料命令行的逻辑层(I/O 由调用方注入;启动器 `scripts/near-fp-synth.mjs` 只做目录读取与进程拉起)。
 *
 *   node scripts/near-fp-synth.mjs --select [--seed N]          打印阈值选取报告(只含 id / 统计,不含正文)
 *   node scripts/near-fp-synth.mjs --out <dir> [--seed N]       把语料写成 jsonl:<dir>/in_scope/、<dir>/out_of_scope/(再用 near-fp-corpus.mjs 评估;产物不入库)
 *
 * 输入 = 仓内 `rules/org/*.md` 与 `skills/<名>/SKILL.md` 的正文 + 手写合成原子;输入摘要 = 排序后「单元 id + 正文」的 sha256(契约证据记录它)。
 * 退出码:0 完成;2 用法错 / 没有可用单元 / 选不出阈值(`--select` 仍打印报告)。
 */
import { createHash } from 'node:crypto';
import { nearCoverage, nearHashSet, nearSketch } from '../../src/rsi/personal/fp/near-algo.js';
import { CORPUS_KEY, evaluateCorpus } from './near-fp-corpus.js';
import {
  IN_SCOPE_KINDS,
  OUT_OF_SCOPE_KINDS,
  SEEDS_HOLDOUT,
  SEED_SELECT,
  chooseThreshold,
  nearDuplicateIndexPairs,
  extractUnits,
  scoreAt,
  synthesizeCorpus,
  syntheticUnits,
  type ExtractStats,
  type SynthUnit,
} from './near-fp-synth.js';

export interface RepoFile {
  path: string;
  text: string;
}
export interface SynthCliIo {
  readRepoFiles(): Promise<RepoFile[]>;
  writeFile(path: string, text: string): Promise<void>;
  out(s: string): void;
  err(s: string): void;
}

export function buildUnits(files: readonly RepoFile[]): {
  units: SynthUnit[];
  stats: ExtractStats;
} {
  const stats: ExtractStats = { droppedSensitive: 0, droppedSize: 0 };
  const units: SynthUnit[] = [];
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    units.push(...extractUnits(f.path, f.text, stats));
  }
  units.push(...syntheticUnits());
  return { units, stats };
}

export function unitsDigest(units: readonly SynthUnit[]): string {
  const h = createHash('sha256');
  for (const u of [...units].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    h.update(`${u.id}\u0000${u.text}\u0000`, 'utf8');
  }
  return h.digest('hex');
}

const USAGE = 'usage: near-fp-synth (--select | --out <dir>) [--seed N]\n';
const f4 = (x: number | null | undefined): string =>
  x === null || x === undefined ? '-' : x.toFixed(4);

export function selectionReport(
  units: readonly SynthUnit[],
  stats: ExtractStats,
  seed: number,
): { text: string; ok: boolean } {
  const L: string[] = [];
  const corpus = synthesizeCorpus(units, { seed });
  const sel = chooseThreshold(corpus.inScope);
  const dupPairs = [...nearDuplicateIndexPairs(units)]
    .map((p) => p.split(':').map(Number) as [number, number])
    .filter(([i, j]) => i < j)
    .map(([i, j]) => `${(units[i] as SynthUnit).id} ~ ${(units[j] as SynthUnit).id}`);
  const clusters = new Set(units.map((u) => u.cluster));
  const sources = new Set(units.map((u) => u.source));
  L.push(
    `near_fp synth selection (seed ${seed}; ids and statistics only)`,
    `units ${units.length} (clusters ${clusters.size}, sources ${sources.size}; dropped sensitive ${stats.droppedSensitive}, dropped size ${stats.droppedSize}); digest ${unitsDigest(units)}`,
    `near-duplicate pairs excluded from negatives: ${dupPairs.length}${dupPairs.length > 0 ? ` [${dupPairs.join('; ')}]` : ''}`,
    `in_scope cases: match ${sel.counts.match}, nomatch ${sel.counts.nomatch}; out_of_scope cases ${corpus.outOfScope.length}`,
    'threshold    fp  hit_rate(in-scope, worst key)',
  );
  for (const r of sel.table) {
    L.push(`${r.t.toFixed(2).padStart(9)} ${String(r.fp).padStart(5)}  ${f4(r.hit)}`);
  }
  L.push(`t_lo ${f4(sel.tLo)}  t_hi ${f4(sel.tHi)}  threshold ${f4(sel.threshold)}`);
  const T = sel.threshold;
  if (T === null) return { text: `${L.join('\n')}\n`, ok: false };
  for (const s of SEEDS_HOLDOUT) {
    const r = scoreAt(synthesizeCorpus(units, { seed: s }).inScope, T);
    L.push(`holdout seed ${s}: fp ${r.fp} hit ${f4(r.hit)}`);
  }
  for (const src of [...sources].sort()) {
    const s2 = chooseThreshold(
      synthesizeCorpus(
        units.filter((u) => u.source !== src),
        { seed },
      ).inScope,
    );
    const inside = s2.tLo !== null && s2.tHi !== null && s2.tLo <= T && T <= s2.tHi;
    L.push(
      `leave-one-source-out ${src}: t_lo ${f4(s2.tLo)} t_hi ${f4(s2.tHi)} T_inside ${String(inside)}`,
    );
  }
  for (const k of [...IN_SCOPE_KINDS, ...OUT_OF_SCOPE_KINDS]) {
    const pool = IN_SCOPE_KINDS.includes(k) ? corpus.inScope : corpus.outOfScope;
    const of = pool.filter((c) => c.kind === k);
    const r = evaluateCorpus(of, {
      thresholds: [Math.max(0.05, T - 0.1), T, Math.min(1, T + 0.1)],
    });
    const h = r.thresholds.map((s) => f4(s.hitRate));
    L.push(
      `kind ${k}: n ${of.length} hit@T-0.10 ${h[0]} hit@T ${h[1]} hit@T+0.10 ${h[2]} coverage(first key) min ${f4(r.coverage.match.min)} median ${f4(r.coverage.match.median)}`,
    );
  }
  for (const k of ['same_cluster', 'cross_cluster'] as const) {
    const of = corpus.inScope.filter((c) => c.kind === k);
    const r = evaluateCorpus(of, { thresholds: [T] });
    L.push(
      `kind ${k}: n ${of.length} coverage(first key) max ${f4(r.coverage.nomatch.max)} median ${f4(r.coverage.nomatch.median)}`,
    );
  }
  L.push(...closestPairs(units, 8));
  return { text: `${L.join('\n')}\n`, ok: true };
}

/** 全部有序单元对里覆盖率最高的前 n 对(第一把评估密钥;只列单元 id 与覆盖率,不列正文):排查「被当作不同原子的近重复」 */
export function closestPairs(units: readonly SynthUnit[], n: number): string[] {
  const sk = units.map((u) => nearSketch(CORPUS_KEY, u.text));
  const hs = units.map((u) => nearHashSet(CORPUS_KEY, u.text));
  const rows: { c: number; a: string; b: string }[] = [];
  units.forEach((a, i) =>
    units.forEach((b, j) => {
      if (i === j) return;
      const c = nearCoverage(sk[i] as string[], hs[j] as ReadonlySet<string>);
      if (c !== null) rows.push({ c, a: a.id, b: b.id });
    }),
  );
  rows.sort((x, y) => y.c - x.c);
  return rows.slice(0, n).map((r) => `closest pair ${r.a} -> ${r.b}: coverage ${f4(r.c)}`);
}

export async function runSynthCli(argv: readonly string[], io: SynthCliIo): Promise<number> {
  let select = false;
  let outDir: string | undefined;
  let seed = SEED_SELECT;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '--select') select = true;
    else if (a === '--out' || a === '--seed') {
      const v = argv[++i];
      if (v === undefined || (a === '--out' && v === '')) {
        io.err(`missing value for ${a}\n${USAGE}`);
        return 2;
      }
      if (a === '--out') outDir = v;
      else {
        seed = Number(v);
        if (v.trim() === '' || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
          io.err(`--seed must be a uint32\n${USAGE}`);
          return 2;
        }
      }
    } else {
      io.err(`unknown argument\n${USAGE}`);
      return 2;
    }
  }
  if (select === (outDir !== undefined)) {
    io.err(USAGE);
    return 2;
  }
  let files: RepoFile[];
  try {
    files = await io.readRepoFiles();
  } catch {
    io.err('repo files could not be read\n');
    return 2;
  }
  const { units, stats } = buildUnits(files);
  if (units.length === 0) {
    io.err('no usable units\n');
    return 2;
  }
  if (select) {
    const r = selectionReport(units, stats, seed);
    io.out(r.text);
    return r.ok ? 0 : 2;
  }
  const corpus = synthesizeCorpus(units, { seed });
  const jl = (cs: readonly object[]): string => `${cs.map((c) => JSON.stringify(c)).join('\n')}\n`;
  await io.writeFile(`${outDir as string}/in_scope/synth.jsonl`, jl(corpus.inScope));
  await io.writeFile(`${outDir as string}/out_of_scope/synth.jsonl`, jl(corpus.outOfScope));
  io.out(
    `units ${units.length}; digest ${unitsDigest(units)}; in_scope ${corpus.inScope.length}; out_of_scope ${corpus.outOfScope.length}\n`,
  );
  return 0;
}
