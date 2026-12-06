/**
 * JV-1(W0-37)宿主会话读取器:只取宿主自己写的 assistant `message.model`,读不出就不放行。
 * 全部是合成的会话文件(临时目录里的假 HOME),不读任何真实会话。每个负向用例旁有正向对照。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  discoverClaudeSessionByRun,
  readClaudeSessionModels,
} from '../../src/host/claude-session.js';
import { dashedSessionId, normalizeHostSessionId, type HostWindow } from '../../src/host/types.js';
import { mkdirp, symlink, writeFile } from '../../src/io/safe-fs.js';
import { HOST_SID, HOST_SID_OTHER } from '../contracts/jv1-fixtures.js';
import { makeTempDir } from '../helpers/tmp.js';

// 定位按文件 mtime(= 写入时的真实时钟)跳过早于窗口的文件;夹具文件的 mtime 是「现在」,
// 所以窗口起点不得晚于现在(验证机时钟早于夹具日期时跟着时钟走,否则正例会变成 not_found、部分负例没进解析就绿)
const T0 = Math.min(Date.parse('2026-12-01T10:00:00Z'), Date.now() - 3_600_000);
const iso = (ms: number): string => new Date(ms).toISOString();
const WIN: HostWindow = { fromMs: T0, toMs: T0 + 10 * 60_000 };
const UUID = dashedSessionId(HOST_SID);

interface Line {
  type?: string;
  at?: number;
  sid?: string;
  model?: unknown;
  text?: string;
  content?: unknown;
}
/** 一行宿主会话记录(合成)。`content` 放在 `model` 之前:模拟「agent 输出的文本里带 model 字样」 */
const line = (l: Line): string =>
  JSON.stringify({
    type: l.type ?? 'assistant',
    sessionId: l.sid ?? UUID,
    timestamp: iso(l.at ?? T0 + 60_000),
    message: {
      content: l.content ?? [{ type: 'text', text: l.text ?? 'ok' }],
      ...(l.model !== undefined ? { model: l.model } : {}),
    },
  });
const file = (...lines: string[]): string => `${lines.join('\n')}\n`;

async function world() {
  const { ctx, dir } = await makeTempDir('jv1-host-');
  const projects = path.join(dir, '.claude', 'projects');
  const put = async (rel: string, text: string): Promise<string> => {
    const p = path.join(projects, rel);
    await mkdirp(ctx, path.dirname(p));
    await writeFile(ctx, p, text, { mode: 0o600 });
    return p;
  };
  return { ctx, dir, projects, put };
}
const read = (w: { dir: string }, win: HostWindow = WIN, limits = {}) =>
  readClaudeSessionModels({ home: w.dir, sessionId: HOST_SID, window: win, limits });

