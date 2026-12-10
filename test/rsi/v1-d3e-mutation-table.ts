/**
 * §21 V1 D3e 必杀变异(pitfall 候选的失败触发命中读口;W0-42)。执行方式同 D3d(`v1-d3d-mutation-table.ts`):
 * 验证机私有检出里 cp 备份 → 按锚点替换(每个锚点在对应文件里**恰好出现一次**,prettier 之后的文本)→ 跑 `tests` →
 * 失败集合非空、全部命中 `expectRed`、`mustKill` 每项至少命中一个、没有 skipped → cp 还原并逐文件 sha256 核对。
 * 结果由主代理执行变异后回填(D3e 实装块不执行变异)。
 *
 * 不在本表的点(如实记录):读口不另做返回值整数校验(计数来自 `Set.size`,不可能非法;防线在 G3,见 `g3_count_guard_removed`);
 * 性质测试(fast-check,`failure-trigger-hits.props.test.ts`)的变异见 `hits_depends_on_arrival_order`。
 */
import type { Edit, V1D3DMutation } from './v1-d3d-mutation-table.js';

const swap = (file: string, anchor: string, replacement: string): Edit => ({
  file,
  anchor,
  replacement,
});

const READER = 'src/rsi/personal/facts/gate-context-reader.ts';
const COUNT = 'src/rsi/personal/shadow-count.ts';
const GATES = 'src/rsi/personal/gates.ts';
const PROV = 'src/rsi/personal/facts/facts-provider.ts';
const T_HITS = 'rsi/d3e/failure-trigger-hits.test.ts';
const T_PROPS = 'rsi/d3e/failure-trigger-hits.props.test.ts';
const T_GATES = 'rsi/personal/w3-gates.test.ts';
const T_PROV = 'rsi/d1a/facts-provider.test.ts';

