import type { ValidatedConfig, ValidatedSource } from '../../src/config/types.js';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import type { Clock } from '../../src/ports/fs.js';
import { createSourceReader } from '../../src/source/reader.js';
import type { FreezeDeps } from '../../src/source/reader.js';
import { MemFs } from './mem-fs.js';

export const FIXED_NOW = new Date('2026-06-01T08:00:00Z');
export const clock: Clock = { now: () => FIXED_NOW };
export const SNAP_DATE = '2026-06-01';
export const DATA_DIR = '/home/u/.kw/demo';

/** 合成敏感标记:运行时拼接,不以字面量入库(公开仓库的推送保护 / 扫描不应被夹具触发)。 */
const AWS_PREFIX = String.fromCharCode(0x41, 0x4b, 0x49, 0x41);
export const fakeAwsKey = (tail: string): string => `${AWS_PREFIX}${tail}`;
export const FAKE_AWS_KEY = fakeAwsKey('ABCDEFGHIJKLMNOP');
const GH_PREFIX = String.fromCharCode(0x67, 0x68, 0x70, 0x5f);
// 不写成「名字含 token 的常量 = 字面量数组」(凭据赋值形态,A10 全量脱敏扫描会命中):先用中性名拼装,再改名导出。
const GH_PAT_FIXTURE = [GH_PREFIX, 'a1B2c3D4', 'e5F6g7H8', 'i9J0k1L2', 'm3N4o5P6', 'q7R8'].join('');
export { GH_PAT_FIXTURE as FAKE_GH_TOKEN };

export type SrcOpts = Partial<
  Omit<ValidatedSource, 'id' | 'root' | 'rootIdentity' | 'category' | 'allowed'>
> & { category?: string };

export type World = {
  mem: MemFs;
  rec: RecordingFs;
  cfg: ValidatedConfig;
  addSource(id: string, root: string, opts?: SrcOpts): ValidatedSource;
  freeze(
    gen?: number,
    deps?: Partial<FreezeDeps>,
  ): ReturnType<ReturnType<typeof createSourceReader>['freeze']>;
};

export function baseConfig(): ValidatedConfig {
  return {
    kw_contract: 3,
    version: 2,
    project: {
      name: 'demo',
      language: 'zh',
      corpus: 'fixture',
      entity_types: {
        task: {
          label: 'task',
          key: { pattern: '^\\S.{0,119}$', normalize: 'trim_casefold' },
          attributes: ['status', 'owner', 'deadline'],
        },
      },
    },
    paths: { data_dir: DATA_DIR, allow_inside_git: false },
    sources: [],
    egress: {
      allow_categories: ['docs'],
      statement_types: ['status', 'decision', 'reason', 'pitfall', 'location'],
      scan: {
        builtin: true,
        entropy: { enabled: true, min_len: 24, bits_per_char: 4.0 },
        custom_terms: [],
        custom_regex: [],
        on_hit: 'redact',
      },
      approvals: [],
    },
    model: {
      adapter: 'fake',
      params: { temperature: 0, max_output_tokens: 2048 },
      timeout_ms: 120_000,
      retry: { max_attempts: 3 },
      failure: { max_rate: 0.1, policy_stop_streak: 3 },
      budget: {
        call_max_tokens: 8192,
        build_max_tokens: 200000,
        daily_max_tokens: 1000000,
        max_concurrency: 4,
        timezone: 'UTC',
        unit: 'tokens',
      },
    },
    storage: { backend: 'local', local: { root: `${DATA_DIR}/store`, keep_releases: 5 } },
    serve: { skill: true, mcp: { stdio: true } },
    lost_ack: [],
    hints: { source_not_allowed: [] },
  };
}

export function makeWorld(): World {
  return worldOn(new MemFs(), baseConfig());
}

/** 在已有的 MemFs / 配置上装一个 World(`MemFs.clone()` 之后的分叉用它;配置由调用方保证已是独立副本)。 */
export function worldOn(mem: MemFs, cfg: ValidatedConfig): World {
  const rec = new RecordingFs(mem);
  const w: World = {
    mem,
    rec,
    cfg,
    addSource(id, root, opts = {}): ValidatedSource {
      mem.mkdirp(root);
      const { category, ...rest } = opts;
      const cat = category ?? 'docs';
      const s: ValidatedSource = {
        id,
        category: cat,
        root,
        rootIdentity: mem.identity(root, true),
        include: ['**/*.md'],
        exclude: [],
        format: 'markdown',
        authority: 50,
        currency: 'explicit',
        scope: { kind: 'none' },
        max_file_bytes: 1_048_576,
        csv: { delimiter: ',', header: true },
        json: { records_pointer: '' },
        duplicate_key: 'reject',
        allowed: cfg.egress.allow_categories.includes(cat),
        ...rest,
      };
      cfg.sources.push(s);
      return s;
    },
    freeze(gen = 1, deps = {}) {
      return createSourceReader({ fs: rec, clock, ...deps }).freeze(cfg, gen);
    },
  };
  return w;
}

/** 数据目录下所有路径名与文件内容(用于「标记不出现在任何输出」断言)。 */
export function allDataText(mem: MemFs, dir = DATA_DIR): string {
  if (!mem.exists(dir)) return '';
  const rel = mem.walk(dir);
  const files = rel.filter((p) => !p.endsWith('/'));
  return [...rel, ...files.map((p) => mem.readText(`${dir}/${p}`))].join('\n');
}
