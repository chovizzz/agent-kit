/**
 * KW6 §20.6 对象原语 P1–P5 与 §20.6 权限矩阵拒绝项的冻结用例表(与用例文件分开,**不从用例文件生成**):
 * 每个 ID 适用哪些 harness、必须走到的断言检查点。`primitives.ts` 末尾的元测试按本表核对每个适用 ID 恰完成一次、
 * 检查点齐全(同 §20.2 M-CONF-NO-SKIP 的口径)。
 *
 * 适用矩阵按 harness 名字写死,不按 harness 是否提供了某项能力推断:object-real 漏给能力时用例照样在、断言失败。
 * object-fake 只跑与凭证无关的原语语义(内存原语按 §20.6 实现);鉴权、超时与权限矩阵只有真平台能判,
 * 不在内存假件上模拟(§20.2:harness 不得模拟预期结果)。
 */
export type PrimHarnessName = 'object-fake' | 'object-real';

export type PrimCase = {
  applies: readonly PrimHarnessName[];
  checks: readonly string[];
  /** `applies` 为空时写明为什么没有任何 harness 能验。 */
  unverifiable?: string;
};

const BOTH: readonly PrimHarnessName[] = ['object-fake', 'object-real'];
const REAL: readonly PrimHarnessName[] = ['object-real'];

/** P4 每轮的并发写者数(§20.6:N ≥ 8)与轮数。 */
export const P4_WRITERS = 8;
export const P4_ROUNDS = 5;
/** 列举跨页用的对象数(S3 列举一页至多 1000 个)。 */
export const P3_PAGED_KEYS = 1001;
/**
 * 跨页用例里允许的 `unknown` 上限,按 harness 分(按 §20.6 由重读判定,不算已生效)。实测(12-24)R2 在 1001 次
 * 并发条件写里偶发 1 次 500,真平台给 10;超过说明不是偶发,用例失败。内存原语没有网络与平台故障,一个都不许有。
 */
export const P3_PAGED_MAX_UNKNOWN: Readonly<Record<PrimHarnessName, number>> = {
  'object-fake': 0,
  'object-real': 10,
};

export const PRIM_FROZEN: Readonly<Record<string, PrimCase>> = {
  P1: {
    applies: BOTH,
    checks: ['created', 'second_refused', 'bytes_unchanged', 'refused_after_replace'],
  },
  P2: {
    applies: BOTH,
    checks: [
      'read_tag_applied',
      'stale_tag_refused',
      'forged_tag_refused',
      'absent_refused',
      'bytes_after',
    ],
  },
  P3: {
    applies: BOTH,
    checks: ['get_after_create', 'list_after_create', 'get_after_replace', 'list_exact_set'],
  },
  P3_PAGED: { applies: BOTH, checks: ['list_paged'] },
  P4_CREATE: { applies: BOTH, checks: ['create_one_winner', 'create_winner_bytes'] },
  P4_REPLACE: { applies: BOTH, checks: ['replace_one_winner', 'replace_winner_bytes'] },
  P5_AUTH: {
    applies: REAL,
    checks: ['bad_value_auth', 'bad_id_auth', 'nothing_written', 'no_echo'],
  },
  P5_TIMEOUT: { applies: REAL, checks: ['read_timeout', 'write_unknown', 'no_echo'] },
  P5_THROTTLE: {
    applies: [],
    checks: [],
    unverifiable:
      '限流无法在不滥用真端点的前提下诱发;429 / SlowDown 的分类只由 test/object/s3.test.ts 的假发送端覆盖',
  },
  PROBE: { applies: BOTH, checks: ['probe_passes'] },
  MX_PUBLISHER_AUTH_BUCKET: {
    applies: REAL,
    checks: ['get_denied', 'list_denied', 'create_denied', 'nothing_written', 'no_echo'],
  },
  MX_READER_VERSION_BUCKET: {
    applies: REAL,
    checks: [
      'get_allowed',
      'list_allowed',
      'create_denied',
      'replace_denied',
      'delete_denied',
      'bytes_unchanged',
      'no_echo',
    ],
  },
  MX_READER_AUTH_BUCKET: {
    applies: REAL,
    checks: ['get_allowed', 'list_allowed', 'create_denied', 'nothing_written', 'no_echo'],
  },
  /** 只拉取成员:版本桶只读。 */
  MX_PULL_VERSION_BUCKET: {
    applies: REAL,
    checks: [
      'get_allowed',
      'list_allowed',
      'create_denied',
      'replace_denied',
      'delete_denied',
      'bytes_unchanged',
      'no_echo',
    ],
  },
  /** 只拉取成员:授权桶无权(读、列举、条件写、条件替换、删除都拒;Q4,12-24 定)。 */
  MX_PULL_AUTH_BUCKET: {
    applies: REAL,
    checks: [
      'get_denied',
      'list_denied',
      'create_denied',
      'replace_denied',
      'delete_denied',
      'nothing_written',
      'no_echo',
    ],
  },
};