export const V1_D3E_MUTATIONS: readonly V1D3DMutation[] = [
  {
    id: 'hits_signature_ignored',
    clause: 'W0-42 第 1 条:命中 = 候选 cluster_signature 在历史信号上的命中',
    edits: [
      swap(
        READER,
        'return countSignatureHitEvents(sig, await observeWindow(s));',
        "return countSignatureHitEvents({ kind: 'tool', tool_name: 'Edit' }, await observeWindow(s));",
      ),
    ],
    tests: [T_HITS, T_PROPS],
    expectRed: [
      'tool 签名:每个',
      '别的工具',
      'tool_error_class',
      'lesson 签名',
      '同一信号记录',
      '只数「有观测会话」',
      '窗口与 replay 同一个',
      '(c) 窗口外会话',
    ],
    mustKill: ['tool 签名:每个'],
  },
  {
    id: 'hits_window_upper_bound_dropped',
    clause: 'W0-42 第 1 条:窗口与 G6 同(现在含,晚于现在剔除)',
    edits: [
      swap(
        READER,
        'return Number.isFinite(t) && t > w.sinceExclusiveMs && t <= w.untilMs;',
        'return Number.isFinite(t) && t > w.sinceExclusiveMs;',
      ),
    ],
    tests: [T_HITS, T_PROPS],
    expectRed: ['窗口与 replay 同一个', '(c) 窗口外会话'],
    mustKill: ['窗口与 replay 同一个'],
  },
  {
    id: 'hits_window_lower_bound_dropped',
    clause: 'W0-42 第 1 条:窗口起点前的会话不计',
    edits: [
      swap(
        READER,
        'return Number.isFinite(t) && t > w.sinceExclusiveMs && t <= w.untilMs;',
        'return Number.isFinite(t) && t <= w.untilMs;',
      ),
    ],
    tests: [T_HITS, T_PROPS],
    expectRed: ['窗口与 replay 同一个', '(c) 窗口外会话'],
    mustKill: ['窗口与 replay 同一个'],
  },
  {
    id: 'hits_counted_per_session',
    clause: 'W0-42 第 3 条:按命中信号数计(事件数),不是会话数',
    edits: [
      swap(
        COUNT,
        'for (const h of signatureHitSignals(signature, list)) ids.add(h.sig_id);',
        'if (signatureHitSignals(signature, list).length > 0) ids.add(list[0]?.session_ref ?? "");',
      ),
    ],
    tests: [T_HITS],
    expectRed: ['tool 签名:每个'],
    mustKill: ['tool 签名:每个'],
  },
  {
    id: 'hits_sig_id_not_deduped',
    clause: 'W0-42 第 3 条:同一信号记录重复出现只计一次',
    edits: [
      swap(
        COUNT,
        'for (const h of signatureHitSignals(signature, list)) ids.add(h.sig_id);',
        'for (const h of signatureHitSignals(signature, list)) ids.add(`${ids.size}:${h.sig_id}`);',
      ),
    ],
    tests: [T_HITS, T_PROPS],
    expectRed: ['同一信号记录', '(a) 命中数 = Σ 单会话命中数'],
    mustKill: ['同一信号记录'],
  },
  {
    id: 'hits_unobserved_sessions_counted',
    clause: 'W0-42 第 3 条:只数「有观测会话」的信号',
    edits: [swap(COUNT, 'if (!wanted.has(s.session_ref)) continue;', '')],
    tests: [T_HITS, T_PROPS],
    expectRed: ['只数「有观测会话」', '窗口与 replay 同一个', '(c) 窗口外会话'],
    mustKill: ['只数「有观测会话」'],
  },
  {
    id: 'hits_read_failure_returns_zero',
    clause: 'W0-42 第 4 条:读失败原样抛,无默认值',
    edits: [
      swap(
        READER,
        'return countSignatureHitEvents(sig, await observeWindow(s));',
        'return await observeWindow(s).then((o) => countSignatureHitEvents(sig, o)).catch(() => 0);',
      ),
    ],
    tests: [T_HITS],
    expectRed: ['观测端口抛', 'RsiLockError 原样透传'],
    mustKill: ['观测端口抛', 'RsiLockError 原样透传'],
  },
  {
    id: 'g3_count_guard_removed',
    clause: 'W0-42 第 4 条:G3 对非负安全整数以外的命中数抛(NaN 不得放行)',
    edits: [
      swap(GATES, 'if (!Number.isSafeInteger(hits) || hits < 0) {', 'if (false as boolean) {'),
    ],
    tests: [T_GATES],
    expectRed: ['NaN / 负数 / 小数'],
    mustKill: ['NaN / 负数 / 小数'],
  },
  {
    id: 'g3_blank_trigger_allowed',
    clause: 'W0-42 第 1 条:trigger trim 后为空 → g3_trigger',
    edits: [swap(GATES, "trigger.trim() === '' ||", '')],
    tests: [T_GATES],
    expectRed: ['全空白'],
    mustKill: ['全空白'],
  },
  {
    id: 'g3_threshold_lowered',
    clause: 'G3 行:命中 ≥ 2 次',
    edits: [swap(GATES, 'hits < GATE_MIN_TRIGGER_HITS', 'hits < 1')],
    tests: [T_GATES],
    expectRed: ['踩坑 trigger 历史命中 < 2'],
    mustKill: ['踩坑 trigger 历史命中 < 2'],
  },
  {
    id: 'provider_passes_wrong_signature',
    clause: 'W0-42 第 4 条:读口入参是候选自己的 cluster_signature',
    edits: [
      swap(
        PROV,
        'await triggerHits(draft.clusterSignature)',
        "await triggerHits({ kind: 'tool', tool_name: 'x' })",
      ),
    ],
    tests: [T_PROV],
    expectRed: ['踩坑类别:以候选的 cluster_signature'],
    mustKill: ['踩坑类别:以候选的 cluster_signature'],
  },
  {
    id: 'provider_reads_for_rule_candidates',
    clause: 'W0-40 第 13 条⑦:规则类候选不调用本读口',
    edits: [swap(PROV, "draft.category === 'pitfall' && trigger !== undefined", 'true')],
    tests: [T_PROV],
    expectRed: [
      '规则类别:不查失败触发',
      // 契约套件(facts-contract.ts)经套件名字面量命中:规则类候选也读读口 → 默认世界 / 正向对照用例的读口世界不再是手写期望
      'FactsProvider 契约:真组合层(makeFactsProvider over 内存读端口)',
      'gateFacts:注入的 fingerprint 依赖失败',
    ],
    mustKill: ['规则类别:不查失败触发'],
  },
  {
    id: 'hits_depends_on_arrival_order',
    clause: 'W0-42 第 3 条:命中数与信号到达顺序 / 分块无关(性质)',
    edits: [
      swap(
        COUNT,
        'for (const h of signatureHitSignals(signature, list)) ids.add(h.sig_id);',
        'for (const h of signatureHitSignals(signature, list.slice(0, 6))) ids.add(h.sig_id);',
      ),
    ],
    tests: [T_PROPS],
    expectRed: ['(a) 命中数 = Σ 单会话命中数'],
    mustKill: ['(a) 命中数 = Σ 单会话命中数'],
  },
];
