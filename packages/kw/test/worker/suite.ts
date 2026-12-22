/**
 * §20.10 Worker 必过用例 WK01–WK13(WK01–WK10 逐工具)与 §20.13 第 7 条、I9 的 Worker 侧负例。
 * 同一份用例由内存原语(`worker.mem.test.ts`)与本地模拟器(`test/net/worker-emulated.test.ts`)各跑一遍;
 * lab 只给存放端,不模拟结果。
 */
import { describe, expect, it } from 'vitest';
import { utf8 } from '../../src/util/hash.js';
import { AUTH_HEADER, MAX_TOKEN_RECORDS } from '../../worker/auth.js';
import { FIXED } from '../../worker/index.js';
import { TOOLS, URL_BASE, authValue, countingBody, rpcBody, send } from './call.js';
import type { Sent, SendOpts, ToolCase } from './call.js';
import {
  PAGE_MARK,
  QUERY_WORD,
  QUOTE_MARK,
  REVOKED_KEY,
  START_MS,
  makeBench,
  tokenOf,
  tokenRecord,
  tokensDoc,
} from './world.js';
import type { Bench, TokenSpec, WorkerLab } from './world.js';
import type { Worker } from '../../worker/index.js';

const T1 = tokenOf('one');
const DAY = 24 * 60 * 60 * 1000;
const NAMESPACE = [
  'auth tokens',
  'versions revoked',
  'versions owner',
  'versions ready',
  'auth owner',
];

/** 每个应答都带不缓存与按凭据区分的头(M-WK-NO-STORE)。 */
async function call(w: Worker, o: SendOpts & { tool?: ToolCase }): Promise<Sent> {
  const s = await send(w, o);
  expect([s.cacheControl, s.vary]).toEqual(['no-store', 'Authorization']);
  return s;
}

const isVersionContent = (r: string): boolean =>
  /^versions (current|initialized|releases\/|list:)/.test(r);

/** 成功应答的内容属于第 gen 代(单应答内自洽)。 */
function expectContent(tool: ToolCase, s: Sent, gen: number): void {
  expect(s.status).toBe(200);
  expect(s.tool?.isError).toBe(false);
  const p = s.tool?.payload ?? {};
  expect(p['release_id']).toBe(`r-g${gen}-v0`);
  switch (tool.name) {
    case 'kw_index':
      expect(p['pages']).toContainEqual(expect.objectContaining({ page_id: 'index.md' }));
      break;
    case 'kw_page':
      expect(p['text']).toBe(`# index r-g${gen}-v0\n${PAGE_MARK}\n`);
      break;
    case 'kw_search':
      expect(JSON.stringify(p['results'])).toContain(`${QUERY_WORD} g${gen}`);
      break;
    case 'kw_fact':
      expect((p['fact'] as { rows: Array<{ value: string }> }).rows[0]?.value).toBe(
        `${QUERY_WORD} g${gen}`,
      );
      break;
  }
}

const denyText = FIXED.deny.body;

async function ready(
  lab: WorkerLab,
  tokens: readonly TokenSpec[] = [{ id: 't1', bearer: T1 }],
): Promise<Bench> {
  const b = await makeBench(lab);
  await b.publish(1);
  await b.setTokens(tokens);
  return b;
}

