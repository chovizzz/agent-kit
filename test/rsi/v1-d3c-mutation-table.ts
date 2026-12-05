/**
 * §21 V1 D3c 必杀变异(生产事实端口、`MarksStore` / `worker-marks.json`、创建审计 `first{region}` 直连、near 接入的 `deferred` 分层;W0-35)。
 * 执行方式同 W9b:验证机私有检出里 cp 备份 → 按锚点替换(每个锚点在对应文件里**恰好出现一次**)→ 跑 `tests` → 失败集合非空、全部命中 `expectRed`、
 * `mustKill` 每项至少命中一个、没有 skipped → cp 还原并逐文件 sha256 核对。**不用 git checkout / stash 还原**。
 * `expectRed` 是杀手测试名里的字面子串:先列专属用例名,再列所在测试文件的 describe 前缀(同一源文件的改动会连带变红同文件里的其它用例;`describe.each` 的标题用 `Xxx(` 这样的前缀,
 * 因为 `%s` 替换后的整串不是源码字面量)。结果由主代理执行变异后回填 `V1_D3C_RESULTS`(D3c 实装块不执行变异,故留空)。变异 id 用短的下划线词。锚点是 prettier 之后的文本。
 *
 * 不在本表的点(如实记录):①`d3c-arch.test.ts` 的 `vetoCalls` 扫描形态(属性 / 元素访问 / 成员取值别名 / 解构,别名按词法作用域解析)是**测试自身**的逻辑,守卫靠同文件里每种形态的阳性对照与遮蔽的阴性对照,不对测试文件做变异(未承诺的形态见该函数注释);
 * ②`effects-adapter.ts` 里 `veto_without_candidate_refused` 的读记录失败分支沿用 B2 变异表的 `meta_missing_swallowed`;
 * ③装配层(三处接线归 D3d)没有单测级变异,由 `d3c-arch.test.ts` 的惰性门与 `veto-near-deferred.test.ts`(未包装真装配)守住。
 */
export interface Edit {
  file: string;
  anchor: string;
  replacement: string;
}

export interface V1D3CMutation {
  id: string;
  /** 契约条款 / 该不变量 */
  clause: string;
  edits: readonly Edit[];
  /** 相对 `test/` */
  tests: readonly string[];
  expectRed: readonly string[];
  mustKill: readonly string[];
}

