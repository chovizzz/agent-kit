/**
 * 白名单与路径策略(CONTRACT §19.4 / §19.2 G5)。纯函数,零 I/O,可对任意路径驱动。
 * 白名单是**代码里的单一常量**:导出、锁校验、(S5.2)闸共用同一份;名单变更 = 契约增补 + 新 grant + 新锁。
 */
import { KwError } from '../ports/errors.js';

/** owner 点名的 13 个文件(显式路径,不用通配;按 UTF-16 码元序排好,锁里的 `include` / `files` 必须逐项相等)。 */
export const KW5_WHITELIST_V1: readonly string[] = Object.freeze([
  'README.md',
  'docs/architecture-p0.md',
  'docs/block-boundaries.md',
  'docs/deps.md',
  'docs/npm-first-publish.md',
  'docs/release-checklist.md',
  'docs/runbook-rsi-rollback-stalled.md',
  'rules/org/attack-the-premise.md',
  'rules/org/keep-changes-minimal.md',
  'rules/org/no-credentials-in-repo.md',
  'rules/org/quality-gates-on-changed-code.md',
  'rules/org/run-full-checks-before-commit.md',
  'rules/org/tests-fail-on-empty-returns.md',
]);

const gate = (reason: string, extra: Record<string, string> = {}): KwError =>
  new KwError('E_REAL_CORPUS_GATE', { reason, ...extra });

/** 路径形状:非空、无前导 `/`、无反斜杠、无控制字符、无 `.` / `..` / 空段。对**原始**字符串判定,不先清洗。 */
export function safeRelPath(p: string): boolean {
  if (p === '' || p.startsWith('/') || p.includes('\\')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p)) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * G5 内置拒收集合(不可配置放宽):`.` 开头的路径组件、`node_modules`、`.env*`、`*.pem`、`*.key`、`*.jsonl`、`*.sqlite*`。
 * 大小写不敏感(更严)。返回命中的规则名;未命中返回 null。
 */
export function denyReason(path: string): string | null {
  const comps = path.split('/');
  for (const c of comps) {
    if (c.startsWith('.')) return 'dot_component';
    if (c.toLowerCase() === 'node_modules') return 'node_modules';
  }
  const last = (comps[comps.length - 1] ?? '').toLowerCase();
  // MUTATION-ANCHOR: M-RC-EXPORT-DENYSET
  if (/\.(pem|key|jsonl)$/.test(last)) return 'secret_suffix';
  if (last.includes('.sqlite')) return 'sqlite';
  return null;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** G5 谓词:`include` = 13 条、`exclude` 为空、`files` 路径 = 同一 13 条;三者逐项全等(含顺序),不 glob、不折叠大小写。 */
export function assertExactWhitelist(
  wl: { include: readonly string[]; exclude: readonly string[] },
  filePaths: readonly string[],
): void {
  // MUTATION-ANCHOR: M-RC-EXPORT-WHITELIST-EXACT
  if (!sameList(wl.include, KW5_WHITELIST_V1)) throw gate('whitelist', { part: 'include' });
  if (wl.exclude.length !== 0) throw gate('whitelist', { part: 'exclude' });
  if (!sameList(filePaths, KW5_WHITELIST_V1)) throw gate('whitelist', { part: 'files' });
}