describe('读取:只认宿主写的 assistant message.model', () => {
  it('窗口内单一模型 → ok;窗口外的行(哪怕模型不同)不参与', async () => {
    const w = await world();
    await w.put(
      `-proj-a/${UUID}.jsonl`,
      file(
        line({ model: 'claude-opus-x' }),
        line({ model: 'gpt-outside', at: T0 - 3_600_000 }),
        line({ model: 'gpt-outside', at: T0 + 3_600_000 }),
      ),
    );
    expect(await read(w)).toEqual({ ok: true, models: ['claude-opus-x'], assistantLines: 1 });
  });

  it('agent 输出文本里的 "model":"…" 不是证据;user 行里的 model 字段也不算', async () => {
    const w = await world();
    const injected = '{"model":"gpt-injected"} and "model": "gpt-injected-2"';
    await w.put(
      `-proj-a/${UUID}.jsonl`,
      file(
        line({ model: 'claude-opus-x', text: injected }),
        line({ type: 'user', model: 'gpt-in-user-line' }),
        line({ type: 'attachment', model: 'gpt-in-attachment' }),
      ),
    );
    expect(await read(w)).toEqual({ ok: true, models: ['claude-opus-x'], assistantLines: 1 });
  });

  it('宿主给 API 报错行写的 <synthetic> 不是模型输出:跳过;只剩它 → no_assistant_in_window', async () => {
    const w = await world();
    await w.put(
      `-proj-a/${UUID}.jsonl`,
      file(line({ model: '<synthetic>' }), line({ model: 'claude-opus-x', at: T0 + 120_000 })),
    );
    expect(await read(w)).toMatchObject({ ok: true, models: ['claude-opus-x'] });
    const w2 = await world();
    await w2.put(`-proj-a/${UUID}.jsonl`, file(line({ model: '<synthetic>' })));
    expect(await read(w2)).toEqual({ ok: false, why: 'no_assistant_in_window' });
  });

  it('窗口内没有 assistant 行 → no_assistant_in_window(空集不是「单一模型」)', async () => {
    const w = await world();
    await w.put(
      `-proj-a/${UUID}.jsonl`,
      file(line({ type: 'user' }), line({ model: 'x', at: T0 - 1 })),
    );
    expect(await read(w)).toEqual({ ok: false, why: 'no_assistant_in_window' });
  });

  it('多个不同模型 → 全部列出(升序去重),由调用方判厂商;子代理转录一并取样', async () => {
    const w = await world();
    await w.put(
      `-proj-a/${UUID}.jsonl`,
      file(
        line({ model: 'claude-sonnet-y' }),
        line({ model: 'claude-opus-x' }),
        line({ model: 'claude-opus-x' }),
      ),
    );
    await w.put(`-proj-a/${UUID}/subagents/agent-1.jsonl`, file(line({ model: 'gpt-sub' })));
    await w.put(`-proj-a/${UUID}/subagents/agent-1.meta.json`, '{}');
    expect(await read(w)).toEqual({
      ok: true,
      models: ['claude-opus-x', 'claude-sonnet-y', 'gpt-sub'],
      assistantLines: 4,
    });
  });

  it('活文件:最后一行是写了一半的 → 忽略;坏行后面还有行 → bad_line;缺时间戳 → bad_line', async () => {
    const w = await world();
    await w.put(
      `-proj-a/${UUID}.jsonl`,
      `${line({ model: 'claude-opus-x' })}\n{"type":"assistant","mess`,
    );
    expect(await read(w)).toMatchObject({ ok: true, models: ['claude-opus-x'] });
    // 已换行终止的坏尾行不是半行,而是真坏了
    const w4 = await world();
    await w4.put(
      `-proj-a/${UUID}.jsonl`,
      `${line({ model: 'claude-opus-x' })}\n{"type":"assistant","mess\n`,
    );
    expect(await read(w4)).toEqual({ ok: false, why: 'bad_line' });
    const w2 = await world();
    await w2.put(
      `-proj-a/${UUID}.jsonl`,
      `${line({ model: 'claude-opus-x' })}\nnot json\n${line({ model: 'claude-opus-x' })}\n`,
    );
    expect(await read(w2)).toEqual({ ok: false, why: 'bad_line' });
    const w3 = await world();
    await w3.put(
      `-proj-a/${UUID}.jsonl`,
      `${JSON.stringify({ type: 'assistant', sessionId: UUID, message: { model: 'claude-opus-x' } })}\n`,
    );
    expect(await read(w3)).toEqual({ ok: false, why: 'bad_line' });
  });

  it('窗口内行的 sessionId 与请求不符 → session_mismatch;窗口外的不符不管(分叉 / 续写的会话)', async () => {
    const w = await world();
    await w.put(
      `-proj-a/${UUID}.jsonl`,
      file(
        line({ model: 'claude-opus-x' }),
        line({ model: 'gpt-x', sid: dashedSessionId(HOST_SID_OTHER) }),
      ),
    );
    expect(await read(w)).toEqual({ ok: false, why: 'session_mismatch' });
    const w2 = await world();
    await w2.put(
      `-proj-a/${UUID}.jsonl`,
      file(
        line({ model: 'claude-opus-x' }),
        line({ model: 'gpt-x', sid: dashedSessionId(HOST_SID_OTHER), at: T0 - 5 }),
      ),
    );
    expect(await read(w2)).toMatchObject({ ok: true, models: ['claude-opus-x'] });
  });
});

