/**
 * §21 V1 AUD 必杀变异(创建审计的独立待办 `creation_audit_pending`;contracts W0-32,取代 W0-30 第 6 条「截断边界」)。
 * 执行方式同 W5–W9b:验证机私有检出里 cp 备份 → 按锚点替换(每个锚点在对应文件里**恰好出现一次**)→ 跑 `tests` → 失败集合非空、全部命中 `expectRed`、
 * `mustKill` 每项至少命中一个、没有 skipped → cp 还原并逐文件 sha256 核对。**不用 git checkout / stash 还原**。
 * `expectRed` 是杀手测试名里的字面子串:先列本变异的专属用例名,再列所在测试文件的 describe 前缀(同一源文件的改动会连带变红同文件里的其它用例,前缀让「失败集合 ⊆ expectRed」
 * 只约束到文件级;精度由 `mustKill`(专属用例必须变红)保证)。结果由主代理执行变异后回填 `V1_AUD_RESULTS`(AUD 实装块不执行变异,故留空)。变异 id 用短的下划线词。锚点是 prettier 之后的文本。
 *
 * 不在本表的点(如实记录):
 *  ① 「删掉 `PersonalLifecycleRecordSchema.parse(next)`(清除前的 schema 复核)」是等价变异:`next` 由已解析的新鲜记录去一个可选键得到,复核只在记录本就非法时才会触发,而非法记录在 `store.read` 处已被拒;
 *  ② 同一候选的待办与窗口头部创建条目取哪一个,由 schema 的一致性规则保证全等(`schema_head_mismatch_accepted` 守),`creationAuditItems` 里「待办优先」对可达输入与「头部优先」无差别,不单设变异;
 *  ③ 白名单本身(`growth-sinks-arch.test.ts` 的 `AUTH_EXITS_ALLOWED`)在测试文件里,变异表只改 `src/`:新增写者未登记 = 该测试红,由 `settle_hooked` 与既有的「调用者恰为允许集」用例守住。
 * 被本块取代、已从 `v1-asm-d1b2-mutation-table.ts` 整组删除的 8 条 `truncation_*`(截断前确认创建审计)见该表注释。
 */
export interface Edit {
  file: string;
  anchor: string;
  replacement: string;
}

export interface V1AudMutation {
  id: string;
  /** 契约条款 / 该不变量 */
  clause: string;
  edits: readonly Edit[];
  /** 相对 `test/` */
  tests: readonly string[];
  expectRed: readonly string[];
  mustKill: readonly string[];
}

export interface V1AudResult {
  id: string;
  failed: number;
  skipped: number;
  killedBy: readonly string[];
  restored: boolean;
}

const swap = (file: string, anchor: string, replacement: string): Edit => ({
  file,
  anchor,
  replacement,
});

const SCHEMA = 'src/contracts/rsi-personal.ts';
const REC = 'src/rsi/personal/candidate-record.ts';
const CA = 'src/rsi/personal/creation-audit.ts';
const SETTLE = 'src/rsi/personal/creation-audit-settle.ts';
const STEP = 'src/rsi/personal/candidate-step.ts';
const APPLY = 'src/rsi/personal/candidate-apply.ts';
const TRANS = 'src/rsi/personal/transition.ts';
const RECON = 'src/rsi/store/reconcile-source.ts';

const PEND_T = 'rsi/d1b2/creation-audit-pending.test.ts';
const ACC_T = 'rsi/d1b2/accept-r1.test.ts';
const ARCH_T = 'rsi/d1b2/growth-sinks-arch.test.ts';

const D_SCHEMA = 'schema:creation_audit_pending 只增不改';
const D_ITEMS = 'creationAuditItems:待办与窗口头部两个来源';
const D_SETTLE = 'settleCreationAudits';
const D_STEP = 'runPersonalStep ④a:待办结算';
const D_RECON = 'B1b 对账源:待办条目(窗口外)仍被派生与列入';
const D_ACC = 'creation_audit_pending_survives_truncation';
const D_ARCH_SHAPE = '待办结算写者的形状';
const D_COMPACT = 'settle × 真实压缩(W0-32 封存后删键的前提';
const D_ACC_SEAL = '对照:同一世界装上 seal → 创建成功';
const D_ARCH_SCAN =
  '同名扫描与写出口覆盖扫描(防漏登记) src/rsi/** 的增影响写出口 ⊆ 登记汇点 ∪ 冻结的只减影响白名单';
