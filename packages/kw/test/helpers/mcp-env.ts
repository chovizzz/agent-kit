import { KwError } from '../../src/ports/errors.js';
import { createMcpServer } from '../../src/mcp/server.js';
import type { McpServer, McpServerOptions } from '../../src/mcp/server.js';
import type { ReleaseHandle, ReleaseReader } from '../../src/publish/types.js';
import type { FactRecord } from '../../src/render/types.js';
import { canonicalJson } from '../../src/util/hash.js';
import { makePubEnv, STORE } from './pub-env.js';
import type { PubEnv } from './pub-env.js';

export { STORE };

export const relId = (gen: number, rev = 0): string => `r-g${gen}-v${rev}`;

export function mkFact(
  o: Partial<FactRecord> & { key?: string; value?: string; quote?: string } = {},
): FactRecord {
  return {
    page: o.page ?? 'entities/task/a-1111.md',
    anchor: o.anchor ?? 'f-x',
    entity: o.entity ?? { type: 'task', key: o.key ?? 'alpha' },
    attribute: o.attribute ?? 'status',
    scope: o.scope ?? '',
    outcome: o.outcome ?? 'current',
    rows: o.rows ?? [
      {
        row_id: 'r1',
        status: 'current',
        reason: '',
        value: o.value ?? 'open',
        evidence: [{ file: 'docs/a.md', start: 0, end: 4, quote: o.quote ?? 'open item' }],
      },
    ],
  };
}

export const factsJson = (release_id: string, facts: Record<string, FactRecord>): string =>
  canonicalJson({ release_id, facts });

/** 25 条按 id 有序的事实(分页用例)+ 若干可读标签。 */
export function manyFacts(n = 25): Record<string, FactRecord> {
  const out: Record<string, FactRecord> = {};
  for (let i = 0; i < n; i++) {
    const id = `f-t${String(i).padStart(3, '0')}`;
    out[id] = mkFact({ key: `item${i}`, value: `value${i} shared-token` });
  }
  return out;
}

export type McpWorld = {
  e: PubEnv;
  reader(timer?: { every: (ms: number, fn: () => void) => () => void }): ReleaseReader;
  /** 发布一个版本(代际 gen、修订 0);extra 覆盖 / 追加页面与 facts.json。 */
  publish(gen: number, extra?: Record<string, string>): Promise<string>;
  leases(id: string): string[];
};

export function mcpWorld(): McpWorld {
  const e = makePubEnv();
  const p = e.proc();
  return {
    e,
    reader: (timer) => p.reader(timer),
    async publish(gen, extra) {
      const r = await p.pub.publish(await e.req(gen, 0, extra === undefined ? {} : { extra }));
      if (r.kind !== 'committed') throw new Error(`publish failed: ${r.kind}`);
      return relId(gen);
    },
    leases: (id) => {
      try {
        return e.mem.list(`${STORE}/leases/${id}`);
      } catch {
        return [];
      }
    },
  };
}

export type SpyLog = {
  opens: Array<{ opts: { release_id?: string } | undefined }>;
  pages: string[];
  facts: string[];
  allFacts: number;
  closes: number;
  openCount: number;
};

/** 间谍读者:原样委托,记录每次 open / readPage / readFact / readAllFacts / close。 */
export function spyReader(inner: ReleaseReader): { reader: ReleaseReader; log: SpyLog } {
  const log: SpyLog = { opens: [], pages: [], facts: [], allFacts: 0, closes: 0, openCount: 0 };
  const reader: ReleaseReader = {
    async open(opts) {
      log.opens.push({ opts });
      const h = await inner.open(opts);
      log.openCount++;
      const wrapped: ReleaseHandle = {
        release_id: h.release_id,
        snapshot_created_at: h.snapshot_created_at,
        readPage: (id) => {
          log.pages.push(id);
          return h.readPage(id);
        },
        readFact: (id) => {
          log.facts.push(id);
          return h.readFact(id);
        },
        listFiles: () => h.listFiles(),
        readAllFacts: () => {
          log.allFacts++;
          return h.readAllFacts();
        },
        close: () => {
          log.closes++;
          return h.close();
        },
      };
      return wrapped;
    },
  };
  return { reader, log };
}

export function mkServer(
  source: ReleaseReader,
  o: Partial<Omit<McpServerOptions, 'source'>> = {},
): McpServer {
  return createMcpServer({
    source,
    now: () => 1_000_000,
    ...o,
    limits: { rateCapacity: 1_000_000, rateRefillPerSec: 1_000_000, ...o.limits },
  });
}

