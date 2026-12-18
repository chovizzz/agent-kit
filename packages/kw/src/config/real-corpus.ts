/**
 * `egress.real_corpus` 配置块的**形状**校验(CONTRACT §19.2 / §19.14)。只验形状,不读文件、不核摘要:
 * 三份受控记录与锁的带外摘要不在配置里(只经环境变量 / 命令行,§19.2「信任根」),这里只放路径。
 * 键集严格相等:缺键 -> `E_CONFIG_HALF`;未知键 -> `E_CONFIG{unknown_key}`;`endpoint_facts` -> `E_CONFIG{not_configurable}`。
 */
import { KwError } from '../ports/errors.js';

export type RealCorpusCfg = {
  /** 字面量检查(`public_only`)留给策略段(X5 → X4 → 适配器可用 → X2 之后),这里只保证是非空字符串。 */
  scope: string;
  lock: { path: string };
  owner_grant: { path: string };
  acceptance_record: { path: string };
  budget_confirmation: { path: string };
  judge_quality_report: {
    path: string;
    sha256: string;
    tool_version: string;
    prompt_version: string;
  };
};

const bad = (path: string, reason: string): never => {
  throw new KwError('E_CONFIG', { path, reason });
};
const half = (missing: string[]): never => {
  throw new KwError('E_CONFIG_HALF', { missing: missing.join(',') });
};
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const BLOCK_KEYS = [
  'scope',
  'lock',
  'owner_grant',
  'acceptance_record',
  'budget_confirmation',
  'judge_quality_report',
] as const;
const HEX64 = /^[0-9a-f]{64}$/;

function str(v: unknown, path: string): string {
  if (typeof v !== 'string' || v.length === 0) return bad(path, 'not_a_string');
  return v;
}
/** 绝对且规范的路径:无 `.` / `..` / 空段 / 控制字符(字符串级包含判定不可被绕过)。 */
function absPath(v: unknown, path: string): string {
  const s = str(v, path);
  // eslint-disable-next-line no-control-regex
  if (!s.startsWith('/') || /[\u0000-\u001f\u007f]/.test(s)) return bad(path, 'path_not_canonical');
  const segs = s.split('/').slice(1);
  if (segs.some((c) => c === '' || c === '.' || c === '..')) return bad(path, 'path_not_canonical');
  return s;
}
export function exact(o: Record<string, unknown>, path: string, keys: readonly string[]): void {
  for (const k of Object.keys(o)) {
    // MUTATION-ANCHOR: M-RC-FACTS-CONSTANT(配置里出现 endpoint_facts 必须拒:四项事实只来自代码常量)
    if (k === 'endpoint_facts') bad(`${path}.${k}`, 'not_configurable');
    // MUTATION-ANCHOR: M-RC-CONFIG-KEYSET-STRICT(块与子块键集严格相等:未知键 / 缺键都拒)
    if (!keys.includes(k)) bad(`${path}.${k}`, 'unknown_key');
  }
  const missing = keys.filter((k) => o[k] === undefined).map((k) => `${path}.${k}`);
  if (missing.length > 0) half(missing);
}
export function pathOnly(v: unknown, path: string): { path: string } {
  if (!isObj(v)) return bad(path, 'not_a_map');
  exact(v, path, ['path']);
  return { path: absPath(v['path'], `${path}.path`) };
}

export function parseRealCorpusBlock(raw: unknown, base = 'egress.real_corpus'): RealCorpusCfg {
  if (!isObj(raw)) return bad(base, 'not_a_map');
  exact(raw, base, BLOCK_KEYS);
  const jq = raw['judge_quality_report'];
  if (!isObj(jq)) return bad(`${base}.judge_quality_report`, 'not_a_map');
  exact(jq, `${base}.judge_quality_report`, ['path', 'sha256', 'tool_version', 'prompt_version']);
  const sha = str(jq['sha256'], `${base}.judge_quality_report.sha256`);
  if (!HEX64.test(sha)) bad(`${base}.judge_quality_report.sha256`, 'bad_format');
  return {
    scope: str(raw['scope'], `${base}.scope`),
    lock: pathOnly(raw['lock'], `${base}.lock`),
    owner_grant: pathOnly(raw['owner_grant'], `${base}.owner_grant`),
    acceptance_record: pathOnly(raw['acceptance_record'], `${base}.acceptance_record`),
    budget_confirmation: pathOnly(raw['budget_confirmation'], `${base}.budget_confirmation`),
    judge_quality_report: {
      path: absPath(jq['path'], `${base}.judge_quality_report.path`),
      sha256: sha,
      tool_version: str(jq['tool_version'], `${base}.judge_quality_report.tool_version`),
      prompt_version: str(jq['prompt_version'], `${base}.judge_quality_report.prompt_version`),
    },
  };
}