describe('读取:定位与边界(fail-closed)', () => {
  it('会话 id 形状不对 → session_id_invalid(不进路径);文件不存在 / 会话根不存在 → not_found', async () => {
    const w = await world();
    for (const bad of ['', '../etc', UUID, HOST_SID.toUpperCase(), `${HOST_SID}0`]) {
      expect(await readClaudeSessionModels({ home: w.dir, sessionId: bad, window: WIN })).toEqual({
        ok: false,
        why: 'session_id_invalid',
      });
    }
    expect(await read(w)).toEqual({ ok: false, why: 'not_found' }); // 没有 projects 目录
    await mkdirp(w.ctx, w.projects);
    expect(await read(w)).toEqual({ ok: false, why: 'not_found' });
    expect(normalizeHostSessionId(UUID)).toBe(HOST_SID);
    expect(normalizeHostSessionId('not-a-uuid')).toBeUndefined();
  });

  it('同一会话 id 出现在两个项目目录 → ambiguous_session;一个 → ok', async () => {
    const w = await world();
    await w.put(`-proj-a/${UUID}.jsonl`, file(line({ model: 'claude-opus-x' })));
    expect(await read(w)).toMatchObject({ ok: true });
    await w.put(`-proj-b/${UUID}.jsonl`, file(line({ model: 'claude-opus-x' })));
    expect(await read(w)).toEqual({ ok: false, why: 'ambiguous_session' });
  });

  it('符号链接:会话根 / 项目目录 / 会话文件 / subagents 目录都不跟随', async () => {
    // 会话根是链接
    const a = await world();
    await mkdirp(a.ctx, path.join(a.dir, 'real-projects', '-proj-a'));
    await writeFile(
      a.ctx,
      path.join(a.dir, 'real-projects', '-proj-a', `${UUID}.jsonl`),
      file(line({ model: 'claude-opus-x' })),
    );
    await mkdirp(a.ctx, path.join(a.dir, '.claude'));
    await symlink(a.ctx, path.join(a.dir, 'real-projects'), a.projects);
    expect(await read(a)).toEqual({ ok: false, why: 'root_unsafe' });
    // 项目目录是链接
    const b = await world();
    await mkdirp(b.ctx, path.join(b.dir, 'elsewhere'));
    await writeFile(
      b.ctx,
      path.join(b.dir, 'elsewhere', `${UUID}.jsonl`),
      file(line({ model: 'claude-opus-x' })),
    );
    await mkdirp(b.ctx, b.projects);
    await symlink(b.ctx, path.join(b.dir, 'elsewhere'), path.join(b.projects, '-proj-link'));
    expect(await read(b)).toEqual({ ok: false, why: 'not_found' });
    // 会话文件本身是链接
    const c = await world();
    await mkdirp(c.ctx, path.join(c.projects, '-proj-a'));
    await writeFile(c.ctx, path.join(c.dir, 'other.jsonl'), file(line({ model: 'claude-opus-x' })));
    await symlink(
      c.ctx,
      path.join(c.dir, 'other.jsonl'),
      path.join(c.projects, '-proj-a', `${UUID}.jsonl`),
    );
    expect(await read(c)).toEqual({ ok: false, why: 'file_unsafe' });
    // subagents 目录是链接
    const d = await world();
    await d.put(`-proj-a/${UUID}.jsonl`, file(line({ model: 'claude-opus-x' })));
    await mkdirp(d.ctx, path.join(d.dir, 'subs'));
    await writeFile(
      d.ctx,
      path.join(d.dir, 'subs', 'agent-1.jsonl'),
      file(line({ model: 'gpt-sub' })),
    );
    await mkdirp(d.ctx, path.join(d.projects, '-proj-a', UUID));
    await symlink(
      d.ctx,
      path.join(d.dir, 'subs'),
      path.join(d.projects, '-proj-a', UUID, 'subagents'),
    );
    expect(await read(d)).toEqual({ ok: false, why: 'file_unsafe' });
    // <uuid> 目录本身是链接(目标下有普通的 subagents 目录)
    const e = await world();
    await e.put(`-proj-a/${UUID}.jsonl`, file(line({ model: 'claude-opus-x' })));
    await mkdirp(e.ctx, path.join(e.dir, 'uu', 'subagents'));
    await writeFile(
      e.ctx,
      path.join(e.dir, 'uu', 'subagents', 'agent-1.jsonl'),
      file(line({ model: 'gpt-sub' })),
    );
    await symlink(e.ctx, path.join(e.dir, 'uu'), path.join(e.projects, '-proj-a', UUID));
    expect(await read(e)).toEqual({ ok: false, why: 'file_unsafe' });
  });

  it('大小上限:单文件 / 总字节 / 子代理文件数 / 单行 / 不同模型数 → 各自 fail-closed;放宽上限后同一夹具通过', async () => {
    const w = await world();
    await w.put(`-proj-a/${UUID}.jsonl`, file(line({ model: 'claude-opus-x' })));
    await w.put(`-proj-a/${UUID}/subagents/agent-1.jsonl`, file(line({ model: 'claude-opus-x' })));
    await w.put(`-proj-a/${UUID}/subagents/agent-2.jsonl`, file(line({ model: 'claude-opus-x' })));
    expect(await read(w)).toMatchObject({ ok: true });
    expect(await read(w, WIN, { maxFileBytes: 50 })).toEqual({ ok: false, why: 'too_large' });
    expect(await read(w, WIN, { maxTotalBytes: 400 })).toEqual({ ok: false, why: 'too_large' });
    expect(await read(w, WIN, { maxSubagentFiles: 1 })).toEqual({
      ok: false,
      why: 'too_many_files',
    });
    expect(await read(w, WIN, { maxLineBytes: 30 })).toEqual({ ok: false, why: 'bad_line' });
    const w2 = await world();
    await w2.put(
      `-proj-a/${UUID}.jsonl`,
      file(line({ model: 'claude-a' }), line({ model: 'claude-b' })),
    );
    expect(await read(w2, WIN, { maxDistinctModels: 1 })).toEqual({
      ok: false,
      why: 'too_many_models',
    });
    expect(await read(w2, WIN, { maxDistinctModels: 2 })).toMatchObject({ ok: true });
  });
});