export function describeWorkerSuite(lab: WorkerLab): void {
  describe(`Worker(${lab.name})`, () => {
    describe.each(TOOLS.map((t) => [t.name, t] as const))('逐工具 %s', (_n, tool) => {
      it('WK01 无令牌 -> 401 固定字节,零读取', async () => {
        const b = await ready(lab);
        const w = b.worker();
        const s = await call(w, { tool });
        expect([s.status, s.text]).toEqual([401, denyText]);
        expect(b.reads).toEqual([]);
        expect(b.logs).toEqual([
          {
            ts: new Date(START_MS).toISOString(),
            tool: null,
            status: 401,
            token_id: null,
            release_id: null,
          },
        ]);
      });

      it('WK02 别的项目的令牌 -> 401,与无令牌字节相同,只读 tokens', async () => {
        const b = await ready(lab, [{ id: 't2', bearer: T1, project: 'other' }]);
        const s = await call(b.worker(), { tool, bearer: T1 });
        expect([s.status, s.text]).toEqual([401, denyText]);
        expect(b.reads).toEqual(['auth tokens']);
      });

      it('WK03 撤销:撤销前同令牌成功,撤销后 401(tokens 每请求现读)', async () => {
        const b = await ready(lab);
        const w = b.worker();
        expectContent(tool, await call(w, { tool, bearer: T1 }), 1);
        await b.setTokens([{ id: 't1', bearer: T1, revoked_at: START_MS }]);
        b.reads.length = 0;
        const s = await call(w, { tool, bearer: T1 });
        expect([s.status, s.text]).toEqual([401, denyText]);
        expect(b.reads).toEqual(['auth tokens']);
      });

      it('WK04 过期:到期前一毫秒成功,到期那一刻起 401', async () => {
        const b = await ready(lab, [{ id: 't1', bearer: T1, expires_at: START_MS + DAY }]);
        const w = b.worker();
        b.clock.ms = START_MS + DAY - 1;
        expectContent(tool, await call(w, { tool, bearer: T1 }), 1);
        b.clock.ms = START_MS + DAY;
        const s = await call(w, { tool, bearer: T1 });
        expect([s.status, s.text]).toEqual([401, denyText]);
      });

      it('WK05 合法请求后立即发同体无令牌请求 -> 401 且零版本读取', async () => {
        const b = await ready(lab);
        const w = b.worker();
        expectContent(tool, await call(w, { tool, bearer: T1 }), 1);
        b.reads.length = 0;
        const s = await call(w, { tool });
        expect([s.status, s.text]).toEqual([401, denyText]);
        expect(b.reads).toEqual([]);
      });

      it('WK06 令牌只放 URL / URL 与头同放 -> 400,零读取,日志无令牌', async () => {
        const b = await ready(lab);
        const w = b.worker();
        const inUrl = `${URL_BASE}?token=${T1}`;
        const a = await call(w, { tool, url: inUrl });
        const c = await call(w, { tool, url: inUrl, bearer: T1 });
        const d = await call(w, { tool, url: `${URL_BASE}?`, bearer: T1 });
        for (const s of [a, c, d]) expect([s.status, s.text]).toEqual([400, FIXED.query.body]);
        expect(b.reads).toEqual([]);
        expect(JSON.stringify(b.logs)).not.toContain(T1);
      });

      it('WK07 鉴权失败时体为非法 JSON 或超大 -> 应答相同且体未被读', async () => {
        const b = await ready(lab);
        const w = b.worker();
        const plain = await call(w, { tool });
        const bodies = [
          [utf8('{not json')],
          Array.from({ length: 3 }, () => new Uint8Array(1024 * 1024).fill(0x7b)),
        ];
        for (const token of [undefined, tokenOf('unknown')])
          for (const chunks of bodies) {
            const c = countingBody(chunks);
            const req = new Request(URL_BASE, {
              method: 'POST',
              headers: token === undefined ? {} : { [AUTH_HEADER]: authValue(token) },
              body: c.stream,
              duplex: 'half',
            } as RequestInit);
            const res = await w.fetch(req);
            expect([res.status, await res.text()]).toEqual([plain.status, plain.text]);
            expect([c.pulls(), req.bodyUsed]).toEqual([0, false]);
          }
        expect(b.reads.filter((r) => r !== 'auth tokens')).toEqual([]);
      });

      it('WK08 日志只有五个字段;搜不到令牌、查询词、引文与页面标记', async () => {
        const b = await ready(lab);
        const w = b.worker();
        expectContent(tool, await call(w, { tool, bearer: T1 }), 1);
        await call(w, { tool, bearer: tokenOf('unknown') });
        await call(w, { tool, url: `${URL_BASE}?q=${QUERY_WORD}`, bearer: T1 });
        await call(w, { tool });
        const text = JSON.stringify(b.logs);
        for (const needle of [
          T1,
          tokenOf('unknown'),
          QUERY_WORD,
          QUOTE_MARK,
          PAGE_MARK,
          'example.invalid',
        ])
          expect(text).not.toContain(needle);
        for (const l of b.logs)
          expect(Object.keys(l).sort()).toEqual(['release_id', 'status', 'token_id', 'tool', 'ts']);
        expect(b.logs.map((l) => [l.status, l.tool, l.token_id, l.release_id])).toEqual([
          [200, tool.name, 't1', 'r-g1-v0'],
          [401, null, null, null],
          [400, null, null, null],
          [401, null, null, null],
        ]);
      });

      it('WK09 处理中指针切换:单应答内是同一版本;下一个请求读到新版本', async () => {
        const b = await ready(lab);
        const w = b.worker();
        let switched = false;
        b.hook = async (side, key) => {
          if (switched || side !== 'versions' || !key.startsWith('releases/')) return;
          switched = true;
          await b.publish(2);
        };
        expectContent(tool, await call(w, { tool, bearer: T1 }), 1);
        expect(switched).toBe(true);
        expect(b.reads.filter((r) => r === 'versions current')).toHaveLength(1);
        b.hook = null;
        expectContent(tool, await call(w, { tool, bearer: T1 }), 2);
      });

      it('WK10 版本对象被改 -> 错误且无内容', async () => {
        const b = await ready(lab);
        const w = b.worker();
        const file =
          tool.name === 'kw_index'
            ? 'RELEASE.json'
            : tool.name === 'kw_page'
              ? 'index.md'
              : 'facts.json';
        await b.put('versions', `releases/r-g1-v0/${file}`, utf8(`{"tampered":"${PAGE_MARK}"}`));
        const s = await call(w, { tool, bearer: T1 });
        expect(s.status).toBe(200);
        expect(s.tool).toEqual({
          isError: true,
          payload: { error: expect.objectContaining({ code: 'E_RELEASE_TAMPERED' }) },
        });
        for (const needle of [PAGE_MARK, QUOTE_MARK, QUERY_WORD, 'r-g1-v0'])
          expect(s.text).not.toContain(needle);
      });
    });

    it('WK11 tokens 读失败 / 损坏 / 超过 100 条 / 摘要重复 -> 503,只读过 tokens', async () => {
      const b = await ready(lab);
      const w = b.worker();
      const tool = TOOLS[0];
      const expect503 = async (): Promise<void> => {
        b.reads.length = 0;
        const s = await call(w, { tool, bearer: T1 });
        expect([s.status, s.text]).toEqual([503, FIXED.unavailable.body]);
        expect(b.reads).toEqual(['auth tokens']);
      };
      b.hook = (side, key) => {
        if (side === 'auth' && key === 'tokens') throw new Error('injected read failure');
      };
      await expect503();
      b.hook = null;
      await b.put('auth', 'tokens', utf8('{"v":1,"tokens":['));
      await expect503();
      const many = Array.from({ length: MAX_TOKEN_RECORDS + 1 }, (_, i) =>
        tokenRecord({ id: `t${i}`, bearer: i === 0 ? T1 : tokenOf(`n${i}`) }),
      );
      await b.put('auth', 'tokens', tokensDoc(many));
      await expect503();
      await b.put(
        'auth',
        'tokens',
        tokensDoc([tokenRecord({ id: 't1', bearer: T1 }), tokenRecord({ id: 't2', bearer: T1 })]),
      );
      await expect503();
      // 恰 100 条仍可用
      await b.put('auth', 'tokens', tokensDoc(many.slice(0, MAX_TOKEN_RECORDS)));
      expectContent(tool, await call(w, { tool, bearer: T1 }), 1);
    });

    it('WK11b 命名空间记录读失败 -> 503,零版本内容读', async () => {
      const b = await ready(lab);
      b.hook = (side, key) => {
        if (side === 'auth' && key === 'owner') throw new Error('injected read failure');
      };
      const s = await call(b.worker(), { tool: TOOLS[1], bearer: T1 });
      expect([s.status, s.text]).toEqual([503, FIXED.unavailable.body]);
      expect(b.reads.filter(isVersionContent)).toEqual([]);
    });

    it('WK12 非 POST -> 405;错 scope、双 Authorization -> 401(同字节)', async () => {
      const b = await ready(lab, []);
      await b.setTokens([
        { id: 't1', bearer: T1 },
        { id: 'tw', bearer: tokenOf('write'), scope: 'write' },
      ]);
      const w = b.worker();
      for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
        const s = await call(w, { method, bearer: T1, tool: TOOLS[0] });
        expect([s.status, s.text], method).toEqual([405, FIXED.method.body]);
      }
      expect(b.reads).toEqual([]);
      const scope = await call(w, { tool: TOOLS[0], bearer: tokenOf('write') });
      expect([scope.status, scope.text]).toEqual([401, denyText]);
      b.reads.length = 0;
      for (const second of [T1, tokenOf('write'), 'x']) {
        const s = await call(w, {
          tool: TOOLS[0],
          bearer: T1,
          headers: [[AUTH_HEADER, second === 'x' ? 'Basic x' : authValue(second)]],
        });
        expect([s.status, s.text]).toEqual([401, denyText]);
      }
      expect(b.reads).toEqual([]);
      for (const raw of [
        `bearer ${T1}`,
        `Bearer  ${T1}`,
        `Bearer ${T1.toUpperCase()}`,
        `Bearer ${T1}x`,
      ])
        expect((await call(w, { tool: TOOLS[0], headers: [[AUTH_HEADER, raw]] })).status).toBe(401);
      expect(b.reads).toEqual([]);
    });

    it('WK13 超限速 -> 固定应答,不读命名空间与版本', async () => {
      const b = await ready(lab);
      const w = b.worker();
      const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
      for (let i = 0; i < 30; i++)
        expect((await call(w, { bearer: T1, body: ping })).status).toBe(200);
      b.reads.length = 0;
      const s = await call(w, { bearer: T1, tool: TOOLS[1] });
      expect([s.status, s.text]).toEqual([429, FIXED.rate.body]);
      expect(b.reads).toEqual(['auth tokens']);
      // 无效令牌不占限速
      expect((await call(w, { tool: TOOLS[1] })).status).toBe(401);
      b.clock.ms += 1000;
      expectContent(TOOLS[1], await call(w, { bearer: T1, tool: TOOLS[1] }), 1);
    });

    it('次序:合法令牌在读任何版本内容前完成撤销记录与两桶 owner 核对(M-RC-WK-ORDER)', async () => {
      const b = await ready(lab);
      expectContent(TOOLS[3], await call(b.worker(), { tool: TOOLS[3], bearer: T1 }), 1);
      expect(b.reads.slice(0, NAMESPACE.length)).toEqual(NAMESPACE);
      expect(b.reads.slice(NAMESPACE.length).every(isVersionContent)).toBe(true);
      expect(b.reads.slice(NAMESPACE.length)).toContain('versions current');
    });

    describe('命名空间拒绝(I9 两桶一致、桶名与部署一致、ready、撤销记录;§20.13 第 7 条)', () => {
      const cases: Array<[string, (b: Bench) => Promise<void>]> = [
        ['版本桶有撤销记录', (b) => b.put('versions', REVOKED_KEY, utf8('{"v":1}'))],
        ['授权桶 owner 与版本桶不同', (b) => b.setOwner({ proto: 2 }, 'auth')],
        ['授权桶 owner 缺失', (b) => b.del('auth', 'owner')],
        ['owner 的 bucket 与部署不符', (b) => b.setOwner({ bucket: 'kw-other' })],
        ['owner 的 auth_bucket 与部署不符', (b) => b.setOwner({ auth_bucket: 'kw-other-auth' })],
        ['owner 的项目不符', (b) => b.setOwner({ project: 'other' })],
        ['owner 类别与部署类别不符', (b) => b.setOwner({ corpus_class: 'real' })],
        ['owner 缺类别键', (b) => b.setOwner({ corpus_class: undefined })],
        ['ready 缺失', (b) => b.del('versions', 'ready')],
      ];
      it.each(cases)('%s -> 403 固定应答,零版本内容读', async (_n, arrange) => {
        const b = await ready(lab);
        await arrange(b);
        const s = await call(b.worker(), { tool: TOOLS[1], bearer: T1 });
        expect([s.status, s.text]).toEqual([403, FIXED.refused.body]);
        expect(b.reads.filter(isVersionContent)).toEqual([]);
        expect(b.logs.at(-1)).toMatchObject({ status: 403, release_id: null });
      });
    });

    describe('令牌类别(§20.13 第 7 条;RC11)', () => {
      it('owner 与部署为 fixture:real 令牌、未知类别令牌 -> 401 同字节,零版本内容读', async () => {
        const b = await ready(lab, []);
        await b.setTokens([
          { id: 'tr', bearer: tokenOf('real'), corpus_class: 'real' },
          { id: 'tx', bearer: tokenOf('x'), corpus_class: 'other' },
        ]);
        for (const t of [tokenOf('real'), tokenOf('x')]) {
          const s = await call(b.worker(), { tool: TOOLS[1], bearer: t });
          expect([s.status, s.text]).toEqual([401, denyText]);
        }
        expect(b.reads.filter(isVersionContent)).toEqual([]);
        expect(b.logs.map((l) => l.token_id)).toEqual([null, null]);
      });

      it('owner 与部署为 real:real 令牌可读,fixture 令牌 401;部署为 fixture 则两种令牌都 403', async () => {
        const b = await ready(lab, []);
        await b.setOwner({ corpus_class: 'real' });
        await b.setTokens([
          { id: 'tr', bearer: tokenOf('real'), corpus_class: 'real' },
          { id: 'tf', bearer: T1 },
        ]);
        const real = b.worker({ corpusClass: 'real' });
        expectContent(TOOLS[1], await call(real, { tool: TOOLS[1], bearer: tokenOf('real') }), 1);
        b.reads.length = 0;
        const f = await call(real, { tool: TOOLS[1], bearer: T1 });
        expect([f.status, f.text]).toEqual([401, denyText]);
        expect(b.reads.filter(isVersionContent)).toEqual([]);
        // 部署类别与 owner 不符:命名空间拒绝先于令牌类别比较
        for (const t of [tokenOf('real'), T1]) {
          const fx = await call(b.worker(), { tool: TOOLS[1], bearer: t });
          expect([fx.status, fx.text]).toEqual([403, FIXED.refused.body]);
        }
      });

      it('有效期超过 90 天的记录 -> 401', async () => {
        const b = await ready(lab, []);
        await b.setTokens([
          {
            id: 't1',
            bearer: T1,
            created_at: START_MS - DAY,
            expires_at: START_MS - DAY + 90 * DAY + 1,
          },
          {
            id: 't2',
            bearer: tokenOf('two'),
            created_at: START_MS - DAY,
            expires_at: START_MS - DAY + 90 * DAY,
          },
        ]);
        expect((await call(b.worker(), { tool: TOOLS[0], bearer: T1 })).status).toBe(401);
        expectContent(
          TOOLS[0],
          await call(b.worker(), { tool: TOOLS[0], bearer: tokenOf('two') }),
          1,
        );
      });
    });

    it('协议:initialize 无会话、tools/list 恰四个、通知 202 无体、显式版本不在历史 -> 错误不换版', async () => {
      const b = await ready(lab);
      const w = b.worker();
      const init = await call(w, {
        bearer: T1,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18' },
        }),
      });
      expect(JSON.parse(init.text)).toMatchObject({ result: { protocolVersion: '2025-06-18' } });
      const list = await call(w, {
        bearer: T1,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      expect(
        (JSON.parse(list.text) as { result: { tools: Array<{ name: string }> } }).result.tools.map(
          (t) => t.name,
        ),
      ).toEqual(['kw_index', 'kw_page', 'kw_search', 'kw_fact']);
      const note = await call(w, {
        bearer: T1,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      expect([note.status, note.text]).toEqual([202, '']);
      const pinned = await call(w, {
        bearer: T1,
        body: rpcBody({ name: 'kw_page', args: { page_id: 'index.md', release_id: 'r-g9-v0' } }),
      });
      expect(pinned.tool).toEqual({
        isError: true,
        payload: { error: { code: 'E_RELEASE_UNPUBLISHED', reason: 'not_in_history' } },
      });
      expect(b.logs.at(-1)).toMatchObject({ status: 200, tool: 'kw_page', release_id: null });
    });

    it('请求体超过 1 MiB -> 413,不执行工具', async () => {
      const b = await ready(lab);
      const big = `${rpcBody(TOOLS[1]).slice(0, -1)},"pad":"${'x'.repeat(1024 * 1024)}"}`;
      const s = await call(b.worker(), { bearer: T1, body: big });
      expect([s.status, s.text]).toEqual([413, FIXED.tooLarge.body]);
      expect(b.reads.filter(isVersionContent)).toEqual([]);
    });
  });
}
