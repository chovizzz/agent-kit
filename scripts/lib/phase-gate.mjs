/**
 * 发版相位闸(W0-44 G5)的纯函数:无 I/O、永不抛异常;任何读不到 / 不一致 / 未提供 = 拒(fail-closed)。
 *
 * 数据来源由调用方(scripts/check-release-tgz.mjs)取好再传入:
 *   - `sentinels`:{@link extractPhaseSentinels} 从**待发布 tarball** 的 `dist/` 里提取(不读源码、不读工作树);
 *   - `phaseCount` / `expectedPhase`:同一检出的 tsc 构建产物里 `RSI_AUTO_PHASE_ORDER.length` 与 `RSI_AUTO_PHASE`(独立于 tarball 的预期相位:
 *     哨兵必须等于它,所以「带 0 哨兵的非 0 构建」不能借 V0 例外溜过);
 *   - `runtime`:仅哨兵 ≥ 2 时,对解包后的同一产物跑 `rsi auto status --json` 读到的 `phase`。
 *
 * 稳定码:REL_PHASE_UNREADABLE / _MULTI / _INVALID / _V1A / _MISMATCH / _ORDER_UNKNOWN。
 */

/** 哨兵正则:值段最多 32 个非 @ / 非换行字符(过长的同形文本不是哨兵) */
const SENTINEL_RE = /@@RSI_AUTO_PHASE=([^@\r\n]{0,32})@@/g;
/** 只扫 dist 下的可执行 js;`.map`、`.d.ts`、其它路径一律不计 */
const DIST_JS_RE = /^dist\/[\s\S]+\.(?:js|mjs|cjs)$/;
/** 条目畸形(读不出字节)时产出的占位值:不是规范十进制,使闸判 REL_PHASE_INVALID,而不是静默忽略 */
const UNREADABLE_ENTRY = '<unreadable-entry>';

export const REL_PHASE_CODES = Object.freeze([
  'REL_PHASE_UNREADABLE',
  'REL_PHASE_MULTI',
  'REL_PHASE_INVALID',
  'REL_PHASE_V1A',
  'REL_PHASE_MISMATCH',
  'REL_PHASE_ORDER_UNKNOWN',
]);

/** 规范十进制非负整数(`0` 或无前导零、至多 9 位);其余 undefined */
export function parseCanonicalPhase(raw) {
  if (typeof raw !== 'string' || !/^(?:0|[1-9][0-9]{0,8})$/.test(raw)) return undefined;
  return Number(raw);
}

/**
 * 从 tarball 文件清单提取哨兵原始值,每出现一次一项。入参缺失 / 非数组 = 空(下游判 UNREADABLE);
 * 清单里形态不明的条目(非对象、路径不是字符串)被跳过,但路径是 dist js、字节却读不出的条目产出非法占位值。
 */
export function extractPhaseSentinels(files) {
  if (!Array.isArray(files)) return [];
  const out = [];
  for (const f of files) {
    if (f === null || typeof f !== 'object') continue;
    const p = f.path;
    if (typeof p !== 'string' || !DIST_JS_RE.test(p)) continue;
    const bytes = f.bytes;
    if (!(bytes instanceof Uint8Array)) {
      out.push(UNREADABLE_ENTRY);
      continue;
    }
    const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
    for (const m of text.matchAll(SENTINEL_RE)) out.push(m[1] ?? '');
  }
  // 条目整体不是对象 / 路径缺失:无法判断是否 dist js,保守起见产出占位值(宁拒勿漏)
  for (const f of files) {
    if (f === null || typeof f !== 'object' || typeof f.path !== 'string') {
      out.push(UNREADABLE_ENTRY);
    }
  }
  return out;
}

function line(code, msg) {
  return `${code}: ${msg}`;
}