describe('回填定位:按 run_id 找唯一会话(只是定位,不是厂商证据)', () => {
  const RUN = 'run-20261201T100000Z-abc123';
  const tool = (text: string, at = T0 + 30_000, type = 'user', sid = UUID): string =>
    JSON.stringify({
      type,
      sessionId: sid,
      timestamp: iso(at),
      message: { content: [{ type: 'tool_result', content: [{ type: 'text', text }] }] },
    });
  const loc = (w: { dir: string }, win: HostWindow = WIN) =>
    discoverClaudeSessionByRun({ home: w.dir, runId: RUN, window: win });

  it('工具结果里有 run=<id>(或 --json 的 "run_id")→ 该会话;子代理转录里的命中归到主会话 id', async () => {
    const w = await world();
    await w.put(`-proj-a/${UUID}.jsonl`, file(tool(`reflect ingest: ok run=${RUN} proposals=x`)));
    expect(await loc(w)).toEqual({ ok: true, sessionId: HOST_SID });
    const w2 = await world();
    await w2.put(`-proj-a/${UUID}.jsonl`, file(line({ model: 'claude-opus-x' })));
    await w2.put(
      `-proj-a/${UUID}/subagents/agent-1.jsonl`,
      file(tool(`{"result":"ok","run_id":"${RUN}"}`)),
    );
    expect(await loc(w2)).toEqual({ ok: true, sessionId: HOST_SID });
  });

  it('agent 在 assistant 文本里提到 run id、窗口外的命中、别的 run id → 不算;一个也没有 → not_found', async () => {
    const w = await world();
    await w.put(
      `-proj-a/${UUID}.jsonl`,
      file(
        line({ text: `I staged run=${RUN}` }),
        tool(`run=${RUN}`, T0 + 3_600_000),
        tool('run=run-20261201T100000Z-ffffff'),
        tool(`run=${RUN}`, T0 + 30_000, 'assistant'),
      ),
    );
    expect(await loc(w)).toEqual({ ok: false, why: 'not_found' });
  });

  it('两个会话都有命中 → ambiguous_session(不猜);其中一个在窗口外则唯一', async () => {
    const w = await world();
    await w.put(`-proj-a/${UUID}.jsonl`, file(tool(`run=${RUN}`)));
    await w.put(
      `-proj-b/${dashedSessionId(HOST_SID_OTHER)}.jsonl`,
      file(tool(`run=${RUN}`, T0 + 30_000, 'user', dashedSessionId(HOST_SID_OTHER))),
    );
    expect(await loc(w)).toEqual({ ok: false, why: 'ambiguous_session' });
    const w2 = await world();
    await w2.put(`-proj-a/${UUID}.jsonl`, file(tool(`run=${RUN}`)));
    await w2.put(
      `-proj-b/${dashedSessionId(HOST_SID_OTHER)}.jsonl`,
      file(tool(`run=${RUN}`, T0 + 7_200_000, 'user', dashedSessionId(HOST_SID_OTHER))),
    );
    expect(await loc(w2)).toEqual({ ok: true, sessionId: HOST_SID });
  });

  it('run id 按完整 token 比较:只有更长 id 的前缀命中 → not_found;真命中 + 另一会话里的更长 id → 唯一', async () => {
    const w = await world();
    await w.put(`-proj-a/${UUID}.jsonl`, file(tool(`run=${RUN}9 done`)));
    expect(await loc(w)).toEqual({ ok: false, why: 'not_found' });
    const w2 = await world();
    await w2.put(`-proj-a/${UUID}.jsonl`, file(tool(`run=${RUN} done`)));
    await w2.put(
      `-proj-b/${dashedSessionId(HOST_SID_OTHER)}.jsonl`,
      file(
        JSON.stringify({
          type: 'user',
          sessionId: dashedSessionId(HOST_SID_OTHER),
          timestamp: iso(T0 + 30_000),
          message: {
            content: [{ type: 'tool_result', content: [{ type: 'text', text: `run=${RUN}-x` }] }],
          },
        }),
      ),
    );
    expect(await loc(w2)).toEqual({ ok: true, sessionId: HOST_SID });
  });

  it('命中行自己的 sessionId 与所在文件的会话不一致 → 不算命中', async () => {
    const w = await world();
    const foreign = JSON.stringify({
      type: 'user',
      sessionId: dashedSessionId(HOST_SID_OTHER),
      timestamp: iso(T0 + 30_000),
      message: {
        content: [{ type: 'tool_result', content: [{ type: 'text', text: `run=${RUN}` }] }],
      },
    });
    await w.put(`-proj-a/${UUID}.jsonl`, file(foreign));
    expect(await loc(w)).toEqual({ ok: false, why: 'not_found' });
  });

  it('符号链接的项目目录不扫;总字节超限 → too_large', async () => {
    const w = await world();
    await mkdirp(w.ctx, path.join(w.dir, 'elsewhere'));
    await writeFile(
      w.ctx,
      path.join(w.dir, 'elsewhere', `${UUID}.jsonl`),
      file(tool(`run=${RUN}`)),
    );
    await mkdirp(w.ctx, w.projects);
    await symlink(w.ctx, path.join(w.dir, 'elsewhere'), path.join(w.projects, '-proj-link'));
    expect(await loc(w)).toEqual({ ok: false, why: 'not_found' });
    const w2 = await world();
    await w2.put(`-proj-a/${UUID}.jsonl`, file(tool(`run=${RUN}`)));
    expect(
      await discoverClaudeSessionByRun({
        home: w2.dir,
        runId: RUN,
        window: WIN,
        limits: { maxDiscoverBytes: 10 },
      }),
    ).toEqual({ ok: false, why: 'too_large' });
  });
});
