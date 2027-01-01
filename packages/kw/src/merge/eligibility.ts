import type { Eligibility, IssuedRecord, RecordView, StatedBlock } from '../ports/types.js';
import { canonicalJson } from '../util/hash.js';

/**
 * 派生资格(CONTRACT §24 第 14、17 条):验签之后、丢源检查之前算一次,丢源检查与合并共用。
 * 纯函数,与输入次序、重复无关;不改写已签记录。资格只看 `stated_blocks` 是否存在,不读 `stated_reject`。
 */

const BLOCK_ORDER: readonly StatedBlock[] = ['other_value', 'same_value', 'future'];
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const fromStated = (r: IssuedRecord): boolean =>
  r.stated_current !== undefined || r.stated_blocks !== undefined;
/** 能让一个值上位的标志:明示生效,或合格陈述。 */
const lifts = (r: IssuedRecord): boolean => r.has_effective_statement || r.stated_current === true;

/** 严格来源的记录原样通过。 */
const asIs = (r: IssuedRecord): RecordView => ({
  rec: r,
  authority: r.authority,
  hedged: r.hedged,
  effective: r.has_effective_statement,
  stated: false,
  rejected: false,
  mismatch: false,
  blocks: [],
  date: r.claim.effective_date,
});

/**
 * 同 id 的各份说法不一致:`hedged`、两个生效标志、日期、权威任一不同;或一份带阻断、另一份不带,而其中有能上位的标志。
 * 只有阻断集合不同(都不能上位)不算,取并集即可。
 */
function disagree(copies: readonly IssuedRecord[]): boolean {
  const a = copies[0] as IssuedRecord;
  const mixed = copies.some(
    (c) => (c.stated_blocks === undefined) !== (a.stated_blocks === undefined),
  );
  return (
    copies.some(
      (c) =>
        c.hedged !== a.hedged ||
        c.has_effective_statement !== a.has_effective_statement ||
        (c.stated_current === true) !== (a.stated_current === true) ||
        c.claim.effective_date !== a.claim.effective_date ||
        c.authority !== a.authority,
    ) ||
    (mixed && copies.some(lifts))
  );
}

/** 同 id 的各份(至少一份来自 `stated` 来源)合成最弱的一条;单份走同一条路。 */
function weakest(copies: readonly IssuedRecord[], rec: IssuedRecord): RecordView {
  const mismatch = disagree(copies);
  // MUTATION-ANCHOR: M-CUR-ELIGIBLE-BLOCKS(不看 stated_blocks -> 被护栏拒绝的记录照常算现行、算证据、算块恢复)
  const rejected = mismatch || copies.some((c) => c.stated_blocks !== undefined);
  const dates = copies.flatMap((c) => c.claim.effective_date ?? []).sort(cmp);
  return {
    rec,
    authority: Math.max(...copies.map((c) => c.authority)),
    hedged: copies.some((c) => c.hedged),
    // MUTATION-ANCHOR: M-CUR-DEDUP-WEAKEST(不一致时仍取某一份的标志 -> 较宽松的一份让值现行、清墓碑)
    effective: !rejected && rec.has_effective_statement,
    stated: !rejected && rec.stated_current === true,
    rejected,
    mismatch,
    // MUTATION-ANCHOR: M-CUR-DEDUP-UNION(只取一份的阻断 -> 同 id 的旧值 / 未来两份丢掉一种效果)
    blocks: BLOCK_ORDER.filter(
      (b) => (mismatch && b === 'other_value') || copies.some((c) => c.stated_blocks?.includes(b)),
    ),
    date: dates[dates.length - 1],
  };
}

/** 派生结果交出去之前冻结:丢源检查与合并共用同一份,任一方改动都会影响另一方。`rec` 是已签记录,不动它。 */
const frozen = (v: RecordView): RecordView => {
  Object.freeze(v.blocks);
  return Object.freeze(v);
};

export function resolveEligibility(records: readonly IssuedRecord[]): Eligibility {
  const byId = new Map<string, IssuedRecord[]>();
  for (const r of records) {
    const l = byId.get(r.record_id);
    if (l === undefined) byId.set(r.record_id, [r]);
    else l.push(r);
  }
  const issued: RecordView[] = [];
  const unique: RecordView[] = [];
  for (const id of [...byId.keys()].sort(cmp)) {
    const copies = byId.get(id) as IssuedRecord[];
    // §9.2 P0:代表取规范 JSON 最小的一份(次序无关)
    const rep = copies.reduce((a, b) => (canonicalJson(b) < canonicalJson(a) ? b : a));
    // MUTATION-ANCHOR: M-CUR-EXPLICIT-PASS(严格来源也合成最弱 -> 全 explicit 的丢源与合并结果与 kw-merge-1 不同)
    if (!copies.some(fromStated)) {
      issued.push(...copies.map((c) => frozen(asIs(c))));
      unique.push(frozen(asIs(rep)));
      continue;
    }
    const v = frozen(weakest(copies, rep));
    issued.push(v);
    unique.push(v);
  }
  const mismatched = unique.filter((v) => v.mismatch).length;
  // MUTATION-ANCHOR: M-CUR-ELIGIBILITY-FROZEN
  return Object.freeze({
    issued: Object.freeze(issued),
    unique: Object.freeze(unique),
    mismatched,
  });
}