/** 返回违规行(每行以 `REL_PHASE_*:` 开头);空数组 = 通过 */
export function phaseGateViolations(input) {
  if (input === null || typeof input !== 'object') {
    return [line('REL_PHASE_ORDER_UNKNOWN', '相位闸缺输入(未提供 = 拒)')];
  }
  let sentinels, phaseCount, expectedPhase, runtime;
  try {
    ({ sentinels, phaseCount, expectedPhase, runtime } = input);
  } catch {
    // 取值抛错(getter / Proxy):输入不可读 = 拒,不向调用方抛
    return [line('REL_PHASE_ORDER_UNKNOWN', '相位闸输入取值抛异常(不可读 = 拒)')];
  }
  if (
    !Number.isSafeInteger(phaseCount) ||
    phaseCount < 1 ||
    !Number.isSafeInteger(expectedPhase) ||
    expectedPhase < 0 ||
    expectedPhase >= phaseCount
  ) {
    return [
      line(
        'REL_PHASE_ORDER_UNKNOWN',
        '取不到构建产物里的相位表长度 / 预期相位(RSI_AUTO_PHASE_ORDER、RSI_AUTO_PHASE),无法判定哨兵值是否合法',
      ),
    ];
  }
  if (!Array.isArray(sentinels) || sentinels.length === 0) {
    return [
      line(
        'REL_PHASE_UNREADABLE',
        'tarball 的 dist/ 里读不到相位哨兵(旧构建 / 被抹掉 / 被打包器摇掉)',
      ),
    ];
  }
  if (sentinels.length > 1) {
    return [
      line('REL_PHASE_MULTI', `dist/ 里有 ${sentinels.length} 个相位哨兵,必须恰好一个(同值也拒)`),
    ];
  }
  const raw = sentinels[0];
  const value = parseCanonicalPhase(raw);
  if (value === undefined || value >= phaseCount) {
    return [
      line(
        'REL_PHASE_INVALID',
        `相位哨兵值 ${typeof raw === 'string' ? JSON.stringify(raw) : `(${typeof raw})`} 不是 [0, ${phaseCount}) 内的规范十进制整数`,
      ),
    ];
  }
  if (value === 1) {
    return [line('REL_PHASE_V1A', '相位 1(V1a)是 0→1 与 1→2 两个 PR 之间的中间态,不得发版(W0-13)')];
  }
  if (value !== expectedPhase) {
    return [
      line(
        'REL_PHASE_MISMATCH',
        `哨兵 ${value} 与同一检出的构建期相位常量 ${expectedPhase} 不一致(产物不是由该检出构建的 / 被改过)`,
      ),
    ];
  }
  if (value === 0) return []; // V0:不读运行期(相位 0 下 `rsi auto *` 全是桩,无 phase 可读),显式例外
  if (runtime === null || typeof runtime !== 'object' || runtime.ok !== true) {
    return [
      line(
        'REL_PHASE_UNREADABLE',
        `哨兵为 ${value},但解包后的产物读不到运行期相位(rsi auto status --json)`,
      ),
    ];
  }
  const rt = runtime.phase;
  if (!Number.isSafeInteger(rt) || rt < 0) {
    return [line('REL_PHASE_UNREADABLE', `哨兵为 ${value},运行期 phase 不是非负整数`)];
  }
  if (rt !== value) {
    return [line('REL_PHASE_MISMATCH', `哨兵 ${value} 与运行期读到的 ${rt} 不一致`)];
  }
  return [];
}

/**
 * 静态判定(三态):只看**不执行包内代码**就能定的事实,返回 `{ violations, needsRuntime }`。
 *   - `violations` 非空 = 已足以拒绝(调用方不得启动任何包内探针);
 *   - `violations` 为空且 `needsRuntime` 为真 = 静态通过、哨兵 ≥ 2,还须读运行期相位({@link phaseGateViolations} 带 `runtime` 复判);
 *   - 两者皆空 / 假 = 静态通过且无需运行期(哨兵 0)。
 * 事实源只有 {@link phaseGateViolations} 一份:这里以「运行期读数恰等于哨兵」为假设重跑同一判据,所以不必靠过滤某个码来区分(缺哨兵与缺运行期读数同码)。
 */
export function phaseStaticAssess(input) {
  if (input === null || typeof input !== 'object') {
    return { violations: phaseGateViolations(input), needsRuntime: false };
  }
  try {
    const sentinels = input.sentinels;
    const value =
      Array.isArray(sentinels) && sentinels.length === 1
        ? parseCanonicalPhase(sentinels[0])
        : undefined;
    const runtime = value === undefined ? undefined : { ok: true, phase: value };
    const violations = phaseGateViolations({ ...input, runtime });
    return {
      violations,
      needsRuntime: violations.length === 0 && value !== undefined && value >= 2,
    };
  } catch {
    // 取值 / 展开抛错(getter / Proxy):静态拒绝,不启动任何包内探针,也不向调用方抛
    return {
      violations: [line('REL_PHASE_ORDER_UNKNOWN', '相位闸输入取值抛异常(不可读 = 拒)')],
      needsRuntime: false,
    };
  }
}
