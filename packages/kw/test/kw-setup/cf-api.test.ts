/**
 * KW6 6b3-4 平台管理接口窄端口(`setup/cf-api.ts`,§20.21 第 2 条):只发往固定主机、路径由已核形状的名字拼出、
 * 错误只带封闭枚举、桶公开性判定、Worker 上传关日志。发送端是记录请求的假件。
 */
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { AdminHttpRequest } from '../../src/object/https-send.js';
import { HttpTimeout } from '../../src/object/s3.js';
import type { HttpResponse } from '../../src/object/s3.js';
import { KwError } from '../../src/ports/errors.js';
import { createCfAdminApi } from '../../src/setup/cf-api.js';
import { utf8 } from '../../src/util/hash.js';
import { SYN } from '../object/s3-http-fake.js';

const SIG = ['author', 'ization'].join('');
const SCHEME = ['https', ''].join(':');
const API = `${SCHEME}//api.cloudflare.com`;
const BASE = `/client/v4/accounts/${SYN.account}`;

const json = (status: number, body: unknown): HttpResponse => ({
  status,
  headers: {},
  body: utf8(JSON.stringify(body)),
});
const ok = (result: unknown): HttpResponse => json(200, { success: true, result });

function api(reply: (r: AdminHttpRequest) => HttpResponse | Promise<HttpResponse>) {
  const seen: AdminHttpRequest[] = [];
  const a = createCfAdminApi({
    account: SYN.account,
    adminValue: SYN.admin,
    send: async (r) => {
      seen.push(r);
      return reply(r);
    },
  });
  return { a, seen };
}

/** 结局投影:值或 `code:reason`(不把错误对象交给断言)。 */
async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    return `ok:${JSON.stringify(await p) ?? 'undefined'}`;
  } catch (e) {
    if (e instanceof KwError) return `${e.code}:${String(e.detail['reason'])}`;
    return 'other';
  }
}