const D_ARCH = '④ 权威写出口反查:调用者 ⊆ 登记汇点 ∪ 精确白名单(不看钩子、不看拼写)';

const RAW: readonly V1AudMutation[] = [
  // ---- schema ----
  {
    id: 'schema_pending_required',
    clause: 'W0-32 第 1 条:待办是可选键(缺失合法 = 与旧记录逐字节相同)',
    edits: [
      swap(
        SCHEMA,
        '      .strictObject({ at: IsoTimestampSchema, idem_key: Hex(16) })\n      .optional(),',
        '      .strictObject({ at: IsoTimestampSchema, idem_key: Hex(16) }),',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_SCHEMA, D_ITEMS, D_SETTLE, D_STEP, D_RECON],
    mustKill: ['可选键:缺失合法'],
  },
  {
    id: 'schema_pending_not_strict',
    clause: 'W0-32 第 1 条:待办是 strictObject(多余键拒)',
    edits: [
      swap(
        SCHEMA,
        '      .strictObject({ at: IsoTimestampSchema, idem_key: Hex(16) })\n      .optional(),',
        '      .object({ at: IsoTimestampSchema, idem_key: Hex(16) })\n      .optional(),',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_SCHEMA],
    mustKill: ['strictObject 与字段校验'],
  },
  {
    id: 'schema_head_mismatch_accepted',
    clause: 'W0-32 第 1 条:待办与窗口头部创建条目不一致 = 记录非法(不静默二选一)',
    edits: [
      swap(SCHEMA, '      (head.at !== p.at || head.idem_key !== p.idem_key)\n', '      false\n'),
    ],
    tests: [PEND_T],
    expectRed: [D_SCHEMA],
    mustKill: ['pending_head_mismatch_rejected'],
  },
  {
    id: 'schema_key_clash_accepted',
    clause:
      'W0-32 第 1 条:待办 idem_key 与窗口内非创建转移的键相同 = 记录非法(对账不得静默把创建行当成该转移)',
    edits: [
      swap(
        SCHEMA,
        '    if (p !== undefined) {\n      const clash',
        '    if (false as boolean) {\n      const clash',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_SCHEMA],
    mustKill: ['pending_key_clash_rejected'],
  },
  // ---- 创建时写入 ----
  {
    id: 'new_record_pending_missing',
    clause: 'W0-32 第 2 条:创建那次源提交把待办与记录一起提交',
    edits: [
      swap(REC, '    creation_audit_pending: { at: now, idem_key: creationIdemKey(d) },\n', ''),
    ],
    tests: [PEND_T, ACC_T],
    expectRed: [D_SCHEMA, D_ITEMS, D_SETTLE, D_STEP, D_RECON, D_ACC],
    mustKill: ['newRecord:创建记录带待办', 'step_settle_clears_after_creation'],
  },
  {
    id: 'new_record_pending_wrong_at',
    clause: 'W0-32 第 1 条:待办的 at = 创建条目的 at(同一个事实)',
    edits: [
      swap(
        REC,
        '    creation_audit_pending: { at: now, idem_key: creationIdemKey(d) },',
        "    creation_audit_pending: { at: '2026-01-01T00:00:00.000Z', idem_key: creationIdemKey(d) },",
      ),
    ],
    tests: [PEND_T, ACC_T],
    expectRed: [D_SCHEMA, D_ITEMS, D_SETTLE, D_STEP, D_RECON, D_ACC, D_ACC_SEAL],
    mustKill: ['newRecord:创建记录带待办'],
  },
  // ---- 单一派生点 ----
  {
    id: 'items_ignore_pending',
    clause: 'W0-32 第 6 条:条目被挤出窗口后待办是创建审计行的唯一来源',
    edits: [
      swap(
        CA,
        '    p !== undefined\n      ? { at: p.at, idem_key: p.idem_key }',
        '    false\n      ? { at: p!.at, idem_key: p!.idem_key }',
      ),
    ],
    tests: [PEND_T, ACC_T],
    expectRed: [D_ITEMS, D_SETTLE, D_STEP, D_RECON, D_ACC],
    mustKill: ['items_pending_only', '先截断、后落审计'],
  },
  {
    id: 'items_pending_at_now',
    clause: 'W0-32 第 2 条:补写的行用待办里的 at(原 at),不是补写时刻',
    edits: [
      swap(
        CA,
        '      ? { at: p.at, idem_key: p.idem_key }',
        '      ? { at: new Date().toISOString(), idem_key: p.idem_key }',
      ),
    ],
    tests: [PEND_T, ACC_T],
    expectRed: [D_ITEMS, D_SETTLE, D_STEP, D_RECON, D_ACC],
    mustKill: ['items_pending_only', 'settle_lands_then_clears'],
  },
  {
    id: 'items_head_fallback_dropped',
    clause: 'W0-32 第 6 条:待办已清除后窗口头部创建条目仍是对账源的来源',
    edits: [
      swap(
        CA,
        '      : head !== undefined && isCreationEntry(head)\n        ? { at: head.at, idem_key: head.idem_key }\n        : null;',
        '      : null;',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_ITEMS, D_RECON],
    mustKill: ['items_head_only'],
  },
  // ---- 截断不再确认 ----
  {
    id: 'transition_drops_pending',
    clause: 'W0-32 第 6 条:待办随记录继承,转移(含截断)不读不写该键',
    edits: [
      swap(
        TRANS,
        '  next.transitions.push(...entries);\n',
        '  next.transitions.push(...entries);\n  delete next.creation_audit_pending;\n',
      ),
    ],
    tests: [ACC_T],
    expectRed: [D_ACC],
    mustKill: ['截断创建条目的转移不碰审计端'],
  },
  {
    id: 'truncation_requires_audit_port',
    clause: 'W0-32 第 6 条:截断转移不依赖审计端(缺端口也照常提交)',
    edits: [
      swap(
        APPLY,
        '  const json = canonicalJson(res.next);\n',
        "  if (d.audit.appendKeyed === undefined && res.next.transitions_dropped > rec.transitions_dropped) {\n    return { kind: 'halt', halt: 'commit_failed', why: 'creation_audit_unconfirmed:port_missing' };\n  }\n  const json = canonicalJson(res.next);\n",
      ),
    ],
    tests: [ACC_T],
    expectRed: [D_ACC],
    mustKill: ['缺 appendKeyed 端口:截断照常提交'],
  },
  {
    id: 'truncation_touches_audit_port',
    clause: 'W0-32 第 6 条:截断转移不触审计端(审计端宕机照常提交;减影响事件不被挡)',
    edits: [
      swap(
        APPLY,
        '  const json = canonicalJson(res.next);\n',
        '  if (res.next.transitions_dropped > rec.transitions_dropped) await d.audit.appendKeyed?.([]);\n  const json = canonicalJson(res.next);\n',
      ),
    ],
    tests: [ACC_T],
    expectRed: [D_ACC],
    mustKill: ['截断创建条目的转移不碰审计端'],
  },
  // ---- 结算 ----
  {
    id: 'settle_clear_on_deferred',
    clause: 'W0-32 第 2 / 4 条:`deferred`(行没落地)不得清待办',
    edits: [
      swap(
        SETTLE,
        "      if (landed === 'deferred') {",
        "      if ((landed as unknown) === 'never') {",
      ),
    ],
    tests: [PEND_T, ACC_T],
    expectRed: [D_SETTLE, D_STEP, D_ACC],
    mustKill: ['settle_deferred_keeps_pending', '原「已知代价」消除'],
  },
  {
    id: 'settle_clear_on_audit_error',
    clause: 'W0-32 第 4 条:审计侧失败保留待办(不清)',
    edits: [
      swap(
        SETTLE,
        '      out.kept.push({ id: rec.id, why: keptWhy(e) });\n      continue;\n    }\n',
        '      if (isSealedInterval(e)) {\n        out.kept.push({ id: rec.id, why: keptWhy(e) });\n        continue;\n      }\n    }\n',
      ),
    ],
    tests: [PEND_T, ACC_T],
    expectRed: [D_SETTLE, D_STEP, D_ACC],
    mustKill: [
      'settle_one_failure_does_not_block_rest',
      'compaction_without_pending_source_keeps_pending',
    ],
  },
  {
    id: 'settle_clear_on_sealed_interval',
    clause:
      'W0-32 第 3 条:`sealed_interval` 只说明日期已封存、拒绝写入,不证明该行已被压缩收录 → 保留待办(kept,why sealed_interval),压缩后 replay 得 compacted 再清;不得删键',
    edits: [
      swap(
        SETTLE,
        '      out.kept.push({ id: rec.id, why: keptWhy(e) });\n      continue;\n    }\n',
        '      if (!isSealedInterval(e)) {\n        out.kept.push({ id: rec.id, why: keptWhy(e) });\n        continue;\n      }\n    }\n',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_SETTLE, D_COMPACT],
    mustKill: ['settle_sealed_interval_keeps_pending', 'sealed_first_then_compacted_clears'],
  },
  {
    id: 'settle_port_check_removed',
    clause: 'W0-32 第 4 条:缺 appendKeyed = 保留待办(port_missing),不回落无键 append',
    edits: [
      swap(
        SETTLE,
        "    if (d.audit.appendKeyed === undefined) {\n      out.kept.push({ id: rec.id, why: 'port_missing' });\n      continue;\n    }\n",
        '',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_SETTLE, D_STEP],
    mustKill: ['settle_port_missing_keeps_pending'],
  },
  {
    id: 'settle_one_failure_blocks_rest',
    clause: 'W0-32 第 4 条:单个候选的审计侧失败不挡其余候选',
    edits: [
      swap(
        SETTLE,
        "        out.kept.push({ id: rec.id, why: e instanceof Error ? e.message : 'error' });\n        continue;",
        "        out.kept.push({ id: rec.id, why: e instanceof Error ? e.message : 'error' });\n        return out;",
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_SETTLE, D_STEP],
    mustKill: ['settle_one_failure_does_not_block_rest'],
  },
  {
    id: 'settle_lock_lost_swallowed',
    clause: 'W0-32 第 4 条:rsi 锁丢失原样上抛,不吞成 kept',
    edits: [swap(SETTLE, '      if (isLockLost(e)) throw e;\n', '')],
    tests: [PEND_T],
    expectRed: [D_SETTLE, D_STEP],
    mustKill: ['settle_lock_lost_propagates'],
  },
  {
    id: 'settle_personal_lock_lost_swallowed',
    clause: 'W0-32 第 4 条:个人锁丢失(PersonalLockLost,按 code 识别)同样原样上抛',
    edits: [
      swap(
        SETTLE,
        '  return (e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE;',
        '  return false;',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_SETTLE, D_STEP],
    mustKill: ['settle_personal_lock_lost_propagates'],
  },
  {
    id: 'settle_stale_snapshot_write',
    clause: 'W0-32 第 2 条:清除提交基于 `store.read` 的新鲜记录,不用列表快照写回',
    edits: [
      swap(
        SETTLE,
        '    const fresh = await d.store.read(rec.id);',
        "    const fresh = { kind: 'ok' as const, head: 'f'.repeat(40), record: rec };",
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_SETTLE, D_STEP],
    mustKill: ['settle_uses_fresh_read_not_snapshot'],
  },
  {
    id: 'settle_pending_changed_ignored',
    clause: 'W0-32 第 2 条:写回前核对新鲜记录仍带同一个待办(被换 → 保留)',
    edits: [
      swap(
        SETTLE,
        '    if (cur.at !== pending.at || cur.idem_key !== pending.idem_key) {',
        '    if ((cur as unknown) === 0) {',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_SETTLE, D_STEP],
    mustKill: ['settle_uses_fresh_read_not_snapshot'],
  },
  {
    id: 'settle_missing_record_halts',
    clause: 'W0-32 第 4 条:新鲜读时记录已不在(missing)= 保留待办,不是完整性失败',
    edits: [
      swap(
        SETTLE,
        "    if (fresh.kind === 'missing') {",
        "    if ((fresh.kind as string) === 'never') {",
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_SETTLE, D_STEP],
    mustKill: ['settle_record_missing_keeps_pending'],
  },
  {
    id: 'settle_commit_failure_ignored',
    clause: 'W0-32 第 4 条:提交侧非 committed → 映射中止,不当成已清除',
    edits: [
      swap(SETTLE, "    if (c.status === 'committed') {", "    if (c.status !== 'denied') {"),
    ],
    tests: [PEND_T, ACC_T],
    expectRed: [D_SETTLE, D_STEP, D_ACC],
    mustKill: [
      'settle_commit_side_halts',
      'step_settle_commit_failure_halts',
      'ack_lost_before_clear',
    ],
  },
  {
    id: 'settle_read_failure_skipped',
    clause:
      'W0-32 第 4 条:结算首次读权威副本不是 ok(absent / deferred / invalid)= 完整性不明 → 映射 repo_* 中止本步,不是「没有待办」',
    edits: [swap(SETTLE, '    out.halt = haltOfRead(all.kind);\n', '')],
    tests: [PEND_T],
    expectRed: [D_SETTLE, D_STEP],
    mustKill: ['settle_read_failure_halts', 'step_settle_read_failure_then_ok_still_halts'],
  },
  {
    id: 'settle_clear_on_sealed_unknown',
    clause:
      'W0-32 第 3 条:压缩后对账源不认这一行(sealed_unknown_event)≠ 已对账 → 保留待办,不删键(只有 replay 得 compacted 才清;sealed_interval 也保留)',
    edits: [
      swap(
        SETTLE,
        '      out.kept.push({ id: rec.id, why: keptWhy(e) });\n      continue;\n    }\n',
        "      if ((e as { code?: unknown }).code !== 'sealed_unknown_event') {\n        out.kept.push({ id: rec.id, why: keptWhy(e) });\n        continue;\n      }\n    }\n",
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_COMPACT],
    mustKill: ['compaction_without_pending_source_keeps_pending'],
  },
  {
    id: 'settle_hooked',
    clause: 'W0-32 第 7 条:清除提交是纯减影响写者,不带 beforeRefUpdate 钩子',
    edits: [
      swap(
        SETTLE,
        '      candidateIds: [rec.id],\n',
        '      candidateIds: [rec.id],\n      beforeRefUpdate: async () => undefined,\n',
      ),
    ],
    tests: [PEND_T, ARCH_T],
    expectRed: [D_SETTLE, D_STEP, D_ARCH_SHAPE, D_ARCH, D_ARCH_SCAN],
    mustKill: ['settle_lands_then_clears', D_ARCH_SHAPE],
  },
  {
    id: 'settle_writes_null',
    clause: 'W0-32 第 1 条:清除 = 删键,不写 null',
    edits: [
      swap(
        SETTLE,
        '    delete next.creation_audit_pending;',
        "    (next as Record<string, unknown>)['creation_audit_pending'] = null;",
      ),
    ],
    tests: [PEND_T, ACC_T],
    expectRed: [D_SETTLE, D_STEP, D_ACC, D_ACC_SEAL],
    mustKill: ['settle_lands_then_clears'],
  },
  // ---- 步骤接线 ----
  {
    id: 'step_settle_not_called',
    clause: 'W0-32 第 2 条:runPersonalStep ④a 对每个带待办的记录结算(创建后清除、往轮遗留补写)',
    edits: [
      swap(
        STEP,
        '    const st = await settleCreationAudits({ store: d.store, audit: d.audit });',
        '    const st: Awaited<ReturnType<typeof settleCreationAudits>> = {\n      settled: [],\n      kept: [],\n      halt: null,\n      skipped: null,\n    };',
      ),
    ],
    tests: [PEND_T, ACC_T],
    expectRed: [D_STEP, D_ACC],
    mustKill: ['step_settle_clears_after_creation', 'step_settle_carries_over'],
  },
  {
    id: 'step_settle_halt_ignored',
    clause: 'W0-32 第 4 条:清除提交完整性不明 → 本步中止',
    edits: [swap(STEP, '    if (st.halt !== null) return halt(st.halt);\n', '')],
    tests: [PEND_T],
    expectRed: [D_STEP],
    mustKill: ['step_settle_commit_failure_halts'],
  },
  {
    id: 'step_settle_read_invalid_breaker_dropped',
    clause:
      'W0-32 第 4 条:结算首读 invalid → 与入口 / reload 同一套信号(halted=repo_invalid 且 breaker=personal_repo_invalid)',
    edits: [
      swap(STEP, "    if (st.skipped === 'invalid') out.breaker = 'personal_repo_invalid';\n", ''),
    ],
    tests: [PEND_T],
    expectRed: [D_STEP],
    mustKill: ['step_settle_read_failure_then_ok_still_halts'],
  },
  {
    id: 'step_settle_lock_lost_swallowed',
    clause: 'W0-32 第 4 条:结算中 rsi 锁丢失 → halted=lock_lost;个人锁丢失原样上抛',
    edits: [
      swap(
        STEP,
        "  } catch (e) {\n    if (e instanceof RsiLockError && e.kind === 'lock_lost') return halt('lock_lost');\n    throw e;\n  }\n  re = await reload();",
        '  } catch {\n    // swallowed\n  }\n  re = await reload();',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_STEP],
    mustKill: ['step_settle_lock_lost'],
  },
  {
    id: 'step_settle_kept_not_reported',
    clause: 'W0-32 第 4 条:往轮遗留待办的审计侧失败记入 effectsFailed',
    edits: [
      swap(
        STEP,
        '      if (!out.created.includes(k.id)) out.effectsFailed.push(`${k.id}:creation_audit_${k.why}`);',
        '      if (out.created.includes(k.id)) out.effectsFailed.push(`${k.id}:creation_audit_${k.why}`);',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_STEP],
    mustKill: ['step_settle_carries_over'],
  },
  // ---- B1b 对账源 ----
  {
    id: 'reconcile_entries_ignore_pending',
    clause:
      'W0-32 第 5 条:窗口外的待办条目列入 entriesThrough(压缩证明「封存 ⇒ 创建行已对账」不失去来源)',
    edits: [
      swap(
        RECON,
        '        for (const c of pendingOnly(rec)) {\n          if (utcDay(c.line.at) <= W) out.push({ id: rec.id, idem_key: c.idem_key, at: c.line.at });\n        }\n',
        '',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_RECON],
    mustKill: ['reconcile_pending_derived_and_listed'],
  },
  {
    id: 'reconcile_derived_ignore_pending',
    clause: 'W0-32 第 5 条:窗口外的待办条目派生行(derivedThrough / resolve)',
    edits: [
      swap(
        RECON,
        "  for (const c of pendingOnly(rec)) {\n    rows.push({\n      idem_key: c.idem_key,\n      row: { ...c.line, idem_key: c.idem_key },\n      locator: { kind: 'entry', ref: `${rec.id}:${c.idem_key}` },\n    });\n  }\n",
        '',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_RECON],
    mustKill: [
      'reconcile_pending_derived_and_listed',
      'compaction_absorbs_pending_then_settle_clears',
    ],
  },
  {
    id: 'reconcile_pending_duplicates_window_entry',
    clause: 'W0-32 第 5 条:待办与窗口里同键条目只出一次(否则压缩判 audit_dup_key)',
    edits: [
      swap(
        RECON,
        '    (c) => !rec.transitions.some((e) => e.idem_key === c.idem_key),',
        '    () => true,',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_RECON],
    mustKill: ['reconcile_pending_no_duplicate'],
  },
  {
    id: 'reconcile_pending_ignores_watermark',
    clause: 'W0-32 第 5 条:待办条目与其它条目同按水位线 W 取日期 ≤ W',
    edits: [
      swap(
        RECON,
        '          if (utcDay(c.line.at) <= W) out.push({ id: rec.id, idem_key: c.idem_key, at: c.line.at });',
        '          out.push({ id: rec.id, idem_key: c.idem_key, at: c.line.at });',
      ),
    ],
    tests: [PEND_T],
    expectRed: [D_RECON],
    mustKill: ['reconcile_pending_respects_watermark'],
  },
];

const COMPACT_CHAIN: ReadonlySet<string> = new Set([
  'schema_pending_required',
  'new_record_pending_missing',
  'new_record_pending_wrong_at',
  'items_ignore_pending',
  'items_pending_at_now',
  'settle_clear_on_audit_error',
  'settle_clear_on_sealed_unknown',
  'settle_writes_null',
  'reconcile_entries_ignore_pending',
  'reconcile_derived_ignore_pending',
]);

/** `expectRed` 恒含 `mustKill`(专属用例名在前、describe 前缀在后,见头注);这里统一并入,表里只写一次 */
export const V1_AUD_MUTATIONS: readonly V1AudMutation[] = RAW.map((m) => ({
  ...m,
  expectRed: [
    ...new Set([
      ...m.mustKill,
      ...m.expectRed,
      // 真实压缩用例(`D_COMPACT`)只对「待办的创建 / 派生 / 对账源 / 清除写出」这条链上的变异放行连带红;步骤接线、锁、钩子、水位线等变异不放行(意外变红 = 失败)
      ...(COMPACT_CHAIN.has(m.id) ? [D_COMPACT] : []),
    ]),
  ],
}));

/**
 * 执行变异后由主代理回填。
 * 验收评审(7b1e3c5)三条修复后变异表由 32 条增为 35 条,其后自查加 `schema_key_clash_accepted` 共 36 条(+ `settle_read_failure_skipped` / `settle_clear_on_sealed_unknown` / `step_settle_read_invalid_breaker_dropped`;`settle_commit_failure_ignored`、
 * `reconcile_derived_ignore_pending`、`settle_clear_on_audit_error` 的 mustKill 增项),且既有用例改名 / 新增,旧的 32/32 结果(见 git 7b1e3c5)作废。
 * 2026-12-05 第二次验收评审:`settle_sealed_kept`(封存清除)→ 改为 `settle_clear_on_sealed_interval`(封存保留,恢复删键必杀),表仍 36 条;旧 36/36 结果作废,待 aud6-mut 实跑后整张回填。
 */
export const V1_AUD_RESULTS: readonly V1AudResult[] = [];