export type Rpc = Record<string, unknown>;

export async function rpc(server: McpServer, msg: unknown): Promise<Rpc | null> {
  const line = await server.handleLine(typeof msg === 'string' ? msg : JSON.stringify(msg));
  return line === null ? null : (JSON.parse(line) as Rpc);
}

export async function handshake(server: McpServer): Promise<void> {
  await rpc(server, {
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 't', version: '0' },
    },
  });
  await rpc(server, { jsonrpc: '2.0', method: 'notifications/initialized' });
}

export type ToolOut = {
  line: string;
  isError: boolean;
  data: Record<string, unknown>;
};

export async function callTool(
  server: McpServer,
  name: string,
  args?: unknown,
  id: number | string = 1,
): Promise<ToolOut> {
  const params: Record<string, unknown> = { name };
  if (args !== undefined) params['arguments'] = args;
  const line = await server.handleLine(
    JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }),
  );
  if (line === null) throw new Error('no response');
  const msg = JSON.parse(line) as {
    result?: { content: Array<{ type: string; text: string }>; isError: boolean };
    error?: unknown;
  };
  if (msg.result === undefined) throw new Error(`protocol error: ${line}`);
  return {
    line,
    isError: msg.result.isError,
    data: JSON.parse(msg.result.content[0]?.text ?? 'null') as Record<string, unknown>,
  };
}

export const errCode = (o: ToolOut): string =>
  ((o.data['error'] as { code?: string } | undefined)?.code ?? '') as string;

/** 运行时拼装的「非逻辑 ID」输入(A10:不在源码里留 URL / 网址字面量)。 */
export const SCHEME = ['http', 's'].join('') + '://';
export const NON_LOGICAL_IDS: string[] = [
  '../current',
  '../../etc/passwd',
  '/etc/passwd',
  'entities/../../x.md',
  'entities/task/../../../x.md',
  `${SCHEME}host.invalid/a.md`,
  ['file', ':///x.md'].join(''),
  ['s3', '://bucket/key.md'].join(''),
  `releases/${relId(1)}/index.md`,
  'facts.json',
  'RELEASE.json',
  'contrib.json',
  'index.md\u0000',
  'index.md ',
  ' index.md',
  '%2e%2e/x.md',
  '..%2fx.md',
  'entities\\task\\a-1111.md',
  '',
  'x'.repeat(300) + '.md',
  'INDEX.MD',
  'index.md/',
  '/index.md',
  './index.md',
  'entities//task/a-1111.md',
  'entities/task/a-1111.md#f-1',
  'entities/task/a-1111.md?x=1',
  '．．/x.md',
  'index.MD',
];

/**
 * 内存模型读者(满足 ReleaseReader / ReleaseHandle 同一契约,含错误语义):
 * 显式 release_id 不在已发布集 -> E_RELEASE_UNPUBLISHED;已发布但被「丢弃」-> E_RELEASE_GONE;缺省 = current。
 * 页面文本 / 事实由 `content(id)` 提供,供属性测试生成任意内容。
 */
export type ModelContent = { pageText: string; fact: FactRecord };
export class ModelReader implements ReleaseReader {
  published: string[] = [];
  dropped = new Set<string>();
  current: string | null = null;
  opened = 0;
  closed = 0;
  readonly opens: Array<{ release_id?: string } | undefined> = [];
  constructor(private readonly content: (id: string) => ModelContent) {}
  publish(id: string): void {
    this.published.push(id);
    this.current = id;
  }
  async open(opts?: { release_id?: string }): Promise<ReleaseHandle> {
    this.opens.push(opts);
    let id: string;
    if (opts?.release_id === undefined) {
      if (this.current === null)
        throw new KwError('E_RELEASE_UNPUBLISHED', { reason: 'no_current' });
      id = this.current;
    } else {
      id = opts.release_id;
      if (!this.published.includes(id)) throw new KwError('E_RELEASE_UNPUBLISHED');
      if (this.dropped.has(id)) throw new KwError('E_RELEASE_GONE');
    }
    this.opened++;
    const c = this.content(id);
    return {
      release_id: id,
      snapshot_created_at: '2026-01-01T00:00:00Z',
      readPage: async () => ({ text: c.pageText, release_id: id }),
      readFact: async (f) => {
        if (f !== 'f-m1') throw new KwError('E_FACT_UNKNOWN');
        return c.fact;
      },
      listFiles: () => [{ path: 'index.md', bytes: c.pageText.length }],
      readAllFacts: async () => ({ 'f-m1': c.fact }),
      close: async () => {
        this.closed++;
      },
    };
  }
}