export interface V1D3CResult {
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

export const V1_D3C_MUTATIONS: readonly V1D3CMutation[] = [
  {
    id: 'meta_near_fp_empty_hardcode',
    clause: 'W0-35 第 1 条:含黑名单批次的 near_fp 来自 near 来源,不硬写 []',
    edits: [swap('src/rsi/personal/effects-adapter.ts', 'near_fp: near,', 'near_fp: [],')],
    tests: ['rsi/d3c/effects-adapter-near.test.ts', 'rsi/d3c/near-integration.test.ts'],
    expectRed: [
      '对照:给 ready 的来源后同一批次落地',
      'freeze_after_draft',
      '缺省 near 来源 = 一律 deferred,绝不回落 []',
      '只有含 blacklist_veto 的批次才问 near',
      'near 的错误面:除丢锁外一律 deferred',
      'veto_without_candidate_refused',
      '终态批次(terminal:)——能力未就绪延后,就绪后同键落地',
      '第二遍(E1):rolling_back ∧ vetoed 的候选',
      // near 硬写 [] 使交付给账端的副本与来源给的不同,读取保护用例正当连带红
      '来源返回对象的读取也在保护范围内',
    ],
    mustKill: ['对照:给 ready 的来源后同一批次落地', 'freeze_after_draft'],
  },
  {
    id: 'default_near_source_ready_empty',
    clause: '缺省 near 来源 = deferred(fail-closed),不回落 []',
    edits: [
      swap(
        'src/rsi/personal/effects-adapter.ts',
        'const nearSource = d.near ?? DEFERRING_NEAR_SOURCE;',
        "const nearSource = d.near ?? { forVeto: async () => ({ kind: 'ready' as const, near: [] }) };",
      ),
    ],
    tests: ['rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: [
      'legacy_adapter_default_near_source_defers_never_empty',
      '缺省 near 来源 = 一律 deferred,绝不回落 []',
      '只有含 blacklist_veto 的批次才问 near',
      'near 的错误面:除丢锁外一律 deferred',
      'veto_without_candidate_refused',
    ],
    mustKill: ['legacy_adapter_default_near_source_defers_never_empty'],
  },
  {
    id: 'deferred_still_written',
    clause: 'near deferred = 整批不写账',
    edits: [
      swap(
        'src/rsi/personal/effects-adapter.ts',
        "if (v.kind === 'deferred') {",
        "if (v.kind === 'deferred' && false) {",
      ),
    ],
    tests: ['rsi/d3c/effects-adapter-near.test.ts', 'rsi/d3c/near-integration.test.ts'],
    expectRed: [
      '来源返回对象的读取也在保护范围内',
      'legacy_adapter_default_near_source_defers_never_empty',
      'algo_unfrozen:revoke 之外的账效果整批延后',
      '缺省 near 来源 = 一律 deferred,绝不回落 []',
      '只有含 blacklist_veto 的批次才问 near',
      'near 的错误面:除丢锁外一律 deferred',
      'veto_without_candidate_refused',
      '终态批次(terminal:)——能力未就绪延后,就绪后同键落地',
      '第二遍(E1):rolling_back ∧ vetoed 的候选',
      'near_poisoned_rejection_defers_zero_writes',
    ],
    mustKill: [
      'legacy_adapter_default_near_source_defers_never_empty',
      'algo_unfrozen:revoke 之外的账效果整批延后',
    ],
  },
  {
    id: 'non_blacklist_batch_gated',
    clause: '只有含 blacklist_veto 的批次才问 near',
    edits: [
      swap(
        'src/rsi/personal/effects-adapter.ts',
        "if (effects.some((e) => e.type === 'blacklist_veto')) {",
        'if (true) {',
      ),
    ],
    tests: ['rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: [
      '只有墓碑 / 冷却的批次:缺省来源也不 deferred',
      '缺省 near 来源 = 一律 deferred,绝不回落 []',
      '只有含 blacklist_veto 的批次才问 near',
      'near 的错误面:除丢锁外一律 deferred',
      'veto_without_candidate_refused',
    ],
    mustKill: ['只有墓碑 / 冷却的批次:缺省来源也不 deferred'],
  },
  {
    id: 'near_throw_propagates',
    clause: 'near 抛错 = deferred,不连带阻塞凭据写',
    edits: [
      swap(
        'src/rsi/personal/effects-adapter.ts',
        "return { kind: 'deferred', why: 'source_threw' };",
        "throw new Error('near');",
      ),
    ],
    tests: ['rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: [
      '来源返回对象的读取也在保护范围内',
      'near_throws_defers_not_rejects',
      '缺省 near 来源 = 一律 deferred,绝不回落 []',
      '只有含 blacklist_veto 的批次才问 near',
      'near 的错误面:除丢锁外一律 deferred',
      'veto_without_candidate_refused',
      'near_poisoned_rejection_defers_zero_writes',
    ],
    mustKill: ['near_throws_defers_not_rejects'],
  },
  {
    id: 'adapter_lock_loss_swallowed',
    clause: '丢锁原样抛',
    edits: [
      swap(
        'src/rsi/personal/effects-adapter.ts',
        'if (isLockLoss(e)) throw e;',
        'if (false) throw e;',
      ),
    ],
    tests: ['rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: [
      '来源返回对象的读取也在保护范围内',
      '丢锁原样抛',
      '缺省 near 来源 = 一律 deferred,绝不回落 []',
      '只有含 blacklist_veto 的批次才问 near',
      'near 的错误面:除丢锁外一律 deferred',
      'veto_without_candidate_refused',
      'real_lock_errors_rethrown',
    ],
    mustKill: ['丢锁原样抛'],
  },
  {
    id: 'verdict_unvalidated',
    clause: '来源返回值跨边界运行时校验',
    edits: [
      swap(
        'src/rsi/personal/effects-adapter.ts',
        "if (near !== null) return { kind: 'ready', near };",
        "return { kind: 'ready', near: near ?? [] };",
      ),
    ],
    tests: ['rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: [
      '来源返回畸形',
      '缺省 near 来源 = 一律 deferred,绝不回落 []',
      '只有含 blacklist_veto 的批次才问 near',
      'near 的错误面:除丢锁外一律 deferred',
      'veto_without_candidate_refused',
    ],
    mustKill: ['来源返回畸形'],
  },
  {
    id: 'deferred_recorded_as_pending',
    clause: 'deferred 的层记录不是待对账(命令退出码不升到 3)',
    edits: [
      swap(
        'src/rsi/personal/effects-adapter.ts',
        "ledger: 'not_applicable',",
        "ledger: 'not_committed',",
      ),
    ],
    tests: ['rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: [
      'deferred 的层记录不是「待对账」',
      '缺省 near 来源 = 一律 deferred,绝不回落 []',
      '只有含 blacklist_veto 的批次才问 near',
      'near 的错误面:除丢锁外一律 deferred',
      'veto_without_candidate_refused',
    ],
    mustKill: ['deferred 的层记录不是「待对账」'],
  },
  {
    id: 'near_source_ignores_capability',
    clause: '能力非 ready → deferred',
    edits: [
      swap(
        'src/rsi/personal/fp/near-source.ts',
        'if (denial !== null) return defer(CAP_WHY[denial.state]);',
        'if (false) return defer(CAP_WHY[denial.state]);',
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts', 'rsi/d3c/near-integration.test.ts'],
    expectRed: [
      '的延后原因',
      'algo_unfrozen:revoke 之外的账效果整批延后',
      'NearFpSource 专属用例',
      '真件(makeNearFpSource + 真能力判定)',
      '假件(手写契约)',
      '终态批次(terminal:)——能力未就绪延后,就绪后同键落地',
      '第二遍(E1):rolling_back ∧ vetoed 的候选',
    ],
    mustKill: ['的延后原因', 'algo_unfrozen:revoke 之外的账效果整批延后'],
  },
  {
    id: 'near_source_head_content_unchecked',
    clause: 'HEAD 原子文件正文必须与记录 content_sha256 一致',
    edits: [
      swap(
        'src/rsi/personal/fp/near-source.ts',
        "if (head.sha256 !== rec.content_sha256) return defer('head_content_mismatch');",
        'void 0;',
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts'],
    expectRed: [
      '的延后原因',
      'NearFpSource 专属用例',
      '真件(makeNearFpSource + 真能力判定)',
      '假件(手写契约)',
    ],
    mustKill: ['的延后原因'],
  },
  {
    id: 'near_source_producer_unvalidated',
    clause: 'producer 输出越界 → deferred',
    edits: [
      swap(
        'src/rsi/personal/fp/near-source.ts',
        "return near === null ? defer('producer_invalid') : { kind: 'ready', near };",
        "return { kind: 'ready', near: near ?? [] };",
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts'],
    expectRed: [
      '的延后原因',
      'NearFpSource 专属用例',
      '真件(makeNearFpSource + 真能力判定)',
      '假件(手写契约)',
    ],
    mustKill: ['的延后原因'],
  },
  {
    id: 'near_source_head_failure_ready_empty',
    clause: 'near_fp_unreadable_defers_not_empty:读 HEAD 失败不得 ready{[]}',
    edits: [
      swap(
        'src/rsi/personal/fp/near-source.ts',
        "return defer('head_unreadable');",
        "return { kind: 'ready', near: [] };",
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts'],
    expectRed: [
      '的延后原因',
      'NearFpSource 专属用例',
      '真件(makeNearFpSource + 真能力判定)',
      '假件(手写契约)',
      'near_source_poisoned_rejection_defers',
    ],
    mustKill: ['的延后原因'],
  },
  {
    id: 'near_source_head_null_ready_empty',
    clause: 'HEAD 原子文件不存在 → deferred,不 ready{[]}',
    edits: [
      swap(
        'src/rsi/personal/fp/near-source.ts',
        "if (text === null) return defer('head_absent');",
        "if (text === null) return { kind: 'ready', near: [] };",
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts'],
    expectRed: [
      '的延后原因',
      'NearFpSource 专属用例',
      '真件(makeNearFpSource + 真能力判定)',
      '假件(手写契约)',
    ],
    mustKill: ['的延后原因'],
  },
  {
    id: 'near_source_head_lock_swallowed',
    clause: '丢锁原样抛(读 HEAD)',
    edits: [
      swap(
        'src/rsi/personal/fp/near-source.ts',
        "if (isLockLoss(e)) throw e;\n        return defer('head_unreadable');",
        "return defer('head_unreadable');",
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts'],
    expectRed: [
      '真件(makeNearFpSource + 真能力判定)',
      'NearFpSource 专属用例',
      '假件(手写契约)',
      'near_source_lock_loss_rethrown',
    ],
    mustKill: ['真件(makeNearFpSource + 真能力判定)'],
  },
  {
    id: 'near_source_producer_lock_swallowed',
    clause: '丢锁原样抛(producer)',
    edits: [
      swap(
        'src/rsi/personal/fp/near-source.ts',
        "if (isLockLoss(e)) throw e;\n        return defer('producer_failed');",
        "return defer('producer_failed');",
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts'],
    expectRed: [
      '真件(makeNearFpSource + 真能力判定)',
      'NearFpSource 专属用例',
      '假件(手写契约)',
      'near_source_lock_loss_rethrown',
    ],
    mustKill: ['真件(makeNearFpSource + 真能力判定)'],
  },
  {
    id: 'near_valid_len_unchecked',
    clause: 'near_fp ≤ 64 项',
    edits: [
      swap(
        'src/rsi/personal/near-port.ts',
        'if (!Array.isArray(near) || near.length > 64) return false;',
        'if (!Array.isArray(near)) return false;',
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts', 'rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: [
      'isValidNearFp:',
      'NearFpSource 专属用例',
      '真件(makeNearFpSource + 真能力判定)',
      '假件(手写契约)',
      '缺省 near 来源 = 一律 deferred,绝不回落 []',
      '只有含 blacklist_veto 的批次才问 near',
      'near 的错误面:除丢锁外一律 deferred',
      'veto_without_candidate_refused',
    ],
    // 适配器路径走 copyNearFp(自带 >64 拒绝),isValidNearFp 的长度检查在该路径上是冗余防线,故只由直测杀
    mustKill: ['isValidNearFp:'],
  },
  {
    id: 'near_valid_order_unchecked',
    clause: 'near_fp 升序去重',
    edits: [
      swap(
        'src/rsi/personal/near-port.ts',
        'if (i > 0 && (near[i - 1] as string) >= n) return false;',
        'void 0;',
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts'],
    expectRed: [
      'isValidNearFp:',
      'NearFpSource 专属用例',
      '真件(makeNearFpSource + 真能力判定)',
      '假件(手写契约)',
    ],
    mustKill: ['isValidNearFp:'],
  },
  {
    id: 'deferring_source_ready',
    clause: '缺省来源恒 deferred',
    edits: [
      swap(
        'src/rsi/personal/near-port.ts',
        "forVeto: (): Promise<NearVerdict> => Promise.resolve({ kind: 'deferred', why: 'source_unwired' }),",
        "forVeto: (): Promise<NearVerdict> => Promise.resolve({ kind: 'ready', near: [] }),",
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts', 'rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: [
      'DEFERRING_NEAR_SOURCE 恒 deferred',
      'legacy_adapter_default_near_source_defers_never_empty',
      'NearFpSource 专属用例',
      '真件(makeNearFpSource + 真能力判定)',
      '假件(手写契约)',
      '缺省 near 来源 = 一律 deferred,绝不回落 []',
      '只有含 blacklist_veto 的批次才问 near',
      'near 的错误面:除丢锁外一律 deferred',
      'veto_without_candidate_refused',
    ],
    mustKill: [
      'DEFERRING_NEAR_SOURCE 恒 deferred',
      'legacy_adapter_default_near_source_defers_never_empty',
    ],
  },
  {
    id: 'personal_lock_loss_ignored',
    clause: '个人锁丢失按 code 识别',
    edits: [
      swap(
        'src/rsi/personal/near-port.ts',
        'return (e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE;',
        'return false;',
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts', 'rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: [
      '丢锁原样抛',
      '真件(makeNearFpSource + 真能力判定)',
      'NearFpSource 专属用例',
      '假件(手写契约)',
      '缺省 near 来源 = 一律 deferred,绝不回落 []',
      '只有含 blacklist_veto 的批次才问 near',
      'near 的错误面:除丢锁外一律 deferred',
      'veto_without_candidate_refused',
      'isLockLoss_keeps_real_lock_errors',
      'near_source_lock_loss_rethrown',
      'real_lock_errors_rethrown',
    ],
    mustKill: ['丢锁原样抛', '真件(makeNearFpSource + 真能力判定)'],
  },
  {
    id: 'marks_schema_invalid_as_null',
    clause: '损坏文件 fail-closed',
    edits: [
      swap(
        'src/rsi/store/marks-store.ts',
        "if (!p.success) throw new StoreError('state_invalid', 'marks_schema');",
        'if (!p.success) return null;',
      ),
    ],
    tests: ['rsi/d3c/marks-store.test.ts'],
    expectRed: ['损坏文件 fail-closed:', 'MarksStore(', '真文件系统:权限'],
    mustKill: ['损坏文件 fail-closed:'],
  },
  {
    id: 'marks_json_invalid_as_null',
    clause: '非 JSON fail-closed',
    edits: [
      swap(
        'src/rsi/store/marks-store.ts',
        "throw new StoreError('state_invalid', 'marks_json');",
        'return null;',
      ),
    ],
    tests: ['rsi/d3c/marks-store.test.ts'],
    expectRed: ['损坏文件 fail-closed:', 'MarksStore(', '真文件系统:权限'],
    mustKill: ['损坏文件 fail-closed:'],
  },
  {
    id: 'marks_unsafe_as_null',
    clause: '不安全 / 超限 fail-closed',
    edits: [
      swap(
        'src/rsi/store/marks-store.ts',
        "if (r.kind === 'unsafe') throw new StoreError('state_invalid', `marks_unsafe:${r.why}`);",
        "if (r.kind === 'unsafe') return null;",
      ),
    ],
    tests: ['rsi/d3c/marks-store.test.ts'],
    expectRed: ['损坏文件 fail-closed:', 'MarksStore(', '真文件系统:权限'],
    mustKill: ['损坏文件 fail-closed:'],
  },
  {
    id: 'marks_write_unvalidated',
    clause: '写前 schema 校验',
    edits: [
      swap(
        'src/rsi/store/marks-store.ts',
        "if (!p.success) throw new StoreError('state_invalid', 'marks_input');",
        'void 0;',
      ),
    ],
    tests: ['rsi/d3c/marks-store.test.ts'],
    expectRed: ['写前 schema 校验:', 'MarksStore(', '真文件系统:权限'],
    mustKill: ['写前 schema 校验:'],
  },
  {
    id: 'marks_write_lock_unchecked',
    clause: '写前复核锁',
    edits: [
      swap(
        'src/rsi/store/marks-store.ts',
        'for (const h of d.held) await h.assertHeld();',
        'void d.held;',
      ),
    ],
    tests: ['rsi/d3c/marks-store.test.ts'],
    expectRed: ['写前复核两把锁', 'MarksStore(', '真文件系统:权限'],
    mustKill: ['写前复核两把锁'],
  },
  {
    id: 'marks_commit_lock_unchecked',
    clause: '提交前复核锁',
    edits: [
      swap(
        'src/rsi/store/marks-store.ts',
        'await d.fs.writeTmp(RSI_WORKER_MARKS_FILE, text);\n        await assertAll();',
        'await d.fs.writeTmp(RSI_WORKER_MARKS_FILE, text);',
      ),
    ],
    tests: ['rsi/d3c/marks-store.test.ts'],
    expectRed: ['提交前(临时文件已写)丢锁', 'MarksStore(', '真文件系统:权限'],
    mustKill: ['提交前(临时文件已写)丢锁'],
  },
  {
    id: 'marks_empty_held_allowed',
    clause: 'held 为空 = 装配错误',
    edits: [
      swap(
        'src/rsi/store/marks-store.ts',
        "if (d.held.length === 0) throw new StoreError('lock_cap_mismatch', 'marks_no_locks');",
        'void 0;',
      ),
    ],
    tests: ['rsi/d3c/marks-store.test.ts'],
    expectRed: ['held 为空 = 装配错误', 'MarksStore(', '真文件系统:权限'],
    mustKill: ['held 为空 = 装配错误'],
  },
  {
    id: 'marks_tmp_not_cleaned',
    clause: '失败清临时文件',
    edits: [
      swap(
        'src/rsi/store/marks-store.ts',
        'await d.fs.removeTmp(RSI_WORKER_MARKS_FILE).catch(() => undefined);',
        'void 0;',
      ),
    ],
    tests: ['rsi/d3c/marks-store.test.ts'],
    expectRed: [
      'rename 失败:store_io',
      '提交前(临时文件已写)丢锁',
      'MarksStore(',
      '真文件系统:权限',
    ],
    mustKill: ['rename 失败:store_io', '提交前(临时文件已写)丢锁'],
  },
  {
    id: 'ledger_read_failure_as_empty',
    clause: '读失败不返回空账冒充成功',
    edits: [
      swap(
        'src/rsi/store/effects-ledger-reader.ts',
        'read: (): Promise<RsiEffectsLedger> => backend.readLedger(),',
        'read: (): Promise<RsiEffectsLedger> => backend.readLedger().catch(() => ({ schema_version: 1, gen: 0, blacklist: [], tombstones: [], cooldowns: [], applied: [] }) as RsiEffectsLedger),',
      ),
    ],
    tests: ['rsi/d3c/ledger-reader.test.ts'],
    expectRed: ['损坏的账:', 'EffectsLedgerReader('],
    mustKill: ['损坏的账:'],
  },
  {
    id: 'audit_first_always',
    clause: 'at 与 stamp 逐字相等才走 first',
    edits: [
      swap(
        'src/rsi/store/creation-audit-sink.ts',
        'if (st !== null && lines.every((l) => l.at === st.at)) {',
        'if (st !== null) {',
      ),
    ],
    tests: ['rsi/d3c/creation-audit-sink.test.ts'],
    expectRed: [
      '区域已打开但行的 at ≠ stamp',
      '创建审计直连(',
      'mixed_batch_not_all_stamped_uses_replay',
    ],
    mustKill: ['区域已打开但行的 at ≠ stamp'],
  },
  {
    id: 'audit_replay_always',
    clause: '区域内且 at = stamp → first{region}',
    edits: [
      swap(
        'src/rsi/store/creation-audit-sink.ts',
        'if (st !== null && lines.every((l) => l.at === st.at)) {',
        'if (false && st !== null && lines.every((l) => l.at === st.at)) {',
      ),
    ],
    tests: ['rsi/d3c/creation-audit-sink.test.ts'],
    expectRed: ['first{region}:区域已 stamp', '创建审计直连('],
    mustKill: ['first{region}:区域已 stamp'],
  },
  {
    id: 'audit_key_from_line',
    clause: '键以 item.idem_key 为准',
    edits: [
      swap(
        'src/rsi/store/creation-audit-sink.ts',
        'return { ...it.line, idem_key: it.idem_key };',
        'return it.line;',
      ),
    ],
    tests: ['rsi/d3c/creation-audit-sink.test.ts'],
    expectRed: ['creation_audit_replay_uses_record_at', '创建审计直连('],
    mustKill: ['creation_audit_replay_uses_record_at'],
  },
  {
    id: 'audit_missing_key_ignored',
    clause: '缺键 → audit_key_missing',
    edits: [
      swap(
        'src/rsi/store/creation-audit-sink.ts',
        "if (it.idem_key === undefined) throw new StoreError('audit_key_missing', 'creation_audit');",
        'void 0;',
      ),
    ],
    tests: ['rsi/d3c/creation-audit-sink.test.ts'],
    expectRed: ['缺 idem_key → audit_key_missing', '创建审计直连('],
    mustKill: ['缺 idem_key → audit_key_missing'],
  },
  {
    id: 'audit_key_conflict_ignored',
    clause: '行键与 item 键不一致 → audit_key_conflict',
    edits: [
      swap(
        'src/rsi/store/creation-audit-sink.ts',
        "throw new StoreError('audit_key_conflict', 'line_vs_effect');",
        'void 0;',
      ),
    ],
    tests: ['rsi/d3c/creation-audit-sink.test.ts'],
    expectRed: ['缺 idem_key → audit_key_missing', '创建审计直连('],
    mustKill: ['缺 idem_key → audit_key_missing'],
  },
  {
    id: 'audit_append_nokey_allowed',
    clause: 'append(无键)恒抛',
    edits: [
      swap(
        'src/rsi/store/creation-audit-sink.ts',
        "throw new StoreError('audit_key_missing', 'append_without_key');",
        'return;',
      ),
    ],
    tests: ['rsi/d3c/creation-audit-sink.test.ts'],
    expectRed: ['空批 = 不写;append(无键)恒抛', '创建审计直连('],
    mustKill: ['空批 = 不写;append(无键)恒抛'],
  },
  {
    id: 'region_closed_still_current',
    clause: '关闭后 current() = null',
    edits: [
      swap(
        'src/rsi/store/creation-audit-sink.ts',
        "return last !== null && last.state !== 'closed' ? last : null;",
        'return last;',
      ),
    ],
    tests: ['rsi/d3c/creation-audit-sink.test.ts'],
    expectRed: ['追踪器:从未打开 = null', 'first{region}:区域已 stamp', '创建审计直连('],
    mustKill: ['追踪器:从未打开 = null', 'first{region}:区域已 stamp'],
  },
  {
    id: 'facts_near_always_ready',
    clause: '近似匹配只在能力 ready 时给',
    edits: [
      swap(
        'src/rsi/personal/facts/production-facts.ts',
        "ready = (await d.near.capability.snapshot()).state === 'ready';",
        'ready = true;',
      ),
    ],
    tests: ['rsi/d3c/facts-readers.test.ts'],
    expectRed: [
      '能力 ready:近似项命中',
      'HeadAtomReader(经受限只读 git 端口)',
      'TaintInputsReader(窄化 TaintFactsPort)',
      '生产组合工厂:近似匹配按能力快照',
      'hold_facts_legacy_budget_unavailable_logged_not_denying',
      '生产组合工厂(makeProductionFactsProvider over 内存读端口)',
    ],
    mustKill: ['能力 ready:近似项命中'],
  },
  {
    id: 'facts_snapshot_lock_swallowed',
    clause: '能力快照的锁错误原样传播',
    edits: [
      swap(
        'src/rsi/personal/facts/production-facts.ts',
        'if (e instanceof RsiLockError) throw e;',
        'if (false) throw e;',
      ),
    ],
    tests: ['rsi/d3c/facts-readers.test.ts'],
    expectRed: [
      '能力快照抛 RsiLockError 原样传播',
      'HeadAtomReader(经受限只读 git 端口)',
      'TaintInputsReader(窄化 TaintFactsPort)',
      '生产组合工厂:近似匹配按能力快照',
      'hold_facts_legacy_budget_unavailable_logged_not_denying',
      '生产组合工厂(makeProductionFactsProvider over 内存读端口)',
    ],
    mustKill: ['能力快照抛 RsiLockError 原样传播'],
  },
  {
    id: 'facts_threshold_unchecked',
    clause: '阈值构造时校验',
    edits: [
      swap(
        'src/rsi/personal/facts/production-facts.ts',
        'if (d.near !== undefined) assertNearThreshold(d.near.threshold ?? NEAR_ALGO.threshold);',
        'void 0;',
      ),
    ],
    tests: ['rsi/d3c/facts-readers.test.ts'],
    expectRed: [
      '阈值不合法',
      'HeadAtomReader(经受限只读 git 端口)',
      'TaintInputsReader(窄化 TaintFactsPort)',
      '生产组合工厂:近似匹配按能力快照',
      'hold_facts_legacy_budget_unavailable_logged_not_denying',
      '生产组合工厂(makeProductionFactsProvider over 内存读端口)',
    ],
    mustKill: ['阈值不合法'],
  },
  {
    id: 'facts_hold_log_failure_propagates',
    clause: '日志失败不影响判定',
    edits: [
      swap(
        'src/rsi/personal/facts/production-facts.ts',
        '// 日志失败不影响判定',
        "throw new Error('log failed');",
      ),
    ],
    tests: ['rsi/d3c/facts-readers.test.ts'],
    expectRed: [
      '恒两码 unavailable;每次调用记一笔 triggers_partial',
      'HeadAtomReader(经受限只读 git 端口)',
      'TaintInputsReader(窄化 TaintFactsPort)',
      '生产组合工厂:近似匹配按能力快照',
      'hold_facts_legacy_budget_unavailable_logged_not_denying',
      '生产组合工厂(makeProductionFactsProvider over 内存读端口)',
    ],
    mustKill: ['恒两码 unavailable;每次调用记一笔 triggers_partial'],
  },
  {
    id: 'facts_hold_not_logged',
    clause: 'holdFacts 记 triggers_partial',
    edits: [
      swap(
        'src/rsi/personal/facts/production-facts.ts',
        "d.onTriggersPartial?.(['budget_high_legacy', 'cost_high_legacy']);",
        'void 0;',
      ),
    ],
    tests: ['rsi/d3c/facts-readers.test.ts'],
    expectRed: [
      '恒两码 unavailable;每次调用记一笔 triggers_partial',
      'HeadAtomReader(经受限只读 git 端口)',
      'TaintInputsReader(窄化 TaintFactsPort)',
      '生产组合工厂:近似匹配按能力快照',
      'hold_facts_legacy_budget_unavailable_logged_not_denying',
      '生产组合工厂(makeProductionFactsProvider over 内存读端口)',
    ],
    mustKill: ['恒两码 unavailable;每次调用记一笔 triggers_partial'],
  },
  {
    id: 'taint_run_missing_as_clean',
    clause: '来源 run 目录缺失 / 读不出不当 clean',
    edits: [
      swap(
        'src/rsi/personal/facts/taint-inputs-reader.ts',
        "if (s === 'clean') return false;",
        "if (s !== 'tainted') return false;",
      ),
    ],
    tests: ['rsi/d3c/facts-readers.test.ts'],
    expectRed: [
      'runTainted:tainted → true',
      'HeadAtomReader(经受限只读 git 端口)',
      'TaintInputsReader(窄化 TaintFactsPort)',
      '生产组合工厂:近似匹配按能力快照',
      'hold_facts_legacy_budget_unavailable_logged_not_denying',
      '生产组合工厂(makeProductionFactsProvider over 内存读端口)',
    ],
    mustKill: ['runTainted:tainted → true'],
  },
  {
    id: 'taint_journal_unknown_as_absent',
    clause: 'journal 状态不明 ≠ 不在场',
    edits: [
      swap(
        'src/rsi/personal/facts/taint-inputs-reader.ts',
        "if (j.kind === 'absent') return false;",
        "if (j.kind !== 'ok') return false;",
      ),
    ],
    tests: ['rsi/d3c/facts-readers.test.ts'],
    expectRed: [
      'purgeJournalPresent:ok',
      'HeadAtomReader(经受限只读 git 端口)',
      'TaintInputsReader(窄化 TaintFactsPort)',
      '生产组合工厂:近似匹配按能力快照',
      'hold_facts_legacy_budget_unavailable_logged_not_denying',
      '生产组合工厂(makeProductionFactsProvider over 内存读端口)',
    ],
    mustKill: ['purgeJournalPresent:ok'],
  },
  {
    id: 'head_json_unreadable_as_null',
    clause: 'head.json 读失败 = 抛,不当 null',
    edits: [
      swap(
        'src/rsi/personal/facts/head-atom-reader.ts',
        "if (h.kind === 'unreadable') return unreadable('head_json_unreadable');",
        "if (h.kind === 'unreadable') return null;",
      ),
    ],
    tests: ['rsi/d3c/facts-readers.test.ts'],
    expectRed: [
      '抛 HeadAtomReadError',
      'HeadAtomReader(经受限只读 git 端口)',
      'TaintInputsReader(窄化 TaintFactsPort)',
      '生产组合工厂:近似匹配按能力快照',
      'hold_facts_legacy_budget_unavailable_logged_not_denying',
      '生产组合工厂(makeProductionFactsProvider over 内存读端口)',
    ],
    mustKill: ['抛 HeadAtomReadError'],
  },
  {
    id: 'head_tree_unreadable_as_null',
    clause: '树读失败 = 抛',
    edits: [
      swap(
        'src/rsi/personal/facts/head-atom-reader.ts',
        "if (tree.kind === 'unreadable') return unreadable(tree.why);",
        "if (tree.kind === 'unreadable') return null;",
      ),
    ],
    tests: ['rsi/d3c/facts-readers.test.ts'],
    expectRed: [
      '抛 HeadAtomReadError',
      'HeadAtomReader(经受限只读 git 端口)',
      'TaintInputsReader(窄化 TaintFactsPort)',
      '生产组合工厂:近似匹配按能力快照',
      'hold_facts_legacy_budget_unavailable_logged_not_denying',
      '生产组合工厂(makeProductionFactsProvider over 内存读端口)',
    ],
    mustKill: ['抛 HeadAtomReadError'],
  },
  {
    id: 'head_blob_unreadable_as_empty',
    clause: 'blob 读失败 = 抛,不当空文本',
    edits: [
      swap(
        'src/rsi/personal/facts/head-atom-reader.ts',
        "if (b.kind === 'unreadable') return unreadable(b.why);",
        "return '';",
      ),
    ],
    tests: ['rsi/d3c/facts-readers.test.ts'],
    expectRed: [
      '抛 HeadAtomReadError',
      'HeadAtomReader(经受限只读 git 端口)',
      'TaintInputsReader(窄化 TaintFactsPort)',
      '生产组合工厂:近似匹配按能力快照',
      'hold_facts_legacy_budget_unavailable_logged_not_denying',
      '生产组合工厂(makeProductionFactsProvider over 内存读端口)',
    ],
    mustKill: ['抛 HeadAtomReadError'],
  },
  {
    id: 'head_symlink_read',
    clause: '符号链接 / 子模块条目 → null,不读 blob',
    edits: [
      swap(
        'src/rsi/personal/facts/head-atom-reader.ts',
        "if (e.mode !== '100644' && e.mode !== '100755') return null;",
        'void 0;',
      ),
    ],
    tests: ['rsi/d3c/facts-readers.test.ts'],
    expectRed: [
      '树里没有该路径 → null;条目是符号链接 / 子模块 → null',
      'HeadAtomReader(经受限只读 git 端口)',
      'TaintInputsReader(窄化 TaintFactsPort)',
      '生产组合工厂:近似匹配按能力快照',
      'hold_facts_legacy_budget_unavailable_logged_not_denying',
      '生产组合工厂(makeProductionFactsProvider over 内存读端口)',
    ],
    mustKill: ['树里没有该路径 → null;条目是符号链接 / 子模块 → null'],
  },
  {
    id: 'verdict_why_unchecked',
    clause: 'deferred 的 why 必须在白名单内(跨边界运行时校验)',
    edits: [
      swap(
        'src/rsi/personal/effects-adapter.ts',
        '(NEAR_DEFER_WHYS as readonly unknown[]).includes(why)',
        "typeof why === 'string'",
      ),
    ],
    tests: ['rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: ['来源返回畸形'],
    mustKill: ['来源返回畸形'],
  },
  {
    id: 'verdict_read_outside_guard',
    clause: '来源返回对象的读取在 try 内:访问器抛错 = deferred',
    edits: [
      swap(
        'src/rsi/personal/effects-adapter.ts',
        "return { kind: 'deferred', why: 'source_threw' };\n    }\n    return",
        'throw e;\n    }\n    return',
      ),
    ],
    tests: ['rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: [
      'near_throws_defers_not_rejects',
      '来源返回对象的读取也在保护范围内',
      'near_poisoned_rejection_defers_zero_writes',
    ],
    mustKill: ['来源返回对象的读取也在保护范围内'],
  },
  {
    id: 'near_value_reread_after_check',
    clause:
      '验收评审中 1:校验的就是交付的那份副本(near 只读一次、按索引拷贝;交替 getter / 自定义迭代器骗不过)',
    edits: [
      swap(
        'src/rsi/personal/effects-adapter.ts',
        'const near = copyNearFp(o.near);',
        'const near = copyNearFp(o.near) === null ? null : [...(o.near as string[])];',
      ),
    ],
    tests: ['rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: ['near_read_once_delivered_is_validated', '来源返回对象的读取也在保护范围内'],
    mustKill: ['near_read_once_delivered_is_validated'],
  },
  {
    id: 'verdict_why_reread',
    clause: '验收评审中 1:deferred 的 why 只读一次,校验的就是落层记录的那个值',
    edits: [
      swap(
        'src/rsi/personal/effects-adapter.ts',
        "return { kind: 'deferred', why: why as NearDeferWhy };",
        "return { kind: 'deferred', why: o.why as NearDeferWhy };",
      ),
    ],
    tests: ['rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: ['near_read_once_delivered_is_validated', '来源返回对象的读取也在保护范围内'],
    mustKill: ['near_read_once_delivered_is_validated'],
  },
  {
    id: 'near_source_copy_outside_try',
    clause:
      '验收评审中 1:工厂对 producer 输出的校验与复制在 try 内(读元素抛普通错误 = deferred,不让端口契约被工厂自己破坏)',
    edits: [
      swap(
        'src/rsi/personal/fp/near-source.ts',
        `      try {
        const near = copyNearFp(raw);
        return near === null ? defer('producer_invalid') : { kind: 'ready', near };
      } catch (e) {
        if (isLockLoss(e)) throw e;
        return defer('producer_invalid');
      }`,
        `      const near = copyNearFp(raw);
      return near === null ? defer('producer_invalid') : { kind: 'ready', near };`,
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts'],
    expectRed: [
      'producer 输出的读取 / 复制也在保护范围内',
      '读元素抛普通错误 → deferred(producer_invalid)',
      'NearFpSource 专属用例',
      'near_source_poisoned_rejection_defers',
    ],
    mustKill: ['读元素抛普通错误 → deferred(producer_invalid)'],
  },
  {
    id: 'near_source_copy_swallows_lock_loss',
    clause: '验收评审中 1:输出复制阶段的丢锁原样抛,不吞成 deferred',
    edits: [
      swap(
        'src/rsi/personal/fp/near-source.ts',
        `      } catch (e) {
        if (isLockLoss(e)) throw e;
        return defer('producer_invalid');
      }`,
        `      } catch {
        return defer('producer_invalid');
      }`,
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts'],
    expectRed: [
      'producer 输出的读取 / 复制也在保护范围内',
      'NearFpSource 专属用例',
      '读元素抛丢锁 → 原样抛',
    ],
    mustKill: ['读元素抛丢锁 → 原样抛'],
  },
  {
    id: 'copy_near_length_reread',
    clause: '验收评审中 1:copyNearFp 的 length 只读一次',
    edits: [
      swap(
        'src/rsi/personal/near-port.ts',
        'for (let i = 0; i < len; i++) out.push(raw[i]);',
        'for (let i = 0; i < raw.length; i++) out.push(raw[i]);',
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts'],
    expectRed: ['copyNearFp:length 只读一次', 'producer 输出的读取 / 复制也在保护范围内'],
    mustKill: ['copyNearFp:length 只读一次'],
  },
  {
    id: 'copy_near_length_unbounded',
    clause: '验收评审中 1:超界(> 64)长度即拒,不按对方给的长度循环读元素',
    edits: [swap('src/rsi/personal/near-port.ts', 'len < 0 || len > 64', 'len < 0')],
    tests: ['rsi/d3c/near-source.test.ts'],
    expectRed: ['copyNearFp:length 只读一次', 'producer 输出的读取 / 复制也在保护范围内'],
    mustKill: ['copyNearFp:length 只读一次'],
  },
  {
    id: 'copy_near_delivers_spread',
    clause: '验收评审中 1:交付的是按索引读到并已校验的副本,不是对原对象的展开(自定义迭代器无效)',
    edits: [
      swap(
        'src/rsi/personal/near-port.ts',
        'return isValidNearFp(out) ? [...out] : null;',
        'return isValidNearFp(out) ? [...(raw as string[])] : null;',
      ),
    ],
    tests: ['rsi/d3c/near-source.test.ts', 'rsi/d3c/effects-adapter-near.test.ts'],
    expectRed: [
      '自定义数组迭代器无效',
      'producer 输出的读取 / 复制也在保护范围内',
      'near_read_once_delivered_is_validated',
      '来源返回对象的读取也在保护范围内',
    ],
    mustKill: ['自定义数组迭代器无效', 'near_read_once_delivered_is_validated'],
  },
  {
    id: 'creation_audit_stamp_error_swallowed',
    clause: '验收评审中 2:已 stamp / source_committed 区域的取戳失败原样传播,不降级为 replay',
    edits: [
      swap(
        'src/rsi/store/creation-audit-sink.ts',
        'return { region, at: region.stampFirst(noClock) };',
        `try {
      return { region, at: region.stampFirst(noClock) };
    } catch {
      return null;
    }`,
      ),
    ],
    tests: ['rsi/d3c/creation-audit-sink.test.ts'],
    expectRed: ['creation_audit_stamp_error_propagates_', '已 stamp 区域的取戳失败原样传播'],
    mustKill: ['creation_audit_stamp_error_propagates_'],
  },
  {
    id: 'creation_audit_state_check_dropped',
    clause:
      '验收评审中 2:未 stamp 的区域不调 stampFirst(走 replay);状态检查是承重的(取戳错误不再被吞)',
    edits: [
      swap(
        'src/rsi/store/creation-audit-sink.ts',
        "if (region.state !== 'stamped' && region.state !== 'source_committed') return null;",
        'void 0;',
      ),
    ],
    tests: ['rsi/d3c/creation-audit-sink.test.ts'],
    expectRed: [
      '对照:区域状态为 open(未 stamp)仍走 replay,不调 stampFirst',
      '已 stamp 区域的取戳失败原样传播',
      '创建审计直连(',
    ],
    mustKill: ['对照:区域状态为 open(未 stamp)仍走 replay,不调 stampFirst'],
  },
  {
    id: 'veto_revocation_write_skipped',
    clause: '验收评审低 1:near 延后不连带阻塞撤销凭据:凭据照写(候选 ID + 内容哈希)',
    edits: [
      swap(
        'src/rsi/personal/rollback.ts',
        'await d.revoker.write({',
        'await (async (_x: unknown) => undefined)({',
      ),
    ],
    tests: ['rsi/d3c/veto-near-deferred.test.ts'],
    expectRed: [
      'veto_command_near_deferred_still_writes_revocation_credential',
      '缺省 near 来源下的 veto 命令',
      'veto_command_poisoned_near_rejection_still_writes_revocation_credential',
    ],
    mustKill: ['veto_command_near_deferred_still_writes_revocation_credential'],
  },
  {
    id: 'lock_loss_classifier_unguarded',
    clause:
      '验收评审二轮中 1:异常分类 isLockLoss 自身不抛(整体不包 try):有毒拒绝值(code getter / 代理陷阱)不得绕过 deferred',
    edits: [
      swap(
        'src/rsi/personal/near-port.ts',
        `  try {
    if (e instanceof RsiLockError) return true;
    return (e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE;
  } catch {
    return false;
  }`,
        `  if (e instanceof RsiLockError) return true;
  return (e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE;`,
      ),
    ],
    tests: [
      'rsi/d3c/near-source.test.ts',
      'rsi/d3c/effects-adapter-near.test.ts',
      'rsi/d3c/veto-near-deferred.test.ts',
    ],
    expectRed: [
      'isLockLoss_never_throws_getter',
      'isLockLoss_never_throws_proxy',
      'near_source_poisoned_rejection_defers',
      'near_poisoned_rejection_defers_zero_writes',
      'veto_command_poisoned_near_rejection_still_writes_revocation_credential',
    ],
    mustKill: [
      'isLockLoss_never_throws_getter',
      'isLockLoss_never_throws_proxy',
      'near_source_poisoned_rejection_defers',
      'near_poisoned_rejection_defers_zero_writes',
      'veto_command_poisoned_near_rejection_still_writes_revocation_credential',
    ],
  },
  {
    id: 'lock_loss_classifier_instanceof_unguarded',
    clause: '验收评审二轮中 1:`instanceof`(代理 getPrototypeOf 陷阱)也在保护内',
    edits: [
      swap(
        'src/rsi/personal/near-port.ts',
        `  try {
    if (e instanceof RsiLockError) return true;
    return (e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE;`,
        `  if (e instanceof RsiLockError) return true;
  try {
    return (e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE;`,
      ),
    ],
    tests: [
      'rsi/d3c/near-source.test.ts',
      'rsi/d3c/effects-adapter-near.test.ts',
      'rsi/d3c/veto-near-deferred.test.ts',
    ],
    expectRed: [
      'isLockLoss_never_throws_proxy',
      'near_source_poisoned_rejection_defers',
      'near_poisoned_rejection_defers_zero_writes',
      'veto_command_poisoned_near_rejection_still_writes_revocation_credential',
    ],
    mustKill: ['isLockLoss_never_throws_proxy'],
  },
  {
    id: 'lock_loss_classifier_code_unguarded',
    clause: '验收评审二轮中 1:读 `.code`(getter 抛错)也在保护内',
    edits: [
      swap(
        'src/rsi/personal/near-port.ts',
        `  try {
    if (e instanceof RsiLockError) return true;
    return (e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE;
  } catch {
    return false;
  }`,
        `  try {
    if (e instanceof RsiLockError) return true;
  } catch {
    return false;
  }
  return (e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE;`,
      ),
    ],
    tests: [
      'rsi/d3c/near-source.test.ts',
      'rsi/d3c/effects-adapter-near.test.ts',
      'rsi/d3c/veto-near-deferred.test.ts',
    ],
    expectRed: [
      'isLockLoss_never_throws_getter',
      'near_source_poisoned_rejection_defers',
      'near_poisoned_rejection_defers_zero_writes',
      'veto_command_poisoned_near_rejection_still_writes_revocation_credential',
    ],
    mustKill: ['isLockLoss_never_throws_getter'],
  },
  {
    id: 'audit_first_some',
    clause:
      '验收评审二轮低 2:批次内**每一行**的 at 都等于 stamp 才走 first(混合时间批次整批 replay)',
    edits: [
      swap(
        'src/rsi/store/creation-audit-sink.ts',
        'if (st !== null && lines.every((l) => l.at === st.at)) {',
        'if (st !== null && lines.some((l) => l.at === st.at)) {',
      ),
    ],
    tests: ['rsi/d3c/creation-audit-sink.test.ts'],
    expectRed: ['mixed_batch_not_all_stamped_uses_replay', '创建审计直连('],
    mustKill: ['mixed_batch_not_all_stamped_uses_replay'],
  },
];

/** 变异整表执行后由主代理回填(本块不执行变异) */
export const V1_D3C_RESULTS: readonly V1D3CResult[] = [
  {
    id: 'meta_near_fp_empty_hardcode',
    failed: 5,
    skipped: 0,
    killedBy: [
      '缺省 near 来源 = 一律 deferred,绝不回落 [] 对照:给 ready 的来源后同一批次落地,meta.near_fp = 来源给的值(非 [] 占位),经 sink / userVeto 各一次',
      '来源返回对象的读取也在保护范围内 near_read_once_delivered_is_validated:getter 交替返回(首次合法、二次 []);自定义迭代器;读元素抛错——交付给账端的恰是校验过的副本或 deferred',
      '终态批次(terminal:)——能力未就绪延后,就绪后同键落地 freeze_after_draft:冻结(测试缝)后再恢复 → 同键落地,黑名单项带真 near_fp(非 [],= 手写草图),墓碑同批;再恢复一次 already,无 key_conflict',
      '终态批次(terminal:)——能力未就绪延后,就绪后同键落地 near_fp_unreadable_defers_not_empty:能力就绪但 fp.key 读不到 → 仍 deferred,账里没有任何 []-占位项',
      '第二遍(E1):rolling_back ∧ vetoed 的候选 algo_unfrozen_veto_revokes_but_defers_near_effects:第二遍 deferred,账零写入;冻结后补落带 near_fp 的黑名单项',
    ],
    restored: true,
  },
  {
    id: 'default_near_source_ready_empty',
    failed: 1,
    skipped: 0,
    killedBy: [
      '缺省 near 来源 = 一律 deferred,绝不回落 [] legacy_adapter_default_near_source_defers_never_empty:缺省(不给 near)→ 含黑名单的 terminal: / veto: 批次 deferred,sink / userVeto 零调用',
    ],
    restored: true,
  },
  {
    id: 'deferred_still_written',
    failed: 19,
    skipped: 0,
    killedBy: [
      '缺省 near 来源 = 一律 deferred,绝不回落 [] legacy_adapter_default_near_source_defers_never_empty:缺省(不给 near)→ 含黑名单的 terminal: / veto: 批次 deferred,sink / userVeto 零调用',
      '只有含 blacklist_veto 的批次才问 near 含黑名单的批次整批延后:同批的墓碑 / 冷却不单独落(sink 零调用)',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) near_throws_defers_not_rejects:来源抛普通错误 → deferred,不抛',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(ready 但 near 含非法字符)→ deferred(verdict_invalid),不写账',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(ready 但超过 64 项)→ deferred(verdict_invalid),不写账',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(ready 但 near 不是数组)→ deferred(verdict_invalid),不写账',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(ready 但缺 near)→ deferred(verdict_invalid),不写账',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(未知 kind)→ deferred(verdict_invalid),不写账',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(deferred 但 why 不在白名单)→ deferred(verdict_invalid),不写账',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(null)→ deferred(verdict_invalid),不写账',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(undefined)→ deferred(verdict_invalid),不写账',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源每次现问:deferred 之后同一批次再来,来源变 ready 就落(不缓存 deferred)',
      '异常分类自身不抛(验收评审二轮中 1) near_poisoned_rejection_defers_zero_writes:forVeto 拒绝值带抛错的 code getter / 代理陷阱 → deferred(source_threw);账与 UserVetoPort 零调用;不抛',
      '来源返回对象的读取也在保护范围内 属性访问器抛普通错误 → deferred(source_threw),不逃出;抛 RsiLockError → 原样上抛',
      '来源返回对象的读取也在保护范围内 near_read_once_delivered_is_validated:getter 交替返回(首次合法、二次 []);自定义迭代器;读元素抛错——交付给账端的恰是校验过的副本或 deferred',
      '终态批次(terminal:)——能力未就绪延后,就绪后同键落地 algo_unfrozen:revoke 之外的账效果整批延后,账零写入;recover 报 deferred;层记录不是待对账',
      '终态批次(terminal:)——能力未就绪延后,就绪后同键落地 freeze_after_draft:冻结(测试缝)后再恢复 → 同键落地,黑名单项带真 near_fp(非 [],= 手写草图),墓碑同批;再恢复一次 already,无 key_conflict',
      '终态批次(terminal:)——能力未就绪延后,就绪后同键落地 near_fp_unreadable_defers_not_empty:能力就绪但 fp.key 读不到 → 仍 deferred,账里没有任何 []-占位项',
      '第二遍(E1):rolling_back ∧ vetoed 的候选 algo_unfrozen_veto_revokes_but_defers_near_effects:第二遍 deferred,账零写入;冻结后补落带 near_fp 的黑名单项',
    ],
    restored: true,
  },
  {
    id: 'non_blacklist_batch_gated',
    failed: 2,
    skipped: 0,
    killedBy: [
      '只有含 blacklist_veto 的批次才问 near 只有墓碑 / 冷却的批次:缺省来源也不 deferred;meta.near_fp = [](与今天逐字节等价,不是黑名单项占位)',
      '只有含 blacklist_veto 的批次才问 near 只有墓碑 / 冷却的批次不调用 near 来源;审计键(audit:)既不读记录也不问 near',
    ],
    restored: true,
  },
  {
    id: 'near_throw_propagates',
    failed: 4,
    skipped: 0,
    killedBy: [
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) near_throws_defers_not_rejects:来源抛普通错误 → deferred,不抛',
      '异常分类自身不抛(验收评审二轮中 1) near_poisoned_rejection_defers_zero_writes:forVeto 拒绝值带抛错的 code getter / 代理陷阱 → deferred(source_threw);账与 UserVetoPort 零调用;不抛',
      '来源返回对象的读取也在保护范围内 属性访问器抛普通错误 → deferred(source_threw),不逃出;抛 RsiLockError → 原样上抛',
      '来源返回对象的读取也在保护范围内 near_read_once_delivered_is_validated:getter 交替返回(首次合法、二次 []);自定义迭代器;读元素抛错——交付给账端的恰是校验过的副本或 deferred',
    ],
    restored: true,
  },
  {
    id: 'adapter_lock_loss_swallowed',
    failed: 4,
    skipped: 0,
    killedBy: [
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 丢锁原样抛:RsiLockError 与个人锁丢失(code = PERSONAL_LOCK_LOST)都不被吞成 deferred',
      '异常分类自身不抛(验收评审二轮中 1) real_lock_errors_rethrown:对照:拒绝值为真实锁错误(RsiLockError / code 对象)仍原对象上抛,账零调用',
      '来源返回对象的读取也在保护范围内 属性访问器抛普通错误 → deferred(source_threw),不逃出;抛 RsiLockError → 原样上抛',
      '来源返回对象的读取也在保护范围内 near_read_once_delivered_is_validated:getter 交替返回(首次合法、二次 []);自定义迭代器;读元素抛错——交付给账端的恰是校验过的副本或 deferred',
    ],
    restored: true,
  },
  {
    id: 'verdict_unvalidated',
    failed: 4,
    skipped: 0,
    killedBy: [
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(ready 但 near 含非法字符)→ deferred(verdict_invalid),不写账',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(ready 但超过 64 项)→ deferred(verdict_invalid),不写账',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(ready 但 near 不是数组)→ deferred(verdict_invalid),不写账',
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(ready 但缺 near)→ deferred(verdict_invalid),不写账',
    ],
    restored: true,
  },
  {
    id: 'deferred_recorded_as_pending',
    failed: 2,
    skipped: 0,
    killedBy: [
      '缺省 near 来源 = 一律 deferred,绝不回落 [] legacy_adapter_default_near_source_defers_never_empty:缺省(不给 near)→ 含黑名单的 terminal: / veto: 批次 deferred,sink / userVeto 零调用',
      '缺省 near 来源 = 一律 deferred,绝不回落 [] deferred 的层记录不是「待对账」:命令层 applyLayers 不会把退出码升到 3(isLedgerPending / isAuditPending 均为 false)',
    ],
    restored: true,
  },
  {
    id: 'near_source_ignores_capability',
    failed: 15,
    skipped: 0,
    killedBy: [
      '终态批次(terminal:)——能力未就绪延后,就绪后同键落地 algo_unfrozen:revoke 之外的账效果整批延后,账零写入;recover 报 deferred;层记录不是待对账',
      '终态批次(terminal:)——能力未就绪延后,就绪后同键落地 freeze_after_draft:冻结(测试缝)后再恢复 → 同键落地,黑名单项带真 near_fp(非 [],= 手写草图),墓碑同批;再恢复一次 already,无 key_conflict',
      '终态批次(terminal:)——能力未就绪延后,就绪后同键落地 near_fp_unreadable_defers_not_empty:能力就绪但 fp.key 读不到 → 仍 deferred,账里没有任何 []-占位项',
      '第二遍(E1):rolling_back ∧ vetoed 的候选 algo_unfrozen_veto_revokes_but_defers_near_effects:第二遍 deferred,账零写入;冻结后补落带 near_fp 的黑名单项',
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 key_absent:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 key_invalid:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 key_throws:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 unfrozen:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 unwired:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      'NearFpSource 专属用例 能力非 ready(algo_unfrozen 缺省常量)时不读 HEAD 原子文件;ready 时读一次(正向对照)',
      'NearFpSource 专属用例 故障 unwired 的延后原因 = capability_unwired',
      'NearFpSource 专属用例 故障 key_absent 的延后原因 = capability_key_unavailable',
      'NearFpSource 专属用例 故障 key_invalid 的延后原因 = capability_key_unavailable',
      'NearFpSource 专属用例 故障 key_throws 的延后原因 = capability_key_unavailable',
      'NearFpSource 专属用例 故障 unfrozen 的延后原因 = capability_algo_unfrozen',
    ],
    restored: true,
  },
  {
    id: 'near_source_head_content_unchecked',
    failed: 2,
    skipped: 0,
    killedBy: [
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 head_other_content:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      'NearFpSource 专属用例 故障 head_other_content 的延后原因 = head_content_mismatch',
    ],
    restored: true,
  },
  {
    id: 'near_source_producer_unvalidated',
    failed: 6,
    skipped: 0,
    killedBy: [
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 producer_bad_shape:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 producer_too_many:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 producer_unsorted:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      'NearFpSource 专属用例 故障 producer_bad_shape 的延后原因 = producer_invalid',
      'NearFpSource 专属用例 故障 producer_too_many 的延后原因 = producer_invalid',
      'NearFpSource 专属用例 故障 producer_unsorted 的延后原因 = producer_invalid',
    ],
    restored: true,
  },
  {
    id: 'near_source_head_failure_ready_empty',
    failed: 3,
    skipped: 0,
    killedBy: [
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 head_throws:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      'NearFpSource 专属用例 故障 head_throws 的延后原因 = head_unreadable',
      'isLockLoss 自身不抛(验收评审二轮中 1) near_source_poisoned_rejection_defers:工厂四处异常分支(能力 / HEAD / producer / 输出复制)遇有毒拒绝值 → 按各自原因 deferred,forVeto 不抛',
    ],
    restored: true,
  },
  {
    id: 'near_source_head_null_ready_empty',
    failed: 2,
    skipped: 0,
    killedBy: [
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 head_null:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      'NearFpSource 专属用例 故障 head_null 的延后原因 = head_absent',
    ],
    restored: true,
  },
  {
    id: 'near_source_head_lock_swallowed',
    failed: 3,
    skipped: 0,
    killedBy: [
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 lock_lost_head:丢锁原样抛(不吞成 deferred)',
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 personal_lock_lost_head:丢锁原样抛(不吞成 deferred)',
      'isLockLoss 自身不抛(验收评审二轮中 1) near_source_lock_loss_rethrown:对照:工厂的能力 / HEAD / producer 三处异常分支遇个人锁丢失(code 对象)→ 原对象上抛',
    ],
    restored: true,
  },
  {
    id: 'near_source_producer_lock_swallowed',
    failed: 2,
    skipped: 0,
    killedBy: [
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 lock_lost_producer:丢锁原样抛(不吞成 deferred)',
      'isLockLoss 自身不抛(验收评审二轮中 1) near_source_lock_loss_rethrown:对照:工厂的能力 / HEAD / producer 三处异常分支遇个人锁丢失(code 对象)→ 原对象上抛',
    ],
    restored: true,
  },
  {
    id: 'near_valid_len_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      'NearFpSource 专属用例 isValidNearFp:空 / 升序 / 64 项边界合法;越界 / 非法字符 / 大写 / 重复 / 乱序 / 非数组 = false',
    ],
    restored: true,
  },
  {
    id: 'near_valid_order_unchecked',
    failed: 4,
    skipped: 0,
    killedBy: [
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 producer_unsorted:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      'NearFpSource 专属用例 故障 producer_unsorted 的延后原因 = producer_invalid',
      'NearFpSource 专属用例 isValidNearFp:空 / 升序 / 64 项边界合法;越界 / 非法字符 / 大写 / 重复 / 乱序 / 非数组 = false',
      'NearFpSource 专属用例 producer 输出的读取 / 复制也在保护范围内(验收评审中 1) copyNearFp:length 只读一次;超界(含伪造巨大 length)不按其循环;非数组 / 形状不对 = null',
    ],
    restored: true,
  },
  {
    id: 'deferring_source_ready',
    failed: 2,
    skipped: 0,
    killedBy: [
      '缺省 near 来源 = 一律 deferred,绝不回落 [] legacy_adapter_default_near_source_defers_never_empty:缺省(不给 near)→ 含黑名单的 terminal: / veto: 批次 deferred,sink / userVeto 零调用',
      'NearFpSource 专属用例 DEFERRING_NEAR_SOURCE 恒 deferred(缺省来源 fail-closed;不是 ready{[]})',
    ],
    restored: true,
  },
  {
    id: 'personal_lock_loss_ignored',
    failed: 5,
    skipped: 0,
    killedBy: [
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 丢锁原样抛:RsiLockError 与个人锁丢失(code = PERSONAL_LOCK_LOST)都不被吞成 deferred',
      '异常分类自身不抛(验收评审二轮中 1) real_lock_errors_rethrown:对照:拒绝值为真实锁错误(RsiLockError / code 对象)仍原对象上抛,账零调用',
      'NearFpSource 契约:真件(makeNearFpSource + 真能力判定) 故障 personal_lock_lost_head:丢锁原样抛(不吞成 deferred)',
      'isLockLoss 自身不抛(验收评审二轮中 1) isLockLoss_keeps_real_lock_errors:对照:真实锁错误仍识别为丢锁(RsiLockError、code = PERSONAL_LOCK_LOST);普通值 / null / 原始值 = false',
      'isLockLoss 自身不抛(验收评审二轮中 1) near_source_lock_loss_rethrown:对照:工厂的能力 / HEAD / producer 三处异常分支遇个人锁丢失(code 对象)→ 原对象上抛',
    ],
    restored: true,
  },
  {
    id: 'marks_schema_invalid_as_null',
    failed: 12,
    skipped: 0,
    killedBy: [
      'MarksStore(mem) 损坏文件 fail-closed:非对象 → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(mem) 损坏文件 fail-closed:缺键 → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(mem) 损坏文件 fail-closed:多余键(strict) → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(mem) 损坏文件 fail-closed:schema_version 不符 → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(mem) 损坏文件 fail-closed:负计数 → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(mem) 损坏文件 fail-closed:小数计数 → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(real) 损坏文件 fail-closed:非对象 → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(real) 损坏文件 fail-closed:缺键 → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(real) 损坏文件 fail-closed:多余键(strict) → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(real) 损坏文件 fail-closed:schema_version 不符 → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(real) 损坏文件 fail-closed:负计数 → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(real) 损坏文件 fail-closed:小数计数 → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
    ],
    restored: true,
  },
  {
    id: 'marks_json_invalid_as_null',
    failed: 2,
    skipped: 0,
    killedBy: [
      'MarksStore(mem) 损坏文件 fail-closed:非 JSON → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(real) 损坏文件 fail-closed:非 JSON → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
    ],
    restored: true,
  },
  {
    id: 'marks_unsafe_as_null',
    failed: 3,
    skipped: 0,
    killedBy: [
      'MarksStore(mem) 损坏文件 fail-closed:超过 1 KiB → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
      'MarksStore(mem) 不安全文件(链接 / 非普通文件)→ read 抛 state_invalid(内存世界用 unsafe 标记;真世界不构造)',
      'MarksStore(real) 损坏文件 fail-closed:超过 1 KiB → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
    ],
    restored: true,
  },
  {
    id: 'marks_write_unvalidated',
    failed: 12,
    skipped: 0,
    killedBy: [
      'MarksStore(mem) 写前 schema 校验:负的 revocationCount → 抛 state_invalid,零写入(旧内容不变)',
      'MarksStore(mem) 写前 schema 校验:非整数 resetGen → 抛 state_invalid,零写入(旧内容不变)',
      'MarksStore(mem) 写前 schema 校验:NaN → 抛 state_invalid,零写入(旧内容不变)',
      'MarksStore(mem) 写前 schema 校验:超出安全整数 → 抛 state_invalid,零写入(旧内容不变)',
      'MarksStore(mem) 写前 schema 校验:policyFp 含空格 → 抛 state_invalid,零写入(旧内容不变)',
      'MarksStore(mem) 写前 schema 校验:policyFp 超长 → 抛 state_invalid,零写入(旧内容不变)',
      'MarksStore(real) 写前 schema 校验:负的 revocationCount → 抛 state_invalid,零写入(旧内容不变)',
      'MarksStore(real) 写前 schema 校验:非整数 resetGen → 抛 state_invalid,零写入(旧内容不变)',
      'MarksStore(real) 写前 schema 校验:NaN → 抛 state_invalid,零写入(旧内容不变)',
      'MarksStore(real) 写前 schema 校验:超出安全整数 → 抛 state_invalid,零写入(旧内容不变)',
      'MarksStore(real) 写前 schema 校验:policyFp 含空格 → 抛 state_invalid,零写入(旧内容不变)',
      'MarksStore(real) 写前 schema 校验:policyFp 超长 → 抛 state_invalid,零写入(旧内容不变)',
    ],
    restored: true,
  },
  {
    id: 'marks_write_lock_unchecked',
    failed: 4,
    skipped: 0,
    killedBy: [
      'MarksStore(mem) 写前复核两把锁:任一丢锁 → RsiLockError,零写入(无临时文件、无目标文件)',
      'MarksStore(mem) 提交前(临时文件已写)丢锁:抛 RsiLockError,清掉临时文件,旧内容不变',
      'MarksStore(real) 写前复核两把锁:任一丢锁 → RsiLockError,零写入(无临时文件、无目标文件)',
      'MarksStore(real) 提交前(临时文件已写)丢锁:抛 RsiLockError,清掉临时文件,旧内容不变',
    ],
    restored: true,
  },
  {
    id: 'marks_commit_lock_unchecked',
    failed: 2,
    skipped: 0,
    killedBy: [
      'MarksStore(mem) 提交前(临时文件已写)丢锁:抛 RsiLockError,清掉临时文件,旧内容不变',
      'MarksStore(real) 提交前(临时文件已写)丢锁:抛 RsiLockError,清掉临时文件,旧内容不变',
    ],
    restored: true,
  },
  {
    id: 'marks_empty_held_allowed',
    failed: 2,
    skipped: 0,
    killedBy: [
      'MarksStore(mem) held 为空 = 装配错误(构造即抛 lock_cap_mismatch;fail-closed,不是「不复核锁」)',
      'MarksStore(real) held 为空 = 装配错误(构造即抛 lock_cap_mismatch;fail-closed,不是「不复核锁」)',
    ],
    restored: true,
  },
  {
    id: 'marks_tmp_not_cleaned',
    failed: 4,
    skipped: 0,
    killedBy: [
      'MarksStore(mem) 提交前(临时文件已写)丢锁:抛 RsiLockError,清掉临时文件,旧内容不变',
      'MarksStore(mem) rename 失败:store_io,旧内容不变,临时文件清掉',
      'MarksStore(real) 提交前(临时文件已写)丢锁:抛 RsiLockError,清掉临时文件,旧内容不变',
      'MarksStore(real) rename 失败:store_io,旧内容不变,临时文件清掉',
    ],
    restored: true,
  },
  {
    id: 'ledger_read_failure_as_empty',
    failed: 8,
    skipped: 0,
    killedBy: [
      'EffectsLedgerReader(mem) 损坏的账:非 JSON → 抛 state_invalid(不返回空账冒充成功)',
      'EffectsLedgerReader(mem) 损坏的账:schema 不符 → 抛 state_invalid(不返回空账冒充成功)',
      'EffectsLedgerReader(mem) 损坏的账:空对象 → 抛 state_invalid(不返回空账冒充成功)',
      'EffectsLedgerReader(mem) 不安全文件 → state_invalid(仅内存世界构造);I/O 错误 → store_io',
      'EffectsLedgerReader(real) 损坏的账:非 JSON → 抛 state_invalid(不返回空账冒充成功)',
      'EffectsLedgerReader(real) 损坏的账:schema 不符 → 抛 state_invalid(不返回空账冒充成功)',
      'EffectsLedgerReader(real) 损坏的账:空对象 → 抛 state_invalid(不返回空账冒充成功)',
      'EffectsLedgerReader(real) 不安全文件 → state_invalid(仅内存世界构造);I/O 错误 → store_io',
    ],
    restored: true,
  },
  {
    id: 'audit_first_always',
    failed: 4,
    skipped: 0,
    killedBy: [
      '创建审计直连(mem) 区域已打开但行的 at ≠ stamp:不走 first(不抛 stamp_mismatch),走 replay 落行;区域不被消耗(仍 stamped、仍开着)',
      '创建审计直连(mem) mixed_batch_not_all_stamped_uses_replay:混合时间批次(第一行 at = stamp、第二行 ≠ stamp)→ 整批走 replay,两行都落;区域未被消耗(仍 stamped、仍开着)',
      '创建审计直连(real) 区域已打开但行的 at ≠ stamp:不走 first(不抛 stamp_mismatch),走 replay 落行;区域不被消耗(仍 stamped、仍开着)',
      '创建审计直连(real) mixed_batch_not_all_stamped_uses_replay:混合时间批次(第一行 at = stamp、第二行 ≠ stamp)→ 整批走 replay,两行都落;区域未被消耗(仍 stamped、仍开着)',
    ],
    restored: true,
  },
  {
    id: 'audit_replay_always',
    failed: 4,
    skipped: 0,
    killedBy: [
      '创建审计直连(mem) first{region}:区域已 stamp 且行的 at = stamp → 落一行,区域随后自动关闭(tracker.current() 清空)',
      '创建审计直连(mem) first 之后 replay 同一条创建审计:零重复(first / replay 共用同一个键空间)',
      '创建审计直连(real) first{region}:区域已 stamp 且行的 at = stamp → 落一行,区域随后自动关闭(tracker.current() 清空)',
      '创建审计直连(real) first 之后 replay 同一条创建审计:零重复(first / replay 共用同一个键空间)',
    ],
    restored: true,
  },
  {
    id: 'audit_key_from_line',
    failed: 4,
    skipped: 0,
    killedBy: [
      '创建审计直连(mem) creation_audit_replay_uses_record_at:无区域 → replay,行的 at = 记录里的创建条目时间(≠ 世界时钟);再来一次零重复',
      '创建审计直连(mem) first 之后 replay 同一条创建审计:零重复(first / replay 共用同一个键空间)',
      '创建审计直连(real) creation_audit_replay_uses_record_at:无区域 → replay,行的 at = 记录里的创建条目时间(≠ 世界时钟);再来一次零重复',
      '创建审计直连(real) first 之后 replay 同一条创建审计:零重复(first / replay 共用同一个键空间)',
    ],
    restored: true,
  },
  {
    id: 'audit_missing_key_ignored',
    failed: 2,
    skipped: 0,
    killedBy: [
      '创建审计直连(mem) 缺 idem_key → audit_key_missing,零写入;行里的键与 item 键不一致 → audit_key_conflict,零写入',
      '创建审计直连(real) 缺 idem_key → audit_key_missing,零写入;行里的键与 item 键不一致 → audit_key_conflict,零写入',
    ],
    restored: true,
  },
  {
    id: 'audit_key_conflict_ignored',
    failed: 2,
    skipped: 0,
    killedBy: [
      '创建审计直连(mem) 缺 idem_key → audit_key_missing,零写入;行里的键与 item 键不一致 → audit_key_conflict,零写入',
      '创建审计直连(real) 缺 idem_key → audit_key_missing,零写入;行里的键与 item 键不一致 → audit_key_conflict,零写入',
    ],
    restored: true,
  },
  {
    id: 'audit_append_nokey_allowed',
    failed: 2,
    skipped: 0,
    killedBy: [
      '创建审计直连(mem) 空批 = 不写;append(无键)恒抛 audit_key_missing;appendObservation 经追加器(观察行落,带键行 / 转移行被拒)',
      '创建审计直连(real) 空批 = 不写;append(无键)恒抛 audit_key_missing;appendObservation 经追加器(观察行落,带键行 / 转移行被拒)',
    ],
    restored: true,
  },
  {
    id: 'region_closed_still_current',
    failed: 4,
    skipped: 0,
    killedBy: [
      '创建审计直连(mem) first{region}:区域已 stamp 且行的 at = stamp → 落一行,区域随后自动关闭(tracker.current() 清空)',
      '创建审计直连(mem) 追踪器:从未打开 = null;包住的是同一个真区域(返回值就是 open 的结果,不是包装);关闭后 current() = null',
      '创建审计直连(real) first{region}:区域已 stamp 且行的 at = stamp → 落一行,区域随后自动关闭(tracker.current() 清空)',
      '创建审计直连(real) 追踪器:从未打开 = null;包住的是同一个真区域(返回值就是 open 的结果,不是包装);关闭后 current() = null',
    ],
    restored: true,
  },
  {
    id: 'facts_near_always_ready',
    failed: 3,
    skipped: 0,
    killedBy: [
      '生产组合工厂:近似匹配按能力快照 能力 ready:近似项命中(blacklisted = true);对照:不装配 near / 能力 algo_unfrozen / 快照读失败 → 只精确(false)',
      '生产组合工厂:近似匹配按能力快照 每次调用恰取一次能力快照(读 key 一次);gateFacts / promoteFacts 各自一次',
      '生产组合工厂:近似匹配按能力快照 能力快照抛 RsiLockError 原样传播(不吞成「只精确」)',
    ],
    restored: true,
  },
  {
    id: 'facts_snapshot_lock_swallowed',
    failed: 1,
    skipped: 0,
    killedBy: [
      '生产组合工厂:近似匹配按能力快照 能力快照抛 RsiLockError 原样传播(不吞成「只精确」)',
    ],
    restored: true,
  },
  {
    id: 'facts_threshold_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      '生产组合工厂:近似匹配按能力快照 阈值不合法(0 / NaN / 1.5)→ 构造时抛 RangeError;0.5 与缺省(= NEAR_ALGO.threshold)通过',
    ],
    restored: true,
  },
  {
    id: 'facts_hold_log_failure_propagates',
    failed: 1,
    skipped: 0,
    killedBy: [
      'holdFacts:hold_facts_legacy_budget_unavailable_logged_not_denying 恒两码 unavailable;每次调用记一笔 triggers_partial;日志端口抛错不影响返回',
    ],
    restored: true,
  },
  {
    id: 'facts_hold_not_logged',
    failed: 1,
    skipped: 0,
    killedBy: [
      'holdFacts:hold_facts_legacy_budget_unavailable_logged_not_denying 恒两码 unavailable;每次调用记一笔 triggers_partial;日志端口抛错不影响返回',
    ],
    restored: true,
  },
  {
    id: 'taint_run_missing_as_clean',
    failed: 1,
    skipped: 0,
    killedBy: [
      'TaintInputsReader(窄化 TaintFactsPort) runTainted:tainted → true;clean → false;missing / unreadable → 抛(不当成 clean)',
    ],
    restored: true,
  },
  {
    id: 'taint_journal_unknown_as_absent',
    failed: 1,
    skipped: 0,
    killedBy: [
      'TaintInputsReader(窄化 TaintFactsPort) purgeJournalPresent:ok(含 runs)→ true;absent → false;invalid / unreadable → 抛(状态不明 ≠ 不在场)',
    ],
    restored: true,
  },
  {
    id: 'head_json_unreadable_as_null',
    failed: 1,
    skipped: 0,
    killedBy: [
      'HeadAtomReader(经受限只读 git 端口) head.json 读不出 → 抛 HeadAtomReadError(绝不当成 null / 空文本)',
    ],
    restored: true,
  },
  {
    id: 'head_tree_unreadable_as_null',
    failed: 1,
    skipped: 0,
    killedBy: [
      'HeadAtomReader(经受限只读 git 端口) 树读失败 → 抛 HeadAtomReadError(绝不当成 null / 空文本)',
    ],
    restored: true,
  },
  {
    id: 'head_blob_unreadable_as_empty',
    failed: 3,
    skipped: 0,
    killedBy: [
      'HeadAtomReader(经受限只读 git 端口) 成功:head.json → readCommit → listTree → readBlob(取 target_paths[0] 对应条目的 oid);返回 blob 全文',
      'HeadAtomReader(经受限只读 git 端口) 树里没有该路径 → null;条目是符号链接 / 子模块 → null(不读 blob);可执行位文件照常读',
      'HeadAtomReader(经受限只读 git 端口) blob 读失败 → 抛 HeadAtomReadError(绝不当成 null / 空文本)',
    ],
    restored: true,
  },
  {
    id: 'head_symlink_read',
    failed: 1,
    skipped: 0,
    killedBy: [
      'HeadAtomReader(经受限只读 git 端口) 树里没有该路径 → null;条目是符号链接 / 子模块 → null(不读 blob);可执行位文件照常读',
    ],
    restored: true,
  },
  {
    id: 'verdict_why_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) 来源返回畸形(deferred 但 why 不在白名单)→ deferred(verdict_invalid),不写账',
    ],
    restored: true,
  },
  {
    id: 'verdict_read_outside_guard',
    failed: 4,
    skipped: 0,
    killedBy: [
      'near 的错误面:除丢锁外一律 deferred(凭据写不被连带阻塞) near_throws_defers_not_rejects:来源抛普通错误 → deferred,不抛',
      '异常分类自身不抛(验收评审二轮中 1) near_poisoned_rejection_defers_zero_writes:forVeto 拒绝值带抛错的 code getter / 代理陷阱 → deferred(source_threw);账与 UserVetoPort 零调用;不抛',
      '来源返回对象的读取也在保护范围内 属性访问器抛普通错误 → deferred(source_threw),不逃出;抛 RsiLockError → 原样上抛',
      '来源返回对象的读取也在保护范围内 near_read_once_delivered_is_validated:getter 交替返回(首次合法、二次 []);自定义迭代器;读元素抛错——交付给账端的恰是校验过的副本或 deferred',
    ],
    restored: true,
  },
  {
    id: 'near_value_reread_after_check',
    failed: 1,
    skipped: 0,
    killedBy: [
      '来源返回对象的读取也在保护范围内 near_read_once_delivered_is_validated:getter 交替返回(首次合法、二次 []);自定义迭代器;读元素抛错——交付给账端的恰是校验过的副本或 deferred',
    ],
    restored: true,
  },
  {
    id: 'verdict_why_reread',
    failed: 1,
    skipped: 0,
    killedBy: [
      '来源返回对象的读取也在保护范围内 near_read_once_delivered_is_validated:getter 交替返回(首次合法、二次 []);自定义迭代器;读元素抛错——交付给账端的恰是校验过的副本或 deferred',
    ],
    restored: true,
  },
  {
    id: 'near_source_copy_outside_try',
    failed: 2,
    skipped: 0,
    killedBy: [
      'NearFpSource 专属用例 producer 输出的读取 / 复制也在保护范围内(验收评审中 1) 读元素抛普通错误 → deferred(producer_invalid),forVeto 不抛',
      'isLockLoss 自身不抛(验收评审二轮中 1) near_source_poisoned_rejection_defers:工厂四处异常分支(能力 / HEAD / producer / 输出复制)遇有毒拒绝值 → 按各自原因 deferred,forVeto 不抛',
    ],
    restored: true,
  },
  {
    id: 'near_source_copy_swallows_lock_loss',
    failed: 1,
    skipped: 0,
    killedBy: [
      'NearFpSource 专属用例 producer 输出的读取 / 复制也在保护范围内(验收评审中 1) 读元素抛丢锁 → 原样抛(不吞成 deferred)',
    ],
    restored: true,
  },
  {
    id: 'copy_near_length_reread',
    failed: 1,
    skipped: 0,
    killedBy: [
      'NearFpSource 专属用例 producer 输出的读取 / 复制也在保护范围内(验收评审中 1) copyNearFp:length 只读一次;超界(含伪造巨大 length)不按其循环;非数组 / 形状不对 = null',
    ],
    restored: true,
  },
  {
    id: 'copy_near_length_unbounded',
    failed: 1,
    skipped: 0,
    killedBy: [
      'NearFpSource 专属用例 producer 输出的读取 / 复制也在保护范围内(验收评审中 1) copyNearFp:length 只读一次;超界(含伪造巨大 length)不按其循环;非数组 / 形状不对 = null',
    ],
    restored: true,
  },
  {
    id: 'copy_near_delivers_spread',
    failed: 3,
    skipped: 0,
    killedBy: [
      '来源返回对象的读取也在保护范围内 near_read_once_delivered_is_validated:getter 交替返回(首次合法、二次 []);自定义迭代器;读元素抛错——交付给账端的恰是校验过的副本或 deferred',
      'NearFpSource 专属用例 producer 输出的读取 / 复制也在保护范围内(验收评审中 1) 自定义数组迭代器无效:交付的是按索引读到的副本(迭代器给空 / 别的内容也不影响),且是普通数组',
      'NearFpSource 专属用例 producer 输出的读取 / 复制也在保护范围内(验收评审中 1) copyNearFp:length 只读一次;超界(含伪造巨大 length)不按其循环;非数组 / 形状不对 = null',
    ],
    restored: true,
  },
  {
    id: 'creation_audit_stamp_error_swallowed',
    failed: 2,
    skipped: 0,
    killedBy: [
      '已 stamp 区域的取戳失败原样传播(验收评审中 2) creation_audit_stamp_error_propagates_stamped:区域自报该状态而 stampFirst 抛 stamp_mismatch → 原样抛,追加器零调用(不降级为 replay)',
      '已 stamp 区域的取戳失败原样传播(验收评审中 2) creation_audit_stamp_error_propagates_source_committed:区域自报该状态而 stampFirst 抛 stamp_mismatch → 原样抛,追加器零调用(不降级为 replay)',
    ],
    restored: true,
  },
  {
    id: 'creation_audit_state_check_dropped',
    failed: 3,
    skipped: 0,
    killedBy: [
      '创建审计直连(mem) 区域已打开但尚未 stamp(state = open):不走 first,走 replay',
      '创建审计直连(real) 区域已打开但尚未 stamp(state = open):不走 first,走 replay',
      '已 stamp 区域的取戳失败原样传播(验收评审中 2) 对照:区域状态为 open(未 stamp)仍走 replay,不调 stampFirst',
    ],
    restored: true,
  },
  {
    id: 'veto_revocation_write_skipped',
    failed: 2,
    skipped: 0,
    killedBy: [
      '缺省 near 来源下的 veto 命令(未注入、未包装的真装配) veto_command_near_deferred_still_writes_revocation_credential:canary 候选被否决 → 账零写入(near 延后),但撤销凭据照写(候选 ID + 内容哈希 + by=veto / reason=vetoed);对照:无需凭据的 shadow 否决不写',
      '缺省 near 来源下的 veto 命令(未注入、未包装的真装配) veto_command_poisoned_near_rejection_still_writes_revocation_credential:来源拒绝值带抛错的 code getter / 代理陷阱 → 分类不抛,账零写入(deferred),撤销凭据仍照写(候选 ID + 内容哈希 + by=veto / reason=vetoed);不升到 3',
    ],
    restored: true,
  },
  {
    id: 'lock_loss_classifier_unguarded',
    failed: 5,
    skipped: 0,
    killedBy: [
      '异常分类自身不抛(验收评审二轮中 1) near_poisoned_rejection_defers_zero_writes:forVeto 拒绝值带抛错的 code getter / 代理陷阱 → deferred(source_threw);账与 UserVetoPort 零调用;不抛',
      'isLockLoss 自身不抛(验收评审二轮中 1) isLockLoss_never_throws_getter:`.code` 的 getter 抛错 → false(不抛)',
      'isLockLoss 自身不抛(验收评审二轮中 1) isLockLoss_never_throws_proxy:代理对象的 getPrototypeOf / get 陷阱抛错 → false(不抛)',
      'isLockLoss 自身不抛(验收评审二轮中 1) near_source_poisoned_rejection_defers:工厂四处异常分支(能力 / HEAD / producer / 输出复制)遇有毒拒绝值 → 按各自原因 deferred,forVeto 不抛',
      '缺省 near 来源下的 veto 命令(未注入、未包装的真装配) veto_command_poisoned_near_rejection_still_writes_revocation_credential:来源拒绝值带抛错的 code getter / 代理陷阱 → 分类不抛,账零写入(deferred),撤销凭据仍照写(候选 ID + 内容哈希 + by=veto / reason=vetoed);不升到 3',
    ],
    restored: true,
  },
  {
    id: 'lock_loss_classifier_instanceof_unguarded',
    failed: 4,
    skipped: 0,
    killedBy: [
      '异常分类自身不抛(验收评审二轮中 1) near_poisoned_rejection_defers_zero_writes:forVeto 拒绝值带抛错的 code getter / 代理陷阱 → deferred(source_threw);账与 UserVetoPort 零调用;不抛',
      'isLockLoss 自身不抛(验收评审二轮中 1) isLockLoss_never_throws_proxy:代理对象的 getPrototypeOf / get 陷阱抛错 → false(不抛)',
      'isLockLoss 自身不抛(验收评审二轮中 1) near_source_poisoned_rejection_defers:工厂四处异常分支(能力 / HEAD / producer / 输出复制)遇有毒拒绝值 → 按各自原因 deferred,forVeto 不抛',
      '缺省 near 来源下的 veto 命令(未注入、未包装的真装配) veto_command_poisoned_near_rejection_still_writes_revocation_credential:来源拒绝值带抛错的 code getter / 代理陷阱 → 分类不抛,账零写入(deferred),撤销凭据仍照写(候选 ID + 内容哈希 + by=veto / reason=vetoed);不升到 3',
    ],
    restored: true,
  },
  {
    id: 'lock_loss_classifier_code_unguarded',
    failed: 4,
    skipped: 0,
    killedBy: [
      '异常分类自身不抛(验收评审二轮中 1) near_poisoned_rejection_defers_zero_writes:forVeto 拒绝值带抛错的 code getter / 代理陷阱 → deferred(source_threw);账与 UserVetoPort 零调用;不抛',
      'isLockLoss 自身不抛(验收评审二轮中 1) isLockLoss_never_throws_getter:`.code` 的 getter 抛错 → false(不抛)',
      'isLockLoss 自身不抛(验收评审二轮中 1) near_source_poisoned_rejection_defers:工厂四处异常分支(能力 / HEAD / producer / 输出复制)遇有毒拒绝值 → 按各自原因 deferred,forVeto 不抛',
      '缺省 near 来源下的 veto 命令(未注入、未包装的真装配) veto_command_poisoned_near_rejection_still_writes_revocation_credential:来源拒绝值带抛错的 code getter / 代理陷阱 → 分类不抛,账零写入(deferred),撤销凭据仍照写(候选 ID + 内容哈希 + by=veto / reason=vetoed);不升到 3',
    ],
    restored: true,
  },
  {
    id: 'audit_first_some',
    failed: 2,
    skipped: 0,
    killedBy: [
      '创建审计直连(mem) mixed_batch_not_all_stamped_uses_replay:混合时间批次(第一行 at = stamp、第二行 ≠ stamp)→ 整批走 replay,两行都落;区域未被消耗(仍 stamped、仍开着)',
      '创建审计直连(real) mixed_batch_not_all_stamped_uses_replay:混合时间批次(第一行 at = stamp、第二行 ≠ stamp)→ 整批走 replay,两行都落;区域未被消耗(仍 stamped、仍开着)',
    ],
    restored: true,
  },
];