describe('平台管理接口端口', () => {
  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-API-HOST
  it('只发往固定主机,带管理令牌;路径由账号与名字拼出', async () => {
    const { a, seen } = api(() => ok({}));
    expect(await outcome(a.bucketExists('kw-demo'))).toBe('ok:true');
    expect(seen).toHaveLength(1);
    const r = seen[0] as AdminHttpRequest;
    expect([r.method, r.origin, r.path, r.headers['host'], r.headers[SIG]]).toEqual([
      'GET',
      API,
      `${BASE}/r2/buckets/kw-demo`,
      'api.cloudflare.com',
      `Bearer ${SYN.admin}`,
    ]);
  });

  it.each([
    ['桶名带斜杠', (a: ReturnType<typeof createCfAdminApi>) => a.bucketExists('kw/../x')],
    ['桶名大写', (a: ReturnType<typeof createCfAdminApi>) => a.createBucket('KW')],
    ['Worker 名带点', (a: ReturnType<typeof createCfAdminApi>) => a.workerSettings('kw.x')],
  ])('名字形状不合(%s):零请求 E_INTERNAL', async (_n, f) => {
    const { a, seen } = api(() => ok({}));
    expect(await outcome(f(a))).toBe('E_INTERNAL:cf_api_name');
    expect(seen).toHaveLength(0);
  });

  it('账号形状不合:构造即拒', async () => {
    let r = 'built';
    try {
      createCfAdminApi({
        account: 'x',
        adminValue: SYN.admin,
        send: () => Promise.reject(new Error()),
      });
    } catch (e) {
      r = e instanceof KwError ? `${e.code}:${String(e.detail['reason'])}` : 'other';
    }
    expect(r).toBe('E_INTERNAL:cf_api_name');
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-API-NOECHO
  it.each([
    [
      '401',
      () => json(401, { success: false, errors: [{ message: `bad ${SYN.account}` }] }),
      'E_BACKEND_IO:auth',
    ],
    ['403', () => json(403, {}), 'E_BACKEND_IO:auth'],
    ['429', () => json(429, {}), 'E_BACKEND_IO:throttled'],
    [
      '500',
      () => json(500, { errors: [{ message: 'api.cloudflare.com down' }] }),
      'E_BACKEND_IO:http',
    ],
    ['200 但 success=false', () => json(200, { success: false }), 'E_BACKEND_IO:api_shape'],
    [
      '200 但不是 JSON',
      () => ({ status: 200, headers: {}, body: utf8('<html>') }),
      'E_BACKEND_IO:api_shape',
    ],
    [
      '超时',
      () => {
        throw new HttpTimeout();
      },
      'E_BACKEND_IO:timeout',
    ],
    [
      '断连(底层错误带主机名)',
      () => {
        throw new Error(`connect ECONNREFUSED api.cloudflare.com ${SYN.account}`);
      },
      'E_BACKEND_IO:network',
    ],
    [
      '发送端拒发',
      () => {
        throw new KwError('E_CONFIG', { key: 'x', reason: 'insecure_origin' });
      },
      'E_INTERNAL:cf_api_request',
    ],
  ])('错误(%s)只带枚举,不回显', async (_n, reply, want) => {
    let got = 'resolved';
    let text = '';
    try {
      await api(reply).a.bucketExists('kw-demo');
    } catch (e) {
      got = e instanceof KwError ? `${e.code}:${String(e.detail['reason'])}` : 'other';
      const cause = e instanceof Error ? e.cause : undefined;
      // `showHidden` 带出不可枚举的 `cause`;另单独展开一次
      text = [
        String(e),
        JSON.stringify(e),
        e instanceof Error ? String(e.stack) : '',
        inspect(e, { depth: 10, showHidden: true }),
        inspect(cause, { depth: 10, showHidden: true }),
      ].join(' ');
    }
    expect(got).toBe(want);
    expect(text).not.toContain(SYN.account);
    expect(text).not.toContain(SYN.admin);
    expect(text).not.toContain('api.cloudflare.com');
  });

  it('404 不是错误:桶不存在 -> false;Worker 不存在 -> null', async () => {
    const { a } = api(() => json(404, { success: false }));
    expect(await outcome(a.bucketExists('kw-demo'))).toBe('ok:false');
    expect(await outcome(a.workerSettings('kw-demo-query'))).toBe('ok:null');
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-CREATE-409
  it.each([
    ['别的冲突码', json(409, { success: false, errors: [{ code: 10008 }] }), 'E_BACKEND_IO:http'],
    ['没有错误码', json(409, { success: false, errors: [] }), 'E_BACKEND_IO:http'],
    ['信封不合', json(409, {}), 'E_BACKEND_IO:api_shape'],
    ['不是 JSON', { status: 409, headers: {}, body: utf8('<html>') }, 'E_BACKEND_IO:api_shape'],
  ])('建桶 409 但不是「已存在」(%s):不算完成', async (_n, res, want) => {
    const { a } = api(() => res);
    expect(await outcome(a.createBucket('kw-demo'))).toBe(want);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-API-VALUE
  it.each([
    ['空串', ''],
    ['带空格', 'a b'],
    ['带换行', 'ab\n'],
  ])('管理令牌值不合(%s):构造即拒,零请求', (_n, v) => {
    let sent = 0;
    let got = 'built';
    try {
      createCfAdminApi({
        account: SYN.account,
        adminValue: v,
        send: async () => {
          sent++;
          return ok({});
        },
      });
    } catch (e) {
      got = e instanceof KwError ? `${e.code}:${String(e.detail['reason'])}` : 'other';
    }
    expect([got, sent]).toEqual(['E_INTERNAL:cf_api_value', 0]);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-SETTINGS-BINDINGS
  it.each([
    ['缺失', {}],
    ['null', { bindings: null }],
  ])('Worker 设置的 bindings %s -> api_shape(不当作没有绑定)', async (_n, result) => {
    const { a } = api(() => ok(result));
    expect(await outcome(a.workerSettings('kw-demo-query'))).toBe('E_BACKEND_IO:api_shape');
  });

  it.each([10004, 10073])(
    '建桶:POST 到桶集合,体只有名字;409 + 已存在码 %i 算完成',
    async (code) => {
      const { a, seen } = api((r) =>
        r.method === 'POST' ? json(409, { success: false, errors: [{ code }] }) : ok({}),
      );
      expect(await outcome(a.createBucket('kw-demo'))).toBe('ok:undefined');
      expect([seen[0]?.method, seen[0]?.path, new TextDecoder().decode(seen[0]?.body)]).toEqual([
        'POST',
        `${BASE}/r2/buckets`,
        '{"name":"kw-demo"}',
      ]);
    },
  );

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-PUBLIC
  it.each([
    ['托管域名开', true, [], 'ok:true'],
    ['有自定义域名', false, [{ domain: 'kw.example.invalid' }], 'ok:true'],
    ['都没有', false, [], 'ok:false'],
  ])('桶公开性(%s)', async (_n, enabled, domains, want) => {
    const { a, seen } = api((r) =>
      r.path.endsWith('/managed') ? ok({ enabled, domain: 'x' }) : ok({ domains }),
    );
    expect(await outcome(a.bucketPublic('kw-demo'))).toBe(want);
    expect(seen.map((r) => r.path)).toEqual([
      `${BASE}/r2/buckets/kw-demo/domains/managed`,
      `${BASE}/r2/buckets/kw-demo/domains/custom`,
    ]);
  });

  it('桶公开性应答形状不合 -> api_shape(不当成不公开)', async () => {
    const { a } = api((r) =>
      r.path.endsWith('/managed') ? ok({ enabled: 'no' }) : ok({ domains: [] }),
    );
    expect(await outcome(a.bucketPublic('kw-demo'))).toBe('E_BACKEND_IO:api_shape');
  });

  it('Worker 设置:纯文本绑定取值,其余只记类型;日志开关;形状不合 -> api_shape', async () => {
    const { a } = api(() =>
      ok({
        bindings: [
          { type: 'plain_text', name: 'KW_PROJECT', text: 'demo' },
          { type: 'secret_text', name: 'KW_READ_ID' },
        ],
        logpush: false,
        observability: { enabled: true },
      }),
    );
    const s = await a.workerSettings('kw-demo-query');
    expect(s === null ? 'null' : 'present').toBe('present');
    expect([
      [...(s?.plain.entries() ?? [])],
      [...(s?.others.entries() ?? [])],
      s?.logpush,
      s?.observability,
    ]).toEqual([[['KW_PROJECT', 'demo']], [['KW_READ_ID', 'secret_text']], false, true]);
    const bad = api(() => ok({ bindings: [{ type: 'plain_text', name: 'X' }] }));
    expect(await outcome(bad.a.workerSettings('kw-demo-query'))).toBe('E_BACKEND_IO:api_shape');
  });

  it('上传 Worker:PUT multipart,元数据关 Logpush 与 Workers Logs;分隔符不出现在内容里', async () => {
    const { a, seen } = api(() => ok({ id: 'kw-demo-query' }));
    expect(
      await outcome(
        a.uploadWorker('kw-demo-query', {
          main: 'index.js',
          modules: [{ name: 'index.js', bytes: utf8('export default {};') }],
          compatibilityDate: '2025-06-01',
          compatibilityFlags: ['nodejs_compat'],
          bindings: [{ type: 'plain_text', name: 'KW_PROJECT', text: 'demo' }],
        }),
      ),
    ).toBe('ok:undefined');
    const r = seen[0] as AdminHttpRequest;
    expect([r.method, r.path]).toEqual(['PUT', `${BASE}/workers/scripts/kw-demo-query`]);
    const boundary = /^multipart\/form-data; boundary=(kw-[0-9a-f]{32})$/.exec(
      r.headers['content-type'] ?? '',
    )?.[1];
    expect(typeof boundary).toBe('string');
    const body = new TextDecoder().decode(r.body);
    const parts = body.split(`--${boundary as string}`);
    expect(parts).toHaveLength(4);
    const meta = JSON.parse((parts[1] as string).split('\r\n\r\n')[1] as string) as Record<
      string,
      unknown
    >;
    expect([meta['main_module'], meta['logpush'], meta['observability']]).toEqual([
      'index.js',
      false,
      { enabled: false },
    ]);
    expect([meta['compatibility_date'], meta['compatibility_flags'], meta['bindings']]).toEqual([
      '2025-06-01',
      ['nodejs_compat'],
      [{ type: 'plain_text', name: 'KW_PROJECT', text: 'demo' }],
    ]);
    const [head, content] = (parts[2] as string).split('\r\n\r\n');
    expect(head).toContain('name="index.js"; filename="index.js"');
    expect(head).toContain('application/javascript+module');
    expect(content).toBe('export default {};\r\n');
  });

  /** 上传一次,交回元数据里的绑定(请求没发出 -> null)。 */
  async function uploadedBindings(
    bindings: Parameters<ReturnType<typeof createCfAdminApi>['uploadWorker']>[1]['bindings'],
  ): Promise<{ result: string; bindings: unknown }> {
    const { a, seen } = api(() => ok({ id: 'kw-demo-query' }));
    const result = await outcome(
      a.uploadWorker('kw-demo-query', {
        main: 'index.js',
        modules: [{ name: 'index.js', bytes: utf8('export default {};') }],
        compatibilityDate: '2025-06-01',
        compatibilityFlags: ['nodejs_compat'],
        bindings,
      }),
    );
    const r = seen[0];
    if (r === undefined) return { result, bindings: null };
    const boundary = /boundary=(kw-[0-9a-f]{32})$/.exec(r.headers['content-type'] ?? '')?.[1];
    const parts = new TextDecoder().decode(r.body).split(`--${boundary as string}`);
    const meta = JSON.parse((parts[1] as string).split('\r\n\r\n')[1] as string) as Record<
      string,
      unknown
    >;
    return { result, bindings: meta['bindings'] };
  }

  const RATE = {
    type: 'ratelimit',
    name: 'KW_RATE_LIMIT',
    namespace_id: '123456789',
    simple: { limit: 30, period: 10 },
  } as const;

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-UPLOAD-RATE
  it('上传 Worker:限速绑定按平台形状进元数据,逐字段', async () => {
    expect(await uploadedBindings([RATE])).toEqual({
      result: 'ok:undefined',
      bindings: [
        {
          type: 'ratelimit',
          name: 'KW_RATE_LIMIT',
          namespace_id: '123456789',
          simple: { limit: 30, period: 10 },
        },
      ],
    });
    // period 的另一档
    expect((await uploadedBindings([{ ...RATE, simple: { limit: 5, period: 60 } }])).result).toBe(
      'ok:undefined',
    );
  });

  it.each([
    ['命名空间号为空', { ...RATE, namespace_id: '' }],
    ['命名空间号首位是 0', { ...RATE, namespace_id: '0123' }],
    ['命名空间号带字母', { ...RATE, namespace_id: '12a' }],
    ['命名空间号超过 18 位', { ...RATE, namespace_id: '1'.repeat(19) }],
    ['limit 为 0', { ...RATE, simple: { limit: 0, period: 10 } }],
    ['limit 是小数', { ...RATE, simple: { limit: 1.5, period: 10 } }],
    ['period 不是 10 或 60', { ...RATE, simple: { limit: 30, period: 30 } }],
  ])('上传 Worker:限速绑定形状不合(%s)-> cf_api_upload,零请求', async (_n, b) => {
    expect(await uploadedBindings([b])).toEqual({
      result: 'E_INTERNAL:cf_api_upload',
      bindings: null,
    });
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-UPLOAD-RATE-TYPES
  it.each([
    ['命名空间号是数', { ...RATE, namespace_id: 123456789 }],
    ['缺 simple', { type: 'ratelimit', name: 'KW_RATE_LIMIT', namespace_id: '123456789' }],
    ['simple 是 null', { ...RATE, simple: null }],
  ])('上传 Worker:限速绑定类型不合(%s)-> cf_api_upload,零请求', async (_n, b) => {
    // 故意绕过静态类型:端口要在运行时自己拒绝
    expect(await uploadedBindings([b as unknown as typeof RATE])).toEqual({
      result: 'E_INTERNAL:cf_api_upload',
      bindings: null,
    });
  });

  it('Worker 设置:限速绑定读出命名空间号与取值,类型也记在其余绑定里', async () => {
    const { a } = api(() => ok({ bindings: [RATE] }));
    const s = await a.workerSettings('kw-demo-query');
    expect([[...(s?.others.entries() ?? [])], [...(s?.rates.entries() ?? [])]]).toEqual([
      [['KW_RATE_LIMIT', 'ratelimit']],
      [['KW_RATE_LIMIT', { namespaceId: '123456789', limit: 30, period: 10 }]],
    ]);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-SETTINGS-RATE
  it.each([
    ['命名空间号是数', { ...RATE, namespace_id: 123456789 }],
    ['缺命名空间号', { type: 'ratelimit', name: 'KW_RATE_LIMIT', simple: RATE.simple }],
    ['缺 simple', { type: 'ratelimit', name: 'KW_RATE_LIMIT', namespace_id: '123456789' }],
    ['simple 是数组', { ...RATE, simple: [30, 10] }],
    ['simple 是 null', { ...RATE, simple: null }],
    ['simple.period 是串', { ...RATE, simple: { limit: 30, period: '10' } }],
    ['simple.limit 是串', { ...RATE, simple: { limit: '30', period: 10 } }],
    ['simple.period 缺', { ...RATE, simple: { limit: 30 } }],
  ])('Worker 设置:限速绑定形状不对(%s)-> api_shape', async (_n, b) => {
    const { a } = api(() => ok({ bindings: [b] }));
    expect(await outcome(a.workerSettings('kw-demo-query'))).toBe('E_BACKEND_IO:api_shape');
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-409-SHAPE, M-SETUP-CF-409-ONLY
  it.each([
    ['夹着非对象', [{ code: 10004 }, 'bad'], 'E_BACKEND_IO:api_shape'],
    ['夹着无数值码的项', [{ code: 10073 }, { code: '10004' }], 'E_BACKEND_IO:api_shape'],
    ['夹着别的错误码', [{ code: 10004 }, { code: 10008 }], 'E_BACKEND_IO:http'],
  ])('建桶 409 的错误列表%s:不算完成', async (_n, errors, want) => {
    const { a } = api(() => json(409, { success: false, errors }));
    expect(await outcome(a.createBucket('kw-demo'))).toBe(want);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-OBS-SUB-ON, M-SETUP-CF-OBS-SUB-SHAPE
  it.each([
    ['logs 开', { logs: { enabled: true } }, 'on'],
    ['traces 开', { traces: { enabled: true } }, 'on'],
    ['两项都关', { logs: { enabled: false }, traces: { enabled: false } }, 'off'],
    ['logs 开、traces 关', { logs: { enabled: true }, traces: { enabled: false } }, 'on'],
    ['顶层开、分项都关', { enabled: true, logs: { enabled: false } }, 'on'],
    ['logs 不是对象', { logs: true }, 'E_BACKEND_IO:api_shape'],
    ['traces 缺开关', { traces: {} }, 'E_BACKEND_IO:api_shape'],
    ['logs 开关不是布尔', { logs: { enabled: 'no' } }, 'E_BACKEND_IO:api_shape'],
  ])('Worker 设置的分项开关(%s)', async (_n, sub, want) => {
    const { a } = api(() => ok({ bindings: [], observability: { enabled: false, ...sub } }));
    let got: string;
    try {
      got = (await a.workerSettings('kw-demo-query'))?.observability === true ? 'on' : 'off';
    } catch (e) {
      got = e instanceof KwError ? `${e.code}:${String(e.detail['reason'])}` : 'other';
    }
    expect(got).toBe(want);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-WORKERS-DEV
  it('workers.dev 路由:GET 读开关,POST 打开且关预览;404 -> 未开;形状不合 -> api_shape', async () => {
    const path = `${BASE}/workers/scripts/kw-demo-query/subdomain`;
    const { a, seen } = api(() => ok({ enabled: true, previews_enabled: false }));
    expect(await outcome(a.workerRoute('kw-demo-query'))).toBe('ok:true');
    expect(await outcome(a.enableWorkerRoute('kw-demo-query'))).toBe('ok:undefined');
    expect(seen.map((r) => [r.method, r.path, new TextDecoder().decode(r.body)])).toEqual([
      ['GET', path, ''],
      ['POST', path, '{"enabled":true,"previews_enabled":false}'],
    ]);
    const off = api(() => ok({ enabled: false }));
    expect(await outcome(off.a.workerRoute('kw-demo-query'))).toBe('ok:false');
    const gone = api(() => json(404, { success: false }));
    expect(await outcome(gone.a.workerRoute('kw-demo-query'))).toBe('ok:false');
    expect(await outcome(gone.a.enableWorkerRoute('kw-demo-query'))).toBe('E_BACKEND_IO:http');
    const bad = api(() => ok({ enabled: 'yes' }));
    expect(await outcome(bad.a.workerRoute('kw-demo-query'))).toBe('E_BACKEND_IO:api_shape');
  });

  it('上传参数不合(入口不在模块里、绑定名重复):零请求', async () => {
    const { a, seen } = api(() => ok({}));
    const base = {
      main: 'index.js',
      modules: [{ name: 'index.js', bytes: utf8('x') }],
      compatibilityDate: '2025-06-01',
      compatibilityFlags: [],
      bindings: [],
    };
    expect(await outcome(a.uploadWorker('kw-demo-query', { ...base, main: 'other.js' }))).toBe(
      'E_INTERNAL:cf_api_upload',
    );
    expect(
      await outcome(
        a.uploadWorker('kw-demo-query', {
          ...base,
          bindings: [
            { type: 'plain_text', name: 'A', text: '1' },
            { type: 'plain_text', name: 'A', text: '2' },
          ],
        }),
      ),
    ).toBe('E_INTERNAL:cf_api_upload');
    expect(seen).toHaveLength(0);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-MODULE-NAME
  it('6b3-5 多模块上传:带目录的模块名放行;空段、点段、大写、非 .js 零请求', async () => {
    const { a, seen } = api(() => ok({ id: 'kw-demo-query' }));
    const up = (names: string[], main = names[0] as string) =>
      a.uploadWorker('kw-demo-query', {
        main,
        modules: names.map((name) => ({ name, bytes: utf8('export {};') })),
        compatibilityDate: '2025-09-01',
        compatibilityFlags: ['nodejs_compat'],
        bindings: [],
      });
    expect(await outcome(up(['worker/index.js', 'src/mcp/limits.js']))).toBe('ok:undefined');
    expect(seen).toHaveLength(1);
    const body = new TextDecoder().decode((seen[0] as AdminHttpRequest).body);
    expect(body).toContain('name="src/mcp/limits.js"');
    for (const bad of [
      '../x.js',
      'worker//x.js',
      './x.js',
      'worker/../x.js',
      'Worker/x.js',
      'worker/x.ts',
      'a.b/x.js',
    ])
      expect(await outcome(up(['worker/index.js', bad])), bad).toBe('E_INTERNAL:cf_api_upload');
    expect(seen).toHaveLength(1);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-MODULE-NAME
  it('模块名目录层数:恰 8 层放行,9 层零请求', async () => {
    const { a, seen } = api(() => ok({ id: 'kw-demo-query' }));
    const up = (name: string) =>
      a.uploadWorker('kw-demo-query', {
        main: name,
        modules: [{ name, bytes: utf8('export {};') }],
        compatibilityDate: '2025-09-01',
        compatibilityFlags: ['nodejs_compat'],
        bindings: [],
      });
    expect(await outcome(up(`${'d/'.repeat(8)}x.js`))).toBe('ok:undefined');
    expect(seen).toHaveLength(1);
    expect(await outcome(up(`${'d/'.repeat(9)}x.js`))).toBe('E_INTERNAL:cf_api_upload');
    expect(seen).toHaveLength(1);
  });
});
